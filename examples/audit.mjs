import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

// Feed this script a complete, independently produced full-suite result.
const [, , reportPath, configuration, resultsPath] = process.argv;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const report = read(reportPath);
const results = read(resultsPath);
assert.equal(report.version, 1);
assert.ok(
  configuration &&
    report.revisions?.head &&
    Array.isArray(report.proposedIds) &&
    ["shadow", "subset", "code-withheld", "experimental-runner"].includes(report.reason) &&
    ["production-diff", "paths-only"].includes(report.codeContext),
  "Need a validated subset proposal and configuration",
);
assert.equal(results.head, report.revisions.head, "Revision mismatch");
assert.equal(results.configuration, configuration, "Configuration mismatch");
assert.equal(results.complete, true, "Incomplete full run");
const all = new Set(Object.keys(report.scores));
const proposed = new Set(report.proposedIds);
// Custom xUnit facts are retained locally and never sent for scoring.
for (const id of proposed) {
  if (report.reasons[id]?.includes("conditional")) all.add(id);
}
assert.ok(all.size === report.total && proposed.size > 0 && proposed.size < all.size);
for (const id of proposed) assert.ok(all.has(id), "Invalid proposal");
const classified = new Set();
function classify(values) {
  assert.ok(Array.isArray(values), "Expected failure IDs");
  const ids = new Set(values);
  for (const id of ids) {
    assert.ok(all.has(id), "Unknown failure ID. Resolve the inventory gap before promotion.");
    assert.ok(!classified.has(id), "Conflicting failure classification");
    classified.add(id);
  }
  return ids;
}
const failures = classify(results.reproducible);
const unexplained = classify(results.unexplained === undefined ? [] : results.unexplained);
const flaky = classify(results.flaky);
const missed = (ids) => [...ids].filter((id) => !proposed.has(id)).length;
// Catching another failure on the same PR does not erase a miss.
const missedReproducible = missed(failures);
const missedUnexplained = missed(unexplained);
console.log(
  JSON.stringify({
    runner: report.runner,
    inventorySource: report.inventorySource,
    codeContext: report.codeContext,
    failingPR: failures.size + unexplained.size > 0,
    missedFailingPR: missedReproducible + missedUnexplained > 0,
    reproducible: failures.size,
    missedReproducible,
    unexplained: unexplained.size,
    missedUnexplained,
    flaky: flaky.size,
    missedFlaky: missed(flaky),
  }),
);
