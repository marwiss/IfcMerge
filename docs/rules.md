# IFC Three-Way Merge: the merge rules

Version 0.1 (trial). These rules define a three-way merge of IFC files in the STEP physical file format
(ISO 10303-21, "SPF"). They are written so that the merge can be implemented from this document alone; the JavaScript
in `src/ifc3way.js` implements them, and the corpus in `corpus/` gives one worked case per rule.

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
- **value equality**: two records, attributes or header values are equal when their normalized forms (2.8) are equal
  character by character. Texts that are equal are always equal values. Texts that differ can still be equal values:
  `1.`, `1.0` and `1.E0` are one value, `#7` and `#007` are one value, and `'V\X\E4gg'`, `'V\X2\00E4\X0\gg'` and a
  string with the same characters written in UTF-8 or with a combining diaeresis are one value. A side **changed** a
  record or attribute when its value is not equal to base's.
- **text order**: where texts are sorted or compared for the greater one (5.4, 8, 9.2), they are ordered by the
  Unicode code points of their normalized forms, character by character, a shorter text before a longer one that
  starts with it, and texts with equal normalized forms by their canonical texts in the same way. This is the order of
  their bytes in UTF-8. It is not the order of UTF-16 code units, in which a JavaScript string compares: the two differ
  for characters above U+FFFF (corpus case 23).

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
- Backslash sequences (`\\`, `\S\`, `\P..\`, `\X\hh`, `\X2\...\X0\`, `\X4\...\X0\`) are part of the string text;
  they need no handling to find the end of a string, because a backslash does not escape an apostrophe in this format.
  They are decoded only to compare (2.8), and written as they stand (10.3).
- A string may contain `;`, `,`, `(`, `)`, `#`, `/*`, `$` and `*`; inside a string none of them has a meaning.
- `$` (unset), `*` (derived), enumerations (`.T.`, `.ELEMENT.`), binaries (`"0A1"`) and type names of typed values
  (`IFCLABEL('x')`) are compared as text. Strings, numbers and references are compared by their values (2.8).

### 2.4 Canonical form

The canonical form of a statement is its text with all whitespace and comments outside strings removed, and every
string kept exactly as written (including whitespace inside it). Output uses the canonical form (10), and comparison
uses the normalized form (2.8) made from it. As a consequence, formatting differences (line breaks, indentation, spaces
after commas, comments) are never changes.

### 2.5 Entity instances

- `#<digits>=<record>`: the id is the decimal number after `#`. Ids are unique within a file; a duplicate id is an
  error. Writers do not use leading zeros. An instance name with leading zeros (`#007=`) names the same id as the one
  without them, and the output never has them (`#7=`). References inside records are compared as written, so `#007`
  and `#7` in an attribute are two different values, though both refer to instance 7 (4.3, 7).
- An id is at most 999999999999999: 15 digits after any leading zeros. Every implementation holds such an id exactly
  (a JavaScript number holds whole numbers exactly up to 2^53), so a larger id is an error. References are not
  checked against the limit: a reference with more digits names no instance.
- A **simple record** is `TYPE(attr0,attr1,...)`. Its attributes are found by splitting the text between the first
  `(` and the final `)` at commas that are at nesting depth 0 and outside strings. `TYPE()` has no attributes.
- A **complex record** starts with `(` (for example `(IFCA(...)IFCB(...))`). It is compared as a whole value and
  never merged attribute by attribute.
- A record that holds no `(` or whose last character is not `)` is an error.
- **Lists** (`(...)`) and nested lists are attributes like any other: one value, compared as text, except the sets
  of references in 5.4.

### 2.6 Character encoding

ISO 10303-21 fixes the encoding of a file and so names none: editions 1 and 2 allow only the characters 32 to 126 and
write all others with the backslash sequences of 2.3, and edition 3 (2016) reads the file as UTF-8. Older exporters
still write raw bytes from 0x80 in another encoding, mostly Windows-1252. The merge reads a file given as bytes, decides
its encoding per file in this order, and decodes its text with it (corpus cases 46, 51, 52):

1. **Given**: the option `encodings` names the encoding of that input (13).
2. **ASCII**: no byte from 0x80 outside comments.
3. **UTF-8**: every byte from 0x80 outside comments is part of a well-formed UTF-8 sequence (no overlong forms, no
   surrogates, nothing above U+10FFFF).
4. **Scored**: otherwise a single-byte encoding is chosen from the list of 2.7, by the score there. A string that is
   well-formed UTF-8 with at least one byte from 0x80 is still decoded as UTF-8, and the file is reported as mixed.

A byte that is not valid in the encoding chosen, given or scored, decodes to U+FFFD, and the output then holds U+FFFD
where the byte was (10.3). The result counts such bytes per input, so that a caller can refuse a merge that would lose
characters. A UTF-8 byte order mark at the start is skipped (2.1). The result names the encoding of each input, whether
it was certain (given, ASCII or UTF-8) or scored, and whether the file was mixed (13). A file given as text (a JavaScript or
Python string) is already decoded, and is reported as ASCII or UTF-8 as its text would be in UTF-8.

### 2.7 Scoring single-byte encodings

The candidates, in this order, which also breaks ties: `windows-1252`, `windows-1250`, `windows-1257`,
`windows-1254`, `windows-1251`, `koi8-r`, `windows-1253`, `iso-8859-2`, `iso-8859-5`, `iso-8859-7`. Their byte tables
are those of Python's codecs of the same names; a byte those codecs do not define is undefined. For each candidate the
bytes from 0x80 in the strings that are not decoded as UTF-8 (2.6, step 4) are decoded, and the score is the sum of:

- **-100** for each such byte that is undefined, or decodes to U+0080 to U+009F;
- **-2** for each that decodes to a symbol outside the common ones (no-break space and
  `° ± ² ³ µ · ¹ ¼ ½ ¾ × ÷ § © ® ™ € – — ‘ ’ ‚ “ ” „ • … « » ‹ › ¢ £ ¥ ¦ ¨ ¯ ´ ¸ ¬ ‰ ¡ ¿ ª º`), and 0 for a common one;
- for each **word** (a longest run of letters, ASCII or decoded, inside one string) with `n` letters decoded from bytes
  from 0x80: **-10·n** when its letters are of more than one script (ASCII letters count as Latin); otherwise **+10·n**
  when one language of the candidate has every one of those `n` letters, in lower case, in its alphabet (appendix A),
  and **+1·n** when none has;
- **-5** for each lower-case letter that is followed in the same word by an upper-case one.

The highest score wins. The letters, their scripts and their cases come from the tables, which `tools/text_tables.py`
writes into both versions, so both decide the same for the same bytes. The letters of Swedish, Danish, Finnish and
German in Windows-1252 decode to letters that no language of Windows-1250 has together (Swedish å becomes ĺ), and
Czech or Polish words in Windows-1252 mix letters of different languages, so the score tells them apart; Cyrillic
words decoded as a Latin candidate mix scripts or score as unknown letters.

### 2.8 Normalized form

The normalized form of a record, an attribute or a header value is its canonical text with each of these tokens
replaced, and everything else kept:

- **Strings**: the characters the string stands for, decoded and in Unicode Normalization Form C, written between
  apostrophes with `'` doubled. Raw characters are decoded by the file's encoding (2.6). `''` is `'`, `\\` is `\`,
  `\S\c` is the character `c` plus 128 in the part of ISO 8859 that the last `\PA\` to `\PI\` before it in the same
  string selected (A, ISO 8859-1, when none did), `\X\hh` is U+00hh, `\X2\` followed by groups of four hex digits up
  to `\X0\` gives UTF-16 code units (a surrogate pair is one character, a lone surrogate U+FFFD), and `\X4\` with
  groups of eight hex digits gives code points (above U+10FFFF: U+FFFD). Hex digits may be upper or lower case. A
  backslash that begins none of these stands for itself. NFC uses the tables of Unicode 16.0, which
  `tools/text_tables.py` writes into both versions with the notice of the Unicode License v3 for the data derived from
  the Unicode Character Database (corpus cases 45, 47).
- **Integers** (`[+-]digits` not followed by `.`): the number in decimal, without sign for zero and without leading
  zeros (`+007` is `7`).
- **Reals** (`[+-]digits.digits` with an optional `E[+-]digits`): with the mantissa's leading and trailing zeros
  dropped, a real of at most 20 significant digits that reads as a finite IEEE 754 binary64 value is the shortest text
  that reads back as the same value, in the form of 10.3: `1.`, `1.0`, `1.E0` and `0.1E1` are one value, and so are
  `0.1` and `0.10000000000000001`, and `-0.` is `0.`. Any other real is its exact decimal, its significant digits in
  the same form. ECMAScript lets engines round longer literals differently, and the exact decimal keeps both versions
  equal; it cannot equal a shorter real, which has at most 17 digits (corpus case 48).
- **References**: `#` and the id as an integer (`#007` is `#7`).

A real and an integer stay different values (`1.` and `1`), as STEP types them differently. Normalized forms are used
only to compare; the output is written as 10.3 says.

### 2.9 Errors

A file that breaks 2.1 to 2.5 is a parse error, reported with the line number and the input (base, ours or theirs).
A parse error is not a conflict: the merge does not run.

## 3. Matching

Entity instances are matched by id only: `#n` in base, `#n` in ours and `#n` in theirs are the same instance. Neither
the position in the file, nor the GlobalId, nor the content is used for matching; ids may be far apart and in any
order in the file (corpus case 40). For every id, each side either has
the instance **unchanged** (same record as base), **changed** (different record), **deleted** (in base, not on the
side) or **added** (on the side, not in base).

This relies on what the whitepaper calls a native IFC application: it keeps the ids of the instances it read, writes
changes in place, and never gives a new instance the id of a deleted one. Files that were renumbered or re-exported
cannot be merged with these rules as they are; 14 can align such a side to base first, and it can also check a side
that is an edit in place (14.6).

Where an application breaks this, the merge cannot always tell, and two things read as edits:

- **Ids swapped between records of the same class without a GlobalId**, for example two points: the swap reads as
  changed records, and a reference that the other side adds to one of the ids ends up on the other record, without a
  conflict (corpus case 44).
- **A deleted id given to a new record of the same class**, as some applications do with the largest ids once those
  records are deleted: the new record reads as a change of the old one.

9.5 counts only records with a GlobalId, which in large models are few, and a class change is seen only by 5.1. The
protection is outside the merge: a guard in the file (4.4), the id floor of a caller that keeps track of ids (4.2), or
a history that knows which application wrote each version.

## 4. Added entities and renumbering

### 4.1 Collision

An added id is **shared** when both sides added it. A **collision** exists when at least one shared id has different
records on the two sides. A shared id with the same record on both sides is not a collision. An addition is **own**
when the other side did not add that id.

### 4.2 Renumbering

The **renumbered side** is ours by default; option `renumber: "theirs"` makes it theirs. The other side keeps all its
ids, so in git ids on the branch being merged in stay stable when ours is renumbered. The side that keeps its ids is
also the side whose value wins where 5.5 resolves a conflict.

- **Collision**: every addition of the renumbered side gets a new id, also those that do not collide, so that
  identical-looking additions are never mixed up.
- **No collision, and both sides have own additions**: every own addition of the renumbered side gets a new id. A
  shared id (same record on both sides) keeps its id and is written once.
- **Otherwise** (only one side has own additions): nothing is renumbered; shared ids are written once.
- New ids: let `M` be the largest of: the largest id in base, the largest id in the side that keeps its ids, the id
  floor, and for every guard (4.4) in the three files its id and its value. The renumbered ids, sorted in ascending
  numeric order, get `M+1`, `M+2`, ... in that order.
- No new id may pass the largest id of 2.5, and no id floor either. Otherwise the merge does not run: JavaScript
  throws a `RangeError`, Python raises a `ValueError`, and the command line exits with code 2 (13).
- The **id floor** is the option `idFloor` (default 0): the largest id that any earlier version of the file has had,
  for a caller that keeps track of it. An application that edits in place never gives a new instance the id of a
  deleted one (3), and with the floor the merge does not either: without it, a new id can be one that a version before
  base had, when the instances with the largest ids have been deleted since. The floor only moves the new ids; it
  never causes a renumbering (corpus case 22).

A shared addition needs no new id when nothing collides: its record is the same on both sides, and every id it refers
to is either in base or is itself shared, because the other side's copy could not refer to an id that side does not
have.

### 4.3 Rewriting references

Every reference `#n` where `n` is a renumbered id is replaced by `#` followed by the new id, in every record of the
renumbered side that is added or changed. References inside strings are not references and are left alone. The
replacement uses the old-to-new map in one pass, so a new id that equals some other old id is never rewritten again.
All further comparison (5) uses the rewritten records; conflict reports (9) show the records as written in the file.

Instances that are unchanged on the renumbered side cannot refer to its added instances, so they are not rewritten.

### 4.4 Guards for STEP ids

A writer that numbers new instances from the largest id in the file gives out ids again that an earlier version had,
once the instances with the largest ids are deleted. Some applications therefore keep a **guard** in the file: a loose
`IFCDOCUMENTREFERENCE($,'H','StepIdGuard',$,$)` (in IFC2X3 without the last two attributes) at id `H+1`, where `H` is
the largest id the file has had, so that such a writer starts above it.

- A record is a guard when its class (5.1) is `IFCDOCUMENTREFERENCE`, attribute 2 is exactly `'StepIdGuard'`,
  attribute 1 is a string of 1 to 15 digits with any spaces around them (its **value**), and no other record in the
  same file refers to it. Attribute 0 is not looked at. A guard that some record refers to is an ordinary record.
- Guards are taken out of the merge: in every file they count as absent, so they are never added, changed, deleted,
  renumbered or in conflict, and they never collide with another addition. Their ids and values raise `M` (4.2).
- After the merge, of all guards in base, ours and theirs, the highest is chosen: the largest of its id and its
  value, then the larger id, then the larger value, then the greater record in text order. It is written, unchanged
  and at its id, when every other record of the result has a smaller id than the largest of its id and its value, and
  no record of the result has its id. Otherwise no guard is written: the result's own records then protect the ids.
  A guard is so never changed in place or moved, and of two guards only the higher is kept (corpus cases 29, 30).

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

**Another instance on the same id.** A record **begins with a GlobalId** when its first attribute is a string of 22
characters of IFC's base-64 alphabet (`0`-`9`, `A`-`Z`, `a`-`z`, `_`, `$`). When only one side changed the record (the
first two rows), its change is a conflict of kind `entity` on the whole record (attribute `null`) when:

