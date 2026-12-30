import { glob as compileGlob, routeGlob } from "./globs.ts";
import type { Config } from "./config.ts";
import type { TestCase } from "./inventory.ts";
import type { FilterKind, Inventory } from "./adapters/types.ts";

export type RunnerTier = "experimental" | "stable";
// Promote only a reviewed native filter with evidence meeting RELEASING.md.
// A caller-supplied inventory never inherits a native runner's validation.
const stableNativeRunners: ReadonlySet<FilterKind> = new Set<FilterKind>();
export function runnerTier(kind: FilterKind, config: Pick<Config, "file" | "command">): RunnerTier {
  return !config.file && !config.command && stableNativeRunners.has(kind)
    ? "stable"
    : "experimental";
}

export type Rules = Pick<Config, "min" | "threshold" | "always">;
export type Proposal = { ids: string[]; reasons: Record<string, string[]> };
const projectPrefix = /^\[([^\]]+)\] › /;
// Preserve directories in pytest and Playwright file prefixes. Slashes
// in the remaining title or argument list are data. NUL is invalid in IDs.
function titleGlob(value: string, plainTitle: boolean) {
  if (plainTitle) return value.replaceAll("/", "\0");
  const project = value.match(projectPrefix)?.[0].length ?? 0;
  const rest = value.slice(project);
  const separator = rest.search(/::| › /);
  // A bracketed directory such as [slug]/ is part of the path, even
  // when a rule ends with a wildcard and has no explicit title separator.
  const marker = separator >= 0 ? separator : rest.search(/[(\s]|\[(?!\[?[\w.-]+\]{1,2}\/)/);
  if (marker === -1) return value;
  const start = project + marker;
  return value.slice(0, start) + value.slice(start).replaceAll("/", "\0");
}
export function matchAlways(tests: TestCase[], patterns: string[], kind?: FilterKind) {
  const known = new Set(tests.map((t) => t.id));
  const ids = new Set<string>();
  const unmatched: number[] = [];
  for (const [index, pattern] of patterns.entries()) {
    if (known.has(pattern)) {
      ids.add(pattern);
      continue;
    }
    // Playwright's project is a separate field. Keep ** at the start
    // of a file pattern so it can match zero or more directories.
    const projects = !kind || kind === "playwright" || kind === "custom";
    const prefix = projects ? pattern.match(projectPrefix) : null;
    const project = prefix?.[1] ? compileGlob(prefix[1].replaceAll("/", "\0")) : undefined;
    const rest = pattern.slice(prefix?.[0].length ?? 0);
    // A wildcard immediately followed by '(' starts an extglob in Node.
    // Swift function identifiers also use literal argument lists.
    const glob = rest.replace(/\(([^()/]*:|)\)$/, "[(]$1[)]");
    const plainTitle =
      kind === "jest" ||
      kind === "vstest" ||
      kind === "mtp" ||
      ((!kind || kind === "custom") && !project && !glob.includes("/"));
    const title = titleGlob(glob, plainTitle)
      .replace(/^\[([^\]]+)\] › /, "[[]$1[]] › ")
      .replace(/\[\*\]$/, "[[]*[]]");
    // Both passes must collect every matching title before deciding
    // whether a literal route takes precedence over a character class.
    const collect = (compile: typeof compileGlob | typeof routeGlob) => {
      const rawPattern = compile(glob);
      if (!rawPattern) return false;
      const titlePattern = title === glob ? rawPattern : (compile(title) ?? rawPattern);
      let matched = false;
      for (const id of known) {
        let value = id;
        if (project) {
          const part = id.match(projectPrefix);
          if (!part?.[1] || !project(part[1].replaceAll("/", "\0"))) continue;
          value = id.slice(part[0].length);
        } else if (projects && glob.startsWith("**/")) {
          value = id.replace(projectPrefix, "");
        }
        if (!rawPattern(value) && !titlePattern(titleGlob(value, plainTitle))) continue;
        ids.add(id);
        matched = true;
      }
      return matched;
    };
    if (!collect(routeGlob) && !collect(compileGlob)) unmatched.push(index + 1);
  }
  return { ids, unmatched };
}

// A whole-file filter still has to honor the original titles or line IDs.
export function matchInventoryRules({ tests, kind, fileCases }: Inventory, patterns: string[]) {
  const files = matchAlways(tests, patterns, kind);
  if (!fileCases || !patterns.length) return files;
  const names = matchAlways(fileCases, patterns, kind === "jest-files" ? "jest" : kind);
  const paths = new Set(fileCases.filter((t) => names.ids.has(t.id)).map((t) => t.sourcePath));
  for (const test of tests) {
    if (test.sourcePath && paths.has(test.sourcePath)) files.ids.add(test.id);
  }
  const missed = new Set(names.unmatched);
  return { ids: files.ids, unmatched: files.unmatched.filter((index) => missed.has(index)) };
}

export function required(
  tests: TestCase[],
  changed: Set<string>,
  rules: Rules,
  always = matchAlways(tests, rules.always).ids,
) {
  const result = new Map<string, string[]>();
  for (const { id } of tests) {
    const reasons = [];
    if (changed.has(id)) reasons.push("changed-test");
    if (always.has(id)) reasons.push("mandatory");
    if (reasons.length) result.set(id, reasons);
  }
  return result;
}

export function propose(
  tests: TestCase[],
  mandatory: Map<string, string[]>,
  scores: Map<string, number>,
  rules: Rules,
): Proposal | undefined {
  const ids = tests.map((t) => t.id);
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    scores.size !== ids.length ||
    [...mandatory.keys()].some((id) => !scores.has(id))
  )
    return;
  let signal = false;
  const ranked = ids.map((id) => {
    const score = scores.get(id) ?? Number.NaN;
    if (score > 0) signal = true;
    return { id, score };
  });
  if (!signal || ranked.some(({ score }) => !Number.isFinite(score) || score < 0 || score > 1))
    return;
  ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const chosen = new Map<string, string[]>();
  for (const [rank, { id, score }] of ranked.entries()) {
    const reasons = [...(mandatory.get(id) ?? [])];
    if (score >= rules.threshold) reasons.push("above-threshold");
    if (rank < rules.min) reasons.push("top-k");
    if (reasons.length) chosen.set(id, reasons);
  }
  if (!chosen.size) return;
  const groups = new Set<string>();
  for (const { id, group } of tests) if (group && chosen.has(id)) groups.add(group);
  for (const { id, group } of tests) {
    if (group && groups.has(group) && !chosen.has(id)) chosen.set(id, ["run-together"]);
  }
  return { ids: [...chosen.keys()], reasons: Object.fromEntries(chosen) };
}
