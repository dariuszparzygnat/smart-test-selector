import { readFile } from "node:fs/promises";
import { matchesGlob } from "node:path/posix";
import type { Config } from "./config.ts";
import { type TestCase, validPath } from "./inventory.ts";
import { type Run, nonPrEvents } from "./runtime.ts";

export type Revisions = { base: string; head: string };
export type PullRequest = Revisions & { merge?: string };
export type Change = { paths: string[]; status: string };
import type { ChangeContext } from "./providers/types.ts";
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
export async function changes(
  run: Run,
  root: string,
  rev: Revisions,
  globs: string[],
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
  for (let i = 0; i < tokens.length; ) {
    const header = tokens[i++] ?? "";
    const match =
      /^:(?:100(?:644|755)|000000) (?:100(?:644|755)|000000) [0-9a-f]+ [0-9a-f]+ ([AMD]|R\d+)$/.exec(
        header,
      );
    if (!match?.[1] || result.length >= 150) throw new UnsafeChange();
    const status = match[1][0] ?? "";
    const paths = tokens.slice(i, i + (status === "R" ? 2 : 1));
    i += paths.length;
    if (paths.length !== (status === "R" ? 2 : 1)) throw new UnsafeChange();
    for (const path of paths) {
      if (!validPath(path)) throw new UnsafeChange("unsafe-path");
      if (globs.some((g) => matchesGlob(path, g))) throw new UnsafeChange("force-full-path");
      if (broad(path)) throw new UnsafeChange("protected-path");
    }
    result.push({ paths, status });
  }
  return result;
}

// Unknown extensions and infrastructure changes are deliberately ineligible.
function broad(path: string) {
  return (
    !/\.(?:swift|m|mm|h|c|cc|cpp|hpp|py|[cm]?js|jsx|[cm]?ts|tsx|css|scss|vue|svelte|razor|java|kt|kts|cs|go|rb|php|scala|dart|rs)$/i.test(
      path,
    ) ||
    /(^|\/)(?:\.|__?(?:mocks|snapshots|fixtures)__?|node_modules|pods|vendor|build|buildSrc|build-logic|dist|generated|coverage|scripts?|ci|fastlane|support|sharedtests?|test(?:helpers?|support|utils?|data|resources)|fixtures?|snapshots?|mocks?)(?:\/|$)/i.test(
      path,
    ) ||
    /(?:^|\/)(?:build\.rs|settings\.gradle\.kts|.*\.csproj|assemblyinfo\.cs|.*\.d\.ts|(?:vitest\.workspace|jest\.preset|karma\.conf|gulpfile|gruntfile|webpack\.mix)(?:\.babel)?\.[cm]?[jt]s|noxfile\.py)$/i.test(
      path,
    ) ||
    /(?:^|\/)\./.test(path) ||
    /(?:secret|credential|private[-_]?key|api[-_]?key|password|provision|entitlement|snapshot|fixture|generated|\.g\.|\.gen\.|\.pb\.|\.min\.|\.designer\.|\.config\.|buildsettings|base[-_]?test|test[-_]?(?:base|setup|helper|support|utils|environment)|global[-_]?(?:setup|teardown)|(?:setup|teardown)[-_]?tests)/i.test(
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
  const testFile = (p: string) =>
    looksLikeTest(p) || testPaths.some((glob) => matchesGlob(p, glob));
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
  for (const { paths, status } of changed) {
    // A runner can collect doctests or inline tests from production files.
    // A source mapping alone cannot justify withholding the production diff.
    if (paths.some((p) => index.has(p) && !testFile(p))) throw new UnsafeChange("mixed-source");
    if (paths.some(testFile)) {
      const ids = index.get(paths.at(-1) ?? "");
      if (status === "D" || !ids || (status === "R" && !testFile(paths[0] ?? "")))
        throw new UnsafeChange("unmapped-test");
      for (const id of ids) mandatory.add(id);
    } else production.push(...paths);
  }
  // A file replaced by a directory can make a literal Git pathspec recursive.
  for (const file of production) {
    if (changed.some((c) => c.paths.some((p) => p.startsWith(`${file}/`))))
      throw new UnsafeChange();
  }
  return { mandatory, production };
}

export function sensitive(text: string) {
  // Match assignment suffixes in snake_case, camelCase and quoted keys.
  // A double colon qualifies a test name rather than assigning a value.
  return (
    /-----BEGIN [\w ]*PRIVATE KEY|bearer\s+[a-z0-9._-]+/i.test(text) ||
    /(?:password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|api[_-]?key|token|authorization|client[_-]?key|private[_-]?key)['"]?\s*(?:=|:(?!:))\s*\S/i.test(
      text,
    ) ||
    /gh[pousr]_\w{15,}|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|\bsk-[a-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{10,}|AIza[\w-]{35}|npm_\w{30,}|pypi-[\w-]{20,}/i.test(
      text,
    )
  );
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
    const names = modules.map((p) => p.slice(p.lastIndexOf("/") + 1).replace(extension, ""));
    if (names.some((name) => !name || name === "__init__" || name === "index" || name === "mod"))
      throw new UnsafeChange("shared-test-module");
    const pattern = names.map((name) => name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
    const quoted = `["'\x60/](${pattern})([.][cm]?[jt]sx?|[.]py|[.]rs)?["'\x60]`;
    const reference =
      syntax === "python"
        ? `${quoted}|(^|[[:space:]])(import|from)[[:space:]](.*[.[:space:],(])?(${pattern})([^[:alnum:]_]|$)|^[[:space:]]*(${pattern})([,[:space:]]|$)`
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

export async function context(
  run: Run,
  root: string,
  rev: Revisions,
  changed: Change[],
  production: string[],
): Promise<ChangeContext> {
  const paths = changed.flatMap((c) => c.paths);
  const sources = new Set(production);
  await checkTestReferences(
    run,
    root,
    rev.head,
    paths.filter((p) => !sources.has(p)),
  );
  if (!production.length) return { paths, patch: "" };
  // Check for embedded tests and generated sources even when the changed
  // hunk only contains an assertion or a string literal.
  const markers =
    "^[[:space:]]*(#\\[.*(test|bench)|mod tests[[:space:]]*\\{|@(Test|Suite|ParameterizedTest|RepeatedTest|Theory|RunWith|org[.]junit[.])|(async[[:space:]]+)?def test_|(describe|it|test)\\(|\\[(Fact|Test|Theory))|^[[:space:]]*>>>[[:space:]]|import[.]meta[.]vitest|XCTestCase|@generated|auto-generated|Code generated .* DO NOT EDIT";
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
  const patch = await run("git", args, root, 24_000, 10_000);
  if (
    !patch ||
    /Binary files |GIT binary patch|\0|^[-+].*(?:@generated|auto-generated|do not edit|code generated|XCTestCase|@Test\b|\bdef test_|\b(?:describe|(?<!\.)test|it)\s*\()/im.test(
      patch,
    ) ||
    sensitive(patch)
  )
    throw new UnsafeChange("unsafe-patch");
  return { paths, patch };
}
