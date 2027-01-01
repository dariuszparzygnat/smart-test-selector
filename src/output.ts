import * as core from "@actions/core";
import { realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Decision, outcomes } from "./action.ts";
import type { Config } from "./config.ts";
import { maxChangedFiles, maxLocalPatchBytes, maxPatchBytes } from "./git.ts";
import { workingDir } from "./runtime.ts";
import { selectionRef } from "./selection.ts";
import { maxInlineFilter, runSettings, settingsName, vstestFilter } from "./vstest.ts";

const count = (value: number) => value.toLocaleString("en-US");

// A single selectable ID can cover many executed test cases.
function inventoryUnit(runner: Decision["runner"]) {
  if (runner === "junit") return "JUnit classes";
  if (runner === "jest-files") return "Jest test files";
  if (runner === "vstest") return "VSTest IDs";
  return "inventory IDs";
}

// Only fixed descriptions and aggregate numbers belong in public annotations.
const unsafeDetails: Record<string, string> = {
  "too-many-files": `More than ${maxChangedFiles} files changed.`,
  "line-count-unavailable": "Git could not verify the number of changed lines.",
  "patch-too-large": `The production diff exceeds the ${count(maxPatchBytes)}-byte safety limit.`,
  "local-patch-too-large": `The production diff exceeds the ${count(maxLocalPatchBytes)}-byte local scan limit.`,
  "patch-unavailable": "Git could not provide a complete production diff.",
  "binary-change": "An in-scope change contains binary data.",
  "unsafe-patch": "The production diff failed local content checks.",
  "sensitive-inventory": "A test identifier or name failed local content checks.",
  "sensitive-content": "The scoring input failed local content checks.",
  "force-full-path": "A changed path matched force-full-paths.",
  "protected-path": "A changed path is protected or outside the supported file types.",
  "unsafe-path": "A changed path could not be validated.",
  "mixed-rename": "A rename crossed a path rule boundary.",
  "unmapped-test": "The selector could not map every changed test to the inventory.",
  "mixed-source": "A changed file may mix production, generated or test code.",
  "shared-test-source": "A changed source may affect tests in other files.",
  "shared-test-module": "Other tests may depend on a changed test module.",
  "conditional-tests": "Conditional tests prevent reliable selection.",
  "dirty-checkout": "Tracked files changed in the working tree or index.",
  "checkout-changed": "The checked-out commit changed during selection.",
  "unsupported-change": "The Git change could not be safely classified.",
};

