// src/run.ts
import { spawn as spawn2 } from "node:child_process";
import { realpath as realpath4 } from "node:fs/promises";
import { isAbsolute as isAbsolute4 } from "node:path";

// src/adapters/javascript.ts
import { createRequire } from "node:module";
import { accessSync, constants as constants2, existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute as isAbsolute3, join as join2, resolve as resolve2 } from "node:path";

// src/assets.ts
import { fileURLToPath } from "node:url";
function asset(name) {
  const base = import.meta.url.endsWith(".ts") ? "../examples/" : "./";
  return fileURLToPath(new URL(base + name, import.meta.url));
}

// src/inventory.ts
import { isAbsolute as isAbsolute2 } from "node:path";

// src/runtime.ts
import { spawn } from "node:child_process";
import { constants, statSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, join } from "node:path";

// src/errors.ts
var ConfigurationError = class extends Error {
};

// src/runtime.ts
var maxInventory = 8 * 1024 * 1024;
var decode = (data) => new TextDecoder("utf-8", { fatal: true }).decode(data);
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function inside(root, file) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
async function workingDir(root, dir) {
  const cwd = await realpath(resolve(root, dir));
  if (!inside(root, cwd) || !(await stat(cwd)).isDirectory())
    throw new ConfigurationError(
      "working-directory must resolve to a directory inside the workspace"
    );
  return cwd;
}
async function readBounded(path, limit, roots) {
  return decode(await readBytes(path, limit, roots));
}
async function readBytes(path, limit, roots) {
  const file = await realpath(path);
  if (!roots.some((root) => inside(root, file))) throw new Error("Outside allowed directories");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("Invalid file");
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("File changed during read");
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
var nonPrEvents = ["push", "workflow_dispatch", "schedule", "merge_group"];
var discoveryVariables = [
  "CI",
  "TZ",
  "NODE_ENV",
  "DOTNET_ENVIRONMENT",
  "ASPNETCORE_ENVIRONMENT"
];
var extraVariables = [...discoveryVariables, "RUST_BACKTRACE", "PYTHONPATH", "GOWORK"];
function childEnvironment(env, { profile, dir, extra = [], gitRoot, readGitEol } = {}) {
  const result = {
    LANG: "en_US.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1"
  };
  if (gitRoot) result.GIT_LITERAL_PATHSPECS = "1";
  if (gitRoot && readGitEol) {
    delete result.GIT_CONFIG_NOSYSTEM;
    delete result.GIT_CONFIG_GLOBAL;
    for (const key of [
      "GIT_CONFIG_NOSYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "XDG_CONFIG_HOME"
    ])
      if (env[key]) result[key] = env[key];
  }
  const workspace = gitRoot ?? env.GITHUB_WORKSPACE;
  if (workspace && isAbsolute(workspace) && !workspace.includes("*")) {
    result.GIT_CONFIG_COUNT = "1";
    result.GIT_CONFIG_KEY_0 = "safe.directory";
    result.GIT_CONFIG_VALUE_0 = resolve(workspace).split(sep).join("/");
  }
  const paths = {
    // NuGet locates machine-wide settings under Program Files on Windows.
    // Preserve those paths without inheriting feeds or credentials.
    dotnet: [
      "DOTNET_ROOT",
      "DOTNET_CLI_HOME",
      "NUGET_PACKAGES",
      "TESTINGPLATFORM_PIPE_DIRECTORY",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramData"
    ],
    junit: ["JAVA_HOME", "JUNIT_CONSOLE_JAR"],
    go: ["GOROOT", "GOPATH", "GOCACHE", "GOMODCACHE", "SDKROOT"],
    rust: ["CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CARGO_TARGET_DIR", "SDKROOT"],
    pytest: ["VIRTUAL_ENV", "PYTHONHOME"],
    xcode: ["DEVELOPER_DIR", "SDKROOT"]
  };
  const names = profile === "custom" ? Object.values(paths).flat() : paths[profile ?? ""] ?? [];
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PATHEXT",
    "COMSPEC",
    "RUNNER_TRACKING_ID",
    ...names,
    ...extra.filter((key2) => extraVariables.includes(key2))
  ])
    if (env[key]) result[key] = env[key];
  if (profile) {
    for (const key of discoveryVariables) if (env[key] !== void 0) result[key] = env[key];
    if (env.GITHUB_ACTIONS === "true") result.GITHUB_ACTIONS = "true";
    const event = env.GITHUB_EVENT_NAME;
    if (event && (event === "pull_request" || nonPrEvents.includes(event)))
      result.GITHUB_EVENT_NAME = event;
  }
  if (profile === "go")
    Object.assign(result, { GOPROXY: "off", GOTOOLCHAIN: "local", GOENV: "off" });
  if (profile === "custom") {
    result.GOENV = "off";
    if (env.GOTOOLCHAIN === "local") result.GOTOOLCHAIN = "local";
  }
  if (profile === "dotnet")
    Object.assign(result, {
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      DOTNET_NOLOGO: "1",
      DOTNET_CLI_UI_LANGUAGE: "en-US"
    });
  if (profile === "e2e")
    Object.assign(result, {
      E2E_TELEMETRY_DISABLED: "1",
      E2E_UPDATE_CHECK_DISABLED: "1",
      DO_NOT_TRACK: "1"
    });
  if (profile === "playwright" && dir) result.RUNNER_TEMP = dir;
  if (profile === "pytest") result.PYTHONUTF8 = "1";
  return result;
}
var active = /* @__PURE__ */ new Set();
var signals = ["SIGINT", "SIGTERM", "SIGHUP"];
function cancel(signal) {
  for (const stop of [...active]) stop();
  process.kill(process.pid, signal);
}
function track(stop) {
  if (!active.size) for (const signal of signals) process.on(signal, cancel);
  active.add(stop);
  return () => {
    active.delete(stop);
    if (!active.size) for (const signal of signals) process.off(signal, cancel);
  };
}
var OutputLimitExceeded = class extends Error {
};
var run = (program, args, cwd, limit = maxInventory, timeout = 6e4, options = {}) => new Promise((accept, reject) => {
  const grouped = process.platform !== "win32";
  const launch = () => spawn(program, args, {
    cwd,
    env: childEnvironment(
      process.env,
      program === "git" && !options.profile ? { ...options, gitRoot: cwd } : options
    ),
    stdio: ["ignore", "pipe", "pipe"],
    detached: grouped
  });
  const untrack = track(fail);
  let child;
  try {
    child = launch();
  } catch (error) {
    untrack();
    throw error;
  }
  const chunks = [];
  let bytes = 0;
  let stopped = false;
  function fail() {
    if (stopped) return;
    stopped = true;
    untrack();
    clearTimeout(timer);
    if (child.pid) {
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else {
          const killer = spawn(
            join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
            ["/pid", String(child.pid), "/T", "/F"],
            { stdio: "ignore", env: childEnvironment(process.env) }
          );
          killer.on("error", () => child.kill("SIGKILL"));
        }
      } catch {
      }
    }
    child.stdout.destroy();
    child.stderr.destroy();
    reject(
      bytes > limit ? new OutputLimitExceeded("Output limit exceeded") : new Error("Command failed or exceeded its limits")
    );
  }
  const timer = setTimeout(fail, timeout);
  child.on("error", fail);
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > limit) fail();
    else chunks.push(chunk);
  });
  let diagnostics = 0;
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk.length;
    if (diagnostics > maxInventory) fail();
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (stopped) return;
    untrack();
    if (code !== 0 && !(options.allowNoMatch && code === 1 && !diagnostics && !bytes)) {
      reject(new Error("Command failed"));
      return;
    }
    try {
      accept(decode(Buffer.concat(chunks)));
    } catch (error) {
      reject(error);
    }
  });
});

