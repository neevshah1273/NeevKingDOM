// Runs every test/*.spec.js, one after another, each in its own process, then prints a summary.
// Exits non-zero if any spec fails. One spec: node test/<module>.spec.js
const fs = require('fs'), path = require('path');
const { spawnSync } = require('child_process');

const specs = fs.readdirSync(__dirname).filter(f => f.endsWith('.spec.js')).sort();
const results = specs.map(f => {
  console.log(`\n== ${f}`);
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  return { f, passed: r.status === 0, secs: ((Date.now() - started) / 1000).toFixed(1) };
});

console.log('\nSummary');
for (const { f, passed, secs } of results) console.log(`${passed ? 'pass' : 'FAIL'}  ${f} (${secs}s)`);
const failed = results.filter(r => !r.passed).length;
console.log(`\n${specs.length - failed} of ${specs.length} spec files passed`);
if (!specs.length || failed) process.exitCode = 1;
