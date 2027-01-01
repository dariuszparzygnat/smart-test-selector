import { readFile } from "node:fs/promises";
import { pathRule } from "./globs.ts";
import { pytestConfigs } from "./adapters/pytest.ts";
import type { Config } from "./config.ts";
import { type TestCase, validPath } from "./inventory.ts";
import { type Run, nonPrEvents, OutputLimitExceeded } from "./runtime.ts";
import { sensitive, sensitivePatch } from "./secrets.ts";
export { sensitive };

export type Revisions = { base: string; head: string };
export type LineStats = { additions: number; deletions: number; changedLines: number };
export const maxChangedFiles = 150;
export const maxPatchBytes = 24_000;
export const maxLocalPatchBytes = 128 * 1024;
export type PullRequest = Revisions & { merge?: string };
export type Change = {
  paths: string[];
  status: string;
  rule?: "score-only" | "omit" | "mandatory-test";
};
import { resolve as resolvePath } from "node:path";
export class UnsafeChange extends Error {
  readonly code: string;
  constructor(code = "unsupported-change") {
    super(code);
    this.code = code;
  }
}
export class Untrusted extends Error {}

function sha(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
    throw new Error("Missing Git identity");
  return value;
}
export async function event(env: NodeJS.ProcessEnv): Promise<PullRequest | undefined> {
  const name = env.GITHUB_EVENT_NAME;
  if (!name && env.GITHUB_ACTIONS !== "true") return; // Local invocation with explicit base.
  if (name && nonPrEvents.includes(name)) return;
  if (name !== "pull_request") throw new Untrusted();
  const data = JSON.parse(await readFile(env.GITHUB_EVENT_PATH ?? "", "utf8"));
  const pr = data?.pull_request;
  const source = pr?.head?.repo;
  const target = pr?.base?.repo;
  if (
    !source ||
    !target ||
    typeof target.full_name !== "string" ||
    !target.full_name ||
    source.full_name !== target.full_name ||
    (source.id !== undefined && target.id !== undefined && source.id !== target.id) ||
    (env.GITHUB_REPOSITORY && env.GITHUB_REPOSITORY !== target.full_name)
  )
    throw new Untrusted();
  return { base: sha(pr.base.sha), head: sha(pr.head.sha), merge: env.GITHUB_SHA };
}

