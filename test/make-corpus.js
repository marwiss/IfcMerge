// Writes the corpus: one folder per case under corpus/, with base.ifc, ours.ifc, theirs.ifc, case.json, for cases
// that merge expected.ifc, and for cases that fail partial.ifc, the output with partial: true. The expected results
// are stated by hand per case below; nothing here calls src/.
// Run with: node test/make-corpus.js
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'corpus');
const guid = (n) => '1MergeCorpusGuid' + String(n).padStart(6, '0');

const HEADER = [
  "FILE_DESCRIPTION(('ViewDefinition [DesignTransferView]'),'2;1')",
  "FILE_NAME('model.ifc','2026-11-01T10:00:00',('Author'),('Organisation'),'IfcMerge corpus','IfcMerge corpus 0.1','')",
  "FILE_SCHEMA(('IFC4'))"
];

/** Ten records for a straight wall at w .. w+9; the wall itself is w+9. */
function wall(e, w, g, name, x, y, desc = '$') {
  e.set(w, `IFCCARTESIANPOINT((${x}.,${y}.,0.))`);
  e.set(w + 1, `IFCAXIS2PLACEMENT3D(#${w},#12,#13)`);
  e.set(w + 2, `IFCLOCALPLACEMENT(#24,#${w + 1})`);
  e.set(w + 3, 'IFCCARTESIANPOINT((2000.,100.))');
  e.set(w + 4, `IFCAXIS2PLACEMENT2D(#${w + 3},$)`);
  e.set(w + 5, `IFCRECTANGLEPROFILEDEF(.AREA.,$,#${w + 4},4000.,200.)`);
  e.set(w + 6, `IFCEXTRUDEDAREASOLID(#${w + 5},#14,#12,2500.)`);
  e.set(w + 7, `IFCSHAPEREPRESENTATION(#16,'Body','SweptSolid',(#${w + 6}))`);
  e.set(w + 8, `IFCPRODUCTDEFINITIONSHAPE($,$,(#${w + 7}))`);
  e.set(w + 9, `IFCWALL('${guid(g)}',#5,'${name}',${desc},$,#${w + 2},#${w + 8},$,.STANDARD.)`);
}

/** The base model: a project with units, a site, a building, a storey, three walls, a space and two property sets. */
function baseModel() {
  const e = new Map();
  e.set(1, "IFCPERSON($,'Author',$,$,$,$,$,$)");
  e.set(2, "IFCORGANIZATION($,'Organisation',$,$,$)");
  e.set(3, 'IFCPERSONANDORGANIZATION(#1,#2,$)');
  e.set(4, "IFCAPPLICATION(#2,'0.1','IfcMerge corpus','IMC')");
  e.set(5, 'IFCOWNERHISTORY(#3,#4,$,.ADDED.,$,$,$,1793527200)');
  e.set(6, 'IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)');
  e.set(7, 'IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)');
  e.set(8, 'IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.)');
  e.set(9, 'IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)');
  e.set(10, 'IFCUNITASSIGNMENT((#6,#7,#8,#9))');
  e.set(11, 'IFCCARTESIANPOINT((0.,0.,0.))');
  e.set(12, 'IFCDIRECTION((0.,0.,1.))');
  e.set(13, 'IFCDIRECTION((1.,0.,0.))');
  e.set(14, 'IFCAXIS2PLACEMENT3D(#11,#12,#13)');
  e.set(15, "IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#14,$)");
  e.set(16, "IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,#15,$,.MODEL_VIEW.,$)");
  e.set(17, `IFCPROJECT('${guid(1)}',#5,'Corpus project',$,$,$,$,(#15),#10)`);
  e.set(20, 'IFCLOCALPLACEMENT($,#14)');
  e.set(21, `IFCSITE('${guid(2)}',#5,'Site',$,$,#20,$,$,.ELEMENT.,$,$,$,$,$)`);
  e.set(22, 'IFCLOCALPLACEMENT(#20,#14)');
  e.set(23, `IFCBUILDING('${guid(3)}',#5,'Building',$,$,#22,$,$,.ELEMENT.,$,$,$)`);
  e.set(24, 'IFCLOCALPLACEMENT(#22,#14)');
  e.set(25, `IFCBUILDINGSTOREY('${guid(4)}',#5,'Ground floor',$,$,#24,$,$,.ELEMENT.,0.)`);
  e.set(26, `IFCRELAGGREGATES('${guid(5)}',#5,$,$,#17,(#21))`);
  e.set(27, `IFCRELAGGREGATES('${guid(6)}',#5,$,$,#21,(#23))`);
  e.set(28, `IFCRELAGGREGATES('${guid(7)}',#5,$,$,#23,(#25))`);
  wall(e, 30, 8, 'Wall 1', 0, 0);
  wall(e, 40, 9, 'Wall 2', 0, 3000);
  wall(e, 50, 10, 'Wall 3', 0, 6000);
  e.set(60, `IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid(11)}',#5,$,$,(#39,#49,#59),#25)`);
  e.set(61, 'IFCLOCALPLACEMENT(#24,#14)');
  e.set(62, `IFCSPACE('${guid(12)}',#5,'101',$,$,#61,$,'Office',.ELEMENT.,.INTERNAL.,$)`);
  e.set(63, `IFCRELAGGREGATES('${guid(13)}',#5,$,$,#25,(#62))`);
  e.set(70, "IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(.T.),$)");
  e.set(71, "IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('EI 60'),$)");
  e.set(72, `IFCPROPERTYSET('${guid(14)}',#5,'Pset_WallCommon',$,(#70,#71))`);
  e.set(73, `IFCRELDEFINESBYPROPERTIES('${guid(15)}',#5,$,$,(#39),#72)`);
  e.set(74, "IFCPROPERTYSINGLEVALUE('Reference',$,IFCIDENTIFIER('S1'),$)");
  e.set(75, `IFCPROPERTYSET('${guid(16)}',#5,'Pset_SpaceCommon',$,(#74))`);
  e.set(76, `IFCRELDEFINESBYPROPERTIES('${guid(17)}',#5,$,$,(#62),#75)`);
  return { header: HEADER.slice(), e };
}

const clone = (m) => ({ header: m.header.slice(), e: new Map(m.e) });
const del = (m, from, to) => { for (let id = from; id <= (to || from); id++) m.e.delete(id); };

/** Replaces attribute i of record id (top-level split; enough for the records used here). */
function setAttr(m, id, i, value) {
  const rec = m.e.get(id);
  const p = rec.indexOf('(');
  const attrs = [];
  let depth = 0, start = p + 1, inStr = false;
  for (let j = p + 1; j < rec.length - 1; j++) {
    const c = rec[j];
    if (inStr) { if (c === "'") { if (rec[j + 1] === "'") j++; else inStr = false; } continue; }
    if (c === "'") inStr = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) { attrs.push(rec.slice(start, j)); start = j + 1; }
  }
  attrs.push(rec.slice(start, rec.length - 1));
  attrs[i] = value;
  m.e.set(id, rec.slice(0, p) + '(' + attrs.join(',') + ')');
}

/** Canonical STEP text, entities in ascending id order. */
function text(m, eol = '\n') {
  const ids = Array.from(m.e.keys()).sort((a, b) => a - b);
  const lines = ['ISO-10303-21;', 'HEADER;', ...m.header.map((h) => h + ';'), 'ENDSEC;', 'DATA;',
    ...ids.map((id) => `#${id}=${m.e.get(id)};`), 'ENDSEC;', 'END-ISO-10303-21;', ''];
  return lines.join(eol);
}

// The attribute names of the IFC4 types and header records that the conflicts below name, written out by hand from the
// IFC4 documentation and ISO 10303-21 (rules 9.1), so that the corpus checks the generated tables.
const ROOT = ['GlobalId', 'OwnerHistory', 'Name', 'Description'];
const NAMES = {
  IFCWALL: [...ROOT, 'ObjectType', 'ObjectPlacement', 'Representation', 'Tag', 'PredefinedType'],
  IFCRELDEFINESBYPROPERTIES: [...ROOT, 'RelatedObjects', 'RelatingPropertyDefinition'],
  IFCRELNESTS: [...ROOT, 'RelatingObject', 'RelatedObjects'],
  IFCCARTESIANPOINT: ['Coordinates'],
  IFCLOCALPLACEMENT: ['PlacementRelTo', 'RelativePlacement'],
  IFCSHAPEREPRESENTATION: ['ContextOfItems', 'RepresentationIdentifier', 'RepresentationType', 'Items'],
  FILE_DESCRIPTION: ['description', 'implementation_level']
};

// deletedBy: for a reference to a deleted entity it is stated per case; for delete-modify it is the side without a value.
const conflict = (kind, id, entity, attribute, base, ours, theirs, ref = null, deletedBy = null, section = 'data',
  duplicateIfKept = null) =>
  ({ kind, section, id, entity, attribute,
    attributeName: entity === null || attribute === null ? null : NAMES[entity][attribute],
    ref, base, ours, theirs, deletedBy: kind === 'delete-modify' ? (ours === null ? 'ours' : 'theirs') : deletedBy,
    duplicateIfKept });

/** The renumbering of the ids from .. to, to first and upwards, as the pairs [old id, new id]. */
const pairs = (from, to, first) => Array.from({ length: to - from + 1 }, (_, i) => [from + i, first + i]);

const cases = [];
const add = (c) => cases.push(c);

