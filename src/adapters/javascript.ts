import { createRequire } from "node:module";
import { accessSync, constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { asset } from "../assets.ts";
import { field, invalid, normalize, noErrors, validPath } from "../inventory.ts";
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
function cli(cwd: string, pkg: string, entry: string) {
  const local = createRequire(join(cwd, "package.json"));
  if (pkg === "e2e") return join(dirname(local.resolve("e2e")), "cli/bin.js");
  return join(dirname(local.resolve(`${pkg}/package.json`)), entry);
}
function source(ctx: Context, file: unknown) {
  const absolute = resolve(ctx.cwd, field(file));
  const path = posixRelative(ctx.root, absolute);
  const local = posixRelative(ctx.cwd, absolute);
  if (!validPath(path) || !validPath(local)) invalid();
  return { path, local };
}
type Projects = Map<string, Set<string>>;
function addProject(projects: Projects, file: string, name: unknown) {
  const names = projects.get(file) ?? new Set<string>();
  names.add(name === undefined || name === "" ? "" : field(name));
  projects.set(file, names);
}
function fromLines(
  ctx: Context,
  rows: unknown[],
  runner: { kind: "vitest"; projects: Projects } | { kind: "e2e"; sharedSources: Set<string> },
) {
  const { kind } = runner;
  const groups = new Map<
    string,
    { id: string; names: Set<string>; sourcePath: string; group?: string }
  >();
  for (const row of rows) {
    if (!record(row)) invalid();
    noErrors(row);
    // The runner adds session setup to its consumers. Setup on its own
    // cannot satisfy a test selection or count towards min-tests.
    if (kind === "e2e" && row.kind === "setup") {
      // Consumers can be declared in other files, even when this file
      // also has ordinary tests with exact line mappings.
      runner.sharedSources.add(source(ctx, row.file).path);
      continue;
    }
    if (kind === "e2e" && row.disposition === "skip") continue;
    const location = kind === "vitest" ? row.location : row.source;
    if (
      !record(location) ||
      typeof location.line !== "number" ||
      !Number.isSafeInteger(location.line) ||
      location.line < 1
    )
      invalid();
    const { path, local } = source(ctx, row.file);
    if (/^[-@]|[*?{}!:]/.test(local) || (kind === "e2e" && /[[\]]/.test(local))) invalid();
    let title: string;
    let serial: string | undefined;
    if (kind === "e2e") {
      if (
        row.kind !== "test" ||
        row.disposition !== "run" ||
        row.filter !== undefined ||
        source(ctx, location.file).path !== path ||
        !Array.isArray(row.titlePath) ||
        !row.titlePath.length
      )
        invalid();
      if (row.serialId !== undefined) serial = field(row.serialId);
      title = `${row.titlePath.map(field).join(" › ")} [${field(row.target)}]`;
    } else {
      addProject(runner.projects, local, row.projectName);
      // Only the display title is normalized. File and line remain exact.
      title = field(
        typeof row.name === "string" ? row.name.replace(/[\p{Cc}\u2028\u2029]+/gu, " ") : row.name,
      );
    }
    const id = `${local}:${location.line}`;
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
    const path = join(ctx.dir, "vitest.json");
    const bin = cli(ctx.cwd, "vitest", "vitest.mjs");
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/^\s*list\s/m.test(help)) throw new Unsupported();
    const options = await ctx.run(projectNode(), [bin, "list", "--help"], ctx.cwd);
    if (!/--includeTaskLocation\b/.test(options)) throw new Unsupported();
    // Vitest 3 and 4.0 always collect dynamically and reject this newer flag.
    const dynamic = /--(?:staticParse|static-parse)\b/.test(options) ? ["--no-static-parse"] : [];
    await ctx.run(
      projectNode(),
      [bin, "list", ...dynamic, "--includeTaskLocation", `--json=${path}`],
      ctx.cwd,
    );
    const rows: unknown = JSON.parse(await readBounded(path, maxInventory, [ctx.dir]));
    if (!Array.isArray(rows)) invalid();
    const projects: Projects = new Map();
    const tests = fromLines(ctx, rows, { kind: "vitest", projects });
    const listVitestFiles = async (filters: string[]) => {
      if (!/--(?:filesOnly|files-only)\b/.test(options)) invalid();
      const output = join(ctx.dir, "vitest-files.json");
      await ctx.run(
        projectNode(),
        [bin, "list", "--filesOnly", `--json=${output}`, ...filters],
        ctx.cwd,
      );
      const files: unknown = JSON.parse(await readBounded(output, maxInventory, [ctx.dir]));
      if (!Array.isArray(files)) invalid();
      const matched: Projects = new Map();
      for (const row of files) {
        if (!record(row)) invalid();
        noErrors(row);
        addProject(matched, source(ctx, row.file).local, row.projectName);
      }
      // The same path may run under several projects. A second sharding
      // pass can drop one project while the set of paths stays unchanged.
      for (const [file, names] of matched) {
        const expected = projects.get(file);
        if (
          !expected ||
          expected.size !== names.size ||
          [...names].some((name) => !expected.has(name))
        )
          invalid();
      }
      return [...matched.keys()];
    };
    return { kind: "vitest", tests, listVitestFiles };
  },
};
export const e2e: Adapter = {
  id: "e2e",
  detect: detect("e2e"),
  async list(ctx) {
    const data: unknown = JSON.parse(
      await ctx.run(
        projectNode(),
        [cli(ctx.cwd, "e2e", "dist/cli/bin.js"), "list", "--reporter", "json"],
        ctx.cwd,
      ),
    );
    if (!record(data) || !Array.isArray(data.pairs)) invalid();
    noErrors(data);
    const sharedSources = new Set<string>();
    const tests = fromLines(ctx, data.pairs, { kind: "e2e", sharedSources });
    return { kind: "e2e", tests, sharedSources };
  },
};
export const jest: Adapter = {
  id: "jest",
  detect: detect("jest"),
  async list(ctx) {
    const path = join(ctx.dir, "jest.json");
    const bin = cli(ctx.cwd, "jest", "bin/jest.js");
    // Older Jest versions can ignore unknown flags. Never invoke them in test mode.
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/--collectTests\b/.test(help)) {
      if (!/--listTests\b/.test(help) || !/--runTestsByPath\b/.test(help)) throw new Unsupported();
      const files: unknown = JSON.parse(
        await ctx.run(
          projectNode(),
          [bin, "--listTests", "--json", "--runInBand", "--watch=false"],
          ctx.cwd,
        ),
      );
      if (!Array.isArray(files)) invalid();
      const rows = files.map((file) => {
        const { path, local } = source(ctx, file);
        return { id: local, name: path, sourcePath: path };
      });
      return { kind: "jest-files", tests: normalize(JSON.stringify(rows)) };
    }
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
      return { kind: "jest-files", tests: normalize(JSON.stringify(rows)) };
    }
    return { kind: "jest", tests: normalize(JSON.stringify(tests)) };
  },
};
export const playwright: Adapter = {
  id: "playwright",
  detect: detect("playwright"),
  async list(ctx) {
    const bin = cli(ctx.cwd, "@playwright/test", "cli.js");
    const help = await ctx.run(projectNode(), [bin, "test", "--help"], ctx.cwd);
    if (!/--test-list\s/.test(help)) throw new Unsupported();
    await ctx.run(
      projectNode(),
      [bin, "test", "--list", `--reporter=${asset("playwright-inventory.mjs")}`],
      ctx.cwd,
    );
    const tests = normalize(
      await readBounded(join(ctx.dir, "playwright-tests.json"), maxInventory, [ctx.dir]),
    );
    for (const test of tests) test.sourcePath = source(ctx, test.sourcePath).path;
    return { kind: "playwright", tests };
  },
};
