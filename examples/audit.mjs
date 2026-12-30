import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

// Feed this script a complete, independently produced full-suite result.
const [, , reportPath, configuration, resultsPath] = process.argv;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const report = read(reportPath);
const results = read(resultsPath);
assert.equal(report.version, 1);
assert.ok(
  configuration && report.revisions?.head && report.proposedIds?.length,
  "Need a proposal and configuration",
);
assert.equal(results.head, report.revisions.head, "Revision mismatch");
assert.equal(results.configuration, configuration, "Configuration mismatch");
assert.equal(results.complete, true, "Incomplete full run");
const all = new Set(Object.keys(report.scores));
const proposed = new Set(report.proposedIds);
assert.ok(Array.isArray(results.reproducible) && Array.isArray(results.flaky));
const failures = new Set(results.reproducible);
const flaky = new Set(results.flaky);
for (const id of [...failures, ...flaky]) assert.ok(all.has(id), "Unknown test ID");
for (const id of failures) assert.ok(!flaky.has(id), "Conflicting failure classification");
const missed = (ids) => [...ids].filter((id) => !proposed.has(id)).length;
console.log(
  JSON.stringify({
    failingPR: failures.size > 0,
    missedFailingPR: failures.size > 0 && missed(failures) === failures.size,
    reproducible: failures.size,
    missedReproducible: missed(failures),
    flaky: flaky.size,
    missedFlaky: missed(flaky),
  }),
);