add({
  name: '01-add-wall-each-side',
  renumbered: pairs(77, 86, 100),
  description: 'Each side adds a wall to the storey, ours at #77-#86 and theirs at #90-#99. The ids do not collide, but both sides added entities, so ours is renumbered to #100-#109. Both add their wall to the same containment relationship, whose RelatedElements merge as a set, written in text order.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    wall(ours.e, 77, 20, 'Wall 4', 0, 9000);
    setAttr(ours, 60, 4, '(#39,#49,#59,#86)');
    wall(theirs.e, 90, 21, 'Wall 5', 4000, 0);
    setAttr(theirs, 60, 4, '(#39,#49,#59,#99)');
    wall(exp.e, 100, 20, 'Wall 4', 0, 9000);
    wall(exp.e, 90, 21, 'Wall 5', 4000, 0);
    setAttr(exp, 60, 4, '(#109,#39,#49,#59,#99)');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '02-add-pset-each-side',
  renumbered: pairs(77, 79, 80),
  description: 'Each side adds a property set (property, set, relationship) to a different wall, with the same new ids #77-#79. Ours is renumbered to #80-#82 and its references are rewritten.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(77, "IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.F.),$)");
    ours.e.set(78, `IFCPROPERTYSET('${guid(22)}',#5,'Pset_WallCommon',$,(#77))`);
    ours.e.set(79, `IFCRELDEFINESBYPROPERTIES('${guid(23)}',#5,$,$,(#49),#78)`);
    theirs.e.set(77, "IFCPROPERTYSINGLEVALUE('AcousticRating',$,IFCLABEL('R 44 dB'),$)");
    theirs.e.set(78, `IFCPROPERTYSET('${guid(24)}',#5,'Pset_WallCommon',$,(#77))`);
    theirs.e.set(79, `IFCRELDEFINESBYPROPERTIES('${guid(25)}',#5,$,$,(#59),#78)`);
    for (const id of [77, 78, 79]) exp.e.set(id, theirs.e.get(id));
    exp.e.set(80, "IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.F.),$)");
    exp.e.set(81, `IFCPROPERTYSET('${guid(22)}',#5,'Pset_WallCommon',$,(#80))`);
    exp.e.set(82, `IFCRELDEFINESBYPROPERTIES('${guid(23)}',#5,$,$,(#49),#81)`);
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '03-different-attributes',
  description: 'Ours renames wall #39; theirs sets its description and tag. Different attributes of one entity merge.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 39, 2, "'Wall 1 (north)'");
    setAttr(theirs, 39, 3, "'Load-bearing'");
    setAttr(theirs, 39, 7, "'W-01'");
    setAttr(exp, 39, 2, "'Wall 1 (north)'");
    setAttr(exp, 39, 3, "'Load-bearing'");
    setAttr(exp, 39, 7, "'W-01'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '04-same-change-equal',
  description: 'Both sides rename wall #49 to the same name; theirs also changes a property value. Identical changes are not conflicts.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'Partition'");
    setAttr(theirs, 49, 2, "'Partition'");
    setAttr(theirs, 71, 2, "IFCLABEL('EI 90')");
    setAttr(exp, 49, 2, "'Partition'");
    setAttr(exp, 71, 2, "IFCLABEL('EI 90')");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '05-same-attribute-conflict',
  description: 'Both sides rename wall #59, to different names: a conflict on attribute 2.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 59, 2, "'Wall 3 north'");
    setAttr(theirs, 59, 2, "'Wall 3 south'");
    return { ours, theirs, partial: clone(base),
      conflicts: [conflict('attribute', 59, 'IFCWALL', 2, "'Wall 3'", "'Wall 3 north'", "'Wall 3 south'")] };
  }
});

add({
  name: '06-delete-vs-unchanged',
  description: 'Ours deletes wall 3 (#50-#59) and removes it from the storey; theirs leaves it alone and renames the space. The wall is deleted.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    del(ours, 50, 59);
    setAttr(ours, 60, 4, '(#39,#49)');
    setAttr(theirs, 62, 7, "'Meeting room'");
    del(exp, 50, 59);
    setAttr(exp, 60, 4, '(#39,#49)');
    setAttr(exp, 62, 7, "'Meeting room'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '07-delete-vs-change',
  description: 'Ours deletes wall 3 (#50-#59); theirs renames it. Deleted on one side and changed on the other is a conflict, and the changed wall still needs its placement #52 and shape #58, which ours deleted: two references to deleted entities. The partial output has base\'s wall and, through its references, all of #50-#58 again, but ours\' storey without it.',
  build(base) {
    const ours = clone(base), theirs = clone(base), part = clone(base);
    del(ours, 50, 59);
    setAttr(ours, 60, 4, '(#39,#49)');
    setAttr(theirs, 59, 2, "'Wall 3 renamed'");
    setAttr(part, 60, 4, '(#39,#49)');
    return { ours, theirs, partial: part, conflicts: [conflict('delete-modify', 59, 'IFCWALL', null, base.e.get(59), null, theirs.e.get(59)),
      conflict('reference-to-deleted', 59, 'IFCWALL', 5, '#52', null, '#52', 52, 'ours'),
      conflict('reference-to-deleted', 59, 'IFCWALL', 6, '#58', null, '#58', 58, 'ours')] };
  }
});

add({
  name: '08-reference-to-deleted',
  description: 'Ours deletes wall 2 (#40-#49); theirs adds a property set for it (#77-#79). The new relationship refers to a deleted entity: a conflict. The partial output has theirs\' property set and the wall it refers to, #40-#49 from base.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    del(ours, 40, 49);
    setAttr(ours, 60, 4, '(#39,#59)');
    theirs.e.set(77, "IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.18),$)");
    theirs.e.set(78, `IFCPROPERTYSET('${guid(26)}',#5,'Pset_WallCommon',$,(#77))`);
    theirs.e.set(79, `IFCRELDEFINESBYPROPERTIES('${guid(27)}',#5,$,$,(#49),#78)`);
    const part = clone(theirs);
    setAttr(part, 60, 4, '(#39,#59)');
    return { ours, theirs, partial: part, conflicts: [conflict('reference-to-deleted', 79, 'IFCRELDEFINESBYPROPERTIES', 4, null, null, '(#49)', 49, 'ours')] };
  }
});

add({
  name: '09-renumber-references',
  renumbered: pairs(77, 86, 86),
  description: 'Ours adds wall 4 (#77-#86) to the storey and to the wall property set; theirs adds a space with a property set and a shelf (#77-#85), adding the shelf to the same storey. Ours is renumbered to #86-#95 in one pass (old #86 becomes #95 while old #77 becomes #86), references are rewritten in added and changed records but not inside strings, and the storey containment merges as a set.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    wall(ours.e, 77, 28, 'Wall 4', 0, 9000, "'Next to #77'");
    setAttr(ours, 60, 4, '(#39,#49,#59,#86)');
    setAttr(ours, 73, 4, '(#39,#86)');
    const space = (m) => {
      m.e.set(77, 'IFCCARTESIANPOINT((5000.,0.,0.))');
      m.e.set(78, 'IFCAXIS2PLACEMENT3D(#77,#12,#13)');
      m.e.set(79, 'IFCLOCALPLACEMENT(#24,#78)');
      m.e.set(80, `IFCSPACE('${guid(29)}',#5,'102',$,$,#79,$,'Storage',.ELEMENT.,.INTERNAL.,$)`);
      m.e.set(81, "IFCPROPERTYSINGLEVALUE('Reference',$,IFCIDENTIFIER('S2'),$)");
      m.e.set(82, `IFCPROPERTYSET('${guid(30)}',#5,'Pset_SpaceCommon',$,(#81))`);
      m.e.set(83, `IFCRELDEFINESBYPROPERTIES('${guid(31)}',#5,$,$,(#80),#82)`);
      m.e.set(84, 'IFCLOCALPLACEMENT(#79,#14)');
      m.e.set(85, `IFCFURNITURE('${guid(32)}',#5,'Shelf',$,$,#84,$,$,.SHELF.)`);
    };
    space(theirs);
    setAttr(theirs, 63, 5, '(#62,#80)');
    setAttr(theirs, 60, 4, '(#39,#49,#59,#85)');
    space(exp);
    wall(exp.e, 86, 28, 'Wall 4', 0, 9000, "'Next to #77'");
    setAttr(exp, 60, 4, '(#39,#49,#59,#85,#95)');
    setAttr(exp, 73, 4, '(#39,#95)');
    setAttr(exp, 63, 5, '(#62,#80)');
    return { ours, theirs, expected: exp };
  }
});

const TRICKY = String.raw`'Wall ''A'' \X2\00E4\X0\; see #49 /* not a comment */ (x, y) \\'`;
const MULTI = (name, tag) => [
  '/* Wall 1, written over several lines */',
  `#39 = IFCWALL('${guid(8)}', #5,`,
  `  ${name},`,
  `  ${TRICKY} ,`,
  `  $, #32, #38, ${tag}, .STANDARD.);`
].join('\n');

add({
  name: '10-multiline-escapes',
  description: 'Wall #39 is written over several lines with a comment, and its description holds an escaped apostrophe, a \\X2\\ sequence, a backslash and the characters ; # /* ( ) , inside the string. Ours (written canonically) renames it; theirs (multi-line) sets its tag and a property value with a semicolon. All merge; the output is canonical.',
  build(base) {
    const b = clone(base);
    setAttr(b, 39, 3, TRICKY);
    const ours = clone(b), theirs = clone(b), exp = clone(b);
    setAttr(ours, 39, 2, "'Wall 1 (ours)'");
    setAttr(theirs, 39, 7, "'W-''1'''");
    setAttr(theirs, 74, 2, "IFCIDENTIFIER('S1;A')");
    setAttr(exp, 39, 2, "'Wall 1 (ours)'");
    setAttr(exp, 39, 7, "'W-''1'''");
    setAttr(exp, 74, 2, "IFCIDENTIFIER('S1;A')");
    const line39 = (m) => `#39=${m.e.get(39)};`;
    const baseText = text(b).replace(line39(b), () => MULTI("'Wall 1'", '$'));
    const theirsText = text(theirs).replace(line39(theirs), () => MULTI("'Wall 1'", "'W-''1'''"))
      .replace('#74=', '/* the reference ; changed */\n#74=');
    return { base: b, ours, theirs, expected: exp, baseText, theirsText };
  }
});

add({
  name: '11-header-change',
  description: 'Ours changes the view definition in FILE_DESCRIPTION and the FILE_NAME time stamp; theirs changes the FILE_NAME time stamp to an earlier value and the originating system, and renames the storey. The header merges attribute by attribute; the later time stamp wins.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.header[0] = "FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1')";
    ours.header[1] = "FILE_NAME('model.ifc','2026-11-04T08:00:00',('Author'),('Organisation'),'IfcMerge corpus','IfcMerge corpus 0.1','')";
    theirs.header[1] = "FILE_NAME('model.ifc','2026-11-03T15:30:00',('Author'),('Organisation'),'IfcMerge corpus','IfcMerge corpus 0.2','')";
    setAttr(theirs, 25, 2, "'Level 0'");
    exp.header[0] = ours.header[0];
    exp.header[1] = "FILE_NAME('model.ifc','2026-11-04T08:00:00',('Author'),('Organisation'),'IfcMerge corpus','IfcMerge corpus 0.2','')";
    setAttr(exp, 25, 2, "'Level 0'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '12-empty-change',
  description: 'Theirs is byte-identical to base; ours renames the space, adds a property to its property set and deletes wall 3. The result is ours.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 62, 7, "'Laboratory'");
    ours.e.set(77, "IFCPROPERTYSINGLEVALUE('Category',$,IFCLABEL('Lab'),$)");
    setAttr(ours, 75, 4, '(#74,#77)');
    del(ours, 50, 59);
    setAttr(ours, 60, 4, '(#39,#49)');
    return { ours, theirs, expected: clone(ours) };
  }
});

