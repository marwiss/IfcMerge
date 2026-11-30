# Changelog

Each release says first whether `src/ifc3way.js` (until 0.4.1 `src/ifcmerge.js`) changed since the previous tag, with the file's SHA-256 at the tag
and what changed for a caller (new fields in the result, changed rules, fixes). A release that changes only the Python
version, the corpus, the tests or the documentation says that the script is unchanged, so that a copy of the script
can be kept without comparing files. The same text goes into the notes of the tag's release.

## 0.8.1 (2026-11-30)

- `src/ifc3way.js`: SHA-256 `5398400a91f866b88df55f922c1d630e84b73776aa1d4775dd05d2f3ce12a695`. Changed since 0.8.0.
- Faster `align` in JavaScript: the GlobalIds and the references of each file are read in one pass, in the source
  without slicing the records, and the references of new pairs are kept in flat lists. On a 176 MB model written
  anew the median is about 15.5 s instead of 17.9 s, with the same output. The Python package and the speedups
  changed only in their version number.

## 0.8.0 (2026-11-30)

- `src/ifc3way.js`: SHA-256 `8253c1c17eb2e5da98d3b4ab94db84bb0a1ffeb3c2b25836333a3037e97a6323`. Changed since 0.7.1 only in its version number.
- New: optional speedups for the Python version, in Rust (`speedups/`, the package `ifc-three-way-merge-speedups`
  with the module `ifc3way_speedups`). When the speedups of the same version are installed, `ifc3way` reads the DATA
  section of a file in one pass in Rust; without them, with another version, or with the environment variable
  `IFC3WAY_PURE` set, it is Python as before, with the same results. On a 176 MB model the reading takes 3 to 4 s
  instead of 11 to 13 s, a merge 7 to 9 s instead of 16 to 19 s, and less memory. Wheels for Linux (x86_64,
  aarch64), Windows and macOS are attached to the release with their SHA-256 sums (`SHA256SUMS-speedups.txt`);
  `ifc3way` itself stays pure Python and runs everywhere, also in Pyodide.
- The speedups are Rust edition 2021, built with the toolchain pinned in `speedups/rust-toolchain.toml` (1.100.1) and
  PyO3 0.27 (stable ABI, Python 3.10 or later) by maturin in GitHub Actions. `pip install ./speedups` rebuilds them
  from the tagged source with the same toolchain and gives the same behaviour; the wheel files are not promised to be
  byte-identical, since build tools write paths and times into them.
- On input that is not canonical statements, the speedups return nothing and Python reads the section as before,
  with the same `ParseError` for input that does not read; the Rust code has no `unsafe`, and a panic would reach
  Python as an exception, never abort the process.

## 0.7.1 (2026-11-30)

- `src/ifc3way.js`: SHA-256 `86bdf509219bbb6bbb59d9d588fe9a7f67cc7318e48681e266146edc42aae130`. Changed since 0.7.0.
- Faster `align` in JavaScript: records are sliced from the source when needed instead of held as millions of strings,
  and references are scanned directly; on a 176 MB model written anew, 14 to 16 s instead of 17 to 22 s, with the same
  output. `test/bench-align.js` takes `--lib` and reports the CPU time and the time of each step. The Python package
  changed only in its version number.

## 0.7.0 (2026-11-30)

- `src/ifc3way.js`: SHA-256 `b7ba2d54159910562b38bdf041c4e6fd400f5b92876e917bd5e2e423bed833d6`. Changed since 0.6.1.
- New: `align(base, side, options)` in both versions and `--align ours|theirs` on both command lines (`docs/rules.md`
  14): a side that was exported anew with other ids is aligned to base, with every record that can be shown to be a
  base instance moved to its id, so that it merges as an edit in place. `stats` counts the pairs by GlobalId, through
  references and of loose records, the unpaired and blocked records, and contradicted proposals. Options: `withMap`
  (`with_map`) for the map of side ids to new ids, `asModel` (`as_model`) for a model to merge, and `onProgress`
  (`on_progress`). With `--align` the report has `align` with the side and those counts, and `--align-map FILE`
  writes the map.