// Overrides are exact endpoints. Without a base override, preserve PR semantics.
export async function revisions(
  run: Run,
  root: string,
  config: Config,
  pr?: PullRequest,
): Promise<Revisions> {
  const git = async (...args: string[]) => (await run("git", args, root, 8192, 10_000)).trimEnd();
  if (resolvePath(await git("rev-parse", "--show-toplevel")) !== root)
    throw new Error("Expected workspace root");
  const resolve = async (ref: string) =>
    sha(await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`));
  const head = await resolve("HEAD");
  if (config.head && (await resolve(config.head)) !== head) throw new Error("Wrong checkout");
  if (pr && !config.head && head !== pr.head && head !== pr.merge) throw new Error("Wrong PR");
  if (config.base) return { base: await resolve(config.base), head };
  if (!pr) throw new Error("Supply base outside PRs");
  if (head === pr.head) {
    if ((await git("rev-parse", "--is-shallow-repository")) !== "false")
      throw new Error("Full history required to compute the merge base");
    const base = sha(await git("merge-base", "--all", pr.base, head));
    return { base, head };
  }
  const [base, second, ...more] = (await git("show", "-s", "--format=%P", head)).split(" ");
  if (head !== pr.merge || second !== pr.head || more.length || !base)
    throw new Error("Invalid merge");
  return { base: await resolve(sha(base)), head };
}

const diff = [
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
  "--ignore-submodules=none",
];
async function checkoutStatus(
  run: Run,
  root: string,
  expectedHead: string,
  options: string[] = [],
) {
  const status = await run(
    "git",
    [
      "--no-optional-locks",
      ...options,
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "-z",
      "--untracked-files=no",
      "--ignore-submodules=none",
    ],
    root,
    128 * 1024,
    10_000,
  );
  // A clean checkout can still be a different commit after a discovery hook.
  // Read HEAD and tracked changes from the same NUL-delimited status result.
  const records = status.split("\0");
  if (!records.includes(`# branch.oid ${expectedHead}`)) throw new UnsafeChange("checkout-changed");
  return records.every((record) => !record || record.startsWith("# "));
}

export async function checkCheckout(run: Run, root: string, expectedHead: string) {
  if (await checkoutStatus(run, root, expectedHead)) return;
  // A checkout made with core.autocrlf can look dirty to a Git process
  // with no user/system settings. Retry with only validated EOL settings.
  const config = await run(
    "git",
    ["config", "--null", "--get-regexp", "^core[.](autocrlf|eol)$"],
    root,
    8192,
    10_000,
    { readGitEol: true, allowNoMatch: true },
  );
  const options: string[] = [];
  for (const item of config.split("\0")) {
    if (!item) continue;
    const option = item.replace("\n", "=");
    if (
      !/^core\.(?:autocrlf=(?:true|false|input|on|off|yes|no|0|1)|eol=(?:lf|crlf|native))$/i.test(
        option,
      )
    )
      throw new UnsafeChange("dirty-checkout");
    options.push("-c", option);
  }
  if (options.length && (await checkoutStatus(run, root, expectedHead, options))) return;
  throw new UnsafeChange("dirty-checkout");
}

// A rule need not match this particular diff. Warn only when neither a
// tracked path nor a removed/renamed path matches it.
export async function unmatchedPaths(run: Run, root: string, changed: Change[], config: Config) {
  const paths = changed.flatMap((change) => change.paths);
  const missing = (rules: string[]) =>
    rules
      .map((rule, index) => ({ index: index + 1, match: pathRule(rule) }))
      .filter(({ match }) => !paths.some(match));
  const tests = missing(config.testPaths);
  const full = missing(config.fullPaths);
  const scoreOnly = missing(config.scoreOnlyPaths);
  const docs = missing(config.documentationPaths);
  const mandatory = missing(config.mandatoryTestPaths);
  if (!tests.length && !full.length && !scoreOnly.length && !docs.length && !mandatory.length)
    return;
  let tracked: string[];
  try {
    tracked = (
      await run("git", ["ls-files", "--cached", "-z"], root, 8 * 1024 * 1024, 10_000)
    ).split("\0");
  } catch {
    // Listing the entire index is optional and can exceed the output cap.
    // Enforcement uses the separately validated diff, never this listing.
    return;
  }
  tracked.pop();
  const unmatched = (rules: typeof tests) =>
    rules.filter(({ match }) => !tracked.some(match)).map(({ index }) => index);
  return {
    "test-paths": unmatched(tests),
    "force-full-paths": unmatched(full),
    ...(config.scoreOnlyPaths.length && { "score-only-paths": unmatched(scoreOnly) }),
    ...(config.documentationPaths.length && { "documentation-paths": unmatched(docs) }),
    ...(config.mandatoryTestPaths.length && { "mandatory-test-paths": unmatched(mandatory) }),
  };
}
export async function changes(
  run: Run,
  root: string,
  rev: Revisions,
  config: Config,
): Promise<Change[]> {
  const raw = await run(
    "git",
    [...diff, "--raw", "--no-abbrev", "-z", rev.base, rev.head, "--"],
    root,
    128 * 1024,
    10_000,
  );
  if (!raw) return [];
  const tokens = raw.split("\0");
  if (tokens.pop() !== "") throw new UnsafeChange();
  const result: Change[] = [];
  const rules = config.fullPaths.map(pathRule);
  const scoreOnlyRules = config.scoreOnlyPaths.map(pathRule);
  const documentation = config.documentationPaths.map(pathRule);
  const mandatoryTests = config.mandatoryTestPaths.map(pathRule);
  const classify = (path: string): Change["rule"] => {
    if (!validPath(path)) throw new UnsafeChange("unsafe-path");
    if (rules.some((match) => match(path))) throw new UnsafeChange("force-full-path");
    if (scoreOnlyRules.some((match) => match(path))) {
      if (!eligibleForScoreOnly(path)) throw new UnsafeChange("protected-path");
      return "score-only";
    }
    if (mandatoryTests.some((match) => match(path))) {
      if (broad(path) || !looksLikeTest(path)) throw new UnsafeChange("protected-path");
      return "mandatory-test";
    }
    if (documentation.some((match) => match(path))) {
      if (!/\.(?:md|png|jpe?g|webp)$/i.test(path) || !eligibleForScoreOnly(path))
        throw new UnsafeChange("protected-path");
      return "omit";
    }
    if (config.excludedDirectories.some((dir) => path.startsWith(`${dir}/`))) {
      if (sensitivePath.test(path) || /(?:^|\/)\./.test(path))
        throw new UnsafeChange("protected-path");
      return "omit";
    }
    if (broad(path)) throw new UnsafeChange("protected-path");
  };
  for (let i = 0; i < tokens.length; ) {
    const header = tokens[i++] ?? "";
    const match =
      /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) [0-9a-f]+ [0-9a-f]+ ([AMD]|R\d+)$/.exec(
        header,
      );
    if (!match?.[1]) throw new UnsafeChange();
    if (result.length >= maxChangedFiles) throw new UnsafeChange("too-many-files");
    const status = match[1][0] ?? "";
    const paths = tokens.slice(i, i + (status === "R" ? 2 : 1));
    i += paths.length;
    if (paths.length !== (status === "R" ? 2 : 1)) throw new UnsafeChange();
    // Never hide the production side of a rename from local checks.
    const [rule, ...rest] = paths.map(classify);
    if (rest.some((other) => other !== rule)) throw new UnsafeChange("mixed-rename");
    result.push({ paths, status, ...(rule && { rule }) });
  }
  return result;
}

