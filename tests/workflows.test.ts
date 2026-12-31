import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { parseInputs } from "../src/config.ts";
import { select } from "../src/action.ts";
import { run } from "../src/runtime.ts";
import { inventory as discoverInventory, normalize } from "../src/discovery.ts";
import { config, fixture } from "./helpers.ts";

const yaml = (file: string) => parse(readFileSync(file, "utf8"));

test("action contract matches the runtime defaults and consumer workflows", () => {
  const action = yaml("action.yml");
  const readme = readFileSync("README.md", "utf8");
  assert.deepEqual(action.runs, { using: "node24", main: "dist/index.js" });
  const keys = new Set<string>();
  const defaults = parseInputs((k) => {
    keys.add(k);
    return action.inputs[k]?.default ?? "";
  });
  assert.deepEqual(
    defaults,
    parseInputs(() => ""),
  );
  keys.add("api-key");
  assert.deepEqual(keys, new Set(Object.keys(action.inputs)));
  for (const name of [
    "xcode",
    "pytest",
    "playwright",
    "javascript",
    "go",
    "rust",
    "dotnet",
    "junit",
  ]) {
    const path = `examples/${name}.yml`;
    assert.ok(readme.includes(`](${path})`), `Missing README link to ${path}`);
    const doc = yaml(path);
    assert.deepEqual(doc.on, {
      pull_request: null,
      merge_group: { types: ["checks_requested"] },
      push: { branches: ["main"] },
    });
    assert.deepEqual(doc.permissions, { contents: "read" });
    const steps = doc.jobs.tests.steps;
    assert.equal(steps[0].with["fetch-depth"], 0);
    const selection = steps.find((s: { id: string }) => s.id === "selector");
    assert.equal(selection.id, "selector");
    assert.match(selection.if, /^github\.event_name == 'pull_request'/);
    assert.equal(selection.with.mode, "shadow");
    assert.equal(selection.with["share-code-paths"], undefined);
    assert.equal(selection.with["allow-experimental"], undefined);
    for (const input in selection.with) assert.ok(keys.has(input));
    for (const framework of doc.jobs.tests.strategy?.matrix?.framework ?? [undefined]) {
      parseInputs((key) =>
        key === "framework" && framework ? framework : (selection.with[key] ?? ""),
      );
    }
    const execute = steps[steps.indexOf(selection) + 1];
    assert.doesNotMatch(execute.if, /event_name|selector|steps\.list/);
    if (execute.uses) {
      assert.equal(execute.uses, selection.uses.replace("@", "/run@"));
      const runner = yaml("run/action.yml");
      assert.deepEqual(runner.runs, { using: "node24", main: "index.js" });
      for (const input in execute.with) assert.ok(input in runner.inputs);
      assert.equal(execute.with.framework, selection.with.framework);
      assert.equal(execute.with.selection, "${{ steps.selector.outputs.selection }}");
    } else {
      assert.doesNotMatch(execute.run, /jq|mapfile|ConvertFrom-Json|filters=|\$\{\{/);
      if (name === "dotnet") {
        assert.equal(selection.with["dotnet-runner"], "vstest");
        assert.match(execute.env.RunSettingsFilePath, /outputs\.dotnet-settings-file/);
        assert.equal(execute.run, "dotnet test --no-build -c Release");
      } else {
        assert.match(execute.env.FILTER ?? execute.env.PYTEST_ADDOPTS, /outputs\.filter/);
      }
    }
    for (const step of steps)
      if (step.run && name !== "dotnet") execFileSync("/bin/bash", ["-n", "-c", step.run]);
  }
});

test("Playwright reporter round-trips one exact test in one project without a browser", async (t) => {
  const { write, temp, root, env } = fixture(t);
  const pkg = resolve("node_modules/@playwright/test");
  write(
    "playwright.config.js",
    "module.exports={testDir:'./tests',projects:[{name:'chromium'},{name:'webkit'}]}",
  );
  write(
    "tests/first.spec.js",
    `const {test}=require(${JSON.stringify(pkg)});test.describe('nested',()=>{test('opens first',async()=>{});test('second',async()=>{});test.skip('skipped',async()=>{});test.fixme('fixme',async()=>{})});`,
  );
  const list = (...args: string[]) =>
    execFileSync(process.execPath, [join(pkg, "cli.js"), "test", "--list", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  list(`--reporter=${resolve("examples/playwright-inventory.mjs")}`);
  const exported = await discoverInventory(
    config({ "tests-file": join(temp, "playwright-tests.json") }),
    root,
    temp,
    temp,
    async () => assert.fail(),
  );
  assert.ok(exported.sharedSources?.has("tests/first.spec.js"));
  const rows = exported.tests;
  assert.equal(rows.length, 4);
  assert.equal(rows[0]?.sourcePath, "tests/first.spec.js");
  const selected = join(temp, "selected.txt");
  writeFileSync(selected, `${rows[0]?.id}\n`);
  const output = list("--test-list", selected);
  assert.match(output, /chromium.*opens first/);
  assert.match(output, /Total: 1 test in 1 file/);
});

test("mandatory Playwright project and route rules survive a real filtered run", async (t) => {
  const { write, commit, temp, root, env } = fixture(t);
  const pkg = resolve("node_modules/@playwright/test");
  const invoke = (...args: string[]) =>
    execFileSync(process.execPath, [join(pkg, "cli.js"), "test", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  write(
    "playwright.config.js",
    "module.exports={workers:1,projects:[{name:'web'},{name:'mobile'}]}",
  );
  const imports = `const {test}=require(${JSON.stringify(pkg)});`;
  write("baseline.spec.js", `${imports}test("baseline",()=>{});`);
  write(
    "app/[slug]/cart.spec.js",
    `${imports}test("simple",()=>{});test("loads /api/items",()=>{});`,
  );
  write("app/s/cart.spec.js", `${imports}test("other",()=>{});`);
  write("src/cart.js", "exports.price = 1;");
  const base = commit();
  write("src/cart.js", "exports.price = 2;");
  commit();
  invoke("--list", `--reporter=${resolve("examples/playwright-inventory.mjs")}`);
  const route = [
    "[web] › app/[slug]/cart.spec.js › simple",
    "[web] › app/[slug]/cart.spec.js › loads /api/items",
  ];
  const web = [
    ...route,
    "[web] › baseline.spec.js › baseline",
    "[web] › app/s/cart.spec.js › other",
  ];
  const baseline = "[mobile] › baseline.spec.js › baseline";
  for (const [pattern, mandatory] of [
    ["[web] › **", web],
    ["**/baseline.spec.js › *", ["[web] › baseline.spec.js › baseline"]],
    ["[web] › app/[slug]/cart.spec.js › *", route],
  ] as const) {
    const { decision, dir } = await select(
      config({
        framework: "playwright",
        base,
        mode: "select",
        "share-code-paths": "src",
        "allow-experimental": "true",
        "min-tests": "1",
        "always-include": pattern,
        "tests-file": join(temp, "playwright-tests.json"),
      }),
      "offline-key",
      {
        env,
        run,
        now: Date.now,
        score: async ({ tests }) =>
          new Map(tests.map(({ id }) => [id, id === baseline ? 0.9 : 0.1])),
      },
    );
    assert.equal(decision.reason, "subset");
    assert.deepEqual(new Set(decision.proposal?.ids), new Set([baseline, ...mandatory]));
    if (pattern.startsWith("**/"))
      assert.ok(decision.proposal?.reasons[baseline]?.includes("mandatory"));
    for (const id of mandatory) assert.deepEqual(decision.proposal?.reasons[id], ["mandatory"]);
    writeFileSync(join(dir, "selected.txt"), `${decision.proposal?.ids.join("\n")}\n`);
    const result = JSON.parse(invoke("--reporter=json", ...(decision.args ?? [])));
    assert.equal(result.stats.expected, mandatory.length + 1);
    assert.equal(result.stats.skipped, 0);
  }
});

test("the full reference documents every selector input and output", () => {
  const reference = readFileSync("README-LLM.md", "utf8");
  const manifest = yaml("action.yml");
  for (const [section, fields] of [
    ["Inputs", manifest.inputs],
    ["Outputs", manifest.outputs],
  ] as const) {
    const block = reference.split(`## ${section}\n`)[1]?.split("\n## ")[0] ?? "";
    const documented = [...block.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
    assert.deepEqual(documented, Object.keys(fields));
  }
});

for (const file of ["README.md", "README-LLM.md"]) {
  test(`${file} defaults and snippets agree with the Action metadata`, () => {
    const doc = readFileSync(file, "utf8");
    const selector = yaml("action.yml");
    const runner = yaml("run/action.yml");
    for (const [, key, value] of doc.matchAll(/^\| `([a-z-]+)` \| `'?([^'`]+)'?` \| /gm)) {
      assert.ok(key && key in selector.inputs, key);
      assert.equal(value, selector.inputs[key].default, key);
    }
    for (const [, output] of doc.matchAll(/steps\.selector\.outputs\.([a-z-]+)/g)) {
      assert.ok(output && output in selector.outputs, output);
    }
    for (const match of doc.matchAll(/```(yaml|json)\n([\s\S]*?)\n```/g)) {
      const snippet = String(match[2]);
      if (match[1] === "json") {
        normalize(snippet);
        continue;
      }
      const data = parse(snippet);
      for (const step of Array.isArray(data) ? data : [data]) {
        if (step.with) {
          const action = step.uses?.includes("/run@") ? runner : selector;
          for (const key of Object.keys(step.with)) assert.ok(key in action.inputs, key);
          if (action === selector) parseInputs((k) => step.with[k] ?? "");
        }
        if (step.run) execFileSync("/bin/bash", ["-n", "-c", step.run]);
      }
    }
  });
}

test("Playwright refuses unsafe test lists", async (t) => {
  const { write, temp, root, env } = fixture(t);
  const pkg = resolve("node_modules/@playwright/test");
  const imports = `const {test}=require(${JSON.stringify(pkg)});`;
  write("playwright.config.js", "module.exports={testDir:'./tests'}");
  write("tests/register.js", `${imports}test('from helper', async()=>{});`);
  const reject = (contents: string) => {
    write("tests/cart.spec.js", imports + contents);
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [
          join(pkg, "cli.js"),
          "test",
          "--list",
          `--reporter=${resolve("examples/playwright-inventory.mjs")}`,
        ],
        { cwd: root, env, stdio: "pipe" },
      ),
    );
    assert.equal(existsSync(join(temp, "playwright-tests.json")), false);
  };
  reject("test.skip('inactive',async()=>{});test.fixme('broken',async()=>{});");
  reject("test('valid',async()=>{});require('./register.js');");
  await t.test("focused tests and suites would silently suppress ordinary tests", () => {
    reject("test.only('focus',async()=>{});test('ordinary',async()=>{});");
    reject(
      "test('ordinary',async()=>{});test.describe.only('focus',()=>test('nested',async()=>{}));",
    );
  });
  await t.test("a title cannot also select a nested suite in either declaration order", () => {
    const standalone = "test('open',async()=>{});";
    const nested = "test.describe('open',()=>test('item',async()=>{}));";
    reject(standalone + nested);
    reject(nested + standalone);
  });
});
test("Playwright refuses configured shards and leaves dependency projects to the runner", async (t) => {
  const { write, temp, root, env } = fixture(t);
  const pkg = resolve("node_modules/@playwright/test");
  const reporter = "--reporter=" + resolve("dist/playwright-inventory.mjs");
  const list = (...args: string[]) =>
    execFileSync(process.execPath, [join(pkg, "cli.js"), "test", "--list", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  const inventory = join(temp, "playwright-tests.json");
  const registration = (name: string) =>
    `const {test}=require(${JSON.stringify(pkg)});test('${name}',async()=>{});`;
  for (const name of ["clean", "cart", "other"]) write(`${name}.spec.js`, registration(name));
  write("auth.js", registration("authenticate"));
  write("prepare.spec.js", `${registration("prepare")}require("./auth.js");`);
  write("playwright.config.js", "module.exports = { shard: {current: 1, total: 2} };");
  assert.throws(() => list(reporter));
  assert.equal(existsSync(inventory), false);
  write(
    "playwright.config.js",
    `module.exports = { projects: [
    {name: "prepare", testMatch: "**/prepare.spec.js", teardown: "clean"},
    {name: "clean", testMatch: "**/clean.spec.js"},
    {name: "web", testMatch: ["**/cart.spec.js", "**/other.spec.js"], dependencies: ["prepare"]}
  ] };`,
  );
  list(reporter);
  const load = (directory: string) =>
    discoverInventory(
      config({ "tests-file": inventory, "working-directory": directory }),
      root,
      temp,
      temp,
      async () => assert.fail("file inventory must stay offline"),
    );
  const exported = await load(".");
  await t.test("exported Playwright support specs and their helpers stay protected", async () => {
    assert.deepEqual(
      exported.sharedSources,
      new Set(["prepare.spec.js", "auth.js", "clean.spec.js"]),
    );
    assert.deepEqual(exported.requiredProjects, [["web"], ["web"]]);
    write("nested/marker.js", "");
    await assert.rejects(load("nested"), /Invalid or incomplete inventory/);
  });
  const ids = exported.tests.map((test) => test.id);
  assert.deepEqual(ids, ["[web] › cart.spec.js › cart", "[web] › other.spec.js › other"]);
  const selected = join(temp, "selected.txt");
  writeFileSync(selected, ids[0] + "\n");
  const filtered = list("--test-list", selected);
  assert.match(filtered, /prepare\.spec/);
  assert.match(filtered, /clean\.spec/);
  assert.match(filtered, /cart\.spec/);
  assert.doesNotMatch(filtered, /other\.spec/);
});

test("nested Playwright exports make edited specs mandatory without skips or dependencies", async (t) => {
  const { write, temp, root, env, commit } = fixture(t);
  const directory = "apps/web";
  const pkg = resolve("node_modules/@playwright/test");
  const spec = (title: string) =>
    `const {test}=require(${JSON.stringify(pkg)});test('${title}',async()=>{});`;
  for (const name of ["cart", "extra", "search"]) write(`${directory}/${name}.spec.js`, spec(name));
  const base = commit();
  write(`${directory}/cart.spec.js`, spec("edited"));
  commit();
  execFileSync(
    process.execPath,
    [
      join(pkg, "cli.js"),
      "test",
      "--list",
      `--reporter=${resolve("examples/playwright-inventory.mjs")}`,
    ],
    { cwd: join(root, directory), env, stdio: "pipe" },
  );
  const file = join(temp, "playwright-tests.json");
  const { decision } = await select(
    config({
      base,
      mode: "select",
      "share-code-paths": "apps/web",
      "allow-experimental": "true",
      "min-tests": "1",
      framework: "playwright",
      "working-directory": directory,
      "tests-file": file,
    }),
    "offline-key",
    {
      env,
      now: Date.now,
      run: async (cmd, ...args) => {
        assert.equal(cmd, "git");
        return run(cmd, ...args);
      },
      score: async ({ tests }) =>
        new Map(tests.map(({ id }) => [id, id === "search.spec.js › search" ? 0.9 : 0.1])),
    },
  );
  assert.equal(decision.reason, "code-withheld", decision.detail);
  assert.equal(decision.codeContext, "paths-only");
  assert.equal(decision.args, undefined);
  assert.deepEqual(decision.proposal?.ids, ["search.spec.js › search", "cart.spec.js › edited"]);
  assert.deepEqual(decision.proposal?.reasons["cart.spec.js › edited"], ["changed-test"]);
  await assert.rejects(
    discoverInventory(config({ "tests-file": file }), root, temp, temp, run),
    /Invalid or incomplete inventory/,
  );
});

test("Playwright support files can be outside the project but must stay in the checkout", async (t) => {
  const { write, temp, root } = fixture(t);
  const directory = "apps/web";
  write("apps/web/cart.spec.js", "");
  const file = join(temp, "playwright-tests.json");
  const load = (sharedSources: string[], sourcePath = "cart.spec.js") => {
    writeFileSync(
      file,
      JSON.stringify({
        format: "playwright-v1",
        directory,
        tests: [{ id: "cart.spec.js › cart", sourcePath }],
        sharedSources,
      }),
    );
    return discoverInventory(
      config({ "tests-file": file, "working-directory": directory, framework: "playwright" }),
      root,
      temp,
      temp,
      async () => assert.fail("file inventory must stay offline"),
    );
  };
  const inv = await load(["../auth.js", "../../helpers/cleanup.js"]);
  assert.deepEqual(inv.sharedSources, new Set(["apps/auth.js", "helpers/cleanup.js"]));
  assert.equal(inv.tests[0]?.sourcePath, "apps/web/cart.spec.js");
  await assert.rejects(load(["../../../outside.js"]));
  await assert.rejects(load(["../auth.js"], "../cart.spec.js"));
});