add({
  name: '13-whitespace-only',
  description: 'Theirs only reformats base: CR LF line breaks, comments, spaces around = and after commas, a record over several lines. That is no change. Ours renames the building. The output has the line breaks of base.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 23, 2, "'Main building'");
    setAttr(exp, 23, 2, "'Main building'");
    const t = text(theirs)
      .replace('HEADER;\n', 'HEADER;\n/* reformatted by another writer */\n')
      .replace(`#17=${base.e.get(17)};`, () => `#17 = IFCPROJECT( '${guid(1)}', #5, 'Corpus project',\n    $, $, $, $, ( #15 ), #10 ) ;`)
      .replace(`#60=${base.e.get(60)};`, () => `#60= IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid(11)}', #5, $, $, (#39, #49, #59), #25); /* storey */`)
      .replace(/\n#(\d+)=/g, '\n#$1 = ')
      .replace(/\n/g, '\r\n');
    return { ours, theirs, expected: exp, theirsText: t };
  }
});

add({
  name: '14-type-change-conflict',
  description: 'Ours changes the type of wall #59 to IFCWALLSTANDARDCASE; theirs renames it. A type change is a change of the whole record, so this is a conflict on the entity.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(59, base.e.get(59).replace('IFCWALL(', 'IFCWALLSTANDARDCASE('));
    setAttr(theirs, 59, 2, "'Wall 3b'");
    return { ours, theirs, partial: clone(base),
      conflicts: [conflict('entity', 59, 'IFCWALL', null, base.e.get(59), ours.e.get(59), theirs.e.get(59))] };
  }
});

add({
  name: '15-ordered-list-conflict',
  description: 'Both sides change the coordinates of point #33, ours the second item and theirs the first. A list is one value, so this is a conflict on attribute 0.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 33, 0, '(2000.,150.)');
    setAttr(theirs, 33, 0, '(2100.,100.)');
    return { ours, theirs, partial: clone(base), conflicts: [conflict('attribute', 33, 'IFCCARTESIANPOINT', 0, '(2000.,100.)', '(2000.,150.)', '(2100.,100.)')] };
  }
});

add({
  name: '16-delete-both',
  description: 'Both sides delete wall 3 (#50-#59) and remove it from the storey in the same way; ours also renames wall 1.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    for (const m of [ours, theirs, exp]) { del(m, 50, 59); setAttr(m, 60, 4, '(#39,#49)'); }
    setAttr(ours, 39, 2, "'Wall 1 (kept)'");
    setAttr(exp, 39, 2, "'Wall 1 (kept)'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '17-set-remove-and-add',
  description: 'Ours removes the property FireRating (#71) from Pset_WallCommon and deletes it; theirs adds a property #77 to the same set. The set keeps #70, loses #71 and gains #77.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    del(ours, 71);
    setAttr(ours, 72, 4, '(#70)');
    theirs.e.set(77, "IFCPROPERTYSINGLEVALUE('ThermalTransmittance',$,IFCTHERMALTRANSMITTANCEMEASURE(0.25),$)");
    setAttr(theirs, 72, 4, '(#70,#71,#77)');
    del(exp, 71);
    exp.e.set(77, theirs.e.get(77));
    setAttr(exp, 72, 4, '(#70,#77)');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '18-placement-conflict',
  renumbered: pairs(77, 78, 79),
  description: 'Both sides move wall 2 by giving its local placement #42 a new axis placement (each adds #77-#78). Ours is renumbered to #79-#80, and #42 attribute 1 is a conflict. The report shows each file\'s own ids, so both sides read #78.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(77, 'IFCCARTESIANPOINT((0.,3500.,0.))');
    ours.e.set(78, 'IFCAXIS2PLACEMENT3D(#77,#12,#13)');
    setAttr(ours, 42, 1, '#78');
    theirs.e.set(77, 'IFCCARTESIANPOINT((500.,3000.,0.))');
    theirs.e.set(78, 'IFCAXIS2PLACEMENT3D(#77,#12,#13)');
    setAttr(theirs, 42, 1, '#78');
    // Partial: #42 keeps base's axis placement, and both sides' new ones stay in the file unused.
    const part = clone(base);
    part.e.set(77, theirs.e.get(77));
    part.e.set(78, theirs.e.get(78));
    part.e.set(79, ours.e.get(77));
    part.e.set(80, 'IFCAXIS2PLACEMENT3D(#79,#12,#13)');
    return { ours, theirs, partial: part, conflicts: [conflict('attribute', 42, 'IFCLOCALPLACEMENT', 1, '#41', '#78', '#78')] };
  }
});

add({
  name: '19-owner-history-conflict',
  renumbered: pairs(77, 77, 78),
  description: 'Both sides edit wall 2 and point it at a new owner history of their own (#77 on each side); ours renames it, theirs sets its description. The name and description merge; the owner history (attribute 1) is resolved to theirs, the side that keeps its ids, and ours\' owner history stays in the file as #78.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(77, 'IFCOWNERHISTORY(#3,#4,$,.MODIFIED.,1793613600,#3,#4,1793527200)');
    setAttr(ours, 49, 1, '#77');
    setAttr(ours, 49, 2, "'Wall 2 (ours)'");
    theirs.e.set(77, 'IFCOWNERHISTORY(#3,#4,$,.MODIFIED.,1793700000,#3,#4,1793527200)');
    setAttr(theirs, 49, 1, '#77');
    setAttr(theirs, 49, 3, "'Checked'");
    exp.e.set(77, theirs.e.get(77));
    exp.e.set(78, ours.e.get(77));
    setAttr(exp, 49, 1, '#77');
    setAttr(exp, 49, 2, "'Wall 2 (ours)'");
    setAttr(exp, 49, 3, "'Checked'");
    return { ours, theirs, expected: exp,
      resolved: [{ ...conflict('owner-history', 49, 'IFCWALL', 1, '#5', '#77', '#77'), chosen: 'theirs' }] };
  }
});

add({
  name: '20-identical-additions',
  description: 'Both sides add the same property set for wall 1 with the same ids and records (#77-#79), as after a cherry-pick. Nothing collides, nothing is renumbered, and the set is written once.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    for (const m of [ours, theirs, exp]) {
      m.e.set(77, "IFCPROPERTYSINGLEVALUE('Status',$,IFCLABEL('Existing'),$)");
      m.e.set(78, `IFCPROPERTYSET('${guid(33)}',#5,'Pset_Status',$,(#77))`);
      m.e.set(79, `IFCRELDEFINESBYPROPERTIES('${guid(34)}',#5,$,$,(#39),#78)`);
    }
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '21-type-change-one-side',
  description: 'Ours changes the type of wall #59 to IFCWALLSTANDARDCASE, keeping its GlobalId, and theirs leaves it alone (theirs renames wall #49). A class change on one side is taken when the record keeps its GlobalId: it is the same object with another class.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(59, base.e.get(59).replace('IFCWALL(', 'IFCWALLSTANDARDCASE('));
    setAttr(theirs, 49, 2, "'Wall 2b'");
    exp.e.set(59, ours.e.get(59));
    setAttr(exp, 49, 2, "'Wall 2b'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '22-id-floor',
  description: 'The two walls of case 01, merged with the option idFloor: 500: the caller knows that ids up to #500 have been used in earlier versions of the file. Ours is renumbered to #501-#510 instead of #100-#109, so that an id that was once used is not given out again.',
  options: { idFloor: 500 },
  renumbered: pairs(77, 86, 501),
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    wall(ours.e, 77, 20, 'Wall 4', 0, 9000);
    setAttr(ours, 60, 4, '(#39,#49,#59,#86)');
    wall(theirs.e, 90, 21, 'Wall 5', 4000, 0);
    setAttr(theirs, 60, 4, '(#39,#49,#59,#99)');
    wall(exp.e, 501, 20, 'Wall 4', 0, 9000);
    wall(exp.e, 90, 21, 'Wall 5', 4000, 0);
    setAttr(exp, 60, 4, '(#39,#49,#510,#59,#99)');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '23-header-text-order',
  description: 'Both sides change the FILE_NAME time stamp, to texts that differ first where ours has U+FF5E (a fullwidth tilde) and theirs has U+1F550 (a clock face, a character above U+FFFF). The greater text wins, and texts are ordered by code point, as their bytes in UTF-8 are: theirs wins. Ordered by UTF-16 code unit, as a JavaScript string compares, ours would. The files are of edition 1 (2;1), which allows no raw characters from U+0080, so the output writes the clock face as \\X4\\0001F550\\X0\\ (rules 10.3).',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    const stamp = (mark) => `FILE_NAME('model.ifc','2026-11-05T10:00:00 ${mark}',('Author'),('Organisation'),'IfcMerge corpus','IfcMerge corpus 0.1','')`;
    ours.header[1] = stamp('～');
    theirs.header[1] = stamp('\u{1F550}');
    exp.header[1] = stamp('\\X4\\0001F550\\X0\\');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '24-type-change-new-globalid',
  description: 'Ours writes a slab with a new GlobalId on #59, where base has wall 3, as a tool does that gives the id of a deleted instance to a new one; theirs leaves #59 alone and adds a property set for wall 3 (#77-#79). Taking ours\' record would attach theirs\' property set to the slab without a word, so a class change on one side with another GlobalId is a conflict on the entity.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(59, `IFCSLAB('${guid(35)}',#5,'Slab 1',$,$,#52,#58,$,.FLOOR.)`);
    theirs.e.set(77, "IFCPROPERTYSINGLEVALUE('Status',$,IFCLABEL('Existing'),$)");
    theirs.e.set(78, `IFCPROPERTYSET('${guid(36)}',#5,'Pset_Status',$,(#77))`);
    theirs.e.set(79, `IFCRELDEFINESBYPROPERTIES('${guid(37)}',#5,$,$,(#59),#78)`);
    return { ours, theirs, partial: clone(theirs),
      conflicts: [conflict('entity', 59, 'IFCWALL', null, base.e.get(59), ours.e.get(59), theirs.e.get(59))] };
  }
});

add({
  name: '25-type-change-no-globalid',
  description: 'Ours writes a direction on #33, where base has the point that places the profile of wall 1; theirs renames wall 1. A record without a GlobalId cannot show that it is the same object with another class, so a class change on one side of such a record is a conflict on the entity.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(33, 'IFCDIRECTION((1.,0.))');
    setAttr(theirs, 39, 2, "'Wall 1b'");
    return { ours, theirs, partial: clone(theirs),
      conflicts: [conflict('entity', 33, 'IFCCARTESIANPOINT', null, base.e.get(33), ours.e.get(33), theirs.e.get(33))] };
  }
});

add({
  name: '26-leading-zeros',
  description: 'Theirs writes the instance name of wall 1 with leading zeros (#039=) and renames the wall; ours renames wall 2. An instance name with leading zeros names the same id, and the output writes it without them.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'Wall 2b'");
    setAttr(theirs, 39, 2, "'Wall 1b'");
    setAttr(exp, 49, 2, "'Wall 2b'");
    setAttr(exp, 39, 2, "'Wall 1b'");
    return { ours, theirs, expected: exp, theirsText: text(theirs).replace('\n#39=', '\n#039=') };
  }
});

