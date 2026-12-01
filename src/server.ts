import * as http from 'node:http';
import { decide, HookEvent } from './core/decide';
import { RefusalLog } from './core/refusals';
import { RuleStore } from './core/rules';
import { rootToken } from './core/settingsWriter';
import { toRel } from './core/paths';

const ROUTE_RE = /^\/(pretooluse|permissiondenied)(?:\/([0-9a-f]{16}))?$/;

function denyBody(reason: string): unknown {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

export interface HookServerOptions {
  root: string;
  store: RuleStore;
  log: RefusalLog;
  preferredPort: number;
  onLog?: (line: string) => void;
}

const PORT_TRIES = 11; // preferred .. preferred+10
const MAX_BODY = 32 * 1024 * 1024;

export class HookServer {
  private server: http.Server | null = null;
  private boundPort: number | null = null;

  constructor(private readonly opts: HookServerOptions) {}

  port(): number | null {
    return this.boundPort;
  }

  async start(): Promise<number> {
    for (let i = 0; i < PORT_TRIES; i++) {
      const candidate = this.opts.preferredPort + i;
      try {
        await this.listen(candidate);
        this.boundPort = candidate;
        this.opts.onLog?.(`hook server listening on http://127.0.0.1:${candidate}/`);
        return candidate;
      } catch (err: any) {
        if (err?.code !== 'EADDRINUSE') throw err;
      }
    }
    throw new Error(`Protect: no free port in ${this.opts.preferredPort}..${this.opts.preferredPort + PORT_TRIES - 1}`);
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    this.boundPort = null;
    if (!s) return;
    await new Promise<void>((res) => s.close(() => res()));
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => this.handle(req, res));
      s.once('error', (e) => { s.close(); reject(e); });
      s.listen(port, '127.0.0.1', () => {
        s.removeAllListeners('error');
        this.server = s;
        resolve();
      });
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const send = (obj: unknown) => {
      if (res.headersSent || res.writableEnded) return;
      const body = JSON.stringify(obj);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === 'GET' && req.url === '/health') {
      send({ ok: true, port: this.boundPort, rules: this.opts.store.protectedCount() });
      return;
    }
    if (req.method !== 'POST') { send({}); return; }
    // Only Claude Code's hook runner should talk to us: no browser origins, JSON only.
    if (req.headers.origin !== undefined) { res.writeHead(403); res.end(); return; }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) { res.writeHead(415); res.end(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    const route = ROUTE_RE.exec(req.url ?? '');
    const kind = route?.[1] ?? null;
    const staleToken = route?.[2] !== undefined && route[2] !== rootToken(this.opts.root);
    req.on('end', () => {
      if (size > MAX_BODY) {
        // too big to inspect: refuse rather than wave through
        if (kind === 'pretooluse') send(denyBody('Protect: request too large to inspect; split the write into smaller pieces.'));
        else send({});
        return;
      }
      if (staleToken) {
        // This hook entry was written for another project folder whose window is gone, and this
        // instance happens to hold the same port. Refuse rather than answer for files we do not know.
        if (kind === 'pretooluse') {
          this.opts.onLog?.('refused a call from a stale hook registration (token for a different folder)');
          send(denyBody('Protect: this hook entry belongs to a different project folder (stale registration). Open this project in VS Code to restore its protection, or ask the user to remove the Protect hook from .claude/settings.local.json.'));
        } else send({});
        return;
      }
      let event: HookEvent | null = null;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed && typeof parsed === 'object' && typeof parsed.tool_name === 'string') event = parsed as HookEvent;
      } catch {
        event = null;
      }
      if (!event) { send({}); return; }
      if (kind === 'pretooluse' && route?.[2] === undefined) {
        // Hook entries written by this version always carry the project token. A token-less call
        // from outside this folder comes from a foreign or pre-token (0.1.0) registration: refuse.
        const inside = typeof event.cwd === 'string' && toRel(this.opts.root, event.cwd) !== null;
        if (!inside) {
          this.opts.onLog?.('refused a token-less call from outside this folder');
          send(denyBody('Protect: this hook is not registered for this folder (foreign or stale registration). Open the project in VS Code to restore its protection.'));
          return;
        }
      }
      try {
        if (kind === 'pretooluse') send(this.preToolUse(event));
        else if (kind === 'permissiondenied') send(this.permissionDenied(event));
        else send({});
      } catch (e: any) {
        this.opts.onLog?.(`hook handler error: ${e?.message ?? e}`);
        // fail closed: an error while checking must not wave the call through
        send(kind === 'pretooluse' ? denyBody('Protect: internal error while checking this call; refused to be safe. Tell the user.') : {});
      }
    });
    req.on('error', () => send({}));
  }

  private detailOf(event: HookEvent): string {
    const i = event.tool_input ?? {};
    for (const k of ['command', 'file_path', 'notebook_path', 'path', 'pattern']) {
      if (typeof i[k] === 'string') return i[k] as string;
    }
    return '';
  }

  private preToolUse(event: HookEvent): unknown {
    const d = decide(event, this.opts.store, this.opts.root);
    if (!d.deny) return {};
    const description = typeof event.tool_input?.description === 'string' ? (event.tool_input.description as string) : undefined;
    // one record per tool call, listing every protected path it touched
    const first = d.hits[0];
    const rels = [...new Set(d.hits.map((h) => h.rel))];
    this.opts.log.add({
      tool: event.tool_name, rel: first.rel, rulePath: first.rulePath, level: first.level, rels,
      detail: this.detailOf(event), description, sessionId: event.session_id, agentId: event.agent_id, source: 'hook',
    });
    this.opts.onLog?.(`deny ${event.tool_name} ${this.detailOf(event)} (${d.hits[0].rel})`);
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.reason },
    };
  }

  private permissionDenied(event: HookEvent): unknown {
    const d = decide(event, this.opts.store, this.opts.root);
    if (d.hits.length === 0) return {};
    const h = d.hits[0];
    this.opts.log.add({
      tool: event.tool_name, rel: h.rel, rulePath: h.rulePath, level: h.level,
      detail: this.detailOf(event), description: event.reason, sessionId: event.session_id, agentId: event.agent_id, source: 'classifier',
    });
    return {};
  }
}