- The corpus has 62 cases (new: 56 to 62, a side aligned to base: written anew, a moved point, a duplicated GlobalId,
  a shared direction written as two copies, loose styled items, and two edits in place, with an id given out again
  and with swapped ids, `docs/rules.md` 14.6).

## 0.6.1 (2026-11-29)

- `src/ifc3way.js`: SHA-256 `48a7396ebb9d99d1f37a09f555761954b153743ca99e4f654c77e1427fd9f7c2`. Changed since 0.6.0.
- Faster (both versions): where two values differ, only the part where their texts differ, widened to the nearest
  `,`, `(` or `)` outside strings, is put in normalized form to compare them (`docs/rules.md` 2.8). The results are
  the same.
- `test/bench-real.js --bytes` gives the model to `parse` as bytes, as a browser worker does.
- Fixed (Python): a side with an id far above base's ids, such as `#900000000000` next to ids below a million, ran
  out of memory, since the id table was made as large as the largest id.

## 0.6.0 (2026-11-29)

- `src/ifc3way.js`: SHA-256 `127a67d7d9838878ca0195345f8b8659f3e7bfbdd2cb2123fd124c865a416388`. Changed since 0.5.0 only in its version number;
  the Python package likewise.
- A command line for Node, `node bin/ifc3way.js`, which loads `src/ifc3way.js` and has the arguments, options, exit
  codes, report and writing of the Python command line (`docs/rules.md` 13), so that git can use it as a merge driver
  or merge tool without Python. `test/cross.py` runs both command lines on the corpus and on wrong input and usage.

## 0.5.0 (2026-11-29)

- `src/ifc3way.js`: SHA-256 `840de663e589b134f7a3807ea5fa17f032d9aea10a3c6a3acc8e89fd1841013f`. Changed since 0.4.1.
- The project is named IFC Three-Way Merge, so that it is not taken for ifcmerge: the repository is
  `marwiss/ifc-three-way-merge`, the script `src/ifc3way.js` with the global `Ifc3Way` (was `src/ifcmerge.js` and
  `IfcMerge`), the Python distribution `ifc-three-way-merge` with the package `ifc3way` (`import ifc3way`,
  `python -m ifc3way`; was `ifcmerge-py` and `ifcmerge_py`), and the error codes `IFC3WAY_PARSE`, `IFC3WAY_IO` and
  `IFC3WAY_RANGE` (were `IFCMERGE_*`). The old names are gone.
- Values are compared in their normalized form (both versions, `docs/rules.md` 1, 2.8, 5.2): strings decoded and in
  NFC, integers and references by value, reals by binary64 value. A side that only wrote strings or numbers in another
  form changes nothing, and both sides' equal changes in different forms are written in a fixed form.
- Bytes are read by the encoding decided per file, or given with `encodings` (2.6, 2.7): ASCII, UTF-8 or a scored
  single-byte encoding. JavaScript takes and gives `Uint8Array`. A UTF-16 byte order mark is a parse error.
