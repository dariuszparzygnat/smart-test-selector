import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ConfigurationError, type Config } from "./config.ts";
import {
  AmbiguousJestInventory,
  AmbiguousXcode,
  IncompatibleEnvironment,
  inventory,
} from "./discovery.ts";
import {
  Untrusted,
  UnsafeChange,
  event,
  revisions,
  changes,
  lineStats,
  checkCheckout,
  checkSwiftTraits,
  unmatchedPaths,
  evidence,
  refineChangedTests,
  context,
  type LineStats,
  type Revisions,
} from "./git.ts";
import { providerFor } from "./providers/index.ts";
import { ScoringError, type ChangeContext, type Metrics, type Scorer } from "./providers/types.ts";
import { Ambiguous, Unsupported, type FilterKind } from "./adapters/types.ts";
import { checkVitestFiles, filterArgs } from "./adapters/filters.ts";
import { containsSecret, sensitive } from "./secrets.ts";
import {
  matchInventoryRules,
  propose,
  required,
  runnerTier,
  type RunnerTier,
  type Proposal,
} from "./policy.ts";
import { discoveryVariables, inside, run, type Run } from "./runtime.ts";

export const outcomes = {
  "force-full": "Full suite explicitly requested.",
  "full-suite-event": "Push and merge queue checks always run the full suite.",
  "code-withheld": "Paths-only proposals are for evaluation. Run the full suite.",
  "experimental-runner":
    "This runner requires allow-experimental for selection. Run the full suite.",
  "untrusted-pr": "Cross-repository PR or unsupported event. Selection disabled.",
  "missing-key": "No scoring provider key supplied.",
  "git-unavailable":
    "Check the tested revision, event and fetch-depth: 0. Supply base outside PRs.",
  "invalid-test-paths":
    "Check test-paths for absolute paths, parent directories or backslashes. Use repository-relative globs with forward slashes.",
  "invalid-score-only-paths":
    "Check score-only-paths for absolute paths, parent directories or backslashes. Use repository-relative globs with forward slashes.",
  "invalid-documentation-paths": "Use repository-relative globs for documentation-paths.",
  "invalid-mandatory-test-paths": "Use repository-relative globs for mandatory-test-paths.",
  "invalid-force-full-paths":
    "Check force-full-paths for absolute paths, parent directories or backslashes. Use repository-relative globs with forward slashes.",
  "empty-diff": "No changed paths in scope.",
  "unsafe-change":
    "Broad, sensitive, oversized or unmapped change. Check test source mappings and path rules.",
  "ambiguous-framework":
    "Several runners or build products match. Choose framework, working-directory or dotnet-assembly.",
  "ambiguous-jest-inventory": "Specify jest-inventory as names or files for a Jest tests-file.",
  "unsupported-framework":
    "No supported runner or compatible discovery interface found. Provide tests-file.",
  "discovery-environment":
    "Runner options could change collection. Supply a complete tests-file from the same configuration.",
  "unsafe-filter": "Cannot represent this subset safely for the runner.",
  "ambiguous-xcode": "Specify one Xcode container, scheme and destination or provide tests-file.",
  "discovery-failed": "Check inventory format, path, discovery status and prebuilt test products.",
  "minimum-covers-all": "The minimum covers the inventory.",
  "mandatory-all": "Every test is mandatory.",
  "context-limit": "The complete request does not fit the scoring budget.",
  "api-error": "Scoring failed. Check the key, model, quota and service availability.",
  "no-signal": "No reliable proposal was available.",
  "all-selected": "The proposal includes every test.",
  shadow: "Preview only. Run the full suite.",
  subset: "Validated subset available.",
};
export type Reason = keyof typeof outcomes;
export type Decision = {
  reason: Reason;
  total?: number;
  runner?: FilterKind;
  runnerTier?: RunnerTier;
  codeContext?: ChangeContext["code"];
  args?: string[];
  detail?: string;
  unmatchedAlways?: number[];
  unmatchedPaths?: Record<string, number[]>;
  proposal?: Proposal;
  scores?: Map<string, number>;
  revisions?: Revisions;
  lineStats?: LineStats;
  metrics: Metrics;
  elapsedMs: number;
};
type Dependencies = { run: Run; score?: Scorer; now: () => number; env: NodeJS.ProcessEnv };

