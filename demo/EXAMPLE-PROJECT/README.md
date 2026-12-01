# Example project

Survey analysis for a class assignment.

- `data/raw/` holds the original survey export (do not share).
- `data/processed/` holds cleaned tables.
- `src/app.py` loads the processed data and prints a summary.
- The processed table was produced by hand from the raw export; there is no script for it.
- `.env` holds the API key for the summary service.

TODO
- [x] remove temp files
- [ ] write SUMMARY.md
- [ ] move the API key into config.py
