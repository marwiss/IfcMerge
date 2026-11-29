#!/usr/bin/env node
/*
 * The command line of IFC Three-Way Merge for Node, with the arguments, options, exit codes and report of the Python
 * command line (docs/rules.md 13):
 *
 *   node bin/ifc3way.js [options] base.ifc ours.ifc theirs.ifc merged.ifc
 *
 * Exit code 0: merged, and merged.ifc is written. Exit code 1: conflicts; merged.ifc is left alone (with --partial it
 * is written with every conflict resolved to base). Exit code 2: an input does not read, or the command is used
 * wrongly. The report goes to standard output, or to the file given with --report, as JSON.
 *
 * The arguments have the order of a git merge driver (%O %A %B, with the result written over %A when merged.ifc names
 * the same file as ours.ifc): every input is read before anything is written, and the file is replaced in one step.
 * It loads src/ifc3way.js, the same script that browsers and workers load; Node 18 or later, no dependencies.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXIT_MERGED = 0, EXIT_CONFLICTS = 1, EXIT_ERROR = 2;
const SCRIPT = path.join(__dirname, '..', 'src', 'ifc3way.js');
vm.runInThisContext(fs.readFileSync(SCRIPT, 'utf8'), { filename: SCRIPT });
const M = globalThis.Ifc3Way;
const MAX_ID = 999999999999999;
const ENCODING_NAMES = ['windows-1252', 'windows-1250', 'windows-1257', 'windows-1254', 'windows-1251', 'koi8-r',
  'windows-1253', 'iso-8859-2', 'iso-8859-5', 'iso-8859-7', 'iso-8859-1', 'iso-8859-4', 'iso-8859-9', 'utf-8'];

const USAGE = 'usage: node bin/ifc3way.js [-h] [--renumber {ours,theirs}] [--no-set-merge] [--no-resolve-owner-history]\n' +
  '                          [--id-floor N] [--encoding INPUT=NAME] [--edition {lowest,latest}]\n' +
  '                          [--strings {keep,escapedutf8,rawutf8}] [--align {ours,theirs}] [--align-map FILE]\n' +
  '                          [--partial]\n' +
  '                          [--report FILE] [--version]\n' +
  '                          base ours theirs merged\n';
const HELP = USAGE + `
Three-way merge of IFC STEP files.

positional arguments:
  base                  the common ancestor
  ours                  one descendant; its added entities get new ids when both sides added entities
  theirs                the other descendant; it keeps its ids
  merged                the file to write; it may be the same file as ours

options:
  -h, --help            show this help message and exit
  --renumber {ours,theirs}
                        the side whose added entities get new ids (default: ours)
  --no-set-merge        treat sets of references as plain values
  --no-resolve-owner-history
                        report differing owner histories as conflicts instead of resolving them
  --id-floor N          give out new ids above N, the largest id that an earlier version of the file has had
  --encoding INPUT=NAME
                        the encoding of base, ours or theirs, for example ours=windows-1250 (rules 2.6); once per input
  --edition {lowest,latest}
                        the edition of ISO 10303-21 of the output: the lowest among the inputs, or the latest, edition
                        3 (default: lowest)
  --strings {keep,escapedutf8,rawutf8}
                        keep strings as they stand, or write all of them again, with characters from U+0080 as escapes
                        or raw in UTF-8 (which gives edition 3) (default: keep)
  --align {ours,theirs}
                        align that side to base before the merge, for a side that was exported anew with other ids
                        (rules 14)
  --align-map FILE      with --align, write the ids of the aligned side as JSON pairs [side id, new id] to FILE
  --partial             write the merged file also when there are conflicts, each resolved to base (exit code 1)
  --report FILE         write the JSON report to FILE instead of standard output
  --version             show program's version number and exit

Exit code 0: merged; 1: conflicts; 2: invalid input or usage.
`;

/** Ends the command for a usage error, as Python's argparse does: the usage and the error on standard error. */
function usageError(message) {
  process.stderr.write(USAGE + 'node bin/ifc3way.js: error: ' + message + '\n');
  process.exit(EXIT_ERROR);
}

