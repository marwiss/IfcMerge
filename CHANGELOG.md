# Changelog

Each release says first whether `src/ifcmerge.js` changed since the previous tag, with the file's SHA-256 at the tag
and what changed for a caller (new fields in the result, changed rules, fixes). A release that changes only the Python
version, the corpus, the tests or the documentation says that the script is unchanged, so that a copy of the script
can be kept without comparing files. The same text goes into the notes of the tag's release.

## Unreleased

- `src/ifcmerge.js`: unchanged since 0.3.0.
- Tests: tools for timing merge tools as programs (`test/merge-files.js`, `test/bench-inputs.js`,
  `test/bench-cli.py`).

## 0.3.0 (2026-11-29)

- `src/ifcmerge.js`: SHA-256 `89309715f19984d0fef98d1df63c03720400419d29662316bb54d0143538d7ea`. The first tagged
  release.
- For a caller: `parse`, `createParser`, `merge` and `serialize`; the result of `merge` has `ok`, `text`, `conflicts`,
  `resolved`, `renumbered` and `stats`, as `docs/rules.md` section 13 describes. The rules are those of
  `docs/rules.md` at the tag, and the corpus has 40 cases.
- Licensed under AGPL-3.0-or-later.