// src/inventory.ts
function invalid() {
  throw new Error("Invalid or incomplete inventory");
}
function validPath(path) {
  return !isAbsolute2(path) && !/^[A-Za-z]:|[\p{Cc}\\\u2028\u2029]/u.test(path) && path.split("/").every((p) => p && p !== "." && p !== "..");
}
function field(value) {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || /[\p{Cc}\u2028\u2029]/u.test(value) || Buffer.byteLength(value) > 4096)
    invalid();
  return value;
}
function noErrors(data) {
  if (data.error || data.errors !== void 0 && (!Array.isArray(data.errors) || data.errors.length))
    invalid();
}
function flat(data) {
  if (!record(data) || !Array.isArray(data.values)) invalid();
  noErrors(data);
  return data.values.flatMap((plan) => {
    if (!record(plan) || !Array.isArray(plan.enabledTests)) invalid();
    noErrors(plan);
    return plan.enabledTests.map((test) => {
      if (!record(test)) invalid();
      noErrors(test);
      const id = field(test.identifier);
      if (!id.includes("/") || id.split("/").some((part) => !part.trim())) invalid();
      return id;
    });
  });
}
function normalize(raw, native = false, order = "id") {
  if (Buffer.byteLength(raw) > maxInventory) invalid();
  let rows;
  if (native || /^\s*[[{]/.test(raw)) {
    const data = JSON.parse(raw);
    rows = !native && Array.isArray(data) ? data : flat(data);
  } else {
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.some(
      (id) => !(/\S(?:\/|::|#)\S/u.test(id) || /^\S+\.\S+$/u.test(id)) || /^(?:\s*(?:total|collected|error|warning|listing tests|platform|={2,})\b|.*\s(?:passed|failed|collected)\b)/i.test(
        id
      )
    ))
      invalid();
    rows = lines;
  }
  const byId = /* @__PURE__ */ new Map();
  if (!rows.length || rows.length > 5e4) invalid();
  for (const row of rows) {
    const item = typeof row === "string" ? { id: row } : row;
    if (!record(item) || Object.keys(item).some((k) => !["id", "name", "sourcePath", "group"].includes(k)))
      invalid();
    const id = field(item.id);
    const name = item.name === void 0 ? id : field(item.name);
    const sourcePath = item.sourcePath === void 0 ? void 0 : field(item.sourcePath);
    if (sourcePath && !validPath(sourcePath)) invalid();
    const group = item.group === void 0 ? void 0 : field(item.group);
    const old = byId.get(id);
    if (old && (old.name !== name || old.sourcePath !== sourcePath || old.group !== group))
      invalid();
    byId.set(id, { id, name, sourcePath, ...group && { group } });
  }
  const tests = [...byId.values()];
  return order === "collection" ? tests : tests.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// src/adapters/types.ts
import { relative as relative2, sep as sep2 } from "node:path";
var Ambiguous = class extends Error {
};
var Unsupported = class extends Error {
};
function posixRelative(root, file) {
  return relative2(root, file).split(sep2).join("/");
}

// src/adapters/javascript.ts
function projectNode(path = process.env.PATH) {
  for (const dir of path?.split(delimiter) ?? []) {
    if (!isAbsolute3(dir)) continue;
    const bin = join2(dir, process.platform === "win32" ? "node.exe" : "node");
    try {
      accessSync(bin, constants2.X_OK);
      return bin;
    } catch {
    }
  }
  return process.execPath;
}
function detect(name) {
  return ({ files, packages }) => packages.has(name === "playwright" ? "@playwright/test" : name) || files.some((f) => f.startsWith(`${name}.config.`));
}
var commands = {
  vitest: ["vitest", "vitest.mjs"],
  jest: ["jest", "bin/jest.js"],
  playwright: ["@playwright/test", "cli.js"],
  e2e: ["e2e", "cli/bin.js"]
};
function cli(cwd, runner) {
  const [pkg, entry] = commands[runner];
  const local = createRequire(join2(cwd, "package.json"));
  if (pkg === "e2e") return join2(dirname(local.resolve("e2e")), entry);
  return join2(dirname(local.resolve(`${pkg}/package.json`)), entry);
}
function source(ctx, file) {
  const absolute = resolve2(ctx.cwd, field(file));
  const path = posixRelative(ctx.root, absolute);
  const local = posixRelative(ctx.cwd, absolute);
  if (!validPath(path) || !validPath(local)) invalid();
  return { path, local };
}
function e2eRoot({ cwd, root }) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (["ts", "mts", "js", "mjs"].some((ext) => existsSync(join2(dir, `e2e.config.${ext}`))))
      return dir;
    if (dir === root || existsSync(join2(dir, ".git"))) return cwd;
    if (dirname(dir) === dir) invalid();
  }
}
function fromLines(ctx, rows, runner) {
  const { kind } = runner;
  const groups = /* @__PURE__ */ new Map();
  for (const row of rows) {
    if (!record(row)) invalid();
    noErrors(row);
    if (kind === "e2e" && row.kind !== "setup" && row.disposition === "skip") continue;
    const { path, local } = source(ctx, row.file);
    if (/^[-@]|[*?{}!:]/.test(local) || kind === "e2e" && /[[\]]/.test(local)) invalid();
    const location = kind === "vitest" ? row.location : row.source;
    let id = local;
    if (location !== void 0) {
      if (!record(location) || typeof location.line !== "number" || !Number.isSafeInteger(location.line) || location.line < 1)
        invalid();
      id = `${local}:${location.line}`;
    }
    let title;
    let serial;
    if (kind === "e2e") {
      if (!record(location)) invalid();
      const declaration = source(ctx, location.file).path;
      if (row.kind === "setup") {
        runner.sharedSources.add(path);
        runner.sharedSources.add(declaration);
        continue;
      }
      if (row.kind !== "test" || row.disposition !== "run" || row.filter !== void 0 || declaration !== path || !Array.isArray(row.titlePath) || !row.titlePath.length)
        invalid();
      if (row.serialId !== void 0) serial = field(row.serialId);
      title = `${row.titlePath.map(field).join(" \u203A ")} [${field(row.target)}]`;
    } else {
      if (typeof row.name !== "string") invalid();
      title = field(row.name.replace(/[\p{Cc}\u2028\u2029]+/gu, " "));
      if (runner.wholeFiles.has(local)) {
        if (location !== void 0) runner.fileCases.push({ id, name: title, sourcePath: path });
        id = local;
      }
      const project = row.projectName === void 0 || row.projectName === "" ? "" : field(row.projectName);
      const byProject = runner.tasks.get(id) ?? /* @__PURE__ */ new Map();
      const names = byProject.get(project) ?? [];
      names.push(row.name);
      byProject.set(project, names);
      runner.tasks.set(id, byProject);
    }
    const line = groups.get(id) ?? {
      id,
      names: /* @__PURE__ */ new Set(),
      sourcePath: path,
      group: serial
    };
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
        name: `${sourcePath} \u203A ${[...names].sort().join(" / ")}`
      }))
    )
  );
}
var vitest = {
  id: "vitest",
  detect: detect("vitest"),
  async list(ctx) {
    const bin = cli(ctx.cwd, "vitest");
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/^\s*list\s/m.test(help)) throw new Unsupported();
    const options = await ctx.run(projectNode(), [bin, "list", "--help"], ctx.cwd);
    if (!/--includeTaskLocation\b/.test(options)) throw new Unsupported();
    const dynamic = /--(?:staticParse|static-parse)\b/.test(options) ? ["--no-static-parse"] : [];
    const collect = async (filters) => {
      const output = join2(ctx.dir, filters.length ? "vitest-selected.json" : "vitest.json");
      await ctx.run(
        projectNode(),
        [bin, "list", ...dynamic, "--includeTaskLocation", `--json=${output}`, ...filters],
        ctx.cwd
      );
      const rows = JSON.parse(await readBounded(output, maxInventory, [ctx.dir]));
      if (!Array.isArray(rows)) invalid();
      const wholeFiles2 = /* @__PURE__ */ new Set();
      for (const row of rows)
        if (record(row) && row.location === void 0) wholeFiles2.add(source(ctx, row.file).local);
      const tasks2 = /* @__PURE__ */ new Map();
      const fileCases2 = [];
      const tests2 = fromLines(ctx, rows, { kind: "vitest", tasks: tasks2, wholeFiles: wholeFiles2, fileCases: fileCases2 });
      return { tests: tests2, tasks: tasks2, wholeFiles: wholeFiles2, fileCases: fileCases2 };
    };
    const { tests, tasks, wholeFiles, fileCases } = await collect([]);
    const projects = /* @__PURE__ */ new Map();
    for (const [id, byProject] of tasks) {
      const file = id.replace(/:\d+$/, "");
      const names = projects.get(file) ?? /* @__PURE__ */ new Set();
      for (const name of byProject.keys()) names.add(name);
      projects.set(file, names);
    }
    const listVitestLocations = async (filters) => {
      const { tasks: matched } = await collect(filters);
      for (const [id, actual] of matched) {
        const file = id.replace(/:\d+$/, "");
        const expected = tasks.get(id);
        if (!expected || expected.size !== projects.get(file)?.size || expected.size !== actual.size)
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
  }
};
var e2e = {
  id: "e2e",
  detect: detect("e2e"),
  async list(ctx) {
    const cwd = e2eRoot(ctx);
    const data = JSON.parse(
      await ctx.run(projectNode(), [cli(ctx.cwd, "e2e"), "list", "--reporter", "json"], ctx.cwd)
    );
    if (!record(data) || !Array.isArray(data.pairs)) invalid();
    noErrors(data);
    const sharedSources = /* @__PURE__ */ new Set();
    const tests = fromLines({ ...ctx, cwd }, data.pairs, { kind: "e2e", sharedSources });
    return { kind: "e2e", tests, sharedSources };
  }
};
var jest = {
  id: "jest",
  detect: detect("jest"),
  async list(ctx) {
    const path = join2(ctx.dir, "jest.json");
    const bin = cli(ctx.cwd, "jest");
    const help = await ctx.run(projectNode(), [bin, "--help"], ctx.cwd);
    if (!/--collectTests\b/.test(help)) throw new Unsupported();
    await ctx.run(
      projectNode(),
      [bin, "--collectTests", "--json", "--runInBand", "--watch=false", `--outputFile=${path}`],
      ctx.cwd
    );
    const data = JSON.parse(await readBounded(path, maxInventory, [ctx.dir]));
    if (!record(data) || !Array.isArray(data.testResults) || data.success !== true || data.wasInterrupted !== false || data.numFailedTestSuites !== 0)
      invalid();
    const tests = [];
    const files = /* @__PURE__ */ new Map();
    const sharedSources = /* @__PURE__ */ new Set();
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const suite of data.testResults) {
      if (!record(suite) || !Array.isArray(suite.assertionResults) || suite.status === "failed")
        invalid();
      const { path: path2, local } = source(ctx, suite.name);
      for (const row of suite.assertionResults) {
        count++;
        if (!record(row)) invalid();
        if (row.status === "pending" || row.status === "todo") {
          if (row.wouldRun !== void 0 && row.wouldRun !== false) invalid();
          sharedSources.add(path2);
          continue;
        }
        if (row.wouldRun !== true) invalid();
        const id = field(row.fullName);
        files.set(local, path2);
        seen.add(id.toLowerCase());
        tests.push({ id, name: `${path2} \u203A ${id}`, sourcePath: path2 });
      }
    }
    if (count !== data.numTotalTests) invalid();
    if (seen.size !== tests.length) {
      if (!/--runTestsByPath\b/.test(help)) throw new Unsupported();
      const rows = [...files].map(([id, path2]) => ({ id, name: path2, sourcePath: path2 }));
      return {
        kind: "jest-files",
        tests: normalize(JSON.stringify(rows)),
        sharedSources,
        fileCases: tests
      };
    }
    return { kind: "jest", tests: normalize(JSON.stringify(tests)), sharedSources };
  }
};
function playwrightExport(raw, root, cwd) {
  if (!raw.trimStart().startsWith("{")) return;
  const data = JSON.parse(raw);
  if (!record(data) || data.format !== "playwright-v1") return;
  noErrors(data);
  if (data.directory !== void 0 && data.directory !== posixRelative(root, cwd)) invalid();
  if (!Array.isArray(data.tests) || !Array.isArray(data.sharedSources)) invalid();
  const tests = normalize(JSON.stringify(data.tests));
  for (const test of tests) test.sourcePath = source({ root, cwd }, test.sourcePath).path;
  const sharedSources = /* @__PURE__ */ new Set();
  for (const file of data.sharedSources) {
    const path = posixRelative(root, resolve2(cwd, field(file)));
    if (!validPath(path)) invalid();
    sharedSources.add(path);
  }
  const requiredProjects = data.requiredProjects ?? [[]];
  if (!Array.isArray(requiredProjects) || requiredProjects.some(
    (names) => !Array.isArray(names) || names.some((name) => typeof name !== "string")
  ))
    invalid();
  return { tests, sharedSources, requiredProjects };
}
var playwright = {
  id: "playwright",
  detect: detect("playwright"),
  async list(ctx) {
    const bin = cli(ctx.cwd, "playwright");
    const help = await ctx.run(projectNode(), [bin, "test", "--help"], ctx.cwd);
    if (!/--test-list\s/.test(help)) throw new Unsupported();
    await ctx.run(
      projectNode(),
      [bin, "test", "--list", `--reporter=${asset("playwright-inventory.mjs")}`],
      ctx.cwd
    );
    const raw = await readBounded(join2(ctx.dir, "playwright-tests.json"), maxInventory, [ctx.dir]);
    const exported = playwrightExport(raw, ctx.root, ctx.cwd);
    if (exported) return { kind: "playwright", ...exported };
    const tests = normalize(raw);
    for (const test of tests) test.sourcePath = source(ctx, test.sourcePath).path;
    return { kind: "playwright", tests };
  }
};

