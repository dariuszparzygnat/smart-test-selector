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
    (config.mode !== "select" ||
      d.codeContext !== "production-diff" ||
      (d.runnerTier !== "stable" && !config.allowExperimental) ||
      !total ||
      !selected?.length ||
      selected.length >= total)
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
      provider: config.provider,
      framework: config.framework,
      runner: d.runner ?? null,
      runnerTier: d.runnerTier ?? null,
      inventorySource: config.file ? "file" : config.command ? "command" : "native",
      allowExperimental: config.allowExperimental,
      codeContext: d.codeContext ?? null,
      detail: d.detail ?? null,
      unmatchedAlways: d.unmatchedAlways ?? null,
      unmatchedPaths: d.unmatchedPaths,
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
      fallback: ["subset", "shadow", "all-selected"].includes(reason) ? null : reason,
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
  const args =
    selected && d.args?.length
      ? await atomic(dir, "runner-args.json", `${JSON.stringify(d.args)}\n`)
      : "";
  const compact = selected ? JSON.stringify(selected) : "";
  for (const [name, missing] of Object.entries(d.unmatchedPaths ?? {})) {
    if (missing.length)
      core.warning(
        `No repository paths matched ${missing.length} ${name} rule(s). Check the rule numbers in the private report.`,
      );
  }
  if (d.unmatchedAlways?.length) {
    core.warning(
      `No tests matched ${d.unmatchedAlways.length} always-include rule(s). Check the rule numbers in the private report.`,
    );
  }
  if (!["force-full", "full-suite-event", "all-selected", "shadow", "subset"].includes(reason))
    core.warning(`${reason} — ${outcomes[reason]}`);
  const summary = [
    `### Smart Test Selector · ${config.provider} · ${d.runner ?? config.framework}${d.runnerTier ? ` (${d.runnerTier})` : ""}`,
    `**${reason}** — ${outcomes[reason]} ${d.detail ?? ""}` +
      (d.codeContext ? ` Scoring context — ${d.codeContext}.` : ""),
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
    runner: d.runner,
    "runner-tier": d.runnerTier,
    "runner-args-file": args,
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
