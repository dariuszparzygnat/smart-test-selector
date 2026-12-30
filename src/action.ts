import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ConfigurationError, type Config } from "./config.ts";
import { AmbiguousXcode, discover } from "./discovery.ts";
import {
  Untrusted,
  UnsafeChange,
  event,
  revisions,
  changes,
  evidence,
  context,
  sensitive,
  type Revisions,
} from "./git.ts";
import { ContextLimit, type Metrics, type Scorer, score } from "./jev.ts";
import { propose, required, type Proposal } from "./policy.ts";
import { inside, run, type Run } from "./runtime.ts";

export const outcomes = {
  "force-full": "Full suite explicitly requested.",
  "untrusted-pr": "Fork or untrusted PR context. Selection disabled.",
  "missing-key": "No TypeSafe API key supplied.",
  "git-unavailable":
    "Check the tested revision, event and fetch-depth: 0. Supply base outside PRs.",
  "empty-diff": "No changed paths.",
  "unsafe-change":
    "Broad, sensitive, oversized or unmapped change. Check test source mappings and path rules.",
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
  proposal?: Proposal;
  scores?: Map<string, number>;
  revisions?: Revisions;
  metrics: Metrics;
  elapsedMs: number;
};
type Dependencies = { run: Run; score: Scorer; now: () => number; env: NodeJS.ProcessEnv };

export async function select(
  config: Config,
  key: string,
  deps: Dependencies = { run, score, now: Date.now, env: process.env },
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
  if (!key) return finish("missing-key");
  let failure: Reason = "git-unavailable";
  try {
    const pr = await event(env);
    if (config.command.includes(key))
      throw new ConfigurationError("Do not put the API key in list-command");
    const rev = await revisions(run, root, config, pr);
    data.revisions = rev;
    const changed = await changes(run, root, rev, config.fullPaths);
    if (!changed.length) return finish("empty-diff");
    failure = "discovery-failed";
    const tests = await discover(config, root, temp, dir, run);
    data.total = tests.length;
    if (
      tests.some(
        (t) => t.name.includes(key) || t.id.includes(key) || sensitive(t.name) || sensitive(t.id),
      )
    )
      return finish("unsafe-change");
    if (config.min >= tests.length) return finish("minimum-covers-all");
    failure = "unsafe-change";
    const { mandatory, production } = evidence(changed, tests);
    const must = required(tests, mandatory, config);
    if (must.size === tests.length) return finish("mandatory-all");
    const state = await context(run, root, rev, changed, production);
    if (
      sensitive(JSON.stringify(state)) ||
      state.patch.includes(key) ||
      state.changed_paths.some((path) => path.includes(key))
    )
      return finish("unsafe-change");
    failure = "api-error";
    const scores = await deps.score({
      key,
      model: config.model,
      state,
      tests,
      metrics: data.metrics,
    });
    const proposal = propose(tests, must, scores, config);
    if (!proposal) return finish("no-signal");
    data.proposal = proposal;
    data.scores = scores;
    if (proposal.ids.length === tests.length) return finish("all-selected");
    return finish(config.mode === "select" ? "subset" : "shadow");
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    if (error instanceof Untrusted) return finish("untrusted-pr");
    if (error instanceof UnsafeChange) return finish("unsafe-change");
    if (error instanceof AmbiguousXcode) return finish("ambiguous-xcode");
    if (error instanceof ContextLimit) return finish("context-limit");
    return finish(failure);
  }
}
