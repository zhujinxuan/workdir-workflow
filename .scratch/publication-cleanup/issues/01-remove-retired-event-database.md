# 01 — Remove the retired event database from the checkout

Type: task
Status: resolved

Remove the tracked `data/events.db` with `git rm`. The retired index service no longer reads or writes it, and a reusable checkout should not distribute its historical activity. Update current archival guidance without erasing the original retirement decision or its research trail.

Acceptance: the file is absent from the working tree and the next commit; documentation distinguishes the retired archive from current runtime data. Do not rewrite existing commits or remove `.scratch/` material.

## Answer

Removed the database with `git rm` and updated the archival guidance. The existing history and retirement record remain intact.