// Use the same revisions and rename detection as the path checks. Git's
// numstat counts edits as a deletion plus an addition, without diff headers.
export async function lineStats(
  run: Run,
  root: string,
  rev: Revisions,
  changed: Change[],
): Promise<LineStats> {
  const raw = await run(
    "git",
    [...diff, "--numstat", "-z", rev.base, rev.head, "--"],
    root,
    128 * 1024,
    10_000,
  ).catch(() => {
    throw new UnsafeChange("line-count-unavailable");
  });
  const tokens = raw.split("\0");
  let i = 0;
  let additions = 0;
  let deletions = 0;
  for (const { paths, rule } of changed) {
    const row = tokens[i++]?.match(/^(\d+|-)\t(\d+|-)\t(.*)$/u);
    // With -z a rename has an empty third field followed by both paths.
    if (!row) throw new UnsafeChange("line-count-unavailable");
    const names = row[3] ? [row[3]] : [tokens[i++], tokens[i++]];
    if (paths.length !== names.length || paths.some((path, index) => path !== names[index]))
      throw new UnsafeChange("line-count-unavailable");
    if (rule === "omit") continue;
    if (row[1] === "-" && row[2] === "-") {
      if (rule === "score-only") continue;
      throw new UnsafeChange("binary-change");
    }
    additions += Number(row[1]);
    deletions += Number(row[2]);
  }
  const changedLines = additions + deletions;
  if (tokens.length !== i + 1 || tokens[i] !== "" || !Number.isSafeInteger(changedLines))
    throw new UnsafeChange("line-count-unavailable");
  return { additions, deletions, changedLines };
}

const sourceExtension =
  /\.(?:swift|m|mm|h|c|cc|cpp|hpp|py|[cm]?js|jsx|[cm]?ts|tsx|css|scss|vue|svelte|razor|java|kt|kts|cs|go|rb|php|scala|dart|rs)$/i;