// Only explicitly reviewed, mapped test paths are exempt from the folder
// grant. Construct a fresh object before crossing the provider boundary.
function scoringChange(
  { paths, grantPaths, patch, localOnly }: Awaited<ReturnType<typeof context>>,
  directories: string[],
): ChangeContext {
  if (
    !localOnly &&
    patch &&
    grantPaths.every((path) => directories.some((dir) => dir === "." || path.startsWith(`${dir}/`)))
  )
    return { paths, code: "production-diff", patch };
  return { paths, code: "paths-only" };
}

export async function select(
  config: Config,
  key: string,
  deps: Dependencies = { run, now: Date.now, env: process.env },
) {
  const { env, now, run } = deps;
  const start = now();
  if (!env.GITHUB_WORKSPACE || !env.RUNNER_TEMP) throw new Error("Missing runner directories");
  const root = await realpath(env.GITHUB_WORKSPACE);
  const temp = await realpath(env.RUNNER_TEMP);
  if (inside(root, temp)) throw new Error("RUNNER_TEMP inside workspace");
  const dir = await mkdtemp(join(temp, "smart-test-selector-"));
  const data: Decision = {
    reason: "git-unavailable",
    metrics: { requests: 0, elapsedMs: 0 },
    elapsedMs: 0,
  };
  const finish = (reason: Reason) => ({
    dir,
    decision: { ...data, reason, elapsedMs: now() - start },
  });
  if ((key && config.model.includes(key)) || sensitive(config.model))
    throw new ConfigurationError("Do not put a credential in model");
  if (config.force) return finish("force-full");
  if (env.GITHUB_EVENT_NAME === "push" || env.GITHUB_EVENT_NAME === "merge_group")
    return finish("full-suite-event");
  if (!key) return finish("missing-key");
  let failure: Reason = "git-unavailable";
  try {
    const pr = await event(env);
    if ([...discoveryVariables, ...config.extraEnv].some((name) => env[name]?.includes(key)))
      throw new ConfigurationError("Do not put the API key in discovery variables");
    if (config.command.includes(key))
      throw new ConfigurationError("Do not put the API key in list-command");
    if (config.testPaths.includes("")) return finish("invalid-test-paths");
    if (config.scoreOnlyPaths.includes("")) return finish("invalid-score-only-paths");
    if (config.documentationPaths.includes("")) return finish("invalid-documentation-paths");
    if (config.mandatoryTestPaths.includes("")) return finish("invalid-mandatory-test-paths");
    if (config.fullPaths.includes("")) return finish("invalid-force-full-paths");
    const rev = await revisions(run, root, config, pr);
    data.revisions = rev;
    await checkCheckout(run, root, rev.head);
    const changed = await changes(run, root, rev, config);
    if (changed.every((change) => change.rule === "omit")) {
      data.lineStats = { additions: 0, deletions: 0, changedLines: 0 };
      return finish("empty-diff");
    }
    data.lineStats = await lineStats(run, root, rev, changed);
    if (data.lineStats.changedLines > config.maxChangedLines)
      throw new UnsafeChange("changed-lines-exceeded");
    data.unmatchedPaths = await unmatchedPaths(run, root, changed, config);
    failure = "discovery-failed";
    const inv = await inventory(config, root, temp, dir, run, env);
    const { tests, kind } = inv;
    data.runner = kind;
    data.runnerTier = runnerTier(kind, config);
    data.total = tests.length;
    if (
      tests.some(
        (t) => t.name.includes(key) || t.id.includes(key) || sensitive(t.name) || sensitive(t.id),
      )
    )
      throw new UnsafeChange("sensitive-inventory");
    const always = matchInventoryRules(inv, config.always);
    data.unmatchedAlways = always.unmatched;
    const candidates = tests.filter((test) => !test.conditional);
    if (config.min >= candidates.length) return finish("minimum-covers-all");
    failure = "unsafe-change";
    if (changed.some(({ paths }) => paths.some((path) => inv.sharedSources?.has(path))))
      throw new UnsafeChange("shared-test-source");
    const { mandatory, production } = evidence(changed, tests, config.testPaths);
    if (inv.unchangedMethods)
      await refineChangedTests(run, root, rev, changed, tests, mandatory, inv.unchangedMethods);
    const must = required(candidates, mandatory, config, always.ids);
    if (must.size === candidates.length) return finish("mandatory-all");
    if (kind === "xcode") await checkSwiftTraits(run, root, rev.head);
    const state = await context(run, root, rev, changed, production);
    await checkCheckout(run, root, rev.head);
    if (
      state.patch.includes(key) ||
      state.paths.some((path) => path.includes(key)) ||
      (await containsSecret([
        config.model,
        ...state.paths,
        state.patch,
        ...tests.map((t) => t.name),
      ]))
    )
      throw new UnsafeChange("sensitive-content");
    failure = "api-error";
    const backend = providerFor(config.provider);
    if (!backend) throw new ConfigurationError("Unknown provider");
    const change = scoringChange(state, config.codeDirectories);
    if (state.localOnly) data.detail = "score-only-path";
    data.codeContext = change.code;
    const scores = await (deps.score ?? backend.score)({
      signal: AbortSignal.timeout(backend.limits.timeoutMs),
      key,
      model: config.model,
      change,
      tests: candidates.map(({ id, name }) => ({ id, name })),
      metrics: data.metrics,
    });
    const proposal = propose(candidates, must, scores, config);
    if (!proposal) return finish("no-signal");
    for (const test of tests) {
      if (!test.conditional) continue;
      proposal.ids.push(test.id);
      proposal.reasons[test.id] = mandatory.has(test.id)
        ? ["conditional", "changed-test"]
        : ["conditional"];
    }
    if (kind === "pytest") {
      const selected = new Set(proposal.ids);
      proposal.ids = tests.map((test) => test.id).filter((id) => selected.has(id));
    }
    data.proposal = proposal;
    data.scores = scores;
    if (proposal.ids.length === tests.length) return finish("all-selected");
    if (state.localOnly) {
      await checkCheckout(run, root, rev.head);
      return finish(config.mode === "shadow" ? "shadow" : "code-withheld");
    }
    failure = "unsafe-filter";
    if (inv.requiredProjects?.length) {
      const projects = new Set(proposal.ids.map((id) => id.match(/^\[([^\]]+)\] › /)?.[1] ?? ""));
      if (inv.requiredProjects.some((names) => !names.some((name) => projects.has(name)))) {
        data.detail = "missing-support-project";
        return finish("unsafe-filter");
      }
    }
    const args = filterArgs(kind, proposal.ids, join(dir, "selected.txt"), inv.vitestWholeFiles);
    if (kind === "pytest" && inv.pytestConfig) args.unshift("-c", inv.pytestConfig);
    if (
      args.some((arg) => /[\r\n\0]/.test(arg)) ||
      Buffer.byteLength(JSON.stringify(args)) > (process.platform === "win32" ? 20000 : 96000)
    )
      return finish("unsafe-filter");
    if (kind === "vitest") await checkVitestFiles(args, inv);
    await checkCheckout(run, root, rev.head);
    if (config.mode === "shadow") return finish("shadow");
    if (change.code === "paths-only") return finish("code-withheld");
    if (data.runnerTier !== "stable" && !config.allowExperimental)
      return finish("experimental-runner");
    data.args = args;
    return finish("subset");
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    if (error instanceof Untrusted) return finish("untrusted-pr");
    if (error instanceof UnsafeChange) {
      // A late checkout change also invalidates the proposal in the report.
      data.proposal = undefined;
      data.detail = error.code;
      return finish("unsafe-change");
    }
    if (error instanceof Ambiguous) return finish("ambiguous-framework");
    if (error instanceof AmbiguousJestInventory) return finish("ambiguous-jest-inventory");
    if (error instanceof IncompatibleEnvironment) return finish("discovery-environment");
    if (error instanceof Unsupported) return finish("unsupported-framework");
    if (error instanceof AmbiguousXcode) return finish("ambiguous-xcode");
    if (error instanceof ScoringError) {
      data.detail = error.kind;
      return finish(error.kind === "context" ? "context-limit" : "api-error");
    }
    return finish(failure);
  }
}
