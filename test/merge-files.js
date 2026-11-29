// A command line for the JavaScript version, for timing it as a program beside others (test/bench-cli.py):
//
//   node test/merge-files.js base.ifc ours.ifc theirs.ifc merged.ifc
//
// Exit codes and report as the Python command line (rules 13): 0 merged and written, 1 conflicts (nothing written),
// 2 an input does not read. The report goes to standard output as JSON. The library itself has no command line.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const [base, ours, theirs, merged] = process.argv.slice(2);
if (!merged) { console.error('usage: node test/merge-files.js base.ifc ours.ifc theirs.ifc merged.ifc'); process.exit(2); }

const ctx = vm.createContext({ TextDecoder });  // as in a browser or worker, where bytes decode natively
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'ifc3way.js'), 'utf8'), ctx);
const M = ctx.Ifc3Way;

let r;
try {
  r = M.merge(fs.readFileSync(base), fs.readFileSync(ours), fs.readFileSync(theirs), { chunks: true });
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: { message: e.message, input: e.input || null, line: e.line || null } }) + '\n');
  process.exit(2);
}
if (r.ok) {
  const fd = fs.openSync(merged, 'w');
  for (const c of r.chunks) fs.writeSync(fd, c);
  fs.closeSync(fd);
}
process.stdout.write(JSON.stringify({ ok: r.ok, conflicts: r.conflicts, resolved: r.resolved, renumbered: r.renumbered,
  stats: r.stats, version: M.version }) + '\n');
process.exit(r.ok ? 0 : 1);