// src/adapters/junit.ts
import { readdir, realpath as realpath2, stat as stat2 } from "node:fs/promises";
import { delimiter as delimiter2, join as join3, resolve as resolve3 } from "node:path";
async function junitPaths(cwd, dependencies) {
  const paths = [];
  const candidates = ["target/test-classes"];
  try {
    for (const entry of await readdir(join3(cwd, "build/classes"), { withFileTypes: true }))
      if (entry.isDirectory() || entry.isSymbolicLink())
        candidates.push(`build/classes/${entry.name}/test`);
  } catch (error) {
    if (!record(error) || error.code !== "ENOENT") throw error;
  }
  for (const path of candidates) {
    try {
      if ((await stat2(join3(cwd, path))).isDirectory()) paths.push(path);
    } catch (error) {
      if (!record(error) || error.code !== "ENOENT") throw error;
    }
  }
  if (paths.length > 1) throw new Ambiguous();
  const jar = process.env.JUNIT_CONSOLE_JAR;
  if (!paths[0] || !jar) throw new Unsupported();
  const classes = await realpath2(join3(cwd, paths[0]));
  if (!inside(cwd, classes)) invalid();
  const consoleJar = await realpath2(jar);
  const classpath = [
    consoleJar,
    classes,
    join3(cwd, paths[0].replace(/test-classes$/, "classes").replace(/\/test$/, "/main"))
  ];
  if (paths[0].startsWith("build/"))
    classpath.push(join3(cwd, "build/resources/test"), join3(cwd, "build/resources/main"));
  if (classpath.some((p) => p.includes(delimiter2))) invalid();
  if (dependencies) {
    const extra = (await readBounded(resolve3(cwd, dependencies), 256 * 1024, [cwd])).trim();
    if (!extra || /[\r\n\0]/.test(extra) || extra.split(delimiter2).includes("")) invalid();
    classpath.push(extra);
  }
  return { classes, jar: consoleJar, entries: classpath.slice(1).join(delimiter2) };
}

