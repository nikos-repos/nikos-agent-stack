# Review

Diff-triggered checks. `bun run verify` prints the rows a change triggers; do each one before committing (`docs/testing.md`, "Review").

## Rules

- A row is added only for a miss seen in two or more changes and readable from a diff. It names the fixes that motivated it.
- A row is one line of the table below: trigger globs relative to the repo root and separated by spaces, the check to do, and the commits that motivated it. No `|` inside a cell.
- Rows are read from HEAD, so a change cannot drop the row that reviews it. Editing this file needs Niko; never approve your own.
- `bun run verify --rows` lists rows whose triggers no commit has touched in 90 days. Delete those rows.

|Trigger|Check|Motivated by|
|---|---|---|
