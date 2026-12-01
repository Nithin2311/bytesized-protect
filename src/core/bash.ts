import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface BashTargets {
  reads: string[];
  writes: string[];
  recursiveReads: string[];
  /** The command hides another command Protect cannot read (e.g. an undecodable -EncodedCommand). */
  opaque: boolean;
}

// PowerShell backtick escapes inside double quotes; any other `x is a literal x
const PS_DQ_ESC: Record<string, string> = { '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

const WRITE_ALL = new Set(['rm', 'rmdir', 'mv', 'touch', 'truncate', 'chmod', 'chown', 'mkdir', 'tee', 'ln', 'unlink', 'shred']);
const COPY_LIKE = new Set(['cp', 'rsync', 'install']);
const RECURSIVE_ALWAYS = new Set(['rg', 'find', 'tar', 'zip', 'du', 'tree', 'ack', 'ag']);
const WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'command', 'exec', 'nice', 'xargs']);
const SKIP_CMDS = new Set(['export', 'echo', 'printf', 'true', 'false', 'exit', 'set', 'unset', 'alias', 'popd', 'npm', 'npx', 'pip', 'pip3', 'brew', 'which', 'type']);
const GIT_WRITE_SUBCMDS = new Set(['checkout', 'restore', 'rm', 'clean', 'mv', 'stash', 'reset', 'revert', 'merge', 'rebase', 'pull', 'apply', 'am', 'cherry-pick']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

type Seg = string[];

/**
 * Split a shell command into segments of tokens, honoring quotes and the usual separators.
 * Bash escapes with backslash; PowerShell escapes with backtick and keeps backslash literal
 * (it is the Windows path separator).
 */
export function tokenize(command: string, dialect: ShellDialect = 'bash'): Seg[] {
  const segs: Seg[] = [];
  let cur: string[] = [];
  let tok = '';
  let inTok = false;
  let q: '"' | "'" | null = null;
  const esc = dialect === 'powershell' ? '`' : '\\';
  const flushTok = () => { if (inTok) { cur.push(tok); tok = ''; inTok = false; } };
  const flushSeg = () => { flushTok(); if (cur.length) segs.push(cur); cur = []; };
  const s = command;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === esc && q === '"' && i + 1 < s.length) {
        const n = s[++i];
        tok += dialect === 'powershell' ? (PS_DQ_ESC[n] ?? n) : n;
      }
      else tok += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; inTok = true; continue; }
    if (c === esc && i + 1 < s.length) {
      const n = s[++i];
      if (dialect === 'powershell' && (n === '\n' || n === '\r')) continue; // line continuation
      tok += n;
      inTok = true;
      continue;
    }
    if (c === '\n' || c === ';') { flushSeg(); continue; }
    if (c === '&' && s[i + 1] === '>') {
      // &> file and &>> file redirect both streams
      flushTok();
      i++;
      let op = '>';
      if (s[i + 1] === '>') { op = '>>'; i++; }
      cur.push(op);
      continue;
    }
    if (c === '|' || c === '&') {
      // || && | & all end a segment; swallow the doubled char
      if (s[i + 1] === c) i++;
      flushSeg();
      continue;
    }
    if (c === '>' || c === '<') {
      flushTok();
      let op = c;
      if (s[i + 1] === '>') { op += '>'; i++; }
      else if (c === '>' && s[i + 1] === '|') { i++; } // >| clobber
      cur.push(op);
      continue;
    }
    if (/\s/.test(c)) { flushTok(); continue; }
    tok += c;
    inTok = true;
  }
  flushSeg();
  return segs;
}