const sensitivePath =
  /secret|credential|private[-_]?key|api[-_]?key|password|provision|entitlement/i;

// Even an overly broad opt-in cannot approve arbitrary manifests, hidden
// configuration, credentials or workflows. Only names leave the checkout.
function eligibleForScoreOnly(path: string) {
  if (sensitivePath.test(path)) return false;
  if (/(?:^|\/)\./.test(path)) return /^\.agents\/skills\/[^./][^/]*\/SKILL\.md$/.test(path);
  return (
    /\.(?:md|mdx|png|jpe?g|webp)$/i.test(path) ||
    /(?:^|\/)project\.ya?ml$/i.test(path) ||
    (sourceExtension.test(path) && looksLikeTest(path))
  );
}

// Unknown extensions and infrastructure changes are deliberately ineligible.
function broad(path: string) {
  return (
    !sourceExtension.test(path) ||
    sensitivePath.test(path) ||
    /(^|\/)(?:\.|__?(?:mocks|snapshots|fixtures)__?|node_modules|pods|vendor|build|buildSrc|build-logic|dist|generated|coverage|scripts?|ci|fastlane|support|sharedtests?|test(?:helpers?|support|utils?|data|resources)|fixtures?|snapshots?|mocks?)(?:\/|$)/i.test(
      path,
    ) ||
    /(?:^|\/)(?:build\.rs|settings\.gradle\.kts|.*\.csproj|assemblyinfo\.cs|.*\.d\.ts|(?:vitest\.workspace|jest\.preset|karma\.conf|gulpfile|gruntfile|webpack\.mix)(?:\.babel)?\.[cm]?[jt]s|noxfile\.py)$/i.test(
      path,
    ) ||
    /(?:^|\/)\./.test(path) ||
    /(?:snapshot|fixture|generated|\.g\.|\.gen\.|\.pb\.|\.min\.|\.designer\.|\.config\.|buildsettings|base[-_]?test|test[-_]?(?:base|setup|helper|support|utils|environment)|global[-_]?(?:setup|teardown)|(?:setup|teardown)[-_.]?(?:tests|jest|vitest|playwright)|(?:jest|vitest|playwright)[-_.]?(?:setup|teardown))/i.test(
      path,
    ) ||
    /(^|\/)(?:package(?:@[^/]*)?|conftest|setup|teardown|bootstrap|gradlew|dependencies|.*\.gradle|.*\.lock|globalusings|.*\.setup|.*\.teardown)\./i.test(
      path,
    )
  );
}
export function looksLikeTest(path: string) {
  return path.split("/").some((part) => {
    return (
      /(?:^|[._-])(?:__)?(?:tests?|specs?|testcases?|e2e)(?:__)?(?:[._-]|$)/i.test(part) ||
      part
        .split(".")
        .some(
          (stem) =>
            /(?:Tests?|TestCases?|Specs?|E2E)$/.test(stem) ||
            /^(?:Tests?|Spec|E2E)(?=[A-Z0-9])/.test(stem),
        )
    );
  });
}