add({
  name: '27-renumber-theirs',
  description: 'The two walls of case 01, merged with the option renumber: "theirs": ours keeps its ids (#77-#86), and theirs\' wall is renumbered from #90-#99 to #87-#96, above the largest id of base and ours.',
  options: { renumber: 'theirs' },
  renumbered: pairs(90, 99, 87),
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    wall(ours.e, 77, 20, 'Wall 4', 0, 9000);
    setAttr(ours, 60, 4, '(#39,#49,#59,#86)');
    wall(theirs.e, 90, 21, 'Wall 5', 4000, 0);
    setAttr(theirs, 60, 4, '(#39,#49,#59,#99)');
    wall(exp.e, 77, 20, 'Wall 4', 0, 9000);
    wall(exp.e, 87, 21, 'Wall 5', 4000, 0);
    setAttr(exp, 60, 4, '(#39,#49,#59,#86,#96)');
    return { ours, theirs, expected: exp };
  }
});

/** Base with a rational B-spline curve as a complex record #80 through the points #77-#79. */
function splineBase(weights, knots) {
  const m = baseModel();
  m.e.set(77, 'IFCCARTESIANPOINT((0.,0.))');
  m.e.set(78, 'IFCCARTESIANPOINT((500.,500.))');
  m.e.set(79, 'IFCCARTESIANPOINT((1000.,0.))');
  m.e.set(80, `(IFCBOUNDEDCURVE()IFCBSPLINECURVE(2,(#77,#78,#79),.UNSPECIFIED.,.F.,.F.)IFCBSPLINECURVEWITHKNOTS((3,3),(${knots}),.UNSPECIFIED.)IFCCURVE()IFCGEOMETRICREPRESENTATIONITEM()IFCRATIONALBSPLINECURVEWITHKNOTS((${weights}))IFCREPRESENTATIONITEM())`);
  return m;
}

add({
  name: '28-complex-record',
  description: 'Base has a rational B-spline curve as a complex record (#80). Ours changes its weights, theirs its knots. A complex record is one value and is never merged attribute by attribute, so this is a conflict on the entity.',
  build() {
    const base = splineBase('1.,0.5,1.', '0.,1.'), ours = splineBase('1.,0.7,1.', '0.,1.'), theirs = splineBase('1.,0.5,1.', '0.,2.');
    return { base, ours, theirs, partial: clone(base),
      conflicts: [conflict('entity', 80, null, null, base.e.get(80), ours.e.get(80), theirs.e.get(80))] };
  }
});

/** A property set (property, set, relationship) for an element, at the ids p .. p+2. */
function pset(e, p, g, element, name) {
  e.set(p, `IFCPROPERTYSINGLEVALUE('${name}',$,IFCLABEL('x'),$)`);
  e.set(p + 1, `IFCPROPERTYSET('${guid(g)}',#5,'Pset_${name}',$,(#${p}))`);
  e.set(p + 2, `IFCRELDEFINESBYPROPERTIES('${guid(g + 1)}',#5,$,$,(#${element}),#${p + 1})`);
}
const guard = (id, value) => `IFCDOCUMENTREFERENCE($,'${value}','StepIdGuard',$,$)`;

add({
  name: '29-guard-floor',
  description: 'Ours once had ids up to #200 and deleted them, so its file holds a guard #201 for #200; it then adds a property set for wall 1 (#202-#204). Theirs adds one for wall 2 (#77-#79). Both added, so ours is renumbered, and its new ids start above the guard, not above #79: an id that ours\' history used is not given out again. The guard is not written, since the result\'s records go higher than it protects.',
  renumbered: pairs(202, 204, 202),
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(201, guard(201, 200));
    pset(ours.e, 202, 40, 39, 'Ours');
    pset(theirs.e, 77, 42, 49, 'Theirs');
    pset(exp.e, 77, 42, 49, 'Theirs');
    pset(exp.e, 202, 40, 39, 'Ours');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '30-two-guards',
  description: 'Ours holds a guard #201 for #200 and theirs one #151 for #150, each from deletions of its own; ours renames wall 1 and theirs wall 2. Guards are taken out of the merge, so they neither collide nor make anything renumbered, and only the highest is written, unchanged and at its id.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(201, guard(201, 200));
    theirs.e.set(151, guard(151, 150));
    setAttr(ours, 39, 2, "'Wall 1b'");
    setAttr(theirs, 49, 2, "'Wall 2b'");
    setAttr(exp, 39, 2, "'Wall 1b'");
    setAttr(exp, 49, 2, "'Wall 2b'");
    exp.e.set(201, guard(201, 200));
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '31-rewritten',
  description: 'Theirs is base written anew with every id moved up by 1000, as after an export, and with wall 1 renamed. Nearly all GlobalIds that it shares with base sit at other ids, so it is no edit in place of base: one conflict on the whole file, and nothing is merged.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 49, 2, "'Wall 2b'");
    setAttr(theirs, 39, 2, "'Wall 1b'");
    theirs.e = new Map(Array.from(theirs.e, ([id, rec]) => [id + 1000, rec.replace(/#(\d+)/g, (m, n) => '#' + (Number(n) + 1000))]));
    return { ours, theirs, conflicts: [conflict('file', null, null, null, null, null, 'rewritten', null, null, 'data')] };
  }
});

add({
  name: '32-schema-change',
  description: 'Ours changes FILE_SCHEMA to IFC4X3_ADD2 and renames wall 1. Data of two schemas cannot be merged instance by instance, so a schema change is one conflict on the whole file, and nothing is merged.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.header[2] = "FILE_SCHEMA(('IFC4X3_ADD2'))";
    setAttr(ours, 39, 2, "'Wall 1b'");
    setAttr(theirs, 49, 2, "'Wall 2b'");
    return { ours, theirs, conflicts: [conflict('file', null, null, null, null, 'schema', null, null, null, 'header')] };
  }
});

add({
  name: '33-globalid-change',
  description: 'Ours gives wall 2 (#49) another GlobalId and keeps its class; theirs renames wall 1. A record that keeps its id but changes its GlobalId on one side reads as another instance on the same id, given after a deletion: a conflict on the entity.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 49, 0, `'${guid(44)}'`);
    setAttr(theirs, 39, 2, "'Wall 1b'");
    return { ours, theirs, partial: clone(theirs),
      conflicts: [conflict('entity', 49, 'IFCWALL', null, base.e.get(49), ours.e.get(49), theirs.e.get(49))] };
  }
});

add({
  name: '34-duplicate-globalid',
  description: 'Both sides add the same wall 4, with the same GlobalId, ours at #77-#86 and theirs at #90-#99 in another place. Ours is renumbered, and the result would hold two walls with one GlobalId, which is not valid IFC: a conflict that names both, by the ids in their own files.',
  renumbered: pairs(77, 86, 100),
  build(base) {
    const ours = clone(base), theirs = clone(base);
    wall(ours.e, 77, 20, 'Wall 4', 0, 9000);
    setAttr(ours, 60, 4, '(#39,#49,#59,#86)');
    wall(theirs.e, 90, 20, 'Wall 4', 4000, 0);
    setAttr(theirs, 60, 4, '(#39,#49,#59,#99)');
    // Partial: neither wall has a base to go back to, so both stay, as merged.
    const part = clone(base);
    wall(part.e, 90, 20, 'Wall 4', 4000, 0);
    wall(part.e, 100, 20, 'Wall 4', 0, 9000);
    setAttr(part, 60, 4, '(#109,#39,#49,#59,#99)');
    return { ours, theirs, partial: part,
      conflicts: [conflict('duplicate-globalid', 99, null, 0, null, ours.e.get(86), theirs.e.get(99), 86)] };
  }
});

/** Base with a nesting relationship #77 of wall 1 and wall 2, in the given schema. */
function nestBase(schema) {
  const m = baseModel();
  m.header[2] = `FILE_SCHEMA(('${schema}'))`;
  m.e.set(77, `IFCRELNESTS('${guid(45)}',#5,$,$,#39,(#49))`);
  return m;
}
const nested = (schema, list) => { const m = nestBase(schema); setAttr(m, 77, 5, list); return m; };

add({
  name: '35-nests-ifc2x3',
  description: 'Base, in IFC2X3, nests wall 2 under wall 1 (#77). Ours nests wall 3 there too, theirs the space. In IFC2X3 IfcRelNests.RelatedObjects is a SET, so the members merge as a set. (Only the header says IFC2X3; the records are those of the other cases.)',
  build() {
    return { base: nestBase('IFC2X3'), ours: nested('IFC2X3', '(#49,#59)'), theirs: nested('IFC2X3', '(#49,#62)'),
      expected: nested('IFC2X3', '(#49,#59,#62)') };
  }
});

add({
  name: '36-nests-ifc4',
  description: 'The changes of case 35 in IFC4, where IfcRelNests.RelatedObjects is a LIST: its order means something, so the two changes conflict.',
  build() {
    return { base: nestBase('IFC4'), ours: nested('IFC4', '(#49,#59)'), theirs: nested('IFC4', '(#49,#62)'), partial: nestBase('IFC4'),
      conflicts: [conflict('attribute', 77, 'IFCRELNESTS', 5, '(#49)', '(#49,#59)', '(#49,#62)')] };
  }
});

add({
  name: '37-complex-quantity',
  description: 'Base has a physical complex quantity (#78) of one length (#77). Each side adds a length to it, both at #79; ours is renumbered to #80. HasQuantities is a membership set in the schema, so the quantities merge as a set.',
  renumbered: pairs(79, 79, 80),
  build(base) {
    base.e.set(77, "IFCQUANTITYLENGTH('Width',$,$,200.,$)");
    base.e.set(78, "IFCPHYSICALCOMPLEXQUANTITY('Layer',$,(#77),'layer',$,$)");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    ours.e.set(79, "IFCQUANTITYLENGTH('Depth',$,$,50.,$)");
    setAttr(ours, 78, 2, '(#77,#79)');
    theirs.e.set(79, "IFCQUANTITYLENGTH('Height',$,$,3000.,$)");
    setAttr(theirs, 78, 2, '(#77,#79)');
    exp.e.set(79, theirs.e.get(79));
    exp.e.set(80, ours.e.get(79));
    setAttr(exp, 78, 2, '(#77,#79,#80)');
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '38-representation-items',
  description: 'Both sides add a solid to the body representation of wall 1 (#37), each at #77; ours is renumbered to #78. Items is a SET in the schema, but of geometry, which stays a value: two sides that each change a shape conflict instead of getting both shapes. The report shows each file\'s own ids, so both sides read #77.',
  renumbered: pairs(77, 77, 78),
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(77, 'IFCEXTRUDEDAREASOLID(#35,#14,#12,500.)');
    setAttr(ours, 37, 3, '(#36,#77)');
    theirs.e.set(77, 'IFCEXTRUDEDAREASOLID(#35,#14,#12,800.)');
    setAttr(theirs, 37, 3, '(#36,#77)');
    const part = clone(base);
    part.e.set(77, theirs.e.get(77));
    part.e.set(78, ours.e.get(77));
    return { ours, theirs, partial: part, conflicts: [conflict('attribute', 37, 'IFCSHAPEREPRESENTATION', 3, '(#36)', '(#36,#77)', '(#36,#77)')] };
  }
});

add({
  name: '39-header-conflict',
  description: 'Ours sets the view definition in FILE_DESCRIPTION to ReferenceView, theirs to CoordinationView. Two different changes to one header attribute are a conflict, and the conflict names the attribute as ISO 10303-21 does (description).',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.header[0] = "FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1')";
    theirs.header[0] = "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1')";
    return { ours, theirs, partial: clone(base), conflicts: [conflict('attribute', 'FILE_DESCRIPTION', 'FILE_DESCRIPTION', 0,
      "('ViewDefinition [DesignTransferView]')", "('ViewDefinition [ReferenceView]')", "('ViewDefinition [CoordinationView]')",
      null, null, 'header')] };
  }
});