const GLOB_CHARS = /[*?[{(|!@+]/;

function globPrefix(tok: string): string {
  const m = tok.search(GLOB_CHARS);
  if (m === -1) return tok;
  const head = tok.slice(0, m);
  const slash = head.lastIndexOf('/');
  return slash === -1 ? '.' : head.slice(0, slash) || '/';
}

function skipTok(tok: string): boolean {
  if (!tok || tok === '-') return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) return true; // env assignment
  if (/^\$[({]/.test(tok)) return true; // substitutions
  if (/^-{1,2}[A-Za-z]/.test(tok) || tok === '--') return true; // flags
  if (/^https?:\/\//.test(tok)) return true;
  return false;
}

export type ShellDialect = 'bash' | 'powershell';

// PowerShell cmdlets and their default aliases (matched case-insensitively, `.exe` stripped).
const PS_READ = new Set(['get-content', 'gc', 'cat', 'type']);
const PS_WRITE = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'set-content', 'sc', 'add-content', 'ac',
  'clear-content', 'clc', 'out-file', 'new-item', 'ni', 'md', 'mkdir', 'set-item', 'si', 'rename-item', 'rni', 'ren',
  'tee-object', 'tee', 'clear-item', 'cli']);
const PS_COPY = new Set(['copy-item', 'cpi', 'cp', 'copy']);
const PS_MOVE = new Set(['move-item', 'mi', 'mv', 'move']);
const PS_LIST = new Set(['get-childitem', 'gci', 'dir', 'ls']);
const PS_CD = new Set(['set-location', 'sl', 'cd', 'chdir', 'push-location', 'pushd']);
const PS_SKIP = new Set(['write-host', 'write-output', 'echo', 'get-command', 'gcm', 'get-help', 'get-date', 'get-location', 'pwd', 'gl']);

/**
 * Git Bash on Windows names drives as `/c/...` (or `/cygdrive/c/...`); Node on win32 needs `C:/...`.
 * Without this, an absolute path in a Git Bash command resolved to `C:\c\...` and missed every rule.
 */
export function fromMsysPath(t: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return t;
  const m = /^\/(?:cygdrive\/)?([a-zA-Z])(?:\/(.*))?$/.exec(t);
  return m ? `${m[1].toUpperCase()}:/${m[2] ?? ''}` : t;
}

function expandHome(t: string): string {
  const u = fromMsysPath(t);
  return u.startsWith('~') ? path.join(os.homedir(), u.slice(1)) : u;
}

/** Static-prefix resolution (old behavior): a glob collapses to the directory it lives in. */
function resolveTok(tok: string, cwd: string): string | null {
  if (skipTok(tok)) return null;
  return path.resolve(cwd, expandHome(globPrefix(tok)));
}

function globToRegExp(seg: string): RegExp {
  let re = '^';
  for (const ch of seg) {
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

/**
 * Resolve a token to every path it names. A glob confined to the final segment is expanded against
 * the filesystem (`rm *.tmp` names only the .tmp files); `**` or a glob in an earlier segment, or a
 * directory we cannot read, falls back to the static prefix directory so protection errs wide.
 */
let globOptionsSeen = false;

function resolveAll(tok: string, cwd: string): string[] {
  if (skipTok(tok)) return [];
  const t = expandHome(tok);
  if (!GLOB_CHARS.test(t)) return [path.resolve(cwd, t)];
  if (globOptionsSeen) { const p = resolveTok(tok, cwd); return p ? [p] : []; }
  const slash = t.lastIndexOf('/');
  const dirPart = slash === -1 ? '.' : t.slice(0, slash) || '/';
  const last = slash === -1 ? t : t.slice(slash + 1);
  // only plain * and ? in the final segment are modelled; anything fancier (brace, extglob, class) goes wide
  const finalOnly = !GLOB_CHARS.test(dirPart) && !last.includes('**') && /^[A-Za-z0-9._\-*?]+$/.test(last);
  const dirAbs = path.resolve(cwd, dirPart);
  if (finalOnly) {
    try {
      const re = globToRegExp(last);
      // dotfiles included on purpose (dotglob may be on): protection errs wide
      return fs.readdirSync(dirAbs).filter((n) => re.test(n) && n !== '.' && n !== '..').map((n) => path.join(dirAbs, n));
    } catch {
      // directory unreadable or missing: fall through to the wide answer
    }
  }
  const p = resolveTok(tok, cwd);
  return p ? [p] : [];
}

function isPathish(tok: string): boolean {
  // bare words that are clearly not paths (e.g. grep patterns) are still accepted; callers filter by workspace
  return !(/^-{1,2}/.test(tok)) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
}

interface Sets { reads: Set<string>; writes: Set<string>; recursiveReads: Set<string>; opaque: boolean }

const PS_WRITE_VERBS = new Set(['set', 'add', 'remove', 'new', 'clear', 'out', 'export', 'expand', 'compress', 'rename',
  'move', 'copy', 'update', 'save', 'restore', 'reset', 'install', 'uninstall', 'unblock', 'edit']);

/** `-Dest` matches `-Destination`: PowerShell accepts any unambiguous prefix of a parameter name. */
function psParam(tok: string, name: string, minLen: number): boolean {
  const t = tok.toLowerCase();
  return t.length >= minLen && name.startsWith(t);
}

/** Decode a PowerShell -EncodedCommand argument (base64 of UTF-16LE); null when it is not one. */
function decodePsEncoded(v: string | undefined): string | null {
  if (!v || !/^[A-Za-z0-9+/]+={0,2}$/.test(v) || v.length % 4 !== 0) return null;
  const text = Buffer.from(v, 'base64').toString('utf16le');
  return /^[\x09\x0a\x0d\x20-\x7e -￿]*$/.test(text) && text.trim() !== '' ? text : null;
}

function extractInto(command: string, startCwd: string, out: Sets, depth: number, dialect: ShellDialect = 'bash'): void {
  if (depth > 3) { out.opaque = true; return; } // nested deeper than we follow: fail closed
  let cwd = startCwd;
  const { reads, writes, recursiveReads } = out;

  for (const seg of tokenize(command, dialect)) {
    // PowerShell: Windows separators become '/', and -Name:value splits into a name and a value
    const toks = dialect === 'powershell'
      ? seg.flatMap((t) => {
        const u = t.replace(/\\/g, '/');
        const m = /^(-[A-Za-z][\w-]*):(.+)$/.exec(u);
        return m ? [m[1], m[2]] : [u];
      })
      : [...seg];
    // redirections first
    const rest: string[] = [];
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      const red = t.match(/^(\d*)(>>|>|<)$/);
      if (red) {
        const target = toks[i + 1];
        i++;
        if (target === undefined) continue;
        const stripped = target.replace(/^&/, '');
        const abs = resolveTok(stripped, cwd);
        if (!abs) continue;
        if (t.endsWith('<')) reads.add(abs); else writes.add(abs);
        continue;
      }
      const glued = t.match(/^(\d*|&)(>>|>|<)(.+)$/);
      if (glued && t.length > 1) {
        const abs = resolveTok(glued[3], cwd);
        if (abs) { if (glued[2] === '<') reads.add(abs); else writes.add(abs); }
        continue;
      }
      rest.push(t);
    }
    // strip env assignments and wrappers to find the command word
    let k = 0;
    while (k < rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[k])) k++;
    while (k < rest.length && WRAPPERS.has(path.basename(rest[k]))) {
      k++;
      while (k < rest.length && /^-/.test(rest[k])) k++;
    }
    if (k >= rest.length) continue;
    const cmd = path.basename(rest[k]);
    const argv = rest.slice(k + 1);
    const args = argv.filter(isPathish);
    const flags = argv.filter((t) => /^-/.test(t));
    const absAll = (t: string) => resolveAll(t, cwd);
    // A script passed as text is followed only when it is literal; anything evaluated at run time
    // ($variables, (subexpressions), {scriptblocks}) or read from stdin is opaque.
    const parseLiteral = (script: string) => {
      if (script.trim() === '' ) return;
      if (script.trim() === '-' || /[$({]/.test(script)) { out.opaque = true; return; }
      extractInto(script, cwd, out, depth + 1, 'powershell');
    };

    // powershell / pwsh / cmd, from either shell: follow the inner command or mark it opaque
    const shellName = cmd.toLowerCase().replace(/\.exe$/, '');
    if (shellName === 'powershell' || shellName === 'pwsh') {
      // parameters may start with -, /, or a Unicode dash; normalise to -
      const a2 = argv.map((a) => (/^[-/–—―][A-Za-z]+$/.test(a) ? `-${a.slice(1)}` : a));
      const ei = a2.findIndex((a) => /^-(e|ec)$/i.test(a) || psParam(a, '-encodedcommand', 4));
      const ci = a2.findIndex((a) => psParam(a, '-command', 2));
      const fi = a2.findIndex((a) => psParam(a, '-file', 2));
      if (ei !== -1) {
        const decoded = decodePsEncoded(a2[ei + 1]);
        if (decoded === null) out.opaque = true;
        else parseLiteral(decoded);
      } else if (ci !== -1) {
        parseLiteral(a2.slice(ci + 1).join(' '));
      } else if (fi !== -1) {
        const f = a2[fi + 1];
        if (f === undefined || f === '-') out.opaque = true;
        else for (const p of absAll(f)) reads.add(p);
      } else {
        // no -Command/-File: Windows PowerShell runs the positional text as a command, pwsh as a
        // script file. Treat it as both. Values of value-taking switches are not positional.
        // Anything starting with - must be a switch we know; an unknown one could change how the
        // rest is read, so the command becomes opaque.
        const VALUE_NAMES = ['-executionpolicy', '-windowstyle', '-version', '-inputformat', '-outputformat',
          '-configurationname', '-configurationfile', '-custompipename', '-workingdirectory', '-psconsolefile', '-settingsfile'];
        const VALUE_ALIASES = ['-ep', '-ex', '-w', '-v', '-if', '-of', '-o', '-wd', '-cpn'];
        const FLAG_NAMES = ['-noprofile', '-nologo', '-noninteractive', '-noexit', '-sta', '-mta', '-login', '-interactive',
          '-noprofileloadtime', '-nonewline'];
        const FLAG_ALIASES = ['-nop', '-nol', '-noni', '-noe', '-l', '-i'];
        const isValue = (a: string) => VALUE_ALIASES.includes(a.toLowerCase()) || VALUE_NAMES.some((n) => psParam(a, n, 4));
        const isFlag = (a: string) => FLAG_ALIASES.includes(a.toLowerCase()) || FLAG_NAMES.some((n) => psParam(a, n, 4));
        const pos: string[] = [];
        for (let i2 = 0; i2 < a2.length; i2++) {
          const a = a2[i2];
          if (!/^-/.test(a)) { pos.push(a); continue; }
          if (isValue(a)) { i2++; continue; }
          if (isFlag(a)) continue;
          out.opaque = true;
          break;
        }
        if (pos.length) {
          parseLiteral(pos.join(' '));
          for (const p of absAll(pos[0])) reads.add(p);
        }
      }
      continue;
    }
    if (shellName === 'cmd') {
      // /c or /k may be glued to the command: cmd /c"del x" tokenizes as `/cdel x`
      const ci = argv.findIndex((a) => /^\/[ck]/i.test(a));
      if (ci === -1) {
        if (argv.length > 0) out.opaque = true; // arguments but no command we can find
      } else {
        const raw = [argv[ci].slice(2), ...argv.slice(ci + 1)].join(' ');
        if (/%[^%\s]+%|![^!\s]+!/.test(raw)) out.opaque = true; // %VAR% / !VAR! expansion
        else if (raw.trim() !== '') extractInto(raw.replace(/\^(.)/g, '$1'), cwd, out, depth + 1, 'powershell');
      }
      continue;
    }

    if (dialect === 'powershell') {
      const lc = cmd.toLowerCase().replace(/\.exe$/, '');
      if (PS_CD.has(lc)) {
        const target = args[0];
        cwd = target ? (resolveTok(target, cwd) ?? cwd) : os.homedir();
        continue;
      }
      if (lc === 'invoke-expression' || lc === 'iex') {
        parseLiteral(args.join(' '));
        continue;
      }
      if (PS_SKIP.has(lc)) continue;
      if (PS_READ.has(lc)) {
        for (const a of args) for (const p of absAll(a)) reads.add(p);
        continue;
      }
      if (PS_WRITE.has(lc) || PS_MOVE.has(lc)) {
        for (const a of args) for (const p of absAll(a)) writes.add(p);
        continue;
      }
      if (PS_COPY.has(lc)) {
        const di = argv.findIndex((a) => psParam(a, '-destination', 3));
        const dest = di !== -1 ? argv[di + 1] : args[args.length - 1];
        const recursive = argv.some((a) => psParam(a, '-recurse', 2));
        for (const a of args) {
          if (a === dest) continue;
          for (const p of absAll(a)) (recursive ? recursiveReads : reads).add(p);
        }
        if (dest) for (const p of absAll(dest)) writes.add(p);
        continue;
      }
      if (PS_LIST.has(lc) && argv.some((a) => psParam(a, '-recurse', 2) || psParam(a, '-depth', 3) || /^-s$/i.test(a))) {
        if (args.length === 0) recursiveReads.add(path.resolve(cwd));
        for (const a of args) for (const p of absAll(a)) recursiveReads.add(p);
        continue;
      }
      // cmdlets not listed above: a write verb (Export-Csv, Expand-Archive, ...) writes its arguments
      const vn = /^([a-z]+)-[a-z0-9]+$/.exec(lc);
      if (vn && PS_WRITE_VERBS.has(vn[1])) {
        for (const a of args) for (const p of absAll(a)) writes.add(p);
        continue;
      }
      // anything else falls through to the shared handling (git, grep, ...) and finally "arguments are reads"
    }

    if (cmd === 'cd' || cmd === 'pushd') {
      const target = args[0];
      cwd = target ? (resolveTok(target, cwd) ?? cwd) : os.homedir();
      continue;
    }
    if (SKIP_CMDS.has(cmd)) continue;

    if (cmd === 'source' || cmd === '.') {
      if (args[0]) for (const p of absAll(args[0])) reads.add(p);
      continue;
    }
    if (SHELLS.has(cmd)) {
      const ci = argv.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (ci !== -1 && argv[ci + 1] !== undefined) extractInto(argv[ci + 1], cwd, out, depth + 1);
      else if (args[0]) { for (const p of absAll(args[0])) reads.add(p); }
      continue;
    }
    if (cmd === 'eval') {
      extractInto(argv.join(' '), cwd, out, depth + 1, dialect);
      continue;
    }
    if (cmd === 'git') {
      // global options before the subcommand: -C <dir> changes the tree, -c k=v is config
      let gitCwd = cwd;
      let j = 0;
      while (j < argv.length && /^-/.test(argv[j])) {
        if (argv[j] === '-C' && argv[j + 1] !== undefined) { gitCwd = resolveTok(argv[j + 1], gitCwd) ?? gitCwd; j += 2; continue; }
        if (argv[j] === '-c' || argv[j] === '--git-dir' || argv[j] === '--work-tree') { j += 2; continue; }
        j++;
      }
      const sub = argv[j];
      const paths = argv.slice(j + 1).filter((a) => isPathish(a) && a !== '--');
      const w = sub !== undefined && GIT_WRITE_SUBCMDS.has(sub);
      for (const a of paths) for (const p of resolveAll(a.includes(':') ? a.slice(a.indexOf(':') + 1) : a, gitCwd)) (w ? writes : reads).add(p);
      continue;
    }
    if (cmd === 'dd') {
      for (const a of argv) {
        const m = a.match(/^(if|of)=(.+)$/);
        if (!m) continue;
        for (const p of absAll(m[2])) (m[1] === 'of' ? writes : reads).add(p);
      }
      continue;
    }
    if (WRITE_ALL.has(cmd)) {
      for (const a of args) { for (const p of absAll(a)) writes.add(p); }
      continue;
    }
    if (cmd === 'sed') {
      const inPlace = flags.some((f) => f === '-i' || f.startsWith('-i') || f === '--in-place' || /^-[a-zA-Z]*i/.test(f));
      const files = args.slice(flags.includes('-e') ? 0 : 1);
      for (const a of files) for (const p of absAll(a)) { if (inPlace) writes.add(p); else reads.add(p); }
      continue;
    }
    if (COPY_LIKE.has(cmd)) {
      const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive' || f === '-a');
      const dest = args[args.length - 1];
      for (const a of args.slice(0, -1)) for (const p of absAll(a)) (recursive ? recursiveReads : reads).add(p);
      if (dest) { for (const p of absAll(dest)) writes.add(p); }
      continue;
    }
    if (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
      const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === '--recursive' || f === '--dereference-recursive');
      const files = args.slice(flags.includes('-e') ? 0 : 1);
      for (const a of files) for (const p of absAll(a)) (recursive ? recursiveReads : reads).add(p);
      continue;
    }
    if (RECURSIVE_ALWAYS.has(cmd)) {
      const positional = cmd === 'rg' || cmd === 'ack' || cmd === 'ag' ? args.slice(1) : args;
      const destructiveFind = cmd === 'find' && argv.some((a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir');
      const extracting = cmd === 'tar' && (flags.some((f) => /^-[a-zA-Z]*x/.test(f)) || /^[a-zA-Z]*x/.test(argv[0] ?? ''));
      if (extracting) {
        // the archive itself is read; every destination directory is written
        const fi = argv.findIndex((a) => /^-[a-zA-Z]*f$/.test(a) || /^[a-zA-Z]*f$/.test(a) && argv.indexOf(a) === 0);
        const archive = fi !== -1 ? argv[fi + 1] : args[0];
        if (archive) { for (const p of absAll(archive)) reads.add(p); }
        const dests: string[] = [];
        for (let i2 = 0; i2 < argv.length; i2++) {
          const a = argv[i2];
          if ((a === '-C' || a === '--directory') && argv[i2 + 1] !== undefined) dests.push(argv[i2 + 1]);
          else if (a.startsWith('--directory=')) dests.push(a.slice('--directory='.length));
          else if (/^-C.+/.test(a)) dests.push(a.slice(2));
        }
        if (dests.length === 0) writes.add(path.resolve(cwd));
        for (const d of dests) { for (const p of absAll(d)) writes.add(p); }
        continue;
      }
      let any = false;
      for (const a of positional) {
        if (/[*?[]/.test(a) || a === '{}' || a === ';' || a === '+') continue;
        if (cmd === 'find' && argv.includes('-exec')) {
          // stop at the -exec command itself: its argv are not search roots
          const ei = argv.indexOf('-exec');
          if (argv.indexOf(a) > ei) continue;
        }
        for (const p of absAll(a)) {
          recursiveReads.add(p);
          if (destructiveFind || extracting) writes.add(p);
          any = true;
        }
      }
      if (!any && (cmd === 'rg' || cmd === 'find' || cmd === 'ack' || cmd === 'ag')) {
        recursiveReads.add(path.resolve(cwd));
        if (destructiveFind) writes.add(path.resolve(cwd));
      }
      continue;
    }
    for (const a of args) { for (const p of absAll(a)) reads.add(p); }
  }
}

export function extractBashTargets(command: string, cwd: string, dialect: ShellDialect = 'bash'): BashTargets {
  // any shell glob option on the line makes local expansion untrustworthy; use the wide static-prefix answer
  globOptionsSeen = /\b(shopt|setopt|GLOBIGNORE|set\s+-o)\b/.test(command);
  const out: Sets = { reads: new Set(), writes: new Set(), recursiveReads: new Set(), opaque: false };
  extractInto(command, cwd, out, 0, dialect);
  return { reads: [...out.reads], writes: [...out.writes], recursiveReads: [...out.recursiveReads], opaque: out.opaque };
}
