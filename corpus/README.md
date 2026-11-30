# Corpus

One folder per case, from simple to hard. Every folder holds:

| file | content |
| --- | --- |
| `base.ifc` | the common ancestor |
| `ours.ifc` | one descendant (git: the checked-out branch; ifcmerge: "local") |
| `theirs.ifc` | the other descendant (git: the branch merged in; ifcmerge: "remote") |
| `case.json` | `name`, `description`, `expected` (`merged` or `conflict`), `conflicts` (the expected list, see `docs/rules.md` 9.1), `resolved` (the expected resolved conflicts, see 9.4; left out when there are none), `renumbered` (the expected pairs of old and new id, see 4.2 and 13), `ifcmerge` (`agrees`: true, false or null without a reference, with the `reason` for false and null), and optionally `options` for `Ifc3Way.merge`, `stats` and `forms` (13), and `align` (`ours` or `theirs`: that side is aligned to base before the merge, `docs/rules.md` 14) with `alignStats`, what `align` reports |
| `expected.ifc` | our expected result, only where the case merges, in the canonical output form of `docs/rules.md` 10 |
| `partial.ifc` | our expected output with `partial: true` (`docs/rules.md` 9.3), only where the case fails on conflicts that are not on the whole file |
| `reference.ifc` or `reference.txt` | ifcmerge's result, see below |

The files are small IFC4 models made for this corpus (a project with units, a site, a building, a storey, walls, a
space, property sets); nothing comes from a real project or from another tool's tests. They are written by
`test/make-corpus.js`, which states every expected result by hand and does not call `src/`; run
`node test/make-corpus.js` after changing it. Line breaks matter (case 13 uses CR LF on one side), so
`.gitattributes` keeps them unconverted.

## Reference results from ifcmerge

Dataregium runs ifcmerge, the tool of the whitepaper whose method these rules follow, as a black box on each case and
adds its results next to ours. Only the outputs go into this repository, never ifcmerge's code, tests or test files.

1. Note the ifcmerge version (release or commit) and write it, with the command line used, to
   `corpus/reference-version.txt`.
2. For each case folder, from inside that folder, run ifcmerge with base, local = ours, remote = theirs, in its
   default priority (remote ids kept, local additions renumbered, which matches our default `renumber: "ours"`):

   ```
   ifcmerge base.ifc ours.ifc theirs.ifc reference.ifc
   ```

3. If ifcmerge succeeds (exit code 0), keep `reference.ifc` as it is written.
4. If it fails, delete any `reference.ifc` it left and save in `reference.txt`: the exit code on the first line, then
   everything it wrote to standard output and standard error (the JSON conflict report).
5. Run `node test/run.js`. For each case with a reference it shows whether ifcmerge agrees:
   - both merge to the same file (after reading both in canonical form; it also says when the bytes are equal), or
   - both fail on the same conflicts (its attribute index counts from 1, ours from 0; its "required entity deleted"
     is our `ref`).

   It fails the run only where the result does not match `ifcmerge.agrees` in `case.json`, so a new reference that
   changes behaviour is noticed. At the end it lists the cases that agree, those that differ on purpose and those
   without a reference.

The reference files are kept exactly as ifcmerge wrote them and are never edited; `.gitattributes` keeps their line
breaks. The decisions taken from them, and the reasons for the deliberate differences, are in `docs/rules.md`
section 12. Case 21 was added after the first reference run and got its reference in a second run, the same way.
Cases 23 to 26 and 28 to 52 got theirs in later runs. Cases 22, 27 and 53 to 62 have none: they
need an option or a priority that the reference runs do not use. ifcmerge has no partial output, so `partial.ifc` is
compared with nothing.