- base's record begins with a GlobalId and the side's record does not begin with the same one (corpus cases 24, 33),
  whatever its class; or
- base's record begins with no GlobalId and the side gave it another class (case 25).

Such a change reads as another instance on the same id: the id may have been given to a new instance after the one
that had it was deleted, and taking it would join the other side's references to an instance they were not meant for.
A class change that keeps the GlobalId is the same object with another class and is taken (case 21).

The class of a record is its type name in upper case, or for a complex record the type names of its parts in upper
case, in order. Upper case, here and in 5.4, changes only the ASCII letters `a`-`z`.

### 5.2 Attribute merge

The attribute merge applies only when `b`, `o` and `t` are all simple records with the same type name and the same
number of attributes, and, when base's record begins with a GlobalId (5.1), not only one side changed attribute 0.
Otherwise the result is a conflict of kind `entity` on the whole record (attribute `null`), for example when one side
changes the type and the other the name, or one side the GlobalId and the other the name.

For each attribute index `i`, with values `bi`, `oi` and `ti`:

1. `oi = bi` or `oi = ti`: the result is `ti`.
2. `ti = bi`: the result is `oi`.
3. otherwise, if the attribute is a set of references (5.4) and all three values qualify: the set merge.
4. otherwise, if the attribute is owner history (5.5): the value of the side that keeps its ids.
5. otherwise: a conflict of kind `attribute` at index `i`.

