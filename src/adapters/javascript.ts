import { createRequire } from "node:module";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { asset } from "../assets.ts";
import { field, invalid, normalize, noErrors, validPath, type TestCase } from "../inventory.ts";
import { readBounded, maxInventory, record } from "../runtime.ts";
import { type Adapter, type Context, type Markers, posixRelative, Unsupported } from "./types.ts";

// Prefer the toolchain selected by the workflow (for example setup-node).
export function projectNode(path = process.env.PATH) {
  for (const dir of path?.split(delimiter) ?? []) {
    if (!isAbsolute(dir)) continue;
    const bin = join(dir, process.platform === "win32" ? "node.exe" : "node");
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      /* Continue the PATH search. */
    }
  }
  return process.execPath;
}

function detect(name: string) {
  return ({ files, packages }: Markers) =>
    packages.has(name === "playwright" ? "@playwright/test" : name) ||
    files.some((f) => f.startsWith(`${name}.config.`));
}
// Resolve the locally installed CLI without npx, shell wrappers or network installation.
const commands = {
  vitest: ["vitest", "vitest.mjs"],
  jest: ["jest", "bin/jest.js"],
  playwright: ["@playwright/test", "cli.js"],
  e2e: ["e2e", "cli/bin.js"],
} as const;
export function cli(cwd: string, runner: keyof typeof commands) {
  const [pkg, entry] = commands[runner];
  const local = createRequire(join(cwd, "package.json"));
  if (pkg === "e2e") return join(dirname(local.resolve("e2e")), entry);
  return join(dirname(local.resolve(`${pkg}/package.json`)), entry);
}
function source(ctx: Pick<Context, "root" | "cwd">, file: unknown) {
  const absolute = resolve(ctx.cwd, field(file));
  const path = posixRelative(ctx.root, absolute);
  const local = posixRelative(ctx.cwd, absolute);
  if (!validPath(path) || !validPath(local)) invalid();
  return { path, local };
}
// e2e reports locations and accepts selectors relative to the closest config,
// even when the CLI is invoked below it. Discovery stops at a Git boundary.
function e2eRoot({ cwd, root }: Context) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (["ts", "mts", "js", "mjs"].some((ext) => existsSync(join(dir, `e2e.config.${ext}`))))
      return dir;
    if (dir === root || existsSync(join(dir, ".git"))) return cwd;
    if (dirname(dir) === dir) invalid();
  }
}
type VitestTasks = Map<string, Map<string, string[]>>;
function fromLines(
  ctx: Context,
  rows: unknown[],
  runner:
    | { kind: "vitest"; tasks: VitestTasks; wholeFiles: Set<string>; fileCases: TestCase[] }
    | { kind: "e2e"; sharedSources: Set<string> },
) {
  const { kind } = runner;
  const groups = new Map<
    string,
    { id: string; names: Set<string>; sourcePath: string; group?: string }
  >();
  for (const row of rows) {
    if (!record(row)) invalid();
    noErrors(row);
    if (kind === "e2e" && row.kind !== "setup" && row.disposition === "skip") continue;
    const { path, local } = source(ctx, row.file);
    if (/^[-@]|[*?{}!:]/.test(local) || (kind === "e2e" && /[[\]]/.test(local))) invalid();
    const location = kind === "vitest" ? row.location : row.source;
    let id = local;
    if (location !== undefined) {
      if (
        !record(location) ||
        typeof location.line !== "number" ||
        !Number.isSafeInteger(location.line) ||
        location.line < 1
      )
        invalid();
      id = `${local}:${location.line}`;
    }
    let title: string;
    let serial: string | undefined;
    if (kind === "e2e") {
      if (!record(location)) invalid();
      const declaration = source(ctx, location.file).path;
      if (row.kind === "setup") {
        // The runner adds setup to its consumers. Keep both the importing
        // spec and the declaration out of scoring, even if they differ.
        runner.sharedSources.add(path);
        runner.sharedSources.add(declaration);
        continue;
      }
      if (
        row.kind !== "test" ||
        row.disposition !== "run" ||
        row.filter !== undefined ||
        declaration !== path ||
        !Array.isArray(row.titlePath) ||
        !row.titlePath.length
      )
        invalid();
      if (row.serialId !== undefined) serial = field(row.serialId);
      title = `${row.titlePath.map(field).join(" › ")} [${field(row.target)}]`;
    } else {
      if (typeof row.name !== "string") invalid();
      title = field(row.name.replace(/[\p{Cc}\u2028\u2029]+/gu, " "));
      if (runner.wholeFiles.has(local)) {
        if (location !== undefined) runner.fileCases.push({ id, name: title, sourcePath: path });
        id = local;
      }
      const project =
        row.projectName === undefined || row.projectName === "" ? "" : field(row.projectName);
      const byProject = runner.tasks.get(id) ?? new Map<string, string[]>();
      const names = byProject.get(project) ?? [];
      names.push(row.name);
      byProject.set(project, names);
      runner.tasks.set(id, byProject);
    }
    const line = groups.get(id) ?? {
      id,
      names: new Set<string>(),
      sourcePath: path,
      group: serial,
    };
    // One file:line filter cannot express conflicting serial memberships.
    if (line.group !== serial) invalid();
    line.names.add(title);
    groups.set(id, line);
  }
  return normalize(
    JSON.stringify(
      [...groups.values()].map(({ id, names, sourcePath, group }) => ({
        id,
        sourcePath,
        group,
        name: `${sourcePath} › ${[...names].sort().join(" / ")}`,
      })),
    ),
  );
}
export const vitest: Adapter = {
  id: "vitest",
  detect: detect("vitest"),
  async list(ctx) {
    const bin = cli(ctx.cwd, "vitest");
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/^\s*list\s/m.test(help)) throw new Unsupported();
    const options = await ctx.run(projectNode(), [bin, "list", "--help"], ctx.cwd);
    if (!/--includeTaskLocation\b/.test(options)) throw new Unsupported();
    // Vitest 3 and 4.0 always collect dynamically and reject this newer flag.
    const dynamic = /--(?:staticParse|static-parse)\b/.test(options) ? ["--no-static-parse"] : [];
    const collect = async (filters: string[]) => {
      const output = join(ctx.dir, filters.length ? "vitest-selected.json" : "vitest.json");
      await ctx.run(
        projectNode(),
        [bin, "list", ...dynamic, "--includeTaskLocation", `--json=${output}`, ...filters],
        ctx.cwd,
      );
      const rows: unknown = JSON.parse(await readBounded(output, maxInventory, [ctx.dir]));
      if (!Array.isArray(rows)) invalid();
      // Vitest can omit locations when a helper registers a describe suite.
      // Group the entire spec, even if the missing row is last or occurs in
      // just one project. Verify all of its tasks again after filtering.
      const wholeFiles = new Set<string>();
      for (const row of rows)
        if (record(row) && row.location === undefined) wholeFiles.add(source(ctx, row.file).local);
      const tasks: VitestTasks = new Map();
      const fileCases: TestCase[] = [];
      const tests = fromLines(ctx, rows, { kind: "vitest", tasks, wholeFiles, fileCases });
      return { tests, tasks, wholeFiles, fileCases };
    };
    const { tests, tasks, wholeFiles, fileCases } = await collect([]);
    const projects = new Map<string, Set<string>>();
    for (const [id, byProject] of tasks) {
      const file = id.replace(/:\d+$/, "");
      const names = projects.get(file) ?? new Set<string>();
      for (const name of byProject.keys()) names.add(name);
      projects.set(file, names);
    }
    const listVitestLocations = async (filters: string[]) => {
      // The same line can be absent in a second project, or select extra
      // descendants of a describe. Compare the actual filtered tasks.
      const { tasks: matched } = await collect(filters);
      for (const [id, actual] of matched) {
        const file = id.replace(/:\d+$/, "");
        const expected = tasks.get(id);
        if (
          !expected ||
          expected.size !== projects.get(file)?.size ||
          expected.size !== actual.size
        )
          invalid();
        for (const [project, names] of expected) {
          const found = actual.get(project);
          if (!found || found.length !== names.length) invalid();
          found.sort();
          if (names.toSorted().some((name, i) => name !== found[i])) invalid();
        }
      }
      return [...matched.keys()];
    };
    return { kind: "vitest", tests, listVitestLocations, vitestWholeFiles: wholeFiles, fileCases };
  },
};
export const e2e: Adapter = {
  id: "e2e",
  detect: detect("e2e"),
  async list(ctx) {
    const cwd = e2eRoot(ctx);
    const data: unknown = JSON.parse(
      await ctx.run(projectNode(), [cli(ctx.cwd, "e2e"), "list", "--reporter", "json"], ctx.cwd),
    );
    if (!record(data) || !Array.isArray(data.pairs)) invalid();
    noErrors(data);
    const sharedSources = new Set<string>();
    const tests = fromLines({ ...ctx, cwd }, data.pairs, { kind: "e2e", sharedSources });
    return { kind: "e2e", tests, sharedSources };
  },
};
export const jest: Adapter = {
  id: "jest",
  detect: detect("jest"),
  async list(ctx) {
    const path = join(ctx.dir, "jest.json");
    const bin = cli(ctx.cwd, "jest");
    // --listTests lists paths even for suites made up entirely of skips or
    // todos. Older Jest can ignore unknown flags and execute test bodies.
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/--collectTests\b/.test(help)) throw new Unsupported();
    await ctx.run(
      projectNode(),
      [bin, "--collectTests", "--json", "--runInBand", "--watch=false", `--outputFile=${path}`],
      ctx.cwd,
    );
    const data: unknown = JSON.parse(await readBounded(path, maxInventory, [ctx.dir]));
    if (
      !record(data) ||
      !Array.isArray(data.testResults) ||
      data.success !== true ||
      data.wasInterrupted !== false ||
      data.numFailedTestSuites !== 0
    )
      invalid();
    const tests = [];
    const files = new Map<string, string>();
    const sharedSources = new Set<string>();
    const seen = new Set<string>();
    let count = 0;
    for (const suite of data.testResults) {
      if (!record(suite) || !Array.isArray(suite.assertionResults) || suite.status === "failed")
        invalid();
      const { path, local } = source(ctx, suite.name);
      for (const row of suite.assertionResults) {
        count++;
        if (!record(row)) invalid();
        // Jest counts these rows but leaves wouldRun undefined in JSON.
        if (row.status === "pending" || row.status === "todo") {
          if (row.wouldRun !== undefined && row.wouldRun !== false) invalid();
          sharedSources.add(path);
          continue;
        }
        if (row.wouldRun !== true) invalid();
        const id = field(row.fullName);
        files.set(local, path);
        seen.add(id.toLowerCase());
        tests.push({ id, name: `${path} › ${id}`, sourcePath: path });
      }
    }
    if (count !== data.numTotalTests) invalid();
    if (seen.size !== tests.length) {
      // The name filter is case-insensitive across suites. Reuse the
      // validated collection, including only files with runnable tests.
      if (!/--runTestsByPath\b/.test(help)) throw new Unsupported();
      const rows = [...files].map(([id, path]) => ({ id, name: path, sourcePath: path }));
      return {
        kind: "jest-files",
        tests: normalize(JSON.stringify(rows)),
        sharedSources,
        fileCases: tests,
      };
    }
    return { kind: "jest", tests: normalize(JSON.stringify(tests)), sharedSources };
  },
};
// The tagged export retains the listing directory and protected sources
// for both native and file-only discovery.
export function playwrightExport(raw: string, root: string, cwd: string) {
  if (!raw.trimStart().startsWith("{")) return;
  const data: unknown = JSON.parse(raw);
  if (!record(data) || data.format !== "playwright-v1") return;
  noErrors(data);
  if (data.directory !== undefined && data.directory !== posixRelative(root, cwd)) invalid();
  if (!Array.isArray(data.tests) || !Array.isArray(data.sharedSources)) invalid();
  const tests = normalize(JSON.stringify(data.tests));
  for (const test of tests) test.sourcePath = source({ root, cwd }, test.sourcePath).path;
  // Support projects can live beside the configured working directory.
  // Their paths are only used to match Git changes, never as CLI selectors.
  const sharedSources = new Set<string>();
  for (const file of data.sharedSources) {
    const path = posixRelative(root, resolve(cwd, field(file)));
    if (!validPath(path)) invalid();
    sharedSources.add(path);
  }
  // Older exports with support sources lack the graph needed to prove
  // that selecting a subset still schedules those dependencies.
  const requiredProjects = data.requiredProjects ?? [[]];
  if (
    !Array.isArray(requiredProjects) ||
    requiredProjects.some(
      (names) => !Array.isArray(names) || names.some((name) => typeof name !== "string"),
    )
  )
    invalid();
  return { tests, sharedSources, requiredProjects };
}
export const playwright: Adapter = {
  id: "playwright",
  detect: detect("playwright"),
  async list(ctx) {
    const bin = cli(ctx.cwd, "playwright");
    const help = await ctx.run(projectNode(), [bin, "test", "--help"], ctx.cwd);
    if (!/--test-list\s/.test(help)) throw new Unsupported();
    await ctx.run(
      projectNode(),
      [bin, "test", "--list", `--reporter=${asset("playwright-inventory.mjs")}`],
      ctx.cwd,
    );
    const raw = await readBounded(join(ctx.dir, "playwright-tests.json"), maxInventory, [ctx.dir]);
    const exported = playwrightExport(raw, ctx.root, ctx.cwd);
    if (exported) return { kind: "playwright", ...exported };
    const tests = normalize(raw);
    for (const test of tests) test.sourcePath = source(ctx, test.sourcePath).path;
    return { kind: "playwright", tests };
  },
};