function parseArguments(argv) {
  const args = { renumber: 'ours', setMerge: true, resolveOwnerHistory: true, idFloor: 0, encodings: {},
    edition: 'lowest', strings: 'keep', align: null, alignMap: null, partial: false, report: null };
  const positional = [];
  const choice = (name, value, list) => {
    if (list.indexOf(value) < 0) usageError(`argument --${name}: invalid choice: '${value}' (choose from ${list.map((x) => "'" + x + "'").join(', ')})`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], value = null;
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-') || a === '-') { positional.push(a); continue; }
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { value = a.slice(eq + 1); a = a.slice(0, eq); }
    const takes = ['--renumber', '--id-floor', '--encoding', '--edition', '--strings', '--align', '--align-map', '--report'].indexOf(a) >= 0;
    if (takes && value === null) {
      if (i + 1 >= argv.length) usageError(`argument ${a}: expected one argument`);
      value = argv[++i];
    } else if (!takes && value !== null) usageError(`argument ${a}: ignored explicit argument '${value}'`);
    switch (a) {
      case '-h': case '--help': process.stdout.write(HELP); process.exit(EXIT_MERGED); break;
      case '--version': process.stdout.write(M.version + '\n'); process.exit(EXIT_MERGED); break;
      case '--renumber': args.renumber = choice('renumber', value, ['ours', 'theirs']); break;
      case '--no-set-merge': args.setMerge = false; break;
      case '--no-resolve-owner-history': args.resolveOwnerHistory = false; break;
      case '--id-floor':
        if (!/^\s*[+-]?[0-9]+\s*$/.test(value)) usageError(`argument --id-floor: invalid int value: '${value}'`);
        args.idFloor = Number(value);
        break;
      case '--encoding': {
        const k = value.indexOf('='), key = k < 0 ? value : value.slice(0, k), name = k < 0 ? '' : value.slice(k + 1);
        if (['base', 'ours', 'theirs'].indexOf(key) < 0 || ENCODING_NAMES.indexOf(name) < 0) {
          usageError('--encoding takes base, ours or theirs = one of ' + ENCODING_NAMES.join(', '));
        }
        args.encodings[key] = name;
        break;
      }
      case '--edition': args.edition = choice('edition', value, ['lowest', 'latest']); break;
      case '--strings': args.strings = choice('strings', value, ['keep', 'escapedutf8', 'rawutf8']); break;
      case '--align': args.align = choice('align', value, ['ours', 'theirs']); break;
      case '--align-map': args.alignMap = value; break;
      case '--partial': args.partial = true; break;
      case '--report': args.report = value; break;
      default: usageError('unrecognized arguments: ' + argv[i]);
    }
  }
  const names = ['base', 'ours', 'theirs', 'merged'];
  if (positional.length < 4) usageError('the following arguments are required: ' + names.slice(positional.length).join(', '));
  if (positional.length > 4) usageError('unrecognized arguments: ' + positional.slice(4).join(' '));
  names.forEach((n, i) => { args[n] = positional[i]; });
  if (args.alignMap !== null && !args.align) usageError('--align-map needs --align');
  if (args.idFloor > MAX_ID) usageError('--id-floor must be at most ' + MAX_ID);
  return args;
}

/**
 * The path to open when p names a device, such as nul on Windows or /dev/null, which is written directly, else null.
 * On Windows the device is opened as \\.\NAME, since Node would otherwise create a file of that name.
 */
function devicePath(p) {
  if (process.platform === 'win32') {
    const name = path.basename(p).split('.')[0];
    return /^(nul|con|prn|aux|com[0-9]|lpt[0-9])$/i.test(name) ? '\\\\.\\' + name : null;
  }
  try { const s = fs.statSync(p); return !s.isFile() && !s.isDirectory() ? p : null; } catch (e) { return null; }
}