add({
  name: '40-sparse-ids',
  renumbered: pairs(3000010, 3000012, 3000013),
  description: 'Base has a fourth wall at #3000000-#3000009, far above its other ids, as from an application that numbers its own instances from 3000000, and every file writes those ids first. Ours renames wall 4 and adds a property set for it, theirs renames wall 1 and adds one for it, both at #3000010-#3000012. Ours is renumbered to #3000013-#3000015, above the largest id of base and theirs. Ids far apart and out of order are matched like any others, and the output is in ascending order.',
  build(base) {
    wall(base.e, 3000000, 46, 'Wall 4', 0, 9000);
    setAttr(base, 60, 4, '(#39,#49,#59,#3000009)');
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 3000009, 2, "'Wall 4b'");
    pset(ours.e, 3000010, 47, 3000009, 'Ours');
    setAttr(theirs, 39, 2, "'Wall 1b'");
    pset(theirs.e, 3000010, 49, 39, 'Theirs');
    setAttr(exp, 3000009, 2, "'Wall 4b'");
    setAttr(exp, 39, 2, "'Wall 1b'");
    pset(exp.e, 3000010, 49, 39, 'Theirs');
    pset(exp.e, 3000013, 47, 3000009, 'Ours');
    // The high ids are the last lines of the canonical text; each input writes them first.
    const highFirst = (m) => text(m).replace(/(DATA;\n)([\s\S]*?\n)(#3000000=[\s\S]*?\n)(ENDSEC;)/, '$1$3$2$4');
    return { base, ours, theirs, expected: exp, baseText: highFirst(base), oursText: highFirst(ours), theirsText: highFirst(theirs) };
  }
});

add({
  name: '41-duplicate-globalid-in-base',
  description: 'Base already holds two walls with one GlobalId: wall 2 (#49) and a copy of it (#77-#86), as from a library that repeats its GlobalIds. Ours renames wall 2; theirs renames the copy and adds another copy (#87-#96) with the same GlobalId. Each pair of records with that GlobalId was already in an input (base, or the file of the side that kept wall 2), so the merge made no duplicate, and both changes and the addition merge (rules 9.6).',
  build(base) {
    wall(base.e, 77, 9, 'Wall 2 copy', 0, 9000);
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'Wall 2b'");
    setAttr(theirs, 86, 2, "'Wall 2 copy b'");
    wall(theirs.e, 87, 9, 'Wall 2 copy 2', 4000, 9000);
    setAttr(exp, 49, 2, "'Wall 2b'");
    setAttr(exp, 86, 2, "'Wall 2 copy b'");
    wall(exp.e, 87, 9, 'Wall 2 copy 2', 4000, 9000);
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '42-replaced-with-same-globalid',
  description: 'Ours renames wall 2 (#49); theirs deletes it and adds a new wall #77 with the same GlobalId on the same placement and shape, as a tool that writes an element anew. Deleted on one side and changed on the other is a conflict, and a record in conflict is not in the result, so the new wall makes no duplicate GlobalId conflict. The conflict names the new wall in duplicateIfKept instead: keeping ours\' wall 2 would leave two walls with one GlobalId (rules 9.1, 9.6).',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 49, 2, "'Wall 2b'");
    del(theirs, 49);
    theirs.e.set(77, `IFCWALL('${guid(9)}',#5,'Wall 2 new',$,$,#42,#48,$,.STANDARD.)`);
    setAttr(theirs, 60, 4, '(#39,#59,#77)');
    // Partial: wall 2 goes back to base, next to theirs' new wall with the same GlobalId (rules 9.3).
    const part = clone(theirs);
    part.e.set(49, base.e.get(49));
    return { ours, theirs, partial: part,
      conflicts: [conflict('delete-modify', 49, 'IFCWALL', null, base.e.get(49), ours.e.get(49), null, null, null, 'data',
        [{ id: 77, side: 'theirs', globalId: guid(9) }])] };
  }
});

add({
  name: '43-partly-renumbered',
  description: 'Theirs writes the walls, the space and the property sets anew at ids 100 higher (#130-#162 and #170-#176), as a tool that writes some elements anew, with every reference to them moved along; ours renames the project and the storey. Of the 17 GlobalIds that theirs shares with base, 8 sit at other ids: not more than half, so theirs is still an edit in place (rules 9.5). Its moved records read as deleted and added, and the merge takes them with ours\' changes. A ninth moved GlobalId would make it a conflict on the whole file, as in case 31.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 17, 2, "'Corpus project b'");
    setAttr(ours, 25, 2, "'Ground floor b'");
    const moving = (id) => (id >= 30 && id <= 59) || id === 61 || id === 62 || (id >= 70 && id <= 76);
    const up = (rec) => rec.replace(/#(\d+)/g, (m, n) => '#' + (moving(Number(n)) ? Number(n) + 100 : n));
    theirs.e = new Map(Array.from(theirs.e, ([id, rec]) => [moving(id) ? id + 100 : id, up(rec)]));
    const exp = clone(theirs);
    setAttr(exp, 17, 2, "'Corpus project b'");
    setAttr(exp, 25, 2, "'Ground floor b'");
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '44-ids-swapped-without-globalid',
  description: 'A limit of the method (rules 3): ours swaps the ids of the two points that place wall 1 (#30) and wall 2 (#40), with the placements that use them (#31, #41), so its model means what base means. Theirs adds wall 4 (#77-#79) on a placement at #30, wall 1\'s point in base. Points have no GlobalId, so nothing shows that ours renumbered them (rules 9.5), and the swap reads as four changed records. The merge takes them with theirs\' addition, without a conflict, and wall 4 ends up at wall 2\'s point. The same happens when an application gives a deleted id to a new record of the same class. Guards (rules 4.4) and the id floor (4.2) are the protection.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(30, base.e.get(40));
    ours.e.set(40, base.e.get(30));
    ours.e.set(31, 'IFCAXIS2PLACEMENT3D(#40,#12,#13)');
    ours.e.set(41, 'IFCAXIS2PLACEMENT3D(#30,#12,#13)');
    const wall4 = (m) => {
      m.e.set(77, 'IFCAXIS2PLACEMENT3D(#30,#12,#13)');
      m.e.set(78, 'IFCLOCALPLACEMENT(#24,#77)');
      m.e.set(79, `IFCWALL('${guid(18)}',#5,'Wall 4',$,$,#78,#38,$,.STANDARD.)`);
      setAttr(m, 60, 4, '(#39,#49,#59,#79)');
    };
    wall4(theirs);
    const exp = clone(ours);
    wall4(exp);
    return { ours, theirs, expected: exp };
  }
});

