# IfcMerge merge rules

Version 0.1 (trial). These rules define a three-way merge of IFC files in the STEP physical file format
(ISO 10303-21, "SPF"). They are written so that the merge can be implemented from this document alone; the JavaScript
in `src/ifcmerge.js` implements them, and the corpus in `corpus/` gives one worked case per rule.

Source of the method: the whitepaper of ifcmerge by Bruno Postle (`docs/whitepaper.rst` in
github.com/brunopostle/ifcmerge) and its README. The idea taken from there is that entity instances are matched by
their numeric ids, compared attribute by attribute, that added entities on one side are renumbered so that they do not
collide, and that lists of relationship members can be merged as sets. Everything below is our own formulation and our
own choice of details; no code was read or taken.

## 1. Terms

- **base**: the common ancestor; **ours** and **theirs**: the two descendants to merge. In git terms ours is the
  checked-out branch and theirs the branch being merged in.
- **side**: ours or theirs. **The other side** of ours is theirs and the reverse.
- **record**: the text of an entity instance after `#id=` and before the final `;`, in canonical form (2.4), for
  example `IFCWALL('2XQ$n5SLP5MBLyL442paFx',#5,'Wall',$,$,#32,#38,$,.STANDARD.)`.
- **attribute**: one top-level item of a record's parameter list, as canonical text, numbered from 0.
- **value equality**: two records or attributes are equal when their canonical texts are equal character by
  character. Nothing is decoded or normalised beyond 2.4: `1.`, `1.0` and `1.E0` are three different values, and so
  are `'\X2\00E4\X0\'` and a string with the same character written another way.

## 2. Parsing

### 2.1 Structure

A file is a sequence of statements, each ending with `;` outside strings and comments:

1. `ISO-10303-21;`
2. `HEADER;`, then header records (`NAME(...);`), then `ENDSEC;`
3. `DATA;` or `DATA(...);`, then entity instances (`#<digits>=<record>;`), then `ENDSEC;`
4. `END-ISO-10303-21;`

Exactly one DATA section is supported; a second one is an error, and so are the edition 3 sections ANCHOR,
REFERENCE and SIGNATURE. A byte order mark at the start is skipped. Everything after `END-ISO-10303-21;` is ignored.
The parameters of `DATA(...)` are kept from base and written back unchanged.

### 2.2 Statements

A statement runs from its first character that is not whitespace or inside a comment, to the next `;` that is
outside a string and outside a comment. A statement may span any number of lines. Between statements only whitespace
and comments are allowed.

- **Whitespace** is every character with code 32 or lower (space, tab, CR, LF and other control characters).
- **Comments** run from `/*` to the next `*/`, are not nested and may appear between and inside statements, outside
  strings. They are not data and are dropped.

### 2.3 Strings and other tokens

- A string starts with `'` and ends at the next `'` that is not followed by another `'`. Two apostrophes in a row
  (`''`) are an escaped apostrophe inside the string.
