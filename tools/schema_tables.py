"""
Writes the schema tables into src/ifcmerge.js and python/ifcmerge_py/core.py, from buildingSMART's EXPRESS schemas:
the set attributes (docs/rules.md 5.4) and the attribute names (docs/rules.md 9.1).

    python -I tools/schema_tables.py IFC2X3=<IFC2X3_TC1.exp> IFC4=<IFC4_ADD2_TC1.exp> IFC4X3=<IFC4X3_ADD2.exp> [--check]

The schema files are read only and never checked in: IFC2X3_TC1.exp and IFC4_ADD2_TC1.exp are in reference_schemas/
of github.com/buildingSMART/IFC4.3.x-development, and the IFC 4.3 file in annex A of its documentation. The tables are
facts taken from them, with the source named in the generated code.

The set tables hold, for every entity that can have instances, the indexes of its attributes, inherited ones first,
that are membership sets (rules 5.4): a SET or a BAG, directly, through a defined type or through a SELECT with such a
member, that is

- an attribute of a relationship: a subtype of IfcRelationship, or an entity whose name ends with RELATIONSHIP; or
- a set of properties, quantities, property templates, material constituents or property set definitions (subtypes of
  IfcProperty, IfcPhysicalQuantity, IfcPropertyTemplate, IfcMaterialConstituent or IfcPropertySetDefinition), or of
  layered items (IfcLayeredItem).

Sets of geometry, topology, styles, units and the like stay values: two sides that replace a member would otherwise get
both.

The names are one table for the three schemas: per entity its parent and the names of its own explicit attributes,
with a digit first that says which schemas have that line (1 IFC2X3, 2 IFC4, 4 IFC4X3, added up). A redeclared
attribute keeps its inherited name and place, so it is not listed again. Every entity has a line, also one without a
parent or attributes, and every parent must be declared, so that a missing line makes a type unknown instead of
shifting its names.

With --check nothing is written, and the exit code says whether the files hold the tables these schemas give.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGETS = {
    ROOT / 'src' / 'ifcmerge.js': ('  // BEGIN SCHEMA TABLES', '  // END SCHEMA TABLES', 'js'),
    ROOT / 'python' / 'ifcmerge_py' / 'core.py': ('# BEGIN SCHEMA TABLES', '# END SCHEMA TABLES', 'py'),
}
KEYS = ('IFC2X3', 'IFC4', 'IFC4X3')
FAMILIES = ('IFCPROPERTY', 'IFCPHYSICALQUANTITY', 'IFCPROPERTYTEMPLATE', 'IFCMATERIALCONSTITUENT',
            'IFCPROPERTYSETDEFINITION')
LAYERED = 'IFCLAYEREDITEM'

_COMMENT = re.compile(r'\(\*.*?\*\)', re.S)
_SCHEMA = re.compile(r'\bSCHEMA\s+(\w+)\s*;')
_TYPE = re.compile(r'\bTYPE\s+(\w+)\s*=\s*(.*?);.*?\bEND_TYPE\s*;', re.S)
_ENTITY = re.compile(r'\bENTITY\s+(\w+)(.*?)\bEND_ENTITY\s*;', re.S)
_PARENT = re.compile(r'\bSUBTYPE\s+OF\s*\(\s*(\w+)\s*\)')
_SECTION = re.compile(r'^\s*(DERIVE|INVERSE|UNIQUE|WHERE)\b', re.M)
_AGGREGATE = re.compile(r'^(SET|BAG|LIST|ARRAY)\s*\[[^\]]*\]\s*OF\s+(?:UNIQUE\s+)?(\w+)', re.S)


def redeclared(left: str) -> bool:
    return left.upper().startswith('SELF\\')


class Schema:
    def __init__(self, path: Path):
        text = _COMMENT.sub(' ', path.read_text('utf-8', errors='replace'))
        self.name = _SCHEMA.search(text).group(1)
        self.file = path.name
        self.types = {m.group(1).upper(): ' '.join(m.group(2).split()) for m in _TYPE.finditer(text)}
        self.entities = {}
        for m in _ENTITY.finditer(text):
            name, body = m.group(1).upper(), m.group(2)
            head, _, rest = body.partition(';')
            parent = _PARENT.search(head)
            section = _SECTION.search(rest)
            explicit = rest[:section.start()] if section else rest
            own = []
            for stmt in explicit.split(';'):
                if ':' in stmt:
                    left, kind = stmt.split(':', 1)
                    own.append((' '.join(left.split()), ' '.join(kind.split())))
            abstract = re.search(r'\bABSTRACT\b', head) is not None
            self.entities[name] = (abstract, parent.group(1).upper() if parent else None, own)
        self._attrs = {}

    def attributes(self, name):
        """The explicit attributes of an entity, inherited ones first; a redeclared attribute keeps its place."""
        if name not in self._attrs:
            _, parent, own = self.entities[name]
            attrs = list(self.attributes(parent)) if parent else []
            for left, kind in own:
                if redeclared(left):
                    short = left.split('.')[-1].upper()
                    at = next(i for i, (n, _) in enumerate(attrs) if n.upper() == short)
                    attrs[at] = (attrs[at][0], kind)
                else:
                    attrs.append((left, kind))
            self._attrs[name] = attrs
        return self._attrs[name]

    def is_a(self, name, families):
        while name is not None:
            if name in families:
                return True
            name = self.entities[name][1] if name in self.entities else None
        return False

    def set_members(self, kind, seen=()):
        """The member types of the SETs and BAGs that an attribute of this type can hold, or [] when it holds none."""
        kind = re.sub(r'^OPTIONAL\s+', '', kind.strip())
        m = _AGGREGATE.match(kind)
        if m:
            return [m.group(2).upper()] if m.group(1) in ('SET', 'BAG') else []
        name = kind.split()[0].upper() if kind else ''
        if name not in self.types or name in seen:
            return []
        under = self.types[name]
        select = re.search(r'\bSELECT\s*\((.*?)\)', under, re.S)
        if select:
            return [x for member in select.group(1).split(',') for x in self.set_members(member, seen + (name,))]
        return self.set_members(under, seen + (name,))

    def table(self) -> dict:
        """Entity name -> indexes of its membership sets, for the entities that can have instances."""
        out = {}
        for name, (abstract, _, _) in sorted(self.entities.items()):
            if abstract:
                continue
            relationship = self.is_a(name, ('IFCRELATIONSHIP',)) or name.endswith('RELATIONSHIP')
            found = []
            for i, (_, kind) in enumerate(self.attributes(name)):
                members = self.set_members(kind)
                if members and (relationship or any(m == LAYERED or self.is_a(m, FAMILIES) for m in members)):
                    found.append(i)
            if found:
                out[name] = found
        return out

    def name_lines(self) -> list:
        """'ENTITY:PARENT:Name,Name' for every entity, so that a type whose parent is missing reads as unknown."""
        out = []
        for name, (_, parent, own) in sorted(self.entities.items()):
            if parent is not None and parent not in self.entities:
                raise ValueError(f'{self.file}: {name} is a subtype of {parent}, which the schema does not declare')
            names = [left for left, _ in own if not redeclared(left)]
            out.append(f"{name}:{parent or ''}:{','.join(names)}")
        return out


def encoded(t: dict) -> list:
    return [f"{name}:{','.join(map(str, found))}" for name, found in sorted(t.items())]


def names(schemas: dict) -> list:
    """The name lines of all schemas, each once, with the sum of the bits of the schemas that have it first."""
    bits = {}
    for n, s in enumerate(schemas.values()):
        for line in s.name_lines():
            bits[line] = bits.get(line, 0) | 1 << n
    return [f'{bits[line]}{line}' for line in sorted(bits)]


def wrapped(items: list) -> list:
    """The items joined with ';', cut into pieces of about 100 characters at item boundaries."""
    parts, cur = [], ''
    for item in items:
        if cur and len(cur) + len(item) + 1 > 100:
            parts.append(cur)
            cur = ''
        cur += item + ';'
    parts.append(cur.rstrip(';'))
    return parts


def block(schemas: dict, lang: str) -> list:
    """The lines between the markers: the sources, the set table of each schema, then the names."""
    c = '  //' if lang == 'js' else '#'
    lines = [f"{c} Generated by tools/schema_tables.py from buildingSMART's EXPRESS schemas; do not edit by hand.",
             f'{c} SET_TABLES lists, per entity, the indexes of its membership sets (docs/rules.md 5.4); ATTRIBUTE_NAMES',
             f'{c} lists, per entity, its parent and the names of its own explicit attributes, after a digit for the',
             f'{c} schemas that have that line: 1 IFC2X3, 2 IFC4, 4 IFC4X3, added up (docs/rules.md 9.1). Sources,',
             f'{c} (c) buildingSMART International Limited, used in software development with attribution: IFC2X3 and',
             f'{c} IFC4 from reference_schemas/ in github.com/buildingSMART/IFC4.3.x-development, IFC4X3 from annex A',
             f'{c} of the IFC 4.3 documentation.']
    for key, s in schemas.items():
        lines.append(f'{c}   {key}: schema {s.name}, file {s.file}')
    lines.append('  const SET_TABLES = {' if lang == 'js' else 'SET_TABLES = {')
    for n, (key, s) in enumerate(schemas.items()):
        parts = wrapped(encoded(s.table()))
        if lang == 'js':
            lines.append(f'    {key}:')
            lines += [f"      '{p}'" + (' +' if i < len(parts) - 1 else (',' if n < len(schemas) - 1 else ''))
                      for i, p in enumerate(parts)]
        else:
            lines.append(f"    '{key}': (")
            lines += [f"        '{p}'" + ('),' if i == len(parts) - 1 else '') for i, p in enumerate(parts)]
    lines.append('  };' if lang == 'js' else '}')
    parts = wrapped(names(schemas))
    if lang == 'js':
        lines.append('  const ATTRIBUTE_NAMES =')
        lines += [f"    '{p}'" + (' +' if i < len(parts) - 1 else ';') for i, p in enumerate(parts)]
    else:
        lines.append('ATTRIBUTE_NAMES = (')
        lines += [f"    '{p}'" + (')' if i == len(parts) - 1 else '') for i, p in enumerate(parts)]
    return lines


def main(argv) -> int:
    check = '--check' in argv
    paths = dict(a.split('=', 1) for a in argv if '=' in a)
    if sorted(paths) != sorted(KEYS):
        print(__doc__.strip().split('\n\n')[1])
        return 2
    schemas = {key: Schema(Path(paths[key])) for key in KEYS}
    same = True
    for target, (begin, end, lang) in TARGETS.items():
        text = target.read_text('utf-8')
        a, b = text.index(begin) + len(begin), text.index(end)
        new = text[:a] + '\n' + '\n'.join(block(schemas, lang)) + '\n' + text[b:]
        same = same and new == text
        if new != text and not check:
            target.write_text(new, 'utf-8', newline='\n')
        print(f"{target.relative_to(ROOT)}: {'up to date' if new == text else 'differs' if check else 'written'}")
    for key, s in schemas.items():
        t = s.table()
        print(f'{key} ({s.name}): {len(t)} entities with {sum(map(len, t.values()))} membership sets, '
              f'{len(s.name_lines())} entities with names')
    print(f'{len(names(schemas))} name lines for the three schemas')
    return 0 if same or not check else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