// Cases 45 to 52: values written in other forms, encodings and editions (rules 2.6 to 2.8, 5.2, 10.2, 10.3).
// esc() writes the expected output of a string with raw characters by hand, as 10.3 says for editions 1 and 2.
const esc = (s) => s.replace(/[^\x00-\x7f]+/g, (run) => '\\X2\\' + Array.from(run, (c) =>
  c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join('') + '\\X0\\');
// A text in a single-byte encoding: ASCII as it is, and the other characters by the given byte table.
const bytesOf = (s, table) => Buffer.from(Array.from(s, (c) => {
  if (c.charCodeAt(0) < 128) return c.charCodeAt(0);
  if (table[c] === undefined) throw new Error('no byte for ' + c);
  return table[c];
}));
const CP1252 = { 'ä': 0xe4, 'ö': 0xf6, 'å': 0xe5 };
const CP1250 = { 'ř': 0xf8, 'í': 0xed, 'č': 0xe8, 'ě': 0xec };
const CP1251 = { 'С': 0xd1, 'т': 0xf2, 'е': 0xe5, 'н': 0xed, 'а': 0xe0, 'П': 0xcf, 'р': 0xf0, 'г': 0xe3, 'о': 0xee,
  'д': 0xe4, 'к': 0xea };
const level = (m, v) => { m.header[0] = m.header[0].replace(/'[^']*'\)$/, `'${v}')`); };

add({
  name: '45-escape-forms',
  forms: true,
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'utf-8' }, edition: '2;1', reencoded: 0 },
  description: 'Base names wall 1 V\\X\\E4gg 1 and wall 2 V\\S\\dgg 2, two ways of writing Vägg. Theirs writes wall 1\'s name as V\\X2\\00E4\\X0\\gg 1 and wall 2\'s with a raw ä in UTF-8, the same values in other forms, and renames wall 3; ours gives wall 1 a description. A value written in another form is no change (rules 1, 2.8): the names stay as base wrote them, and the two real changes merge (5.2).',
  build(base) {
    setAttr(base, 39, 2, "'V\\X\\E4gg 1'");
    setAttr(base, 49, 2, "'V\\S\\dgg 2'");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(theirs, 39, 2, "'V\\X2\\00E4\\X0\\gg 1'");
    setAttr(theirs, 49, 2, "'Vägg 2'");
    setAttr(theirs, 59, 2, "'Wall 3b'");
    setAttr(ours, 39, 3, "'Ours'");
    setAttr(exp, 39, 3, "'Ours'");
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '46-windows-1252',
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'windows-1252' }, edition: '2;1', reencoded: 2 },
  description: 'Theirs comes from an older exporter that writes raw bytes in Windows-1252: it renames wall 1 to Vägg 1 and calls the space Förråd, with ä as byte E4, ö as F6 and å as E5; ours renames wall 2. Theirs is read as Windows-1252, scored from its letters (rules 2.6, 2.7), and the output, of edition 1 like the inputs, writes the two strings with \\X2\\ (10.3).',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(theirs, 39, 2, "'Vägg 1'");
    setAttr(theirs, 62, 7, "'Förråd'");
    setAttr(ours, 49, 2, "'Wall 2b'");
    setAttr(exp, 39, 2, "'" + esc('Vägg 1') + "'");
    setAttr(exp, 62, 7, "'" + esc('Förråd') + "'");
    setAttr(exp, 49, 2, "'Wall 2b'");
    return { ours, theirs, expected: exp, theirsText: bytesOf(text(theirs), CP1252) };
  }
});

add({
  name: '47-nfc-nfd',
  forms: true,
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'ascii' }, edition: '2;1', reencoded: 0 },
  description: 'Base calls the space F\\X2\\00F6\\X0\\rr\\X2\\00E5\\X0\\d (Förråd with ö and å as single characters, Unicode NFC); theirs writes it as Fo\\X2\\0308\\X0\\rra\\X2\\030A\\X0\\d, with o and a followed by combining marks (NFD), which is canonically the same text. Ours renames the space to 102. Strings compare in NFC (rules 2.8): theirs changed nothing, and base\'s form stays.',
  build(base) {
    setAttr(base, 62, 7, "'F\\X2\\00F6\\X0\\rr\\X2\\00E5\\X0\\d'");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(theirs, 62, 7, "'Fo\\X2\\0308\\X0\\rra\\X2\\030A\\X0\\d'");
    setAttr(ours, 62, 2, "'102'");
    setAttr(exp, 62, 2, "'102'");
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '48-number-forms',
  forms: true,
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'ascii' }, edition: '2;1', reencoded: 0 },
  description: 'Theirs writes numbers and references of base in other forms with the same values: wall 1\'s point as (0.0,0.E0,-0.), its depth 2500. as 2.5E3, the placement\'s references as #030 and #013, and the context\'s dimension 3 as 03. Ours moves wall 2\'s point. Reals compare as binary64 values, integers and references by value (rules 2.8): only ours changed something, and base\'s forms stay.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    theirs.e.set(30, 'IFCCARTESIANPOINT((0.0,0.E0,-0.))');
    theirs.e.set(36, 'IFCEXTRUDEDAREASOLID(#35,#14,#12,2.5E3)');
    theirs.e.set(31, 'IFCAXIS2PLACEMENT3D(#030,#12,#013)');
    setAttr(theirs, 15, 2, '03');
    ours.e.set(40, 'IFCCARTESIANPOINT((0.,3100.,0.))');
    exp.e.set(40, 'IFCCARTESIANPOINT((0.,3100.,0.))');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '49-lowest-edition',
  stats: { encodings: { base: 'ascii', ours: 'utf-8', theirs: 'ascii' }, edition: '3;1', reencoded: 1 },
  description: 'Base and ours are of edition 3 (4;1), and ours renames wall 1 to Vägg 1 with a raw ä in UTF-8, which edition 3 allows. Theirs is of edition 2 (3;1) and renames wall 2. The output follows the lowest edition among the inputs, 3;1, so that every program that reads the inputs reads it (rules 10.2), and writes ours\' name with \\X2\\ (10.3).',
  build(base) {
    level(base, '4;1');
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    level(theirs, '3;1');
    setAttr(ours, 39, 2, "'Vägg 1'");
    setAttr(theirs, 49, 2, "'Wall 2b'");
    level(exp, '3;1');
    setAttr(exp, 39, 2, "'" + esc('Vägg 1') + "'");
    setAttr(exp, 49, 2, "'Wall 2b'");
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '50-equal-in-other-forms',
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'ascii' }, edition: '2;1', reencoded: 0 },
  description: 'Both sides rename wall 3 to Vägg 3, ours as V\\X\\E4gg 3 and theirs as V\\S\\dgg 3, and both make its depth 3000, ours as 3000. and theirs as 3.E3. Equal changes in different texts are no conflict, and the result is written in the fixed form (rules 5.2, 10.3): the ä as \\X2\\00E4\\X0\\ and the depth as 3000.',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 59, 2, "'V\\X\\E4gg 3'");
    setAttr(theirs, 59, 2, "'V\\S\\dgg 3'");
    ours.e.set(56, 'IFCEXTRUDEDAREASOLID(#55,#14,#12,3000.)');
    theirs.e.set(56, 'IFCEXTRUDEDAREASOLID(#55,#14,#12,3.E3)');
    setAttr(exp, 59, 2, "'V\\X2\\00E4\\X0\\gg 3'");
    exp.e.set(56, 'IFCEXTRUDEDAREASOLID(#55,#14,#12,3000.)');
    return { ours, theirs, expected: exp };
  }
});

add({
  name: '51-windows-1250',
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'windows-1250' }, edition: '2;1', reencoded: 2 },
  description: 'Theirs is written in Windows-1250 by an older exporter and renames wall 1 to Příčka 1 and wall 2 to Stěna 2 in Czech; ours renames wall 3. In Windows-1252 the same bytes would read as Pøíèka and Stìna, letters that no one language has together; in Windows-1250 they are Czech, so the score chooses it (rules 2.7), and the output writes both names with \\X2\\ (10.3).',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(theirs, 39, 2, "'Příčka 1'");
    setAttr(theirs, 49, 2, "'Stěna 2'");
    setAttr(ours, 59, 2, "'Wall 3b'");
    setAttr(exp, 39, 2, "'" + esc('Příčka 1') + "'");
    setAttr(exp, 49, 2, "'" + esc('Stěna 2') + "'");
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { ours, theirs, expected: exp, theirsText: bytesOf(text(theirs), CP1250) };
  }
});

add({
  name: '52-windows-1251',
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'windows-1251' }, edition: '2;1', reencoded: 2 },
  description: 'Theirs is written in Windows-1251 and renames wall 1 to Стена 1 and wall 2 to Перегородка 2 in Russian; ours renames wall 3. Read as a Latin encoding the bytes give letters of no one language, and read as KOI8-R they give words that switch from lower to upper case; in Windows-1251 they are Russian words, so the score chooses it (rules 2.7), and the output writes both names with \\X2\\ (10.3).',
  build(base) {
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(theirs, 39, 2, "'Стена 1'");
    setAttr(theirs, 49, 2, "'Перегородка 2'");
    setAttr(ours, 59, 2, "'Wall 3b'");
    setAttr(exp, 39, 2, "'" + esc('Стена 1') + "'");
    setAttr(exp, 49, 2, "'" + esc('Перегородка 2') + "'");
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { ours, theirs, expected: exp, theirsText: bytesOf(text(theirs), CP1251) };
  }
});