/** Writes the pieces beside the target and moves the file into place, so that a reader never sees half a file. */
function writeAtomically(target, pieces) {
  const device = devicePath(target);
  if (device !== null) {
    const fd = fs.openSync(device, 'w');
    try { for (const p of pieces) fs.writeSync(fd, p); } finally { fs.closeSync(fd); }
    return;
  }
  const folder = path.dirname(path.resolve(target));
  let tmp = null, fd = null;
  for (let n = 0; fd === null; n++) {
    tmp = path.join(folder, '.ifc3way-' + process.pid + '-' + Date.now().toString(36) + '-' + n + '.tmp');
    try { fd = fs.openSync(tmp, 'wx'); } catch (e) { if (e.code !== 'EEXIST' || n > 100) throw e; }
  }
  try {
    try { for (const p of pieces) fs.writeSync(fd, p); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (ignored) { /* already gone */ }
    throw e;
  }
}

/** JSON as Python's json.dumps(x, ensure_ascii=True, indent=2) writes it. */
function pythonJson(x) {
  return JSON.stringify(x, null, 2).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function emit(report, target) {
  const text = pythonJson(report) + '\n';
  if (target) writeAtomically(target, [Buffer.from(text, 'ascii')]);
  else process.stdout.write(text);
}

const STRERROR = { ENOENT: 'No such file or directory', EACCES: 'Permission denied', EPERM: 'Permission denied',
  EISDIR: 'Is a directory', ENOTDIR: 'Not a directory', EEXIST: 'File exists', ENOSPC: 'No space left on device',
  EROFS: 'Read-only file system', EBUSY: 'Device or resource busy' };
const strerror = (e) => STRERROR[e.code] || e.message;

function fail(args, code, message, input, line) {
  process.stderr.write('ifc3way: ' + message + '\n');
  try {
    emit({ ok: false, error: { code, input: input === undefined ? null : input, line: line === undefined ? null : line, message } }, args.report);
  } catch (e) {
    process.stderr.write('ifc3way: cannot write the report: ' + strerror(e) + '\n');
  }
  return EXIT_ERROR;
}

function main(argv) {
  const args = parseArguments(argv);
  const models = [];
  for (const name of ['base', 'ours', 'theirs']) {
    let bytes;
    try {
      bytes = fs.readFileSync(args[name]);
    } catch (e) {
      return fail(args, 'IFC3WAY_IO', `${name}: cannot read ${args[name]}: ${strerror(e)}`, name);
    }
    try {
      models.push(M.parse(bytes, { encoding: args.encodings[name] }));
    } catch (e) {
      if (e.code !== 'IFC3WAY_PARSE') throw e;
      return fail(args, e.code, name + ': ' + e.message, name, e.line);
    }
  }
  let r, aligned = null;
  try {
    if (args.align) {  // the side written anew, moved to base's ids (rules 14)
      const k = args.align === 'ours' ? 1 : 2;
      const a = M.align(models[0], models[k], { idFloor: args.idFloor, withMap: args.alignMap !== null, asModel: true });
      models[k] = a.model;
      aligned = Object.assign({ side: args.align }, a.stats);
      if (args.alignMap !== null) {
        try {
          writeAtomically(args.alignMap, [Buffer.from(JSON.stringify(a.map) + '\n', 'ascii')]);
        } catch (e) {
          return fail(args, 'IFC3WAY_IO', `cannot write ${e.path || args.alignMap}: ${strerror(e)}`);
        }
      }
    }
    r = M.merge(models[0], models[1], models[2], { renumber: args.renumber, setMerge: args.setMerge,
      resolveOwnerHistory: args.resolveOwnerHistory, partial: args.partial, idFloor: args.idFloor,
      edition: args.edition, strings: args.strings, chunks: true });
  } catch (e) {
    if (e.code !== 'IFC3WAY_RANGE') throw e;
    return fail(args, e.code, e.message);
  }
  let target = args.merged;
  try {
    if (r.chunks !== null) writeAtomically(args.merged, r.chunks);
    target = args.report;
    const report = { ok: r.ok, conflicts: r.conflicts, resolved: r.resolved, renumbered: r.renumbered, stats: r.stats,
      version: M.version };
    if (aligned !== null) report.align = aligned;
    emit(report, args.report);
  } catch (e) {
    return fail(args, 'IFC3WAY_IO', `cannot write ${e.path || target}: ${strerror(e)}`);
  }
  return r.ok ? EXIT_MERGED : EXIT_CONFLICTS;
}

process.exitCode = main(process.argv.slice(2));