// src/adapters/pytest.ts
import { existsSync as existsSync2 } from "node:fs";
import { join as join4, resolve as resolve4 } from "node:path";
function pytestPython(cwd) {
  const local = join4(
    cwd,
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python"
  );
  return existsSync2(local) ? local : process.platform === "win32" ? "python" : "python3";
}

// src/selection.ts
import { createHash } from "node:crypto";
import { realpath as realpath3 } from "node:fs/promises";
import { basename, join as join5 } from "node:path";

// src/vstest.ts
var settingsName = "selection.runsettings";

// src/selection.ts
function selectionRef(dir, runner, cwd, head, content) {
  const prefix = `v1:${runner}:${basename(dir)}`;
  const hash = createHash("sha256").update(JSON.stringify([prefix, cwd, head, content])).digest("hex");
  return `${prefix}:${hash}`;
}
async function selectionArgs(reference, framework, root, cwd) {
  const match = /^v1:([a-z0-9-]+):(smart-test-selector-[a-zA-Z0-9_-]{6}):[a-f0-9]{64}$/.exec(
    reference
  );
  const kind = match?.[1];
  if (!kind || !match?.[2] || !process.env.RUNNER_TEMP) throw new Error("Missing selection");
  const expected = kind === "vstest" ? "dotnet" : kind === "jest-files" ? "jest" : kind;
  if (expected !== framework) throw new Error("Runner mismatch");
  const temp = await realpath3(process.env.RUNNER_TEMP);
  const dir = join5(temp, match[2]);
  if (inside(root, temp) || await realpath3(dir) !== dir) throw new Error("Invalid directory");
  const file = kind === "vstest" ? settingsName : kind === "playwright" ? "selected.txt" : "runner-args.json";
  const path = join5(dir, file);
  const content = await readBounded(path, kind === "vstest" ? maxInventory * 4 : maxInventory, [
    dir
  ]);
  const head = (await run("git", ["rev-parse", "--verify", "HEAD"], root, 8192, 1e4)).trim();
  if (reference !== selectionRef(dir, kind, cwd, head, content)) throw new Error("Stale selection");
  if (kind === "vstest") return ["--settings", path];
  if (kind === "playwright") return ["--test-list", path];
  const args = JSON.parse(content);
  if (!Array.isArray(args) || !args.length || args.some((arg) => typeof arg !== "string" || !arg || /[\r\n\0]/.test(arg)))
    throw new Error("Invalid filters");
  return args;
}