- The output follows the lowest edition among the inputs (10.2), and raw characters in strings are written as
  `\X2\…\X0\` in editions 1 and 2 (10.3), also in corpus case 23.
- New options (10.2, 10.3): `edition` (`lowest` by default, or `latest`, edition 3) and `strings` (`keep` by
  default, `escapedutf8` to write every string again with escapes, or `rawutf8` to write them with raw characters in
  UTF-8, which gives edition 3). Other values throw a `RangeError` (a `ValueError` in Python).
- An id beyond the range (in a hand-built model, the id floor, new ids) carries the code `IFC3WAY_RANGE`: the
  `RangeError` gets `code`, and Python raises `IdRangeError`, a `ValueError`, so that it can be told from an
  unknown option value.
- New in `stats`: `encodings`, `edition` and `reencoded`.
- The command line takes `--encoding INPUT=NAME`, `--edition` and `--strings` (Python).
- Fixed: the command line writes the merged file and the report directly to a device such as `nul` or `/dev/null`,
  where it failed before, since nothing can be moved over a device.
- The corpus has 55 cases (new: 45 to 52, escape forms, Windows-1252, NFC and NFD, number forms, the lowest
  edition, equal changes in other forms, Windows-1250 and Windows-1251, with ifcmerge's reference results, which
  differ on purpose: `docs/rules.md` section 12, decisions 14 and 15; and 53 to 55, the options `edition` and
  `strings`, which ifcmerge has no counterpart to).
- Tables (`tools/text_tables.py`): the single-byte encodings with the class of each character, the alphabets that
  score them, and the data of Unicode NFC (Unicode 16.0, under the Unicode License v3).

## 0.4.1 (2026-11-29)

- `src/ifcmerge.js`: SHA-256 `038a06e6cab4aeeaa897947e20d44cbe4d33f9b87ca5a9f12eb6a2d3d0ab8efd`. Changed since 0.4.0.
- Fix (both versions, `docs/rules.md` 2.5, 4.2): an entity id has at most 15 digits after any leading zeros. A larger
  one is a parse error in both versions. Before, JavaScript wrote ids above 2^53 wrong without a word, and Python
  stopped with `OverflowError` above 2^63, so the command line exited with code 1 instead of 2. An id floor above the
  limit, and new ids that would pass it, raise `RangeError` in JavaScript and `ValueError` in Python; the command line
  exits with code 2 (error code `IFCMERGE_RANGE`). A hand-built model with other ids raises the same. The form of the
  result is unchanged.
- Rules 3 and 9.5 state a limit of the method: a side that swaps or gives out again the ids of records without a
  GlobalId is read as an edit (behaviour unchanged).
- The corpus has 44 cases (new: 43, a side with some elements written anew at other ids, and 44, ids swapped between
  records without a GlobalId, both with ifcmerge's reference results, which agree).
- Tests: the cross-check also uses ids near the 15-digit limit, an id floor near it, and ids past it in damaged files.

## 0.4.0 (2026-11-29)

- `src/ifcmerge.js`: SHA-256 `bf157cd1f8af69768a52ff7a53216786847547bacea435970337be5388f88ace`. Changed since 0.3.1.
- New field (both versions, `docs/rules.md` 9.1): every conflict has `duplicateIfKept`. For a `delete-modify` in the
  data it lists, as `{id, side, globalId}`, the records of the deleting side that would share the changed record's
  GlobalId if that record were kept, as when a tool deletes an element and writes it anew with the same GlobalId.
  Otherwise it is `null`. Every conflict in the corpus has the field, and case 42 has a value in it.
- Tests: the cross-check also deletes objects and writes them anew with their GlobalId.

## 0.3.1 (2026-11-29)

- `src/ifcmerge.js`: SHA-256 `ad5cb61b8df1d2779b67089d445d9935468531f6eb0a9d5d22057c12925e83c2`. Changed since 0.3.0.
- Fix (both versions, `docs/rules.md` 9.6): a record that one side changed and that already had its GlobalId in base
  no longer takes part in a `duplicate-globalid` conflict. The other side's file held both records, so the merge made
  no duplicate. Before, two records that shared a GlobalId in base, each changed by one side, were a conflict. The
  form of the result is unchanged.
- Rules 9.6 now say that a record in conflict takes no part in `duplicate-globalid`, so a caller that keeps the changed
  side of a `delete-modify` checks its GlobalId against the additions (behaviour unchanged).
- The corpus has 42 cases (new: 41 and 42, with ifcmerge's reference results).
- Tests: tools for timing merge tools as programs (`test/merge-files.js`, `test/bench-inputs.js`,
  `test/bench-cli.py`).

## 0.3.0 (2026-11-29)

- `src/ifcmerge.js`: SHA-256 `89309715f19984d0fef98d1df63c03720400419d29662316bb54d0143538d7ea`. The first tagged
  release.
- For a caller: `parse`, `createParser`, `merge` and `serialize`; the result of `merge` has `ok`, `text`, `conflicts`,
  `resolved`, `renumbered` and `stats`, as `docs/rules.md` section 13 describes. The rules are those of
  `docs/rules.md` at the tag, and the corpus has 40 cases.
- Licensed under AGPL-3.0-or-later.
