# Retitle and Viewer disagree about H1 headings in fenced Markdown.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Retitle and Viewer share one fence-aware H1 parser. The CLI/HTTP regression in `tests/09-viewer-http.test.ts` and title tests in `tests/11-viewer-titles.test.ts` passed, covering fenced headings, the displayed title, and preservation of authored surrounding bytes.
