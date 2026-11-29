"""
Writes the text tables into src/ifcmerge.js and python/ifcmerge_py/core.py: the byte tables of the single-byte
encodings with the class of each character, the alphabets that score them (docs/rules.md 2.6, 2.7, appendix A), and
the data for Unicode Normalization Form C (docs/rules.md 2.8).

    python -I tools/text_tables.py [--check]

It runs on a Python whose unicodedata is Unicode 16.0 (Python 3.14), and takes the byte tables from Python's codecs.
With --check nothing is written, and the exit code says whether the files hold the tables.
"""
import codecs
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGETS = {
    ROOT / 'src' / 'ifcmerge.js': ('  // BEGIN TEXT TABLES', '  // END TEXT TABLES', 'js'),
    ROOT / 'python' / 'ifcmerge_py' / 'core.py': ('# BEGIN TEXT TABLES', '# END TEXT TABLES', 'py'),
}
UNICODE = '16.0.0'

# The candidates of rules 2.7 in their order, then the other names the option encodings takes, with Python's codecs.
CANDIDATES = ['windows-1252', 'windows-1250', 'windows-1257', 'windows-1254', 'windows-1251', 'koi8-r',
              'windows-1253', 'iso-8859-2', 'iso-8859-5', 'iso-8859-7']
OTHERS = ['iso-8859-1', 'iso-8859-4', 'iso-8859-9']
# The other parts of ISO 8859, which only \S\ after \PC\, \PF\ or \PH\ needs (rules 2.8).
PARTS = ['iso-8859-3', 'iso-8859-6', 'iso-8859-8']
CODECS = {'windows-1252': 'cp1252', 'windows-1250': 'cp1250', 'windows-1257': 'cp1257', 'windows-1254': 'cp1254',
          'windows-1251': 'cp1251', 'koi8-r': 'koi8_r', 'windows-1253': 'cp1253', 'iso-8859-2': 'iso8859_2',
          'iso-8859-5': 'iso8859_5', 'iso-8859-7': 'iso8859_7', 'iso-8859-1': 'latin_1', 'iso-8859-4': 'iso8859_4',
          'iso-8859-9': 'iso8859_9', 'iso-8859-3': 'iso8859_3', 'iso-8859-6': 'iso8859_6', 'iso-8859-8': 'iso8859_8'}
# Symbols that score 0 (rules 2.7): the no-break space and these.
COMMON = ' °±²³µ·¹¼½¾×÷§©®™€–—‘’‚“”„•…«»‹›¢£¥¦¨¯´¸¬‰¡¿ªº'

LATIN1 = ['Swedish:åäöé', 'Danish, Norwegian:æøåéèóòô', 'Finnish:äöåšž', 'Estonian:äõöüšž', 'German:äöüß',
          'French:àâæçéèêëîïôœùûüÿ', 'Spanish:áéíñóúü', 'Italian:àèéìíîòóùú', 'Portuguese:áâãàçéêíóôõú',
          'Dutch:áéëïóöü', 'Icelandic:áðéíóúýþæö', 'Catalan:àçèéíïòóúü']
LATIN2 = ['Czech:áčďéěíňóřšťúůýž', 'Slovak:áäčďéíĺľňóôŕšťúýž', 'Polish:ąćęłńóśźż', 'Hungarian:áéíóöőúüű',
          'Slovene:čšž', 'Croatian:čćđšž', 'Romanian:ăâîşţ']
BALTIC = ['Estonian:äõöüšž', 'Latvian:āčēģīķļņšūž', 'Lithuanian:ąčęėįšųūž']
TURKISH = ['Turkish:âçğıîöşûü']
CYRILLIC = ['Russian:абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'Ukrainian:абвгґдеєжзиіїйклмнопрстуфхцчшщьюя',
            'Belarusian:абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'Bulgarian:абвгдежзийклмнопрстуфхцчшщъьюя',
            'Serbian:абвгдђежзијклљмнњопрстћуфхцчџш', 'Macedonian:абвгдѓежзѕијклљмнњопрстќуфхцчџш']