The merged record is `TYPE(` + the results joined with `,` + `)`. If any attribute is in conflict, the record is in
conflict and is left out of the output (see 9.3 for partial output).

**The form of a result.** Equal values (1) can be written in different forms, and the result is written in this form:
where neither side changed a record or attribute, base's text; where one side changed it, that side's text; where both
changed it to equal values with the same text, that text, and with different texts the fixed form of 10.3 (corpus case
50). So a side that only wrote its strings or numbers in another form changes nothing in the output.

### 5.3 Lists are values

A list attribute, nested or not, is a single value. Two sides that change different items of the same list, or reorder
it, conflict, unless 5.4 applies. Examples: the coordinates of a point, the points of a polyline, the layers of a
material layer set, the items of a shape representation, the units of a unit assignment.

### 5.4 Sets of references

Some attributes hold unordered sets of entity references, and merging them as sets lets both sides add members to the
same relationship (two new walls in the same storey). Which attributes are **set attributes** depends on the schema
that base's `FILE_SCHEMA` names: its first string, in upper case.

**IFC2X3** (a name that starts with `IFC2X3`), **IFC4** (exactly `IFC4`) and **IFC4X3** (a name that starts with
`IFC4X3`): attribute index `i` of type `TYPE` (compared in upper case, see 5.1) is a set attribute when it is in that
schema's table. The tables are in the code, generated by `tools/schema_tables.py` from buildingSMART's EXPRESS schemas
(IFC2X3 TC1, IFC4 ADD2 TC1 and IFC 4.3 ADD2), which are not part of this repository. An attribute is in a table when
its type in the schema is a SET or a BAG (directly, through a defined type, or through a SELECT with such a member), and
it is a **membership set**:

- an attribute of a relationship: a subtype of `IfcRelationship`, or an entity whose name ends with `RELATIONSHIP`; or
- a set of properties, quantities, property templates, material constituents or property set definitions (subtypes of
  `IfcProperty`, `IfcPhysicalQuantity`, `IfcPropertyTemplate`, `IfcMaterialConstituent` or
  `IfcPropertySetDefinition`), or of layered items (`IfcLayeredItem`).

Indexes count the inherited attributes first. Sets of geometry, topology, styles, units and the like stay values
(5.3): two sides that each replace a member would otherwise get both (corpus case 38). An attribute follows its own
schema: `IfcRelNests.RelatedObjects` is a SET in IFC2X3 and a LIST in IFC4 (cases 35, 36).

**Any other schema**: attribute index `i` of type `TYPE` is a set attribute when:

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

1. **Kept**: the items of `bi` that are in both `oi` and `ti`.
2. **Added**: the items of `oi` or `ti` that are not in `bi`.
3. The result is kept and added together, each item once, **sorted as text** (in the text order of 1, so `#109`
   comes before `#39`), written as `(#a,#b,...)`. An item removed by either side is removed. The order of a set
   has no meaning; sorting as text is what ifcmerge writes, so the two tools give the same bytes.
4. An empty result is written `$` if `oi` or `ti` is `$`, otherwise `()`.

Option `setMerge: false` turns the set merge off, so that these attributes are values like all others.

### 5.5 Owner history

Native IFC applications point an edited object at a new or changed `IFCOWNERHISTORY`. If two sides edit the same object,
this attribute nearly always differs, though the edits themselves merge. Such a difference is resolved instead of
failing the merge:

- the attribute is **owner history** when the record's type is `IFCOWNERHISTORY` (any attribute), or when each of `bi`,
  `oi` and `ti` is `$` or a reference to an instance of type `IFCOWNERHISTORY` in its own file (base, ours as written,
  theirs as written);
- the result is the value of the side that keeps its ids (theirs by default, see 4.2); the other side's owner history
  instance stays in the output, now unreferenced;
- each resolution is listed in `resolved` (9.4); option `resolveOwnerHistory: false` makes these conflicts instead.

Object placements are never resolved this way: a moved object is design content, and choosing one side would lose the
other side's move without telling anyone (corpus case 18).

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
not base's record unchanged on both sides), and in every record that is in conflict, in each side's own version of it
(the changed version for `delete-modify`, both versions for `attribute` and `entity`). A reference `#n` is a conflict
of kind `reference-to-deleted` when `n` was in base, was deleted (by one side or both) and is not in conflict itself.
Typical causes: one side deletes a wall, the other side adds a property set for it; or one side deletes a wall with its
placement and shape, the other changes the wall, which still needs them (case 07).

