import * as core from "@actions/core";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Decision, outcomes } from "./action.ts";
import type { Config } from "./config.ts";

async function atomic(dir: string, name: string, text: string) {
  const path = join(dir, name);
  await writeFile(`${path}.tmp`, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(`${path}.tmp`, path);
  return path;
}
export async function publish(config: Config, dir: string, d: Decision) {
  if (!process.env.GITHUB_OUTPUT || !process.env.GITHUB_STEP_SUMMARY)
    throw new Error("Missing Actions command files");
  const { reason, total, proposal, elapsedMs } = d;
  const runAll = reason !== "subset";
  const selected = runAll ? undefined : proposal?.ids;
  if (
    !runAll &&
    (config.mode !== "select" || !total || !selected?.length || selected.length >= total)
  )
    throw new Error("Invalid decision");
  const reduction = (count: number) => Number((100 * (1 - count / (total ?? count))).toFixed(2));
  const proposed = proposal?.ids.length;
  const effective = selected?.length ?? total;
  const proposedPct = proposed ? reduction(proposed) : undefined;
  const pct = selected ? reduction(selected.length) : 0;
  const report = await atomic(
    dir,
    "report.json",
    `${JSON.stringify({
      version: 1,
      mode: config.mode,
      reason,
      runAll,
      total: total ?? null,
      selectedCount: effective ?? null,
      reductionPercentage: pct,
      proposedCount: proposed ?? null,
      proposedReductionPercentage: proposedPct ?? null,
      proposedIds: proposal?.ids ?? null,
      reasons: proposal?.reasons ?? {},
      fallback: proposal ? null : reason,
      scores: d.scores ? Object.fromEntries(d.scores) : undefined,
      elapsedMs,
      revisions: d.revisions ?? null,
      model: config.model,
      analysis: "names",
      threshold: config.threshold,
      minTests: config.min,
      scoring: d.metrics,
    })}\n`,
  );
  const path = selected ? await atomic(dir, "selected.txt", `${selected.join("\n")}\n`) : "";
  const compact = selected ? JSON.stringify(selected) : "";
  if (!proposal && reason !== "force-full") core.warning(`${reason} — ${outcomes[reason]}`);
  const summary = [
    "### Smart Test Selector",
    `**${reason}** — ${outcomes[reason]}`,
    "Inventory | Proposed | Effective | Selection time",
    "--- | --- | --- | ---",
    [
      total ?? "unknown",
      proposed ? `${proposed} (${proposedPct}% fewer)` : "unavailable",
      `${effective ?? "all"} (${pct}% fewer)`,
      `${elapsedMs} ms`,
    ].join(" | "),
  ];
  await core.summary
    .addRaw(`${summary.slice(0, 2).join("\n\n")}\n\n${summary.slice(2).join("\n")}\n`)
    .write();
  const outputs = {
    "total-count": total,
    "selected-count": effective,
    "reduction-percentage": pct,
    "proposed-count": proposed,
    "proposed-reduction-percentage": proposedPct,
    reason,
    report,
    "selected-tests-file": path,
    "selected-tests": Buffer.byteLength(compact) <= 16_384 ? compact : "",
    "run-all": String(runAll),
  };
  for (const [key, value] of Object.entries(outputs)) core.setOutput(key, String(value ?? ""));
}
