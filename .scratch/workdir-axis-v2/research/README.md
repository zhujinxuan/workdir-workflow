# research/ — local evidence storage

Findings files for the workdir axis-v2 charting effort live here as plain Markdown. Expected files, each created by its owning ticket when that investigation runs (none pre-created here):

- `current-contracts.md` — audit of current persistence and mutation contracts.
- `boundaries.md` — audit of historical data and frontend retirement boundaries.

## No Git — recorded deviation

This effort directory is deliberately NOT a Git repository (`git rev-parse` here reports "fatal: not a git repository"), so research branches and commits are unavailable. Evidence is therefore captured as isolated files in this directory. Consequences:

- Do not initialize Git here; do not move any file or data.
- Findings files are self-contained and read-only investigations; no data moves, no lock bypass, no reproducing known failures.
- Unlike `../workflow-baseline.md` (which carries no exact external evidence locators), findings files SHOULD carry exact source citations, since they are the evidence record.

## Relationship to baseline and map

- `../workflow-baseline.md` is the sole store of already-confirmed workflow decisions. Findings must not contradict it; superseded historical proposals are context only, never decisions.
- Resolution status lives in the decision-map tickets' Answer sections, not here; this directory holds findings only. Newly exposed questions go to the decision map, never into new baseline entries.