// src/run.ts
var input = (name) => process.env[`INPUT_${name.toUpperCase()}`]?.trim() ?? "";
async function command(framework, cwd, args, filters) {
  switch (framework) {
    case "xcode":
      return ["xcodebuild", "test-without-building", ...args, ...filters];
    case "dotnet":
      return ["dotnet", "test", "--no-build", ...args, ...filters];
    case "mtp":
      if (!args[0]?.endsWith(".dll") || /^[-@]/.test(args[0])) throw new Error("Missing test DLL");
      return ["dotnet", ...args, ...filters];
    case "go":
      return ["go", "test", ...args, ...filters, "./..."];
    case "rust":
      return ["cargo", "test", "--locked", "--offline", "--tests", ...args, ...filters];
    case "pytest":
      return [pytestPython(cwd), "-m", "pytest", ...args, ...filters];
    case "junit": {
      const { classes, jar, entries } = await junitPaths(cwd, input("junit-classpath-file"));
      return [
        "java",
        "-jar",
        jar,
        "execute",
        "--class-path",
        entries,
        "--include-classname=.*",
        "--fail-if-no-tests",
        ...args,
        ...filters.length ? filters : [`--scan-class-path=${classes}`]
      ];
    }
    case "jest":
    case "playwright":
    case "vitest":
    case "e2e": {
      const subcommand = framework === "jest" ? [] : [framework === "playwright" ? "test" : "run"];
      return [projectNode(), cli(cwd, framework), ...subcommand, ...args, ...filters];
    }
    default:
      throw new Error("Unknown framework");
  }
}
async function main() {
  const directory = input("working-directory") || ".";
  if (!process.env.GITHUB_WORKSPACE || isAbsolute4(directory) || directory.split(/[\\/]/).includes(".."))
    throw new Error("Invalid workspace");
  const root = await realpath4(process.env.GITHUB_WORKSPACE);
  const cwd = await workingDir(root, directory);
  const framework = input("framework");
  const args = input("args").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const reference = input("selection");
  let filters = [];
  if (reference) {
    try {
      filters = await selectionArgs(reference, framework, root, cwd);
    } catch {
      console.warn("::warning::Selection unavailable or incompatible. Running all tests.");
    }
  }
  const [program, ...argv] = await command(framework, cwd, args, filters);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("INPUT_")) delete env[key];
  const child = spawn2(program, argv, { cwd, env, stdio: "inherit", shell: false });
  child.on("error", () => {
    console.error("::error::Unable to start the test runner. Check the installed toolchain.");
    process.exitCode = 1;
  });
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
}
main().catch(() => {
  console.error(
    "::error::Check the test framework, working directory, installed dependencies and runner arguments."
  );
  process.exitCode = 1;
});