GREEK = ['Greek:αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ']
ALPHABETS = {'windows-1252': LATIN1, 'windows-1250': LATIN2, 'iso-8859-2': LATIN2, 'windows-1257': BALTIC,
             'windows-1254': TURKISH, 'windows-1251': CYRILLIC, 'koi8-r': CYRILLIC, 'iso-8859-5': CYRILLIC,
             'windows-1253': GREEK, 'iso-8859-7': GREEK}


def byte_table(name):
    """The 128 code points of bytes 0x80 to 0xFF, -1 where the codec does not define the byte."""
    out = []
    for b in range(0x80, 0x100):
        try:
            ch = bytes([b]).decode(CODECS[name])
        except UnicodeDecodeError:
            out.append(-1)
            continue
        assert len(ch) == 1
        out.append(ord(ch))
    return out


def char_class(cp):
    """The class of rules 2.7 for a decoded character: x control, c common symbol, s other symbol, or a letter as
    l (lower case), u (upper case) or o (no case), followed by its script L, C, G or O and its lower case."""
    ch = chr(cp)
    if 0x80 <= cp <= 0x9f:
        return 'x'
    if ch in COMMON:
        return 'c'
    cat = unicodedata.category(ch)
    if not cat.startswith('L'):
        return 's'
    case = 'l' if cat == 'Ll' else 'u' if cat in ('Lu', 'Lt') else 'o'
    name = unicodedata.name(ch, '')
    script = 'L' if name.startswith('LATIN') else 'C' if name.startswith('CYRILLIC') else \
        'G' if name.startswith('GREEK') else 'O'
    low = ch.lower()
    return case + script + ('%x' % ord(low) if len(low) == 1 else '%x' % cp)


def nfc_tables():
    """Single-level canonical decompositions, with '+' where the character is a primary composite, and the
    canonical combining classes as ranges."""
    decomp, ccc = [], []
    run = None
    for cp in range(0x110000):
        if 0xac00 <= cp <= 0xd7a3:  # Hangul syllables are decomposed by the algorithm
            continue
        ch = chr(cp)
        c = unicodedata.combining(ch)
        if c:
            if run is not None and run[1] == cp - 1 and run[2] == c:
                run[1] = cp
            else:
                run = [cp, cp, c]
                ccc.append(run)
        d = unicodedata.decomposition(ch)
        if not d or d.startswith('<'):
            continue
        parts = [int(x, 16) for x in d.split()]
        composes = len(parts) == 2 and unicodedata.normalize('NFC', ''.join(map(chr, parts))) == ch
        decomp.append('%x:%s%s' % (cp, ','.join('%x' % p for p in parts), '+' if composes else ''))
    ranges = ['%x%s:%d' % (a, '' if a == b else '-%x' % b, c) for a, b, c in ccc]
    return ' '.join(decomp), ' '.join(ranges)


def chunks(s, width):
    return [s[i:i + width] for i in range(0, len(s), width)]