add({
  name: '53-edition-latest',
  options: { edition: 'latest' },
  stats: { encodings: { base: 'ascii', ours: 'utf-8', theirs: 'ascii' }, edition: '4;1', reencoded: 0 },
  description: 'The inputs are of edition 1 (2;1). Base names wall 1 V\\S\\dgg 1; ours renames wall 2 to Vägg 2 with a raw ä in UTF-8, and theirs renames wall 3. With the option edition latest the output is of edition 3, 4;1 (rules 10.2): ours\' raw ä stays raw, which edition 3 allows, and base\'s V\\S\\dgg 1 stays as it was written (10.3).',
  build(base) {
    setAttr(base, 39, 2, "'V\\S\\dgg 1'");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'Vägg 2'");
    setAttr(theirs, 59, 2, "'Wall 3b'");
    level(exp, '4;1');
    setAttr(exp, 49, 2, "'Vägg 2'");
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '54-strings-escapedutf8',
  options: { strings: 'escapedutf8' },
  stats: { encodings: { base: 'ascii', ours: 'utf-8', theirs: 'utf-8' }, edition: '4;1', reencoded: 3 },
  description: 'The inputs are of edition 3 (4;1). Base names wall 1 V\\S\\dgg 1; ours renames wall 2 to Vägg 2 and theirs calls the space Förråd, both with raw characters in UTF-8. With the option strings escapedutf8 every string with a character from U+0080 is written again from its value with \\X2\\ (rules 10.3), also base\'s V\\S\\dgg 1, which no side changed: the file is ASCII, and the edition stays 4;1.',
  build(base) {
    level(base, '4;1');
    setAttr(base, 39, 2, "'V\\S\\dgg 1'");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'Vägg 2'");
    setAttr(theirs, 62, 7, "'Förråd'");
    setAttr(exp, 39, 2, "'" + esc('Vägg 1') + "'");
    setAttr(exp, 49, 2, "'" + esc('Vägg 2') + "'");
    setAttr(exp, 62, 7, "'" + esc('Förråd') + "'");
    return { base, ours, theirs, expected: exp };
  }
});

add({
  name: '55-strings-rawutf8',
  options: { strings: 'rawutf8' },
  stats: { encodings: { base: 'ascii', ours: 'ascii', theirs: 'ascii' }, edition: '4;1', reencoded: 2 },
  description: 'Base and ours are of edition 2 (3;1) and theirs of edition 1 (2;1). Base names wall 1 V\\X2\\00E4\\X0\\gg 1, ours renames wall 2 to St\\X2\\011B\\X0\\na 2 (Stěna 2), and theirs renames wall 3. With the option strings rawutf8 every string with an escape is written again with raw characters in UTF-8, also base\'s, which no side changed, and since only edition 3 allows raw characters, the output is of edition 3, 4;1 (rules 10.2, 10.3).',
  build(base) {
    level(base, '3;1');
    setAttr(base, 39, 2, "'V\\X2\\00E4\\X0\\gg 1'");
    const ours = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(ours, 49, 2, "'St\\X2\\011B\\X0\\na 2'");
    level(theirs, '2;1');
    setAttr(theirs, 59, 2, "'Wall 3b'");
    level(exp, '4;1');
    setAttr(exp, 39, 2, "'Vägg 1'");
    setAttr(exp, 49, 2, "'Stěna 2'");
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { base, ours, theirs, expected: exp };
  }
});

// A side written anew, with every id reversed within the same ids (the smallest becomes the largest), as an export that
// numbers everything in another order; references move along. Rules 14 aligns it to base before the merge.
function rewrittenAnew(m) {
  const ids = Array.from(m.e.keys()).sort((a, b) => a - b), to = new Map(ids.map((id, i) => [id, ids[ids.length - 1 - i]]));
  const move = (rec) => rec.replace(/#(\d+)/g, (s, n) => '#' + (to.has(Number(n)) ? to.get(Number(n)) : n));
  return { header: m.header.slice(), e: new Map(ids.map((id) => [to.get(id), move(m.e.get(id))])) };
}

add({
  name: '56-align-written-anew',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 50, loose: 0 }, unpaired: { base: 0, side: 0 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 76 },
  description: 'Ours was exported anew: every id is reversed within the same ids, and it renames wall 1; theirs renames wall 2. Merged as it is, ours is a conflict on the whole file (rules 9.5, case 31). Aligned to base first (rules 14), every record of ours pairs with its base record, through its GlobalId or through the references of a paired record, and both renames merge at base\'s ids.',
  build(base) {
    const edited = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(edited, 39, 2, "'Wall 1b'");
    setAttr(theirs, 49, 2, "'Wall 2b'");
    setAttr(exp, 39, 2, "'Wall 1b'");
    setAttr(exp, 49, 2, "'Wall 2b'");
    return { ours: rewrittenAnew(edited), theirs, expected: exp };
  }
});

add({
  name: '57-align-moved-point',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 49, loose: 0 }, unpaired: { base: 1, side: 1 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 77 },
  description: 'Ours was exported anew as in case 56 and moves wall 1\'s point #30; theirs moves the same point elsewhere. A record whose own text changed pairs only through a GlobalId, which a point has not (rules 14.4): ours\' point stays unpaired and gets the new id #77, and its placement #31 refers to it. The merge then reads #30 as deleted by ours and changed by theirs, a conflict, never a silent merge of the two moves. The partial output keeps base\'s point, and ours\' placement on its new point.',
  build(base) {
    const edited = clone(base), theirs = clone(base);
    edited.e.set(30, 'IFCCARTESIANPOINT((10.,0.,0.))');
    theirs.e.set(30, 'IFCCARTESIANPOINT((20.,0.,0.))');
    const part = clone(base);
    part.e.set(31, 'IFCAXIS2PLACEMENT3D(#77,#12,#13)');
    part.e.set(77, 'IFCCARTESIANPOINT((10.,0.,0.))');
    return { ours: rewrittenAnew(edited), theirs, partial: part,
      conflicts: [conflict('delete-modify', 30, 'IFCCARTESIANPOINT', null, base.e.get(30), null, theirs.e.get(30))] };
  }
});

add({
  name: '58-align-duplicate-globalid',
  align: 'ours',
  alignStats: { pairs: { globalId: 15, references: 47, loose: 0 }, unpaired: { base: 5, side: 5 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 81 },
  description: 'Ours was exported anew as in case 56 and gives the space\'s property set #75 the GlobalId of the wall\'s property set #72, so that one GlobalId begins two records in ours; theirs renames wall 3. A GlobalId that begins two records in a file pairs none of them (rules 14.1), and their properties, which only they refer to, stay unpaired too: ours\' five records get new ids #77 to #81 in ascending order of their ids in ours, and the two relationships refer to them. The duplicate was ours\' own, so the merge leaves it alone (rules 9.6).',
  build(base) {
    const edited = clone(base), theirs = clone(base), exp = clone(base);
    setAttr(edited, 75, 0, "'" + guid(14) + "'");
    setAttr(theirs, 59, 2, "'Wall 3b'");
    // In ours the reversed ids put #75 first, then #74, #72, #71 and #70.
    del(exp, 70, 72);
    del(exp, 74, 75);
    exp.e.set(77, base.e.get(75).replace(guid(16), guid(14)).replace('#74', '#78'));
    exp.e.set(78, base.e.get(74));
    exp.e.set(79, base.e.get(72).replace('(#70,#71)', '(#81,#80)'));
    exp.e.set(80, base.e.get(71));
    exp.e.set(81, base.e.get(70));
    setAttr(exp, 73, 5, '#79');
    setAttr(exp, 76, 5, '#77');
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { ours: rewrittenAnew(edited), theirs, expected: exp };
  }
});

add({
  name: '59-align-blocked',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 49, loose: 0 }, unpaired: { base: 1, side: 2 }, blocked: { base: 1, side: 0 }, contradicted: 0, maxId: 802 },
  description: 'Ours was exported anew as in case 56 and writes the shared direction #12 as two copies: wall 2\'s placement #41 refers to a copy of its own. The records that refer to #12 then propose it with two different records of ours, so #12 is blocked and pairs with neither (rules 14.2): both copies get new ids, #801 for wall 2\'s and #802 for the other, and the records that refer to them change only in their references. Theirs renames wall 3, and the merge takes both sides.',
  build(base) {
    const edited = clone(base), theirs = clone(base), exp = clone(base);
    edited.e.set(800, 'IFCDIRECTION((0.,0.,1.))');
    edited.e.set(41, 'IFCAXIS2PLACEMENT3D(#40,#800,#13)');
    setAttr(theirs, 59, 2, "'Wall 3b'");
    del(exp, 12);
    for (const id of [14, 31, 36, 46, 51, 56]) exp.e.set(id, base.e.get(id).replace('#12', '#802'));
    exp.e.set(41, 'IFCAXIS2PLACEMENT3D(#40,#801,#13)');
    exp.e.set(801, 'IFCDIRECTION((0.,0.,1.))');
    exp.e.set(802, 'IFCDIRECTION((0.,0.,1.))');
    setAttr(exp, 59, 2, "'Wall 3b'");
    return { ours: rewrittenAnew(edited), theirs, expected: exp };
  }
});

add({
  name: '60-align-loose',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 50, loose: 1 }, unpaired: { base: 2, side: 2 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 84 },
  description: 'Base has three styled items that nothing refers to: #80 for wall 1\'s solid, and #81 and #82, two equal ones for wall 2\'s. Ours was exported anew as in case 56; theirs names the styled item #80. Loose records pair by their text with the references through the pairs (rules 14.3): #80 is the only one of its kind in each file and pairs, so theirs\' change lands on it; #81 and #82 are two of a kind and pair with nothing, so ours writes them at the new ids #83 and #84 and the merge reads them as deleted and added.',
  build(base) {
    for (const [id, rec] of [[80, 'IFCSTYLEDITEM(#36,(),$)'], [81, 'IFCSTYLEDITEM(#46,(),$)'], [82, 'IFCSTYLEDITEM(#46,(),$)']]) base.e.set(id, rec);
    const theirs = clone(base), exp = clone(base);
    theirs.e.set(80, "IFCSTYLEDITEM(#36,(),'Styled')");
    exp.e.set(80, "IFCSTYLEDITEM(#36,(),'Styled')");
    del(exp, 81, 82);
    exp.e.set(83, 'IFCSTYLEDITEM(#46,(),$)');
    exp.e.set(84, 'IFCSTYLEDITEM(#46,(),$)');
    return { base, ours: rewrittenAnew(base), theirs, expected: exp };
  }
});

add({
  name: '61-align-reused-id',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 49, loose: 0 }, unpaired: { base: 1, side: 3 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 81 },
  description: 'An edit in place that gives a deleted id out again, as a writer that numbers from the largest id does: ours takes the property value #74 out of the space\'s property set and adds a property set for wall 2 with a new value, which it writes at the freed id #74; theirs changes base\'s #74. Merged as it is, #74 reads as one record changed on both sides (rules 3). Aligned first (rules 14), ours\' #74 is named by no paired record, so it stays unpaired and moves to #79 with the new property set and relationship (#80, #81): the merge then sees base\'s #74 deleted by ours and changed by theirs, a conflict that says what happened. A guard (rules 4.4) prevents the reuse in the first place.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    setAttr(ours, 75, 4, '()');
    ours.e.set(74, "IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.T.),$)");
    ours.e.set(77, `IFCPROPERTYSET('${guid(90)}',#5,'Pset_WallCommon',$,(#74))`);
    ours.e.set(78, `IFCRELDEFINESBYPROPERTIES('${guid(91)}',#5,$,$,(#49),#77)`);
    theirs.e.set(74, "IFCPROPERTYSINGLEVALUE('Reference',$,IFCIDENTIFIER('S2'),$)");
    // Partial: base's #74 stays, with ours' other changes at their aligned ids (rules 9.3).
    const part = clone(base);
    setAttr(part, 75, 4, '()');
    part.e.set(79, "IFCPROPERTYSINGLEVALUE('LoadBearing',$,IFCBOOLEAN(.T.),$)");
    part.e.set(80, `IFCPROPERTYSET('${guid(90)}',#5,'Pset_WallCommon',$,(#79))`);
    part.e.set(81, `IFCRELDEFINESBYPROPERTIES('${guid(91)}',#5,$,$,(#49),#80)`);
    return { ours, theirs, partial: part,
      conflicts: [conflict('delete-modify', 74, 'IFCPROPERTYSINGLEVALUE', null, base.e.get(74), null, theirs.e.get(74))] };
  }
});