export function evidence(changed: Change[], tests: TestCase[], testPaths: string[] = []) {
  const rules = testPaths.map(pathRule);
  const testFile = (p: string) => looksLikeTest(p) || rules.some((match) => match(p));
  const index = new Map<string, string[]>();
  for (const t of tests) {
    if (t.sourcePath) {
      const ids = index.get(t.sourcePath) ?? [];
      ids.push(t.id);
      index.set(t.sourcePath, ids);
    }
  }
  const mandatory = new Set<string>();
  const production: string[] = [];
  const complete = tests.every((test) => test.sourcePath);
  for (const { paths, status, rule } of changed) {
    if (rule === "score-only") continue;
    if (rule === "omit") {
      if (paths.some((path) => index.has(path) || rules.some((match) => match(path))))
        throw new UnsafeChange("mixed-source");
      continue;
    }
    // A runner can collect doctests or inline tests from production files.
    // A source mapping alone cannot justify withholding the production diff.
    if (paths.some((p) => index.has(p) && !testFile(p))) throw new UnsafeChange("mixed-source");
    if (paths.some(testFile)) {
      // Helpers, inherited cases and assembly hooks can affect tests in
      // other files, even when the runner reports exact case locations.
      if (
        rule !== "mandatory-test" &&
        paths.some((path) =>
          /\.(swift|cs|java|kts?|go|rb|php|scala|dart|mm?|c|cc|cpp|h|hpp)$/i.test(path),
        )
      )
        throw new UnsafeChange("shared-test-source");
      const ids = index.get(paths.at(-1) ?? "");
      if (
        status === "D" ||
        !ids ||
        (status === "R" && !testFile(paths[0] ?? "")) ||
        (rule === "mandatory-test" && !complete)
      )
        throw new UnsafeChange("unmapped-test");
      for (const id of ids) mandatory.add(id);
    } else production.push(...paths);
  }
  // A file replaced by a directory can make a literal Git pathspec recursive.
  for (const file of production) {
    if (
      changed.some((c) => c.paths.some((p) => p.startsWith(`${file}/`) || file.startsWith(`${p}/`)))
    )
      throw new UnsafeChange();
  }
  return { mandatory, production };
}

// Start with complete file coverage. Only drop a method when the adapter
// proves that its declaration is unchanged and identifies changed tests in
// the same file. Helper-only edits still keep every test mapped to that file.
export async function refineChangedTests(
  run: Run,
  root: string,
  rev: Revisions,
  changes: Change[],
  tests: TestCase[],
  mandatory: Set<string>,
  unchangedMethods: (before: string, after: string) => Promise<Set<string>>,
) {
  for (const { status, paths, rule } of changes) {
    const path = paths[0];
    if (rule !== "mandatory-test" || status !== "M" || !path?.endsWith(".cs")) continue;
    const ids = tests.filter((test) => test.sourcePath === path).map((test) => test.id);
    if (ids.length < 2) continue;
    const snapshot = (sha: string) =>
      run("git", ["cat-file", "blob", `${sha}:${path}`], root, 1024 * 1024, 10_000);
    try {
      const same = await unchangedMethods(await snapshot(rev.base), await snapshot(rev.head));
      if (ids.some((id) => !same.has(id)))
        for (const id of ids) if (same.has(id)) mandatory.delete(id);
    } catch {
      // Parsing, toolchain or size limitations leave the file mandatory.
    }
  }
}

