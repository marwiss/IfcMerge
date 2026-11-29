// The JavaScript half of the cross-check in test/cross.py: runs a list of merges with src/ifc3way.js in one process
// and writes what each gave, for the Python half to compare with python/ifc3way.
//
//   node test/cross.js <jobs.json> <outdir>
//
// jobs.json: [{name, base, ours, theirs, options}] with paths to the three files, read as bytes, and the options of
// Ifc3Way.merge.
// Written to outdir: <index>.js.ifc with the merged text where there is one, and results.json with, per job,
// {ok, text (whether a text was written), conflicts, resolved, renumbered, stats without the timings} or {error}.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const [jobsFile, outDir] = process.argv.slice(2);
if (!jobsFile || !outDir) {
  console.error('usage: node test/cross.js <jobs.json> <outdir>');
  process.exit(2);
}

const ctx = vm.createContext({ performance });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'ifc3way.js'), 'utf8'), ctx, { filename: 'ifc3way.js' });
const M = ctx.Ifc3Way;

const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
const results = jobs.map((job, i) => {
  const read = (f) => fs.readFileSync(f);
  try {
    const files = { ours: read(job.ours), theirs: read(job.theirs) };
    let aligned = null;
    if (job.align) {  // that side aligned to base first (rules 14)
      const a = M.align(read(job.base), files[job.align], { idFloor: (job.options || {}).idFloor, withMap: true });
      fs.writeFileSync(path.join(outDir, i + '.js.aligned.ifc'), a.text);
      files[job.align] = a.text;
      aligned = Object.assign({ map: JSON.stringify(a.map) }, a.stats);
    }
    const r = M.merge(read(job.base), files.ours, files.theirs, job.options || {});
    if (r.text !== null) fs.writeFileSync(path.join(outDir, i + '.js.ifc'), r.text);
    const stats = Object.assign({}, r.stats);
    delete stats.ms;
    const out = { ok: r.ok, text: r.text !== null, conflicts: r.conflicts, resolved: r.resolved, renumbered: r.renumbered,
      stats };
    if (aligned !== null) out.align = aligned;
    return out;
  } catch (e) {
    if (e.code !== 'IFC3WAY_PARSE') throw e;
    return { error: { code: e.code, message: e.message, line: e.line, input: e.input || null } };
  }
});
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results), 'utf8');