- Backslash sequences (`\\`, `\S\`, `\P..\`, `\X\hh`, `\X2\...\X0\`, `\X4\...\X0\`) are part of the string text and
  are never decoded; they need no handling to find the end of a string, because a backslash does not escape an
  apostrophe in this format.
- A string may contain `;`, `,`, `(`, `)`, `#`, `/*`, `$` and `*`; inside a string none of them has a meaning.
- `$` (unset), `*` (derived), enumerations (`.T.`, `.ELEMENT.`), numbers, binaries (`"0A1"`), references (`#12`) and
  typed values (`IFCLABEL('x')`) are tokens like any other: they are compared as text.

### 2.4 Canonical form

The canonical form of a statement is its text with all whitespace and comments outside strings removed, and every
string kept exactly as written (including whitespace inside it). All comparison and all output use the canonical form.
As a consequence, formatting differences (line breaks, indentation, spaces after commas, comments) are never changes.

### 2.5 Entity instances

- `#<digits>=<record>`: the id is the decimal number after `#`. Ids are unique within a file; a duplicate id is an
  error. Writers do not use leading zeros; references inside records are compared as written.
- A **simple record** is `TYPE(attr0,attr1,...)`. Its attributes are found by splitting the text between the first
  `(` and the final `)` at commas that are at nesting depth 0 and outside strings. `TYPE()` has no attributes.
- A **complex record** starts with `(` (for example `(IFCA(...)IFCB(...))`). It is compared as a whole value and
  never merged attribute by attribute.
- A record that holds no `(` or whose last character is not `)` is an error.
- **Lists** (`(...)`) and nested lists are attributes like any other: one value, compared as text, except the sets
  of references in 5.4.

### 2.6 Errors

A file that breaks 2.1 to 2.5 is a parse error, reported with the line number and the input (base, ours or theirs).
A parse error is not a conflict: the merge does not run.

## 3. Matching

Entity instances are matched by id only: `#n` in base, `#n` in ours and `#n` in theirs are the same instance. Neither
the position in the file, nor the GlobalId, nor the content is used for matching. For every id, each side either has
the instance **unchanged** (same record as base), **changed** (different record), **deleted** (in base, not on the
side) or **added** (on the side, not in base).

This relies on what the whitepaper calls a native IFC application: it keeps the ids of the instances it read, writes
changes in place, and never gives a new instance the id of a deleted one. Files that were renumbered or re-exported
cannot be merged with these rules.

## 4. Added entities and renumbering

### 4.1 Collision

An added id is **shared** when both sides added it. A **collision** exists when at least one shared id has different
records on the two sides. A shared id with the same record on both sides is not a collision.

### 4.2 Renumbering

- Without a collision nothing is renumbered: every added instance keeps its id, and a shared id with identical records
  is written once.
- With a collision, every instance added by the **renumbered side** gets a new id, also those that do not collide (so
  that identical-looking additions are never mixed up). The renumbered side is ours by default; option
  `renumber: "theirs"` makes it theirs. The other side keeps all its ids, so in git ids on the branch being merged in
  stay stable when ours is renumbered.
- New ids: let `M` be the largest id in base and in the side that keeps its ids. The renumbered side's added ids,
  sorted in ascending numeric order, get `M+1`, `M+2`, ... in that order.

### 4.3 Rewriting references

Every reference `#n` where `n` is a renumbered id is replaced by `#` followed by the new id, in every record of the
renumbered side that is added or changed. References inside strings are not references and are left alone. The
replacement uses the old-to-new map in one pass, so a new id that equals some other old id is never rewritten again.
All further comparison (5) uses the rewritten records; conflict reports (9) show the records as written in the file.

Instances that are unchanged on the renumbered side cannot refer to its added instances, so they are not rewritten.

## 5. Changed entities

### 5.1 Decision per record

For an id present in base with records `b`, `o` (ours) and `t` (theirs), all three present, the renumbered side's
record taken after 4.3:

| condition | result |
| --- | --- |
| `o = b` | `t` (theirs' change, or no change) |
| `o ≠ b`, `t = b` | `o` |
| `o ≠ b`, `t = o` | `o` (identical change, not a conflict) |
| `o ≠ b`, `t ≠ b`, `t ≠ o` | attribute merge (5.2) |

### 5.2 Attribute merge

The attribute merge applies only when `b`, `o` and `t` are all simple records with the same type name and the same
number of attributes. Otherwise the result is a conflict of kind `entity` on the whole record (attribute `null`), for
example one side changes the type and the other the name.

For each attribute index `i`, with values `bi`, `oi` and `ti`:

1. `oi = bi` or `oi = ti`: the result is `ti`.
2. `ti = bi`: the result is `oi`.
3. otherwise, if the attribute is a set of references (5.4) and all three values qualify: the set merge.
4. otherwise: a conflict of kind `attribute` at index `i`.

The merged record is `TYPE(` + the results joined with `,` + `)`. If any attribute is in conflict, the record is in
conflict and is left out of the output (see 9.3 for partial output).

### 5.3 Lists are values

A list attribute, nested or not, is a single value. Two sides that change different items of the same list, or reorder
it, conflict, unless 5.4 applies. Examples: the coordinates of a point, the points of a polyline, the layers of a
material layer set, the items of a shape representation, the units of a unit assignment.

### 5.4 Sets of references

Some attributes hold unordered sets of entity references, and merging them as sets lets both sides add members to the
same relationship (two new walls in the same storey). An attribute index `i` of type `TYPE` (compared in upper case)
is a **set attribute** when:

- `TYPE` starts with `IFCREL`, except `IFCRELNESTS` (ordered) and `IFCRELAXATION` (not a relationship): every
  attribute index;
- `IFCPROPERTYSET` index 4, `IFCCOMPLEXPROPERTY` index 3, `IFCELEMENTQUANTITY` index 5,
  `IFCPRESENTATIONLAYERASSIGNMENT` index 2, `IFCPRESENTATIONLAYERWITHSTYLE` index 2,
  `IFCEXTERNALREFERENCERELATIONSHIP` index 3;
- index 5 (HasPropertySets) of a type object: `TYPE` ends with `TYPE`, or is `IFCTYPEOBJECT`, `IFCTYPEPRODUCT`,
  `IFCTYPEPROCESS`, `IFCTYPERESOURCE`, `IFCDOORSTYLE` or `IFCWINDOWSTYLE`.

A value **qualifies** when it is `$` (read as the empty set) or a list whose items are all references `#<digits>`
(the empty list `()` qualifies). Lists of anything else (numbers, strings, nested lists) never qualify, so for example
the integer lists of `IFCRELCONNECTSPATHELEMENTS` are values.

The set merge of `bi`, `oi` and `ti`, with duplicates ignored:

1. **Kept**: the items of `bi` that are in both `oi` and `ti`, in the order of `bi`.
2. **Added**: the items of `oi` or `ti` that are not in `bi`, once each, in ascending numeric order of their ids.
3. The result is kept followed by added, written as `(#a,#b,...)`. An item removed by either side is removed.
4. An empty result is written `$` if `oi` or `ti` is `$`, otherwise `()`.

Option `setMerge: false` turns the set merge off, so that these attributes are values like all others.

## 6. Deleted entities

For an id present in base with record `b`:

| ours | theirs | result |
| --- | --- | --- |
| deleted | deleted | deleted |
| deleted | `t = b` | deleted |
| deleted | `t ≠ b` | conflict of kind `delete-modify` |
| `o = b` | deleted | deleted |
| `o ≠ b` | deleted | conflict of kind `delete-modify` |

## 7. References to deleted entities

After 4 to 6, every reference is checked in every output record that a side added or changed (every record that is
not base's record unchanged on both sides), except in records that are themselves in conflict. A reference `#n` is a
conflict of kind `reference-to-deleted` when `n` was in base, is not in the output and is not in conflict itself.
Typical cause: one side deletes a wall, the other side adds a property set for it.

Records unchanged on both sides are not checked: if one of them refers to an instance that a side deleted, that
side's own file already held the broken reference.

- `id` is the referencing instance's id as written in the file it came from (the old id for a renumbered addition);
  `attribute` is the top-level attribute index holding the reference (`null` in a complex record); `ref` is `n`.
- `base`, `ours` and `theirs` are that attribute in each file that has the referencing instance, else `null`.
- One conflict per referencing id, attribute and referenced id.

References to ids that exist in none of the three files were already broken in the input and are left as they are
(checking them is validation, see 11).

## 8. Header

Header records are matched by name (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`, ...); a name that occurs more than
once is matched by name and occurrence (`NAME#2` for the second). They are merged with 5.1, 5.2 and 6, without set
attributes, with one exception: when both sides changed attribute 1 of `FILE_NAME` (the time stamp) to different values,
the result is the greater of the two, comparing the canonical texts character by character (for ISO 8601 time stamps
in the same form: the later one). Header records added on both sides with different records are a conflict of kind
`entity` with base `null`. The output keeps the base order, followed by added records in ascending order of their
keys. A schema change on one side is merged as an ordinary header change; this tool does not check the data against
it.

## 9. Conflicts

### 9.1 Report

Each conflict is an object with exactly these fields:

| field | value |
| --- | --- |
| `kind` | `attribute`, `entity`, `delete-modify` or `reference-to-deleted` |
| `section` | `header` or `data` |
| `id` | the entity id (a number) for data, the header key (a string) for the header |
| `entity` | the type name of the record in base (in the file of the referencing instance for `reference-to-deleted`), `null` for a complex record |
| `attribute` | the attribute index, or `null` for a whole record |
| `ref` | the referenced deleted id for `reference-to-deleted`, else `null` |
| `base`, `ours`, `theirs` | the canonical text of the attribute (or whole record) in each file, `null` where absent |

Values are shown as written in each file, before renumbering, so that they can be found there and so that swapping
ours and theirs swaps the report. When the renumbered side refers to its own additions, both sides can therefore show
the same text (`#78` and `#78`) for different instances; corpus case 18 is an example.

### 9.2 Order

Header conflicts come first, ordered by key; then data conflicts by `id`, then `attribute` (`null` first), then `kind`,
then `ref` (`null` first), then those with a non-null `ours` first.

### 9.3 Failure and partial output

A merge with at least one conflict fails: `ok` is false and no text is produced. With option `partial: true` the text
is produced anyway, with every conflict resolved to base: a conflicting attribute keeps its base value, a conflicting
record (`entity`, `delete-modify`) is the base record, and a deleted instance is restored from base when it is the
`ref` of a `reference-to-deleted` conflict, or is referenced from a record in conflict or from an instance restored
this way, until nothing more is restored. The conflict list is the same with and without `partial`. Partial output is
for inspection, not for committing.

## 10. Output

- `ISO-10303-21;`, `HEADER;`, the merged header records, `ENDSEC;`, `DATA` with base's parameters and `;`, one line
  `#<id>=<record>;` per entity in **ascending numeric id order**, `ENDSEC;`, `END-ISO-10303-21;`, each statement on
  its own line, and a final line break.
- Records are written in canonical form (2.4): one line each, no spaces outside strings, no comments.
- Line breaks are those of base: CR LF if the first line break in base is CR LF, else LF.
- **Determinism**: the output and the conflict list depend only on the three inputs and the options, never on time,
  hashing order or the platform. The same inputs give byte-identical output. With ours and theirs swapped and
  `renumber` swapped too, the output is identical and the conflicts are the same with `ours` and `theirs` exchanged.

## 11. Out of scope, and why

- **IFC semantics** (no IfcOpenShell or schema at run time): the merge works on the text of the instances. The only
  IFC knowledge is the list of set attributes in 5.4 and the header time stamp in 8. This keeps the tool small, fast,
  schema-version independent and easy to implement the same way in other languages.
- **GlobalId uniqueness**: two sides may create objects with the same GlobalId only by copying; detecting that needs
  IFC semantics and belongs to a validator.
- **Schema validation** (attribute types, counts, WHERE rules, inverse cardinalities): the inputs come from an
  application that wrote valid files; a merged file can still break a rule that spans entities (for example two
  containment relationships for one element). Checking that is the job of a validator after the merge.
- **Automatic conflict resolution**: the ifcmerge README describes resolving some conflicts by priority (object
  placements, owner history). These rules do not resolve anything automatically yet; such conflicts fail the merge.
- **Several DATA sections, edition 3 sections, renumbered or re-exported files** (see 2.1 and 3).

## 12. Open questions

These are choices the whitepaper and the README do not settle. Dataregium's reference results from ifcmerge on the
corpus (see `corpus/README.md`) will show where ifcmerge decides differently; then each is kept, changed or made an
option.

1. **Renumbering scheme** (4.2; cases 02, 09, 18, 19): all of the renumbered side's additions or only the colliding
   ones, and numbering from `M+1` in ascending order or by a fixed offset. A difference here changes ids only, but makes
   outputs differ byte for byte.
2. **Set attributes** (5.4; cases 01, 09, 17): which type and attribute pairs are sets, and the order of the merged set
   (kept items in base order, then added items by ascending id).
3. **Header** (8; case 11): whether header changes on both sides conflict at all, and whether the later time stamp is
   the right resolution.
4. **Automatic resolution** (11; cases 18, 19): the ifcmerge README resolves conflicting object placements and owner
   history by priority. Here both fail the merge. If ifcmerge's choice is kept, it needs an exact rule (which
   attributes, which side) and an option.
5. **Formatting** (2.4, 10; cases 10, 13): here whitespace, comments and line breaks are never changes and the output
   is canonical and sorted by id. A tool that compares lines would see case 13 as a change of every line.
6. **Type changes** (5.2; case 14): a changed type name makes the whole record conflict when the other side changed it.
7. **Unchanged references to deleted instances** (7): not reported, as broken input of the deleting side.
8. **Identical additions without collision** (4.2; case 20): written once.

## 13. Interface

- `IfcMerge.parse(text)` returns a model `{header, dataParams, eol, maxId, entities, store}`: `header` is the list of
  canonical header records, `entities` a read-only Map-like view (`get`, `has`, `size`, `keys`, `values`, `entries`,
  `forEach`) from id to canonical record, and `store` the internal index (see below).
- `IfcMerge.createParser()` returns `{push(chunk), end()}` for reading a file in pieces; `end()` returns the model.
- `IfcMerge.merge(base, ours, theirs, options)` takes texts or models (also hand-built `{header, entities: Map}`)
  and returns `{ok, text, conflicts, stats}`. Options: `renumber` (`"ours"` default, or `"theirs"`), `setMerge`
  (default true), `partial` (default false), `chunks` (default false: when true, the output comes as `chunks`, an
  array of strings to write in turn or to pass to a Blob, and `text` is null).
- `IfcMerge.serialize(model, {chunks})` writes a model as in 10, as one string or as chunks.

The JavaScript keeps memory low for large files, which the rules do not depend on: a model holds its source text and,
per entity, typed-array entries for the id, the record's offsets and flags; ids are looked up in a dense
`Int32Array` table (or by binary search when ids are sparse); records are sliced from the source only to compare them;
the merge keeps one decision byte per base entity; and the writer copies runs of unchanged base lines as whole slices
of the source when they are already in output form.