// An imported test module can also supply fixtures, registrations or helpers
// to other suites. Ask Git only for filenames, never for the matching lines.
async function checkTestReferences(run: Run, root: string, head: string, paths: string[]) {
  const groups = [
    { extension: /\.py$/i, sources: ["*.py"], syntax: "python" },
    {
      extension: /\.[cm]?[jt]sx?$/i,
      sources: ["*.[jt]s", "*.[jt]sx", "*.[cm][jt]s", "*.[cm][jt]sx"],
      syntax: "js",
    },
    { extension: /\.rs$/i, sources: ["*.rs"], syntax: "rust" },
  ];
  for (const { extension, sources, syntax } of groups) {
    const modules = paths.filter((p) => extension.test(p));
    if (!modules.length) continue;
    // Some CLIs (notably Vitest) omit skipped registrations entirely.
    // An edit to a file containing a conditional registration cannot be
    // represented safely by just its currently visible tests.
    if (syntax === "js" || syntax === "python") {
      const skipped = await run(
        "git",
        [
          "grep",
          "--no-textconv",
          "-l",
          "-z",
          "-i",
          "-E",
          "-e",
          "(^|[^[:alnum:]_])(skip|skipif|skipunless|runif|fixme|todo|xfail|xit|xtest|xdescribe)([^[:alnum:]_]|$)",
          head,
          "--",
          ...modules,
        ],
        root,
        128 * 1024,
        10_000,
        { allowNoMatch: true },
      );
      if (skipped) throw new UnsafeChange("conditional-tests");
    }
    const names = modules.map((p) => p.slice(p.lastIndexOf("/") + 1).replace(extension, ""));
    if (names.some((name) => !name || name === "__init__" || name === "index" || name === "mod"))
      throw new UnsafeChange("shared-test-module");
    const pattern = names.map((name) => name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
    const quoted = `["'\x60/](${pattern})([.][cm]?[jt]sx?|[.]py|[.]rs)?["'\x60]`;
    const reference =
      syntax === "python"
        ? `(^|[^[:alnum:]_])(${pattern})([^[:alnum:]_]|$)`
        : syntax === "rust"
          ? `${quoted}|mod[[:space:]]+(${pattern})[[:space:]]*;`
          : quoted;
    const hits = await run(
      "git",
      [
        "--no-literal-pathspecs",
        "grep",
        "--no-textconv",
        "-a",
        "-l",
        "-z",
        "-E",
        "-e",
        reference,
        head,
        "--",
        ...sources.map((p) => `:(icase)${p}`),
      ],
      root,
      128 * 1024,
      10_000,
      { allowNoMatch: true },
    );
    if (
      hits
        .split("\0")
        .some((hit) => hit && (modules.length > 1 || !modules.includes(hit.slice(head.length + 1))))
    )
      throw new UnsafeChange("shared-test-module");
  }
}

// Flat Xcode enumeration includes tests disabled by Swift Testing traits.
// Check the whole checkout, including suites outside working-directory.
export async function checkSwiftTraits(run: Run, root: string, head: string) {
  const hits = await run(
    "git",
    [
      "--no-literal-pathspecs",
      "grep",
      "--no-textconv",
      "-a",
      "-l",
      "-z",
      "-E",
      "--all-match",
      "-e",
      "@(Testing[.])?(Test|Suite)([^[:alnum:]_]|$)|import[[:space:]]+Testing",
      "-e",
      "[.][[:space:]]*(disabled|enabled)([^[:alnum:]_]|$)",
      head,
      "--",
      ":(icase)*.swift",
    ],
    root,
    128 * 1024,
    10_000,
    { allowNoMatch: true },
  );
  if (hits) throw new UnsafeChange("conditional-tests");
}

// Match settings and module names in the same config, including multiline
// lists. Never evaluate project config or read matching lines.
async function checkSetupSources(run: Run, root: string, head: string, paths: string[]) {
  for (const { extension, entry, setting, configs, attachedOption } of [
    {
      extension: /\.[cm]?[jt]sx?$/i,
      entry: "index",
      setting:
        "(^|[^[:alnum:]_-])(setupFiles(AfterEnv)?|globalSetup|globalTeardown|testEnvironment|environment|transform|resolver)([^[:alnum:]_-]|$)",
      configs: [
        "package.json",
        "*/package.json",
        "*jest.config.*",
        "*jest.preset.*",
        "*vite.config.*",
        "*vitest.config.*",
        "*vitest.workspace.*",
        "*playwright.config.*",
      ],
    },
    {
      extension: /\.py$/i,
      entry: "__init__",
      setting: "pytest_plugins",
      configs: ["conftest.py", "*/conftest.py"],
    },
    {
      extension: /\.py$/i,
      entry: "__init__",
      setting: "(^|[^[:alnum:]_])-p",
      attachedOption: "-p",
      configs: pytestConfigs.flatMap((name) => [name, `*/${name}`]),
    },
  ]) {
    const names = new Set<string>();
    for (const path of paths) {
      if (!extension.test(path)) continue;
      const parts = path.replace(extension, "").split("/");
      const name = parts.pop();
      if (!name) continue;
      names.add(name);
      const parent = parts.at(-1);
      if (parent && name === entry) names.add(parent);
    }
    if (!names.size) continue;
    const pattern = [...names].map((name) => name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
    // pytest accepts both '-p plugin' and '-pplugin'.
    const boundary = attachedOption ? `(^|[^[:alnum:]_]|${attachedOption})` : "(^|[^[:alnum:]_])";
    const setup = await run(
      "git",
      [
        "--no-literal-pathspecs",
        "grep",
        "--no-textconv",
        "-l",
        "-z",
        "-E",
        "--all-match",
        "-e",
        setting,
        "-e",
        `${boundary}(${pattern})([^[:alnum:]_]|$)`,
        head,
        "--",
        ...configs,
      ],
      root,
      128 * 1024,
      10_000,
      { allowNoMatch: true },
    );
    if (setup) throw new UnsafeChange("shared-test-source");
  }
}

export async function context(
  run: Run,
  root: string,
  rev: Revisions,
  changed: Change[],
  production: string[],
) {
  const scoped = changed.filter((c) => c.rule !== "omit");
  const paths = scoped.flatMap((c) => c.paths);
  const grantPaths = scoped.filter((c) => c.rule !== "mandatory-test").flatMap((c) => c.paths);
  const localOnly = changed.some((c) => c.rule === "score-only");
  const checked = localOnly
    ? scoped.filter((c) => c.rule !== "score-only").flatMap((c) => c.paths)
    : paths;
  await checkSetupSources(run, root, rev.head, checked);
  const sources = new Set(production);
  await checkTestReferences(
    run,
    root,
    rev.head,
    checked.filter((p) => !sources.has(p)),
  );
  if (!production.length) return { paths, grantPaths, patch: "", localOnly };
  // Check for embedded tests and generated sources even when the changed
  // hunk only contains an assertion or a string literal.
  const markers =
    "^[[:space:]]*(#\\[.*(test|bench)|mod tests[[:space:]]*\\{|@(Test|Suite|ParameterizedTest|RepeatedTest|Theory|RunWith|org[.]junit[.])|(async[[:space:]]+)?def test_|\\[(Fact|Test|Theory))|(^|[^[:alnum:]_$.])(describe|it|test)([.][[:alnum:]_]+)*[[:space:]]*[(`]|^[[:space:]]*>>>[[:space:]]|import[.]meta[.]vitest|XCTestCase|@generated|auto-generated|Code generated .* DO NOT EDIT";
  const mixed = await run(
    "git",
    [
      "grep",
      "--no-textconv",
      "-l",
      "-z",
      "-I",
      "-E",
      "-e",
      markers,
      rev.base,
      rev.head,
      "--",
      ...production,
    ],
    root,
    128 * 1024,
    10_000,
    { allowNoMatch: true },
  );
  if (mixed) throw new UnsafeChange("mixed-source");
  const args = [
    ...diff,
    "--unified=0",
    "--no-function-context",
    "--no-relative",
    rev.base,
    rev.head,
    "--",
    ...production,
  ];
  // A larger local scan is only for changes that cannot send any patch.
  const patch = await run(
    "git",
    args,
    root,
    localOnly ? maxLocalPatchBytes : maxPatchBytes,
    10_000,
  ).catch((error) => {
    if (error instanceof OutputLimitExceeded)
      throw new UnsafeChange(localOnly ? "local-patch-too-large" : "patch-too-large");
    throw new UnsafeChange("patch-unavailable");
  });
  if (
    !patch ||
    /Binary files |GIT binary patch|\0|^[-+].*(?:@generated|auto-generated|do not edit|code generated|XCTestCase|@Test\b|\bdef test_|(?<![.$])\b(?:describe|test|it)(?:\.\w+)*\s*[(`])/im.test(
      patch,
    ) ||
    sensitivePatch(patch)
  )
    throw new UnsafeChange("unsafe-patch");
  return { paths, grantPaths, patch, localOnly };
}