Records unchanged on both sides are not checked: if one of them refers to an instance that a side deleted, that
side's own file already held the broken reference.

- `id` is the referencing instance's id as written in the file it came from (the old id for a renumbered addition);
  `attribute` is the top-level attribute index holding the reference (`null` in a complex record); `ref` is `n`.
- `base`, `ours` and `theirs` are that attribute in each file that has the referencing instance, else `null`.
- `deletedBy` is the side that no longer has instance `n`, or `both`.
- One conflict per referencing id, attribute and referenced id.

References to ids that exist in none of the three files were already broken in the input and are left as they are
(checking them is validation, see 11).

## 8. Header

Header records are matched by name (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`, ...); a name that occurs more than
once is matched by name and occurrence (`NAME#2` for the second). They are merged with 5.1, 5.2 and 6, without set
attributes, with two exceptions. Attribute 1 of `FILE_DESCRIPTION` (the implementation level) is not merged: 10.2
sets it. When both sides changed attribute 1 of `FILE_NAME` (the time stamp) to different values,
the result is the greater of the two canonical texts in text order (1); for ISO 8601 time stamps in the same form
that is the later one. Header records added on both sides with different records are a conflict of kind
`entity` with base `null`. The output keeps the base order, followed by added records in the text order of their
keys. (ifcmerge keeps base's header instead; see 12, decision 3.)

A side whose `FILE_SCHEMA` record differs from base's holds data of another schema, which cannot be merged instance
by instance: that is a conflict on the whole file (9.5, corpus case 32).

## 9. Conflicts

### 9.1 Report

Each conflict is an object with exactly these fields:

| field | value |
| --- | --- |
| `kind` | `attribute`, `entity`, `delete-modify`, `reference-to-deleted`, `duplicate-globalid` or `file` |
| `section` | `header` or `data` |
| `id` | the entity id (a number) for data, the header key (a string) for the header; `null` for `file` |
| `entity` | the type name of the record in base (in the file of the referencing instance for `reference-to-deleted`), `null` for a complex record, `duplicate-globalid` and `file` |
| `attribute` | the attribute index, or `null` for a whole record |
| `attributeName` | the name of attribute `attribute` of type `entity` (compared in upper case): in the data as the schema of 5.4 declares it (for example `ObjectType`), and in the header as ISO 10303-21 names it (for example `time_stamp`); `null` when `entity` or `attribute` is `null`, or when the schema, the type or the index is not known |
| `ref` | the referenced deleted id for `reference-to-deleted`, the smaller of the two ids for `duplicate-globalid`, else `null` |
| `base`, `ours`, `theirs` | the canonical text of the attribute (or whole record) in each file, with its raw characters decoded (2.6), `null` where absent |
| `deletedBy` | `ours`, `theirs` or `both`: who deleted, for `delete-modify` and `reference-to-deleted`; else `null` |
| `duplicateIfKept` | for `delete-modify` in the data: the records of the deleting side that would have the same GlobalId as the changed record if it were kept, those that 9.6 would count with it, as a list of `{id, side, globalId}` in ascending `id`, with `id` as written in that side's file and `side` that side (corpus case 42); `null` when there are none, and for every other kind |

What each side did follows from the kind:

| kind | ours and theirs |
| --- | --- |
| `attribute` | Both changed the attribute, to different values. |
| `entity` | Both changed the record, in ways that cannot be merged attribute by attribute: another type, another number of attributes, a complex record, or another GlobalId on one side. Or one side alone made it another instance on the same id (5.1); the other side's value is base's record. In the header with `base` `null`: both added a record under the same key, with different contents. |
| `delete-modify` | The side in `deletedBy` deleted the instance, and its value is `null`; the other side changed it. |
| `reference-to-deleted` | The side in `deletedBy` deleted instance `ref`, or both did. The sides whose value is not `null` have the instance that refers to it: added by them where `base` is `null`, otherwise kept or changed. |
| `duplicate-globalid` | Each side added or changed a record, and the two would have the same GlobalId in the result, which no input held on both (9.6). |
| `file` | The side whose value is not `null` is no edit in place of base: its value is `schema` or `rewritten` (9.5). |

The names come from the same EXPRESS schemas and the same generator as the set tables of 5.4, counted the same way,
inherited attributes first; a redeclared attribute keeps its inherited name. Of the header records, `FILE_DESCRIPTION`,
`FILE_NAME` and `FILE_SCHEMA` have names (corpus case 39).

Values are shown as written in each file, before renumbering, so that they can be found there and so that swapping
ours and theirs swaps the report. When the renumbered side refers to its own additions, both sides can therefore show
the same text (`#78` and `#78`) for different instances; corpus case 18 is an example.

### 9.2 Order

Header conflicts come first, ordered by key in text order; then data conflicts by `id`, then `attribute` (`null` first), then `kind`,
then `ref` (`null` first), then those with a non-null `ours` first.

### 9.3 Failure and partial output

A merge with at least one conflict fails: `ok` is false and no text is produced. With option `partial: true` the text
is produced anyway, with every conflict resolved to base: a conflicting attribute keeps its base value, a conflicting
record (`entity`, `delete-modify`) is the base record, and a deleted instance is restored from base when it is the
`ref` of a `reference-to-deleted` conflict, or is referenced from a record in conflict or from an instance restored
this way, until nothing more is restored. A `duplicate-globalid` conflict changes nothing: both records stay as merged
(corpus case 34). The conflict list is the same with and without `partial`. Partial output is for
inspection, not for committing; the corpus states it for every case that fails on conflicts not on the whole file
(`partial.ifc`).

### 9.4 Resolved conflicts

Conflicts that 5.5 resolves are not failures. They are listed in `resolved`, in the order of 9.2, with the fields of
9.1 (`kind` is `owner-history`) and one more, `chosen`: `"ours"` or `"theirs"` (corpus case 19).

### 9.5 Conflicts on the whole file

Matching by id (3) needs both sides to be edits in place of base. A side is not when:

- its `FILE_SCHEMA` record differs from base's (8): its value is `schema`, section `header`; or
- more than half of the GlobalIds (5.1) that it shares with base begin records at other ids than in base, as after an
  export that numbered everything anew: its value is `rewritten`, section `data` (corpus case 31). Guards (4.4) are not
  counted. A side with half or fewer of them moved is an edit in place: its moved records read as deleted and added
  (corpus case 43). Records without a GlobalId are not counted at all (3). A `rewritten` side can be aligned to base
  with 14 and merged again.

Each such side gives one conflict of kind `file`, with `id`, `entity`, `attribute`, `attributeName`, `ref`, `base` and
`deletedBy` `null`, the side's value as above and the other side's `null`. The merge then stops: the conflict list holds only these
conflicts (the schema is looked at first), nothing is renumbered, resolved or written, also with `partial`, and the
statistics count nothing as merged.

### 9.6 Duplicated GlobalIds

A result in which two records begin with the same GlobalId is no valid IFC. When a record that ours alone added or
changed and a record that theirs alone added or changed would both be in the result with the same GlobalId, that is a
conflict of kind `duplicate-globalid` (corpus case 34): `id` and `ref` are the larger and the smaller of the two ids as
written in their own files, `attribute` is 0, `entity`, `attributeName` and `base` are `null`, and `ours` and `theirs` are the two
records. Records that both files hold, records merged from both sides, and two records from the same side are left
alone: such a duplicate was already in an input, not made by the merge. So is a record that a side changed and that
began with the same GlobalId in base: the other side kept that record, so its own file already held both (corpus case
41). A changed record keeps base's GlobalId (5.1), so of the changed records only one that had none in base can take
part in this conflict. A record in conflict is not in the result and takes no part either: when one side changes a
record and the other deletes it and adds a new one with the same GlobalId, the conflict is `delete-modify` alone
(corpus case 42). Its `duplicateIfKept` (9.1) names the new record, since keeping the changed record would make the
duplicate.

## 10. Output

### 10.1 Form

- `ISO-10303-21;`, `HEADER;`, the merged header records, `ENDSEC;`, `DATA` with base's parameters and `;`, one line
  `#<id>=<record>;` per entity in **ascending numeric id order**, `ENDSEC;`, `END-ISO-10303-21;`, each statement on
  its own line, and a final line break.
- Records are written in canonical form (2.4): one line each, no spaces outside strings, no comments.
- The output is UTF-8. A file given as bytes gives bytes, and one given as text gives text (13).
- Line breaks are those of base: CR LF if the first line break in base is CR LF, else LF.
- **Determinism**: the output and the conflict list depend only on the three inputs and the options, never on time,
  hashing order or the platform. The same inputs give byte-identical output. With ours and theirs swapped and
  `renumber` swapped too, the output is identical and the conflicts are the same with `ours` and `theirs` exchanged.

### 10.2 Edition

The output follows the lowest edition of ISO 10303-21 among the three inputs, so that every program that reads the
inputs reads it (corpus case 49). The edition of a file is attribute 1 of its `FILE_DESCRIPTION`, `'v;cc'`: `2;1`
is edition 1, `3;1` edition 2 and `4;1` to `4;3` edition 3. Inputs are ordered by `v`, then `cc`, as numbers; a value
that does not read as `v;cc`, or a file without `FILE_DESCRIPTION`, counts as `2;1`. The output's attribute 1 is the
lowest input's value as written, or `'2;1'` when that value did not read. Where the output holds what that edition does
not allow, it gets the lowest edition that does: parameters of `DATA` and the header records `FILE_POPULATION`,
`SECTION_LANGUAGE` and `SECTION_CONTEXT` need `'3;1'`. Without `FILE_DESCRIPTION` in the output nothing is set.

The option `edition` (13) is `lowest`, the default described above, or `latest`: edition 3 (ISO 10303-21:2016), the
latest edition. Attribute 1 is then the value of the highest input, ordered as above, when that input is of edition
3, and otherwise `'4;1'` (corpus case 53). What editions 1 and 2 allow, edition 3 allows too, so this changes only
attribute 1 and what strings may hold (10.3). The option `strings` set to `rawutf8` gives edition 3 in the same way
(10.3).

### 10.3 Strings in the output

A string is written as it stands in the file its record or attribute came from (5.2), with its raw characters
decoded (2.6) and written in UTF-8, except:

- **Edition 1 and 2** allow no raw character from U+0080: in an output of those editions, each run of such characters
  in a string is written as `\X2\` with four hex digits per UTF-16 code unit and `\X0\`, or as `\X4\` with eight per
  code point and `\X0\` when the run holds a character above U+FFFF, in upper case. The rest of the string, its
  backslash sequences included, stays as it was. This holds in every record of the output, also one no side changed,
  because the file would otherwise break the edition it names; `stats.reencoded` counts the strings (13). Raw
  characters outside strings, which no edition allows and no sequence can write, stay as they are.
- **The fixed form** of a value that both sides changed to equal values with different texts (5.2) is its normalized
  form (2.8) with each string written again: characters 32 to 126 as they are (`'` and `\` doubled), characters below
  32 and 127 as `\X\hh`, and others, in edition 3 raw, in editions 1 and 2 as above. Reals are written as their
  shortest form: `0.` for zero; otherwise, for an absolute value from 1E-5 up to but not including 1E15, digits with a
  point and no exponent (`1.`, `12.5`, `0.00015`); and else one digit, a point, the other digits and `E` with the
  exponent, `-` before it when negative and at least two digits (`1.5E-05`, `1.E21`).
- **The option `strings`** (13) chooses how strings are written. `keep`, the default, writes them as above.
  `escapedutf8` writes every string again, in every record and in the header, that holds a backslash, a character
  below 32, 127 or a character from U+0080: from its decoded value in NFC (2.8), in the fixed form of editions 1 and 2,
  so that characters from U+0080 are written as `\X2\` or `\X4\`, also those that stood as `\S\`, `\P?\` or
  `\X\`, and the file is ASCII in every edition (corpus case 54). `rawutf8` writes the same strings again with
  characters from U+0080 raw in UTF-8, and the output gets edition 3 (10.2), the only one that allows them (corpus case
  55). Both are an edit of the file that the merge carries out: every string written in another text counts in
  `stats.reencoded`, and each shows as a changed line in a comparison with base, also where no side changed it.

## 11. Out of scope, and why

- **IFC semantics** (no IfcOpenShell or schema at run time): the merge works on the text of the instances. The only
  IFC knowledge is the tables of set attributes in 5.4, the owner history in 5.5, the header time stamp and schema in 8,
  the GlobalId as a first attribute of 22 characters (5.1, 9.5, 9.6) and the guards in 4.4. This keeps the tool small,
  fast, schema-version independent and easy to implement the same way in other languages.
- **GlobalIds beyond 9.6**: duplicates already in an input are not reported; checking them belongs to a validator.
- **Schema validation** (attribute types, counts, WHERE rules, inverse cardinalities): the inputs come from an
  application that wrote valid files; a merged file can still break a rule that spans entities (for example two
  containment relationships for one element). Checking that is the job of a validator after the merge.
- **Automatic conflict resolution** beyond owner history (5.5): every other conflict fails the merge, object
  placements included.
- **UTF-16, and encodings outside 2.7 and 13**: STEP files are ASCII or UTF-8 by the standard, and older ones mostly
  Windows-1252. A file that starts with a UTF-16 byte order mark is a parse error.
- **Several DATA sections and edition 3 sections** (see 2.1). Renumbered or re-exported files are recognised and
  refused (9.5); the caller can align such a side to base (14) and merge it then.

## 12. Decisions from ifcmerge's reference results

Dataregium ran ifcmerge (commit bd2e277, see `corpus/reference-version.txt`) as a black box on the corpus; its outputs
are in the case folders (`corpus/README.md`). They settled the questions that the first version of these rules left
open. ifcmerge was followed where its behaviour is sound for a browser tool and for a later Python version; where it is
not, the rule here is kept as a deliberate difference. `test/run.js` checks every case against its reference, and
`case.json` (`ifcmerge.agrees`, `ifcmerge.reason`) says which cases agree and which differ on purpose.

| | question | what ifcmerge does | decision |
| --- | --- | --- | --- |
| 1 | Renumbering (4.2; cases 01, 02, 09, 18, 19, 40) | Renumbers ours' additions whenever both sides added, also without a collision, from `M+1` upwards. | **Followed.** Shared identical additions are the exception (8). |
| 2 | Set attributes and their order (5.4; cases 01, 09, 17, 35 to 38) | Merges member lists as sets and writes them sorted as text, for containment and property sets; fails on the members of IfcRelNests in IFC2X3 and of a physical complex quantity. | **Followed**: sorted as text; containment, property sets and the lists that stay values (36, 38) agree. **Kept** where the schema makes the attribute a membership set (35, 37). |
| 3 | Header (8; cases 11, 23, 39) | Writes base's header; both sides' header changes are dropped, also two different changes to one attribute. | **Kept**: merged attribute by attribute, and two different changes to one attribute are a conflict. Dropping them would lose a schema or view definition change made on one side without a word. |
| 4 | Automatic resolution (5.5; cases 18, 19) | Resolves owner history to the side that keeps its ids; fails on the placement change in case 18. | **Followed for owner history**, with the switch `resolveOwnerHistory`; placements always fail. |
| 5 | Formatting (2.4, 10; cases 10, 13) | Reads one entity per line: a record over several lines comes out twice and loses a change (10), and a reformatted file reads as deletions (13). For files written one entity per line, its output is byte for byte ours. | **Kept**: ISO 10303-21 parsing; whitespace, comments and line breaks are no changes. Output form is the same. |
| 6 | Type changes (5.1, 5.2; cases 14, 21, 24, 25) | Fails on every class change, also one that only one side made. | **Agrees** where both sides changed the record (14), and where one side changed the class without keeping a GlobalId (24, 25). **Kept** where one side changed the class and kept the GlobalId (21): the same object with another class is taken. |
| 7 | References to deleted instances (7; cases 07, 08) | Fails, also on references from the changed version of a record that the other side deleted. | **Followed**: records in conflict are checked too. Unchanged references are still not reported. |
| 8 | Identical additions (4.2; case 20) | Renumbers ours' copy and writes both, with duplicate GlobalIds. | **Kept**: written once. |
| 9 | References inside strings (4.3; case 09) | Rewrites `#n` in strings when renumbering. | **Kept**: strings are data and never change. |
| 10 | Complex records (2.5, 5.2; case 28) | Merges two different changes to a complex record and writes it as `()`, so the instance is lost. | **Kept**: a complex record is one value, and two different changes to it are a conflict. |
| 11 | Guards for STEP ids (4.4; cases 29, 30) | Handles a guard as an ordinary addition: renumbers and so moves it, and writes every guard. | **Kept**: guards are taken out of the merge, raise the floor for new ids, and only the highest is written, unchanged, where needed. |
| 12 | Sides that are no edit in place (8, 9.5; cases 31, 32) | Fails on a side written anew one instance at a time; merges a schema change and writes base's schema. | **Kept**: one conflict on the whole file in both cases. |
| 13 | GlobalIds (5.1, 9.6; cases 33, 34) | Takes a GlobalId changed on one side, and writes two records with one GlobalId. | **Kept**: both are conflicts. |
| 14 | Values in other forms (1, 2.8, 5.2; cases 45, 47, 48, 50) | Compares values as they are written: a string or number written in another form is a change, and two equal changes in different forms are a conflict. | **Kept**: values compare in their normalized form, base's text stays where no side changed a value, and equal changes are written in the fixed form. |
| 15 | Encodings and editions (2.6, 10.2, 10.3; cases 46, 49, 51, 52) | Writes raw bytes as they are, also raw Windows-1252, -1250 or -1251 in a file of edition 1, and base's header with its edition. | **Kept**: the encoding of each file is decided, the output is UTF-8 in the lowest edition among the inputs, and below edition 3 raw characters in strings are written with `\X2\`. |

Reports also differ in form, on purpose: ifcmerge numbers attributes from 1 (here from 0, like the rules), shows the
renumbered side's values after renumbering (here as written in its file, 9.1), and names the deleted entity for a
broken reference (here the referencing entity, its attribute and `ref`). `test/run.js` maps one onto the other when it
compares conflicts.

## 13. Interface

- `Ifc3Way.parse(input)` takes a string or a `Uint8Array` (2.6) and returns a model `{header, dataParams, eol, maxId, entities, store}`: `header` is the list of
  canonical header records, `entities` a read-only Map-like view (`get`, `has`, `size`, `keys`, `values`, `entries`,
  `forEach`) from id to canonical record, and `store` the internal index (see below).
- `Ifc3Way.createParser()` returns `{push(chunk), end()}` for reading a file in pieces; `end()` returns the model.
- `Ifc3Way.merge(base, ours, theirs, options)` takes strings, `Uint8Array`s or models (also hand-built
  `{header, entities: Map}`)
  and returns `{ok, text, conflicts, resolved, renumbered, stats}`. In a hand-built model the ids are whole numbers
  from 0 to the largest id of 2.5; other ids, an `idFloor` above that id, and new ids that would pass it (4.2) throw a
  `RangeError` with `code` `IFC3WAY_RANGE`. Options: `renumber` (`"ours"` default, or
  `"theirs"`), `setMerge` (default true), `resolveOwnerHistory` (default true), `partial` (default false), `idFloor`
  (default 0, see 4.2), `edition` (`"lowest"` default, or `"latest"`, see 10.2), `strings` (`"keep"` default,
  `"escapedutf8"` or `"rawutf8"`, see 10.3; another value of either throws a `RangeError`), `encodings` (default none: an object whose keys `base`, `ours` and `theirs` name the encoding
  of an input given as bytes, one of the candidates of 2.7, `iso-8859-1`, `iso-8859-4`, `iso-8859-9` or `utf-8`; an
  unknown name throws a `RangeError`), `chunks` (default false: when true, the output comes as `chunks`, an array of
  strings, or of `Uint8Array`s when base was bytes, to write in turn or to pass to a Blob, and `text` is null). `text`
  is a `Uint8Array` in UTF-8 when base was given as bytes, and a string otherwise.
- `stats.encodings` has for `base`, `ours` and `theirs` an object `{encoding, certain, mixed, replaced}`: the encoding
  the input was read with (`ascii`, `utf-8` or a name of 2.7 or above), whether it was given or certain (2.6, steps 1
  to 3), whether strings in UTF-8 were found in a scored file, and the number of bytes that decoded to U+FFFD. `stats.edition` is the output's implementation level (10.2) or
  `null`, and `stats.reencoded` the number of strings written in another text because of the edition or the option
  `strings` (10.3).
- `renumbered` is the renumbering of 4.2 as pairs `[old id, new id]`, one for every addition of the renumbered side,
  in ascending order, also where the new id happens to be the old one (corpus case 29), and empty when nothing is
  renumbered; `stats.renumberedSide` names the side, and is `null` when nothing is renumbered. `stats.maxId` is the largest id in the three files and among the new
  ids: the id floor to give the next merge of the same file.
- `Ifc3Way.serialize(model, {chunks})` writes a model as in 10, as one string or as chunks.
- `Ifc3Way.align(base, side, options)` aligns a side to base (14). It takes strings, `Uint8Array`s or models, and
  returns `{text, stats}`: `text` the aligned side (a `Uint8Array` when the side was given as bytes), and `stats`
  `{pairs: {globalId, references, loose}, unpaired: {base, side}, blocked: {base, side}, contradicted, maxId}` with the
  counts of 14.1 to 14.5, and `maxId` the largest of `M` (14.5) and the new ids. Options: `idFloor` (default 0) and
  `encodings` (keys `base` and `side`), as for `merge`; `withMap` (default false) adds `map`, the pairs
  `[side id, new id]` for every record of the side in ascending side ids, so that a caller can carry its own ids over;
  `asModel` (default false) gives the aligned side as `model`, for `merge`, and `text` as `null`; `onProgress` is
  called with the share done, from 0 to 1, rising. The text or model is meant for `merge` as that side, with the same
  `idFloor`: one floor then sets `M` for the alignment (14.5) and for the merge's new ids (4.2).

The Python package `ifc3way` has the same functions under Python names, and gives the same bytes, conflicts and
errors (`test/cross.py` checks that):

- `parse(text)`, `create_parser()` with `push(chunk)` and `end()`, `serialize(model, eol=None)` and
  `merge(base, ours, theirs, *, renumber='ours', set_merge=True, resolve_owner_history=True, partial=False,
  id_floor=0, encodings=None, edition='lowest', strings='keep')`, which returns a dict with the keys `ok`, `text`, `conflicts`, `resolved`, `renumbered` and `stats`.
  The conflicts are dicts with the fields of 9.1. `align(base, side, *, id_floor=0, encodings=None, with_map=False,
  as_model=False, on_progress=None)` returns a dict with `text`, `stats` and, when asked, `map` or `model` as above.
- The package is pure Python. When the optional speedups in Rust of the same version are installed (the package
  `ifc-three-way-merge-speedups`, module `ifc3way_speedups`), the DATA section is read with them, with the same
  statements and ids as Python's own reading (`test/run.py` compares the two on the corpus and on changed copies);
  the environment variable `IFC3WAY_PURE` turns them off.
- Texts are `bytes` or `str`. Bytes are decoded as 2.6 says and give bytes in UTF-8; a `str` gives a `str`. `merge`
  takes `encodings` as a dict with the same keys and names. There is no `chunks` option, and `create_parser` reads when `end()` is called.
- A file that does not read raises `ParseError`, with `line`, and in `merge` with `input` (`base`, `ours` or `theirs`).
  Where JavaScript throws a `RangeError` (ids in a hand-built model, the id floor, new ids, an unknown encoding,
  edition or strings), Python raises a `ValueError` that is not a `ParseError`; for the ids, the id floor and new ids
  it is an `IdRangeError` with `code` `IFC3WAY_RANGE`, as the JavaScript's `RangeError` has then, so that a caller can
  tell an id beyond the range, which comes from the files, from an unknown option value, which comes from the
  caller.
- `python -m ifc3way base.ifc ours.ifc theirs.ifc merged.ifc` merges files. Options: `--renumber ours|theirs`,
  `--no-set-merge`, `--no-resolve-owner-history`, `--id-floor N`, `--encoding INPUT=NAME` (for example
  `--encoding ours=windows-1250`, once per input), `--edition lowest|latest`, `--strings keep|escapedutf8|rawutf8`,
  `--align ours|theirs` (that side is aligned to base before the merge, 14, with the same `--id-floor`, and the
  report gets `align`: `side` and the statistics of 14), `--align-map FILE` (with `--align`: the map of 14 as a JSON
  list of pairs, written to that file), `--partial` and `--report FILE`. Exit code 0:
  merged, and `merged.ifc` is written. Exit code 1: conflicts, and `merged.ifc` is left alone, or with `--partial`
  written with every conflict resolved to base. Exit code 2: an input does not read, new ids would pass the largest id
  (4.2, error code `IFC3WAY_RANGE`), or the command is used wrongly (also `--id-floor` above the largest id).
  The report is written as JSON to standard output, or to the file of `--report`: `{"ok", "conflicts", "resolved",
  "renumbered", "stats", "version"}`, or for exit code 2 `{"ok": false, "error": {"code", "input", "line",
  "message"}}`. Every input is read before anything is written, and `merged.ifc` is replaced in one step, so it may be
  the same file as `ours.ifc`, as a git merge driver needs; a device, such as `nul` on Windows or `/dev/null`, is
  written directly.

`node bin/ifc3way.js` is the same command line for Node, loading `src/ifc3way.js`: the same arguments, options, exit
codes, report and writing (`test/cross.py` runs both on the corpus and on wrong input and usage). Options are given in
full, also as `--option=value`; usage errors are written as Python's `argparse` writes them, with the program name
`node bin/ifc3way.js`.

The JavaScript keeps memory low for large files, which the rules do not depend on: a model holds its source text and,
per entity, typed-array entries for the id, the record's offsets and flags; ids are looked up in a dense
`Int32Array` table (or by binary search when ids are sparse); records are sliced from the source only to compare them;
the merge keeps one decision byte per base entity; and the writer copies runs of unchanged base lines as whole slices
of the source when they are already in output form.

## 14. Aligning a side that was written anew

An application that exports a model anew can give every instance another id, and the side then is no edit in place
of base (3, 9.5). `align(base, side, options)` moves each record of the side that it can show to be a base instance
to that instance's id, and every other record to a new id, so that the result is an edit in place of base and merges
by the rules above, unchanged. It runs only when the caller asks for it, typically after `merge` reported the side as
`rewritten` (9.5). Nothing in the side changes but its ids and its references. The rule is: **two records are paired
only when they are the same instance by GlobalId, or when all their text but their references is equal and their
context names them unambiguously.** What cannot be paired becomes, in the merge, a deleted and an added record; where
the other side touched such a record, 6 and 7 make that a conflict, so a guess never becomes a silent merge.

In this section a record's **masked text** is its text with every reference outside strings written as `#`. Guards
(4.4) take no part: they are not paired and not written, and their ids and values raise `M` in 14.5.

### 14.1 Rooted pairs

A base record and a side record that begin with the same GlobalId (5.1) are one instance, when that GlobalId begins
exactly one record in each file (corpus case 56). A GlobalId that begins two or more records in either file pairs none
of them (corpus case 58). The two records may differ in anything else, also in class: that is the side's change.

### 14.2 Pairs through references

Pairing goes on in rounds. In each round every pair found in the round before (the rooted pairs before the first
round) proposes pairs for the records it refers to:

- when the masked texts of the two records are equal, their k-th references outside strings are proposed as a pair,
  for every k;
- otherwise, when both are simple records with the same type name (in upper case) and the same number of attributes,
  the same is done for every attribute whose masked texts are equal.

All proposals of a round are read before any is decided, so that the result depends only on the two files and never
on the order of their records. A proposal `(x, y)` of base record `x` and side record `y` becomes a pair when, in this
round, no proposal names `x` with another side record and none names `y` with another base record; when neither is
paired or blocked; when neither begins with a GlobalId; when they have the same class (5.1); and when their masked
texts are equal. A record that the proposals of a round name with two or more partners is **blocked**: it pairs with
nothing for the rest of the alignment (corpus case 59). A proposal that names a paired record with another partner
changes nothing and is counted in `stats.contradicted`. The rounds end when a round finds no pair.

### 14.3 Loose records

A **loose** record begins with no GlobalId, is neither paired nor blocked, and no record of its own file refers to it,
as styled items and layer assignments often are. Its **key** is its text with every reference outside strings written
as the id it stands for in base: in base the reference itself when the record it names is paired, in the side the base
id of the record it names when that is paired, and `?` otherwise. A loose base record and a loose side record with the
same key are paired when exactly one loose record of each file has that key (corpus case 60). The new pairs then
propose in rounds as in 14.2, and 14.3 is repeated until it pairs nothing.

### 14.4 Unpaired records

Every record left unpaired stays unpaired: a record whose own text the side changed, such as a moved point, is paired
only through its GlobalId (corpus case 57). In the merge it reads as a deleted base record and an added side record,
and the records that refer to it as changed in their references. A caller may so read `stats.unpaired.side` as the
number of side records that the merge reads as added, and `stats.unpaired.base` as the number of base records it reads
as deleted by that side.

### 14.5 Ids and output

A paired side record takes the id of its base record. Every unpaired side record gets a new id: let `M` be the largest
of the largest id in base, the largest id in the side, the option `idFloor` and, for every guard in the two files, its
id and its value; the unpaired records, in ascending order of their ids in the side, get `M+1`, `M+2`, ... Every
reference outside strings to a record of the side is rewritten to that record's new id; a reference to an id that the
side does not have is left as it is. No new id may pass the largest id of 2.5 (4.2).

The output is the side's header and `DATA` parameters, then the records in ascending order of their new ids, in the
form of 10.1 with the side's line breaks, in UTF-8; a side given as bytes gives bytes. Strings are written as they
stand (2.6). The result is the same for the same two files and options, on every platform.

### 14.6 Aligning an edit in place

Alignment also works on a side that is an edit in place, and there it shows what matching by id cannot (3): ids
swapped between records without a GlobalId go back where they belong, since each record pairs through the record that
refers to it (corpus case 62, case 44 aligned), and a deleted id that the side gave out again to a new record leaves
that record unpaired, so that the merge sees a deletion and an addition (corpus case 61). The price is that every
record without a GlobalId whose own text the side changed, such as a moved point, also becomes a deletion and an
addition, and the records that refer to it change in their references: where the other side changed one of them too,
the merge reports a conflict that matching by id would have merged. Guards (4.4) keep a writer from giving ids out
again and cost nothing in the merge; alignment is for a file without them, or for a side that must be checked.

## Appendix A. Alphabets for scoring encodings

The letters beyond ASCII, in lower case, that each language of a candidate of 2.7 uses. A word scores as known (2.7)
when one of its candidate's languages has all its decoded letters.

| candidates | language | letters |
| --- | --- | --- |
| `windows-1252` | Swedish | å ä ö é |
| | Danish, Norwegian | æ ø å é è ó ò ô |
| | Finnish | ä ö å š ž |
| | Estonian | ä õ ö ü š ž |
| | German | ä ö ü ß |
| | French | à â æ ç é è ê ë î ï ô œ ù û ü ÿ |
| | Spanish | á é í ñ ó ú ü |
| | Italian | à è é ì í î ò ó ù ú |
| | Portuguese | á â ã à ç é ê í ó ô õ ú |
| | Dutch | á é ë ï ó ö ü |
| | Icelandic | á ð é í ó ú ý þ æ ö |
| | Catalan | à ç è é í ï ò ó ú ü |
| `windows-1250`, `iso-8859-2` | Czech | á č ď é ě í ň ó ř š ť ú ů ý ž |
| | Slovak | á ä č ď é í ĺ ľ ň ó ô ŕ š ť ú ý ž |
| | Polish | ą ć ę ł ń ó ś ź ż |
| | Hungarian | á é í ó ö ő ú ü ű |
| | Slovene | č š ž |
| | Croatian | č ć đ š ž |
| | Romanian | ă â î ş ţ |
| `windows-1257` | Estonian | ä õ ö ü š ž |
| | Latvian | ā č ē ģ ī ķ ļ ņ š ū ž |
| | Lithuanian | ą č ę ė į š ų ū ž |
| `windows-1254` | Turkish | â ç ğ ı î ö ş û ü |
| `windows-1251`, `koi8-r`, `iso-8859-5` | Russian | а б в г д е ж з и й к л м н о п р с т у ф х ц ч ш щ ъ ы ь э ю я ё |
| | Ukrainian | а б в г ґ д е є ж з и і ї й к л м н о п р с т у ф х ц ч ш щ ь ю я |
| | Belarusian | а б в г д е ё ж з і й к л м н о п р с т у ў ф х ц ч ш ы ь э ю я |
| | Bulgarian | а б в г д е ж з и й к л м н о п р с т у ф х ц ч ш щ ъ ь ю я |
| | Serbian | а б в г д ђ е ж з и ј к л љ м н њ о п р с т ћ у ф х ц ч џ ш |
| | Macedonian | а б в г д ѓ е ж з ѕ и ј к л љ м н њ о п р с т ќ у ф х ц ч џ ш |
| `windows-1253`, `iso-8859-7` | Greek | α β γ δ ε ζ η θ ι κ λ μ ν ξ ο π ρ σ ς τ υ φ χ ψ ω ά έ ή ί ό ύ ώ ϊ ϋ ΐ ΰ |
