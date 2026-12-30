import { matchesGlob } from "node:path/posix";
import type { Config } from "./config.ts";
import type { TestCase } from "./discovery.ts";

export type Rules = Pick<Config, "min" | "threshold" | "always">;
export type Proposal = { ids: string[]; reasons: Record<string, string[]> };
export function required(tests: TestCase[], changed: Set<string>, rules: Rules) {
  const result = new Map<string, string[]>();
  for (const { id } of tests) {
    const reasons = [];
    if (changed.has(id)) reasons.push("changed-test");
    if (rules.always.some((g) => matchesGlob(id, g))) reasons.push("mandatory");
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
  return { ids: [...chosen.keys()], reasons: Object.fromEntries(chosen) };
}
