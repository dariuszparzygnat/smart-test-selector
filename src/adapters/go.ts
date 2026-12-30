import { field, invalid, normalize } from "../inventory.ts";
import { record } from "../runtime.ts";
import type { Adapter } from "./types.ts";

export const goName = /^(Test|Example|Fuzz)(?!\p{Ll})[\p{L}\p{N}_]*$/u;

function listing(raw: string) {
  const pending = new Set<string>();
  const packages = new Set<string>();
  const withTests = new Set<string>();
  const listed = new Set<string>();
  const groups = new Map<string, Set<string>>();
  for (const line of raw.trimEnd().split(/\r?\n/)) {
    const event: unknown = JSON.parse(line);
    if (!record(event) || event.Test !== undefined) invalid();
    const pkg = field(event.Package);
    if (event.Action === "start" && !packages.has(pkg)) {
      packages.add(pkg);
      pending.add(pkg);
      continue;
    }
    if (!pending.has(pkg)) invalid();
    if (event.Action === "pass" || event.Action === "skip") {
      // The Go command skips packages with no test files. A successful
      // test binary, however, can exit from TestMain without listing tests.
      if (event.Action === "pass") withTests.add(pkg);
      pending.delete(pkg);
      continue;
    }
    if (event.Action !== "output" || typeof event.Output !== "string") invalid();
    // Package init output is interleaved with -list. Never parse fragments,
    // combined lines, or an accidental real test run as a complete list.
    if (!/^[^\r\n]*\r?\n$/.test(event.Output)) invalid();
    const name = event.Output.replace(/\r?\n$/, "");
    if (/^(?:=== RUN|--- (?:PASS|FAIL|SKIP)|RUN)\s/.test(name)) invalid();
    if (!goName.test(name)) continue;
    listed.add(pkg);
    const sources = groups.get(name) ?? new Set<string>();
    if (sources.has(pkg)) invalid();
    sources.add(pkg);
    groups.set(name, sources);
  }
  if (pending.size) invalid();
  return { packages, groups, withTests, listed };
}
export function goInventory(raw: string, noMatch: string) {
  const { packages, groups, withTests, listed } = listing(raw);
  if ([...withTests].some((pkg) => !listed.has(pkg))) invalid();
  // init and TestMain can print exactly the same JSON output events as
  // test names. A no-match listing must be free of those names in every
  // package. Subtracting them could also remove a genuine test.
  const baseline = listing(noMatch);
  if (
    baseline.groups.size ||
    baseline.packages.size !== packages.size ||
    [...packages].some((pkg) => !baseline.packages.has(pkg))
  )
    invalid();
  // -run applies to every package. Keep identical names in a single group.
  return normalize(
    JSON.stringify(
      [...groups].map(([id, pkgs]) => ({ id, name: `${[...pkgs].sort().join(", ")} › ${id}` })),
    ),
  );
}
export const go: Adapter = {
  id: "go",
  detect: ({ files }) => files.includes("go.mod"),
  async list({ run, cwd }) {
    const list = (pattern: string) => run("go", ["test", "-json", "-list", pattern, "./..."], cwd);
    const raw = await list("^(Test|Fuzz|Example)");
    return { kind: "go", tests: goInventory(raw, await list("^$")) };
  },
};