add({
  name: '62-align-swapped-ids',
  align: 'ours',
  alignStats: { pairs: { globalId: 17, references: 50, loose: 0 }, unpaired: { base: 0, side: 0 }, blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 76 },
  description: 'Case 44 with ours aligned first: ours swaps the ids of wall 1\'s and wall 2\'s points and placements, and theirs adds wall 4 on a placement at #30, wall 1\'s point in base. Merged as it is, wall 4 ends up at wall 2\'s point without a conflict (case 44). Aligned (rules 14), each placement of ours is paired with base\'s through its wall, and each point through its placement, so the swap is undone: ours is base again, and wall 4 stands at wall 1\'s point, as theirs meant.',
  build(base) {
    const ours = clone(base), theirs = clone(base);
    ours.e.set(30, base.e.get(40));
    ours.e.set(40, base.e.get(30));
    ours.e.set(31, 'IFCAXIS2PLACEMENT3D(#40,#12,#13)');
    ours.e.set(41, 'IFCAXIS2PLACEMENT3D(#30,#12,#13)');
    theirs.e.set(77, 'IFCAXIS2PLACEMENT3D(#30,#12,#13)');
    theirs.e.set(78, 'IFCLOCALPLACEMENT(#24,#77)');
    theirs.e.set(79, `IFCWALL('${guid(18)}',#5,'Wall 4',$,$,#78,#38,$,.STANDARD.)`);
    setAttr(theirs, 60, 4, '(#39,#49,#59,#79)');
    return { ours, theirs, expected: clone(theirs) };
  }
});

// What ifcmerge does with each case, as its reference results show (corpus/README.md), and why we differ where we do.
const IFCMERGE = {
  '09-renumber-references': 'ifcmerge also rewrites #77 inside a string (\'Next to #77\' becomes \'Next to #86\'). Strings are data and are never rewritten (rules 4.3).',
  '10-multiline-escapes': 'ifcmerge reads entities line by line: it writes #39 twice (the merged line and the original lines over several lines) and loses theirs\' tag. ISO 10303-21 lets a record span lines (rules 2.2).',
  '11-header-change': 'ifcmerge writes base\'s header and drops both sides\' header changes, so a changed view definition or schema on one side would be lost silently. The header merges attribute by attribute (rules 8).',
  '13-whitespace-only': 'ifcmerge reads the reformatted records of theirs as deleted and fails. Whitespace, comments and line breaks are not changes (rules 2.4).',
  '20-identical-additions': 'ifcmerge renumbers ours\' identical copy and writes the property set twice, with the same GlobalIds. An addition made identically on both sides is written once (rules 4.2).',
  '21-type-change-one-side': 'ifcmerge fails on every class change, also one that only one side made (class_changed). A class change on one side is taken when the record keeps its GlobalId, as here (rules 5.1).',
  '23-header-text-order': 'ifcmerge writes base\'s header and drops both sides\' time stamps, as in case 11. The header merges attribute by attribute, and of two changed time stamps the greater is taken (rules 8).',
  '28-complex-record': 'ifcmerge merges and writes the complex record as #80=(), so the curve is lost without a conflict. A complex record is one value, and two different changes to it are a conflict on the entity (rules 2.5, 5.2).',
  '29-guard-floor': 'ifcmerge renumbers ours\' guard with its other additions, so the guard moves from #201 to #204, and writes it although the result goes higher. Guards are taken out of the merge, raise the floor for new ids, and are written only where needed, never moved (rules 4.4).',
  '30-two-guards': 'ifcmerge writes both guards and moves ours\' from #201 to #276. Only the highest guard is kept, unchanged and at its id (rules 4.4).',
  '31-rewritten': 'ifcmerge reads the moved ids as deletions and changes and fails on them one by one (delete-modify and references to deleted instances). A side written anew is one conflict on the whole file (rules 9.5).',
  '32-schema-change': 'ifcmerge merges and writes base\'s schema, so ours\' change of schema is dropped without a word. A schema change is a conflict on the whole file (rules 8, 9.5).',
  '33-globalid-change': 'ifcmerge merges and takes ours\' new GlobalId for wall 2. A GlobalId changed on one side reads as another instance on the same id: a conflict on the entity (rules 5.1).',
  '34-duplicate-globalid': 'ifcmerge merges and writes both walls with the same GlobalId, which is not valid IFC. Two records from different sides with one GlobalId are a conflict (rules 9.6).',
  '35-nests-ifc2x3': 'ifcmerge fails on the members of the nesting relationship. In IFC2X3 IfcRelNests.RelatedObjects is a SET, a membership set, so the two additions merge (rules 5.4).',
  '37-complex-quantity': 'ifcmerge fails on the quantities of the physical complex quantity. HasQuantities is a membership set in the schema, so the two additions merge (rules 5.4).',
  '45-escape-forms': 'ifcmerge compares values as they are written: it takes theirs\' V\\X2\\00E4\\X0\\gg 1 and raw Vägg 2 as changes and writes them. A value written in another form is no change, and base\'s text stays (rules 1, 2.8, 5.2).',
  '46-windows-1252': 'ifcmerge writes theirs\' raw Windows-1252 bytes as they are, in a file of edition 1, which allows only ASCII. The output is UTF-8 and writes the two names with \\X2\\ (rules 2.6, 10.3).',
  '47-nfc-nfd': 'ifcmerge takes theirs\' decomposed form (NFD) as a change and writes it. Strings compare in NFC, so theirs changed nothing, and base\'s form stays (rules 2.8).',
  '48-number-forms': 'ifcmerge takes theirs\' other forms of the point, the references and the dimension as changes and writes them; it keeps the depth as 2500. Numbers and references compare by value, so theirs changed nothing (rules 2.8).',
  '49-lowest-edition': 'ifcmerge writes base\'s header, of edition 3 (4;1), with ours\' raw ä, so a reader of theirs\' edition 2 may not read it. The output follows the lowest edition among the inputs, 3;1, and writes the ä with \\X2\\ (rules 10.2, 10.3).',
  '51-windows-1250': 'ifcmerge writes theirs\' raw Windows-1250 bytes as they are, in a file of edition 1. The encoding is scored from the letters, and the output writes the Czech names with \\X2\\ (rules 2.6, 2.7, 10.3).',
  '52-windows-1251': 'ifcmerge writes theirs\' raw Windows-1251 bytes as they are, in a file of edition 1. The encoding is scored from the letters, and the output writes the Russian names with \\X2\\ (rules 2.6, 2.7, 10.3).',
  '50-equal-in-other-forms': 'ifcmerge compares values as they are written, so the two sides\' equal changes in other forms (V\\X\\E4gg 3 and V\\S\\dgg 3, 3000. and 3.E3) are two attribute conflicts. Values compare in their normalized form, and equal changes are written in the fixed form (rules 2.8, 5.2, 10.3).',
  '39-header-conflict': 'ifcmerge merges and writes base\'s header, as in case 11, so both sides\' view definitions are dropped without a word. Two different changes to one header attribute are a conflict (rules 8).'
};
// Cases without a reference result from ifcmerge, and why.
const NO_REFERENCE = {
  '22-id-floor': 'ifcmerge has no id floor, so it cannot be run on this case as it is meant.',
  '27-renumber-theirs': 'ifcmerge is run in its default priority, which renumbers ours; this case needs the other one.',
  ...Object.fromEntries(['53-edition-latest', '54-strings-escapedutf8', '55-strings-rawutf8'].map((n) =>
    [n, 'ifcmerge has no choice of the edition or of the form of strings, so it cannot be run on this case as it is meant.'])),
  ...Object.fromEntries(['56-align-written-anew', '57-align-moved-point', '58-align-duplicate-globalid', '59-align-blocked', '60-align-loose',
    '61-align-reused-id', '62-align-swapped-ids'].map((n) =>
    [n, 'The case aligns ours to base before the merge (rules 14), which ifcmerge does not do, so it cannot be run on this case as it is meant.']))
};

fs.mkdirSync(OUT, { recursive: true });
for (const c of cases) {
  const r = c.build(baseModel());
  const dir = path.join(OUT, c.name);
  fs.mkdirSync(dir, { recursive: true });
  const base = r.base || baseModel();
  fs.writeFileSync(path.join(dir, 'base.ifc'), r.baseText || text(base));
  fs.writeFileSync(path.join(dir, 'ours.ifc'), r.oursText || text(r.ours));
  fs.writeFileSync(path.join(dir, 'theirs.ifc'), r.theirsText || text(r.theirs));
  const merged = !!r.expected;
  const ifcmerge = NO_REFERENCE[c.name] ? { agrees: null, reason: NO_REFERENCE[c.name] }
    : IFCMERGE[c.name] ? { agrees: false, reason: IFCMERGE[c.name] } : { agrees: true };
  const info = { name: c.name, description: c.description, expected: merged ? 'merged' : 'conflict',
    conflicts: merged ? [] : r.conflicts };
  if (r.resolved) info.resolved = r.resolved;
  Object.assign(info, { renumbered: c.renumbered || [], ifcmerge });
  if (c.options) info.options = c.options;
  // align: the side aligned to base before the merge, and alignStats what align reports (rules 14).
  if (c.align) { info.align = c.align; info.alignStats = c.alignStats; }
  // What the result says of the inputs' encodings, the output's edition and the strings written again (rules 13);
  // forms: values written in other forms, which the checks of merge(base, x, base) = x do not cover.
  if (c.stats) info.stats = c.stats;
  if (c.forms) info.forms = true;
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(info, null, 2) + '\n');
  const expPath = path.join(dir, 'expected.ifc');
  if (merged) fs.writeFileSync(expPath, text(r.expected));
  else if (fs.existsSync(expPath)) fs.unlinkSync(expPath);
  // Every case that fails on conflicts not on the whole file states its partial output (rules 9.3).
  const whole = !merged && r.conflicts.some((k) => k.kind === 'file');
  if (!merged && !whole && !r.partial) throw new Error(c.name + ': no partial output stated');
  const partPath = path.join(dir, 'partial.ifc');
  if (r.partial) fs.writeFileSync(partPath, text(r.partial));
  else if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
}
console.log('wrote ' + cases.length + ' cases to ' + OUT);