def block(lang):
    names = CANDIDATES + OTHERS + PARTS
    tables = {n: byte_table(n) for n in names}
    for n, groups in ALPHABETS.items():
        for g in groups:
            letters = g.split(':', 1)[1]
            for ch in letters:
                assert unicodedata.category(ch) == 'Ll', (n, ch)
        assert any(all(ord(ch) in tables[n] for ch in g.split(':', 1)[1]) for g in groups), n
    seen = sorted({cp for t in tables.values() for cp in t if cp >= 0})
    info = ' '.join('%x=%s' % (cp, char_class(cp)) for cp in seen)
    decomp, ccc = nfc_tables()
    comment = '//' if lang == 'js' else '#'
    pad = '  ' if lang == 'js' else ''
    lines = [
        f'{pad}{comment} Generated by tools/text_tables.py; do not edit by hand. TEXT_CODEPAGES holds, per encoding, the',
        f'{pad}{comment} code points of bytes 0x80 to 0xFF in hex, "-" where the encoding does not define the byte, from',
        f"{pad}{comment} Python's codecs; TEXT_CHARS the class of each such character (docs/rules.md 2.7); TEXT_ALPHABETS",
        f'{pad}{comment} the alphabets of appendix A; NFC_DECOMPOSITIONS and NFC_CLASSES the canonical decompositions',
        f'{pad}{comment} ("+" for a primary composite) and combining classes of Unicode {UNICODE} (docs/rules.md 2.8).',
        f'{pad}{comment} The Unicode data is derived from the Unicode Character Database, Copyright (c) 1991-2024',
        f'{pad}{comment} Unicode, Inc., distributed under the Unicode License v3 (https://www.unicode.org/license.txt).',
    ]
    def entry(key, value):
        parts = chunks(value + ' ', 96)
        if lang == 'js':
            return [f"    '{key}': '{parts[0]}' +"] + [f"      '{c}' +" for c in parts[1:-1]] + [f"      '{parts[-1]}',"]
        return [f"    '{key}': ('{parts[0]}'"] + [f"        '{c}'" for c in parts[1:-1]] + [f"        '{parts[-1]}'),"]
    if lang == 'js':
        lines.append(f'{pad}const TEXT_CANDIDATES = [')
        lines += [f"{pad}  {', '.join(repr(n) for n in CANDIDATES[k:k + 5])}," for k in (0, 5)]
        lines.append(f'{pad}];')
        lines.append(f'{pad}const TEXT_CODEPAGES = {{')
        for n in names:
            lines += entry(n, ' '.join('-' if cp < 0 else '%x' % cp for cp in tables[n]))
        lines.append(f'{pad}}};')
        lines.append(f'{pad}const TEXT_ALPHABETS = {{')
        for n in CANDIDATES:
            lines.append(f"{pad}  '{n}': [{', '.join(repr(g.split(':', 1)[1]) for g in ALPHABETS[n])}],")
        lines.append(f'{pad}}};')
        lines.append(f'{pad}const TEXT_CHARS = (')
        lines += [f"{pad}  '{c}' +" for c in chunks(info + ' ', 100)]
        lines[-1] = lines[-1][:-2]
        lines.append(f'{pad});')
        lines.append(f'{pad}const NFC_DECOMPOSITIONS = (')
        lines += [f"{pad}  '{c}' +" for c in chunks(decomp + ' ', 100)]
        lines[-1] = lines[-1][:-2]
        lines.append(f'{pad});')
        lines.append(f'{pad}const NFC_CLASSES = (')
        lines += [f"{pad}  '{c}' +" for c in chunks(ccc + ' ', 100)]
        lines[-1] = lines[-1][:-2]
        lines.append(f'{pad});')
    else:
        lines.append('TEXT_CANDIDATES = (')
        lines += [f"    {', '.join(repr(n) for n in CANDIDATES[k:k + 5])}," for k in (0, 5)]
        lines.append(')')
        lines.append('TEXT_CODEPAGES = {')
        for n in names:
            lines += entry(n, ' '.join('-' if cp < 0 else '%x' % cp for cp in tables[n]))
        lines.append('}')
        lines.append('TEXT_ALPHABETS = {')
        for n in CANDIDATES:
            lines.append(f"    '{n}': ({', '.join(repr(g.split(':', 1)[1]) for g in ALPHABETS[n])},),")
        lines.append('}')
        for name, data in (('TEXT_CHARS', info), ('NFC_DECOMPOSITIONS', decomp), ('NFC_CLASSES', ccc)):
            lines.append(f'{name} = (')
            lines += [f"    '{c}'" for c in chunks(data + ' ', 100)]
            lines.append(')')
    return lines


def main(argv) -> int:
    if unicodedata.unidata_version != UNICODE:
        print(f'this Python has Unicode {unicodedata.unidata_version}; the tables need {UNICODE} (Python 3.14)')
        return 2
    check = '--check' in argv
    same = True
    for target, (begin, end, lang) in TARGETS.items():
        text = target.read_text('utf-8')
        a, b = text.index(begin) + len(begin), text.index(end)
        indent = '  ' if lang == 'js' else ''
        new = text[:a] + '\n' + '\n'.join(block(lang)) + '\n' + indent + text[b:].lstrip(' ')
        same = same and new == text
        if new != text and not check:
            target.write_text(new, 'utf-8', newline='\n')
        print(f"{target.relative_to(ROOT)}: {'up to date' if new == text else 'differs' if check else 'written'}")
    return 0 if same or not check else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