function explain(d: Decision, config: Config) {
  const { reason, detail, lineStats } = d;
  const code = detail ? `${reason} (${detail})` : reason;
  const lines = lineStats
    ? `${count(lineStats.changedLines)} changed ${lineStats.changedLines === 1 ? "line" : "lines"} (+${count(lineStats.additions)} / -${count(lineStats.deletions)})`
    : "";
  const limit = count(config.maxChangedLines);
  if (detail === "changed-lines-exceeded" && lines)
    return `${code} — ${lines} exceed max-changed-lines (${limit}).`;
  const description = reason === "unsafe-change" && detail ? unsafeDetails[detail] : undefined;
  const stats = lines ? ` ${lines} out of ${limit} allowed.` : "";
  return `${code} — ${description ?? outcomes[reason]}${stats}`;
}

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
  const changedCount = proposal?.ids.filter((id) =>
    proposal.reasons[id]?.includes("changed-test"),
  ).length;
  const effective = selected?.length ?? total;
  const proposedPct = proposed ? reduction(proposed) : undefined;
  const pct = selected ? reduction(selected.length) : 0;
  const unit = inventoryUnit(d.runner);
  const headline = runAll
    ? `Full suite · ${pct}% reduction in ${unit}`
    : `Selected ${effective} of ${total} ${unit} · ${pct}% fewer`;
  const explanation = explain(d, config);
  const preview =
    runAll && proposed && proposed !== total
      ? ` Proposed ${proposed} of ${total} ${unit} (${proposedPct}% fewer).`
      : "";
  const message = `${headline}. ${explanation}${preview}`;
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
      dotnetScoreConditional: config.scoreConditional,
      codeContext: d.codeContext ?? null,
      detail: d.detail ?? null,
      additions: d.lineStats?.additions ?? null,
      deletions: d.lineStats?.deletions ?? null,
      changedLines: d.lineStats?.changedLines ?? null,
      maxChangedLines: config.maxChangedLines,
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
  const lines = selected ? `${selected.join("\n")}\n` : "";
  const path = selected ? await atomic(dir, "selected.txt", lines) : "";
  let args = "";
  let multiline = "";
  let selection = "";
  let filter = "";
  let dotnetFilter = "";
  let settings = "";
  if (selected && d.args?.length && d.runner && d.revisions) {
    const json = `${JSON.stringify(d.args)}\n`;
    args = await atomic(dir, "runner-args.json", json);
    multiline = d.args.join("\n");
    let content = d.runner === "playwright" ? lines : json;
    if (d.runner === "vstest") {
      const expression = vstestFilter(selected);
      if (Buffer.byteLength(expression) <= maxInlineFilter) dotnetFilter = expression;
      content = runSettings(expression);
      settings = await atomic(dir, settingsName, content);
      filter = settings;
    } else if (d.runner === "playwright") {
      filter = path;
    } else if (d.runner === "go") {
      filter = d.args[1] ?? "";
    } else if (d.runner === "jest") {
      filter = d.args[0]?.slice("--testNamePattern=".length) ?? "";
    } else if (d.runner === "pytest" || d.runner === "junit") {
      // PYTEST_ADDOPTS precedes the user's CLI flags. A "--" here makes
      // pytest 8 interpret later flags as paths. IDs starting with - or @
      // were already rejected by the encoder.
      const entries = d.runner === "pytest" ? d.args.filter((arg) => arg !== "--") : d.args;
      const file = await atomic(dir, "filters.txt", `${entries.join("\n")}\n`);
      // PYTEST_ADDOPTS is parsed with shlex, including on Windows.
      filter = d.runner === "pytest" ? JSON.stringify(`@${file}`) : `@${file}`;
    }
    const root = await realpath(process.env.GITHUB_WORKSPACE ?? "");
    const cwd = await workingDir(root, config.workingDirectory);
    selection = selectionRef(dir, d.runner, cwd, d.revisions.head, content);
  }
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
  const annotation = { title: "Smart Test Selector" };
  if (["force-full", "full-suite-event", "all-selected", "shadow", "subset"].includes(reason))
    core.notice(message, annotation);
  else core.warning(message, annotation);
  const summary = [
    `### Smart Test Selector · ${config.provider} · ${d.runner ?? config.framework}${d.runnerTier ? ` (${d.runnerTier})` : ""}`,
    `**${headline}**\n\n${explanation}` +
      (d.codeContext ? ` Scoring context — ${d.codeContext}.` : "") +
      (changedCount
        ? ` The proposal includes ${changedCount} mandatory IDs from changed test files.`
        : "") +
      (d.runner === "vstest"
        ? " Counts are unique VSTest IDs. One ID can run multiple cases."
        : ""),
    "Inventory | Proposed | Effective | Scoring requests | Selection time",
    "--- | --- | --- | --- | ---",
    [
      total ?? "unknown",
      proposed ? `${proposed} (${proposedPct}% fewer)` : "unavailable",
      `${effective ?? "all"} (${pct}% fewer)`,
      d.metrics.requests,
      `${elapsedMs} ms`,
    ].join(" | "),
  ];
  await core.summary
    .addRaw(`${summary.slice(0, 2).join("\n\n")}\n\n${summary.slice(2).join("\n")}\n`)
    .write();
  const outputs = {
    runner: d.runner,
    "runner-tier": d.runnerTier,
    selection,
    filter,
    "dotnet-filter": dotnetFilter,
    "dotnet-settings-file": settings,
    "runner-args": Buffer.byteLength(multiline) <= 16_384 ? multiline : "",
    "runner-args-file": args,
    "total-count": total,
    "selected-count": effective,
    "reduction-percentage": pct,
    "proposed-count": proposed,
    "proposed-reduction-percentage": proposedPct,
    reason,
    "reason-detail": d.detail,
    "changed-lines": d.lineStats?.changedLines,
    "decision-message": message,
    report,
    "selected-tests-file": path,
    "selected-tests": Buffer.byteLength(compact) <= 16_384 ? compact : "",
    "run-all": String(runAll),
  };
  for (const [key, value] of Object.entries(outputs)) core.setOutput(key, String(value ?? ""));
}
