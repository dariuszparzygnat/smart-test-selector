import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { adapterFor } from "../src/adapters/index.ts";
import { checkVitestFiles, filterArgs } from "../src/adapters/filters.ts";
import { compatibleGoToolchain, goInventory } from "../src/adapters/go.ts";
import { parseMtp } from "../src/adapters/dotnet.ts";
import { Ambiguous, Unsupported, type Inventory } from "../src/adapters/types.ts";
import { customShell, inventory, normalize } from "../src/discovery.ts";
import { changes, evidence, looksLikeTest } from "../src/git.ts";
import { run, childEnvironment } from "../src/runtime.ts";
import { select } from "../src/action.ts";
import { providerFor } from "../src/providers/index.ts";
import { config, fixture } from "./helpers.ts";

test("provider-specific defaults, bounded timeout, strict adapter options", () => {
  assert.equal(config().provider, "jev");
  assert.equal(providerFor("jev")?.defaultModel, config().model);
  assert.equal(config({ "discovery-timeout": "150" }).timeoutMs, 150000);
  for (const values of [
    { provider: "other" },
    { model: "arbitrary" },
    { "discovery-timeout": "0" },
    { "discovery-timeout": "30s" },
    { "discovery-timeout": "601" },
    { framework: "rust", scheme: "Test" },
    { framework: "jest", "list-command": "bad" },
    { "dotnet-assembly": "../Test.dll" },
    { "dotnet-runner": "legacy" },
    { "dotnet-score-conditional": "true" },
    { framework: "dotnet", "dotnet-runner": "vstest", "dotnet-score-conditional": "yes" },
    {
      framework: "dotnet",
      "dotnet-runner": "vstest",
      "dotnet-score-conditional": "true",
      "tests-file": "list",
    },
    { framework: "pytest", "dotnet-assembly": "Test.dll" },
  ])
    assert.throws(() => config(values));
});

test("detection is scoped, metadata-only and fails closed on mixed workspaces", async (t) => {
  const { write, root, temp } = fixture(t);
  for (const [name, file] of Object.entries({
    go: "go.mod",
    junit: "pom.xml",
    dotnet: "Probe.Tests.csproj",
    rust: "Cargo.toml",
    xcode: "Probe.xcodeproj/file",
    pytest: "pytest.ini",
    e2e: "e2e.config.ts",
    vitest: "vitest.config.mjs",
    playwright: "playwright.config.js",
    jest: "jest.config.cjs",
  })) {
    write(`${name}/${file}`, "");
    assert.equal((await adapterFor(config(), join(root, name))).id, name);
  }
  await assert.rejects(adapterFor(config(), root), Unsupported);
  write("package.json", JSON.stringify({ devDependencies: { jest: "*", vitest: "*" } }));
  await assert.rejects(
    inventory(config(), root, temp, temp, async () => assert.fail()),
    Ambiguous,
  );
  assert.equal((await adapterFor(config({ framework: "jest" }), root)).id, "jest");
  write("ids.json", '["a","b"]');
  const file = await inventory(config({ "tests-file": "ids.json" }), root, temp, temp, async () =>
    assert.fail(),
  );
  assert.equal(file.kind, "custom");
  const command = await inventory(
    config({ "list-command": "trusted", "discovery-timeout": "7" }),
    root,
    temp,
    temp,
    async (_cmd, _args, _cwd, _limit, timeout) => {
      assert.equal(timeout, 7000);
      return '["a"]';
    },
    {},
  );
  assert.equal(command.kind, "custom");
});

test("custom shells and runner-specific variables are allowlisted", () => {
  const vars = {
    NUGET_PACKAGES: "nuget",
    DOTNET_ROOT: "dotnet",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    ProgramData: "C:\\ProgramData",
    VIRTUAL_ENV: "python",
    CARGO_HOME: "cargo",
    GITHUB_TOKEN: "private",
    "INPUT_API-KEY": "private",
    GITHUB_ENV: "private",
    NUGET_AUTH_TOKEN: "private",
    NuGetPackageSourceCredentials_Example: "private",
    NODE_OPTIONS: "private",
  };
  for (const profile of ["dotnet", "rust", "pytest", "e2e", "custom", "xcode", "playwright"]) {
    const env = childEnvironment(vars, { profile });
    assert.ok(!JSON.stringify(env).includes("private"));
    for (const key of ["ProgramFiles", "ProgramFiles(x86)", "ProgramData"] as const)
      assert.equal(env[key], profile === "dotnet" || profile === "custom" ? vars[key] : undefined);
    if (profile === "dotnet") assert.equal(env.NUGET_PACKAGES, "nuget");
    if (profile === "e2e") assert.equal(env.E2E_TELEMETRY_DISABLED, "1");
    if (profile === "pytest") assert.equal(env.VIRTUAL_ENV, "python");
    if (profile === "rust") assert.equal(env.CARGO_HOME, "cargo");
  }
  assert.equal(customShell("test", "win32")[0], "pwsh");
  assert.ok(customShell("test", "win32")[1].includes("-NonInteractive"));
  assert.equal(customShell("test", "linux")[0], "/bin/bash");
});

test("fix filename false positives without exposing tests or generated code", async () => {
  for (const basename of [
    "Latest.swift",
    "Contest.swift",
    "Manifest.swift",
    "SpecialOffer.swift",
    "Specification.swift",
    "Clock.swift",
    "Block.swift",
    "Lock.swift",
    "Settings.swift",
    "Settings.razor",
    "Style.css",
  ]) {
    const path = `src/${basename}`;
    const changed = await changes(
      async () => `:100644 100644 a b M\0${path}\0`,
      ".",
      { base: "a", head: "b" },
      config(),
    );
    assert.deepEqual(evidence(changed, []).production, [path]);
  }
  for (const path of [
    "SessionTests.swift",
    "Tests/Unit.swift",
    "Shop.Tests/Unit.cs",
    "CartTestCase.cs",
    "test_links.py",
    "src/a.test.tsx",
    "src/cart.e2e.ts",
    "src/cart.spec.mts",
    "src/__tests__/name.js",
    "foo_test.rs",
    "TestCache.java",
  ])
    assert.ok(looksLikeTest(path), path);
});

test("Rust custom harness rejected before compiling or launching it", async (t) => {
  const { root, temp, write } = fixture(t);
  write("Cargo.toml", "[[test]]\nharness = false");
  let calls = 0;
  await assert.rejects(
    inventory(
      config(),
      root,
      temp,
      temp,
      async (command, args) => {
        calls++;
        assert.equal(command, "cargo");
        assert.equal(args[0], "metadata");
        return JSON.stringify({ packages: [{ manifest_path: join(root, "Cargo.toml") }] });
      },
      {},
    ),
    Unsupported,
  );
  assert.equal(calls, 1);
});
test("embedded Rust tests are withheld even when the changed hunk has no test marker", async (t) => {
  const { write, commit, env, temp } = fixture(t);
  write("src/lib.rs", "#[cfg(test)]\nmod tests {\n// before\n}");
  const base = commit();
  write("src/lib.rs", "#[cfg(test)]\nmod tests {\n// PRIVATE_BODY\n}");
  commit();
  const file = join(temp, "test-names");
  writeFileSync(file, '["a","b"]');
  let sent = false;
  const { decision } = await select(
    config({ base, "min-tests": "1", "tests-file": file }),
    "synthetic-key",
    {
      env,
      run,
      now: Date.now,
      score: async () => {
        sent = true;
        return new Map();
      },
    },
  );
  assert.equal(sent, false);
  assert.equal(decision.detail, "mixed-source");
});
test("native filters encode literals and reject unsafe selectors", () => {
  const regex = filterArgs("jest", ["a.* ([?])", "b|c"], "")[0]?.split("=")[1];
  assert.ok(regex);
  const pattern = new RegExp(regex);
  assert.ok(pattern.test("a.* ([?])") && pattern.test("b|c"));
  assert.ok(!pattern.test("b") && !pattern.test("aZZ"));
  assert.deepEqual(filterArgs("vstest", ["N.A.Case(1)", "N.A.Next"], ""), [
    "--TestCaseFilter:FullyQualifiedName=N.A.Case\\(1\\)|FullyQualifiedName=N.A.Next",
  ]);
  assert.throws(() => filterArgs("vstest", ['N.A.Test("a")'], ""));
  assert.throws(() => filterArgs("e2e", ["--changed-since"], ""));
  assert.throws(() => filterArgs("rust", ["--ignored"], ""));
  assert.deepEqual(filterArgs("rust", ["a", "b"], ""), ["--", "--exact", "a", "b"]);
  assert.deepEqual(filterArgs("mtp", ["a", "b"], ""), ["--filter-uid", "a", "b"]);
  assert.deepEqual(filterArgs("playwright", ["a"], "/tmp/a b"), ["--test-list", "/tmp/a b"]);
});
test("Microsoft.Testing.Platform rejects unsupported schemas and ambiguous UIDs", () => {
  for (const tests of [
    [{}],
    [{ uid: "--help", displayName: "one" }],
    [
      { uid: "a", displayName: "first" },
      { uid: "a", displayName: "second" },
    ],
  ]) {
    assert.throws(() => parseMtp(JSON.stringify({ schemaVersion: 1, tests }), "."));
  }
  assert.throws(() => parseMtp('{"schemaVersion":2,"tests":[]}', "."));
});
test("discovery settings cannot forward arbitrary environment names", () => {
  assert.throws(() => config({ "discovery-env": "CI\nGITHUB_TOKEN" }));
  assert.throws(() => config({ "discovery-env": "INPUT_API-KEY" }));
  const extra = config({ "discovery-env": "CI\nTZ" }).extraEnv;
  const env = childEnvironment(
    { CI: "true", TZ: "UTC", GITHUB_TOKEN: "private", NODE_ENV: "test" },
    { profile: "jest", extra },
  );
  assert.equal(env.CI, "true");
  assert.equal(env.TZ, "UTC");
  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.GITHUB_TOKEN, undefined);
});
test("discovery preserves runtime environments, including empty settings, and isolates Git", () => {
  const vars = {
    NODE_ENV: "staging",
    TZ: "UTC",
    ASPNETCORE_ENVIRONMENT: "Preview",
    DOTNET_ENVIRONMENT: "",
  };
  for (const profile of ["custom", "pytest", "vitest", "jest", "playwright", "dotnet"]) {
    const child = childEnvironment(vars, { profile });
    for (const [name, value] of Object.entries(vars)) assert.equal(child[name], value);
  }
  for (const name of Object.keys(vars))
    assert.equal(childEnvironment(vars, { gitRoot: "/repo" })[name], undefined);
});
test("Go groups names across packages and rejects partial listing or runner output", async (t) => {
  const listing = (pkg: string) =>
    ["start", "output", "pass"]
      .map((Action) =>
        JSON.stringify({
          Package: pkg,
          Action,
          Output: Action === "output" ? "TestAdd\n" : undefined,
        }),
      )
      .join("\n");
  const output = `${listing("b")}\n${listing("a")}`;
  const baseline = output.replaceAll("TestAdd", "initializing storage");
  const parse = (raw: string) => goInventory(raw, baseline);
  await t.test(
    "a passing package with no listed tests is different from a package with no test files",
    () => {
      for (const action of ["pass", "skip"]) {
        const empty = listing("zero").replace("TestAdd", "initializing").replace("pass", action);
        const read = () => goInventory(`${output}\n${empty}`, `${baseline}\n${empty}`);
        if (action === "pass") assert.throws(read);
        else assert.equal(read().length, 1);
      }
    },
  );
  assert.equal(parse(output)[0]?.name, "a, b › TestAdd");
  const info = (Output: string) =>
    output.replace(/\n/, `\n${JSON.stringify({ Action: "output", Package: "b", Output })}\n`);
  assert.deepEqual(parse(info("initializing storage\n")), parse(output));
  assert.deepEqual(parse(info("Testing\n")), parse(output));
  assert.throws(() => parse(info("partial")));
  assert.throws(() => parse(info("init\nTestHidden\n")));
  assert.throws(() => parse(output.slice(0, output.lastIndexOf("\n"))));
  assert.throws(() => parse(output.replace("TestAdd", "RUN TestAdd")));
  await t.test("startup output cannot supply a runnable Go test", () => {
    assert.throws(() => parse(info("TestAdd\n")));
    assert.throws(() => goInventory(output, baseline.replaceAll('"b"', '"c"')));
    for (const log of ["TestEnvironment", "FuzzConfig", "ExampleInit"]) {
      assert.throws(() =>
        goInventory(info(`${log}\n`), baseline.replace("initializing storage", log)),
      );
    }
  });
  assert.throws(() => filterArgs("go", ["TestAdd|.*"], ""));
  assert.throws(() => filterArgs("junit", ["--scan-classpath"], ""));
  assert.deepEqual(filterArgs("go", ["TestABC", "TestA"], ""), ["-run", "^(TestABC|TestA)$"]);
});
test("Jest without assertion collection cannot select a skipped-only file", async (t) => {
  const { write, commit, env } = fixture(t);
  write("package.json", '{"jest":{}}');
  write("node_modules/jest/package.json", '{"name":"jest"}');
  write("skipped.test.js", "test.todo('later');");
  write("active.test.js", "test('works', () => {});");
  const base = commit();
  write("lib.js", "export const total = 2;");
  commit();
  const commands: string[][] = [];
  let scored = false;
  const { decision } = await select(
    config({ base, mode: "select", "min-tests": "1" }),
    "offline-key",
    {
      env,
      now: Date.now,
      run: async (cmd, args, ...rest) => {
        if (cmd === "git") return run(cmd, args, ...rest);
        commands.push(args.slice(1));
        return args.includes("--help")
          ? "--listTests --runTestsByPath"
          : JSON.stringify(["skipped.test.js", "active.test.js"]);
      },
      score: async () => {
        scored = true;
        return new Map([
          ["skipped.test.js", 0.9],
          ["active.test.js", 0.1],
        ]);
      },
    },
  );
  assert.equal(decision.reason, "unsupported-framework");
  assert.equal(decision.args, undefined);
  assert.equal(scored, false);
  assert.deepEqual(commands, [["--help"]]);
});

test("Jest duplicate-name fallback preserves mandatory titles, globs and file rules", async (t) => {
  const { write, commit, env } = fixture(t);
  write("app/package.json", '{"jest":{}}');
  write("app/node_modules/jest/package.json", '{"name":"jest"}');
  const base = commit();
  write("lib.js", "export const total = 2;");
  commit();
  const cases = [
    ["cart.test.js", "repeated"],
    ["other.test.js", "repeated"],
    ["auth.test.js", "sign in [smoke]"],
    ["api.test.js", "fetch /users/me"],
    ["file.test.js", "by path"],
    ["extra.test.js", "unrelated"],
  ] as const;
  const check = async (always: string) => {
    const { decision } = await select(
      config({
        base,
        mode: "select",
        "share-code-paths": ".",
        "allow-experimental": "true",
        "working-directory": "app",
        "min-tests": "1",
        "always-include": always,
      }),
      "offline-key",
      {
        env,
        now: Date.now,
        run: async (cmd, args, ...rest) => {
          if (cmd === "git") return run(cmd, args, ...rest);
          if (args.includes("--help")) return "--collectTests --runTestsByPath";
          const output = args
            .find((arg) => arg.startsWith("--outputFile="))
            ?.slice("--outputFile=".length);
          assert.ok(output);
          writeFileSync(
            output,
            JSON.stringify({
              success: true,
              wasInterrupted: false,
              numFailedTestSuites: 0,
              numTotalTests: cases.length,
              testResults: cases.map(([name, fullName]) => ({
                name,
                assertionResults: [{ status: "passed", wouldRun: true, fullName }],
              })),
            }),
          );
          return "";
        },
        score: async ({ tests }) =>
          new Map(tests.map(({ id }) => [id, id === "cart.test.js" ? 0.9 : 0.1])),
      },
    );
    assert.equal(decision.reason, "subset");
    assert.equal(decision.runner, "jest-files");
    return decision;
  };
  const result = await check("sign in [smoke]\nfetch *\nfile.test.js\nmissing");
  assert.deepEqual(result.unmatchedAlways, [4]);
  assert.deepEqual(result.args, [
    "--runTestsByPath",
    "cart.test.js",
    "api.test.js",
    "auth.test.js",
    "file.test.js",
  ]);
  assert.deepEqual(result.proposal?.reasons["auth.test.js"], ["mandatory"]);
  const duplicate = await check("repeated");
  assert.deepEqual(duplicate.args, ["--runTestsByPath", "cart.test.js", "other.test.js"]);
  assert.deepEqual(duplicate.unmatchedAlways, []);
});
test("e2e excludes setup, preserves serial groups and rejects ambiguous rows", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"devDependencies":{"e2e":"*"}}');
  write("node_modules/e2e/package.json", '{"name":"e2e","main":"index.js"}');
  write("node_modules/e2e/index.js", "");
  const row = {
    kind: "test",
    file: "tests/a.ts",
    source: { file: "tests/a.ts", line: 4 },
    titlePath: ["checkout"],
    target: "mobile",
    disposition: "run",
  };
  const listed = (entries: unknown[]) =>
    inventory(config(), root, temp, temp, async (_node, args) => {
      assert.deepEqual(args.slice(1), ["list", "--reporter", "json"]);
      return JSON.stringify({ pairs: entries });
    });
  await t.test("session setup cannot satisfy the selection floor", async () => {
    const setup = {
      ...row,
      kind: "setup",
      titlePath: ["login"],
      source: { ...row.source, line: 2 },
    };
    await assert.rejects(listed([setup]));
    const inv = await listed([setup, row, { ...row, target: "desktop" }]);
    assert.equal(inv.tests.length, 1);
    assert.equal(inv.tests[0]?.id, "tests/a.ts:4");
    assert.ok(inv.sharedSources?.has("tests/a.ts"));
  });
  await t.test(
    "imported setup protects both the spec and the source of the declaration",
    async () => {
      const setup = { ...row, kind: "setup", source: { file: "sessions.ts", line: 2 } };
      const inv = await listed([setup, row]);
      assert.deepEqual(inv.sharedSources, new Set(["tests/a.ts", "sessions.ts"]));
      for (const source of [null, { line: 2 }, { file: "../outside.ts", line: 2 }])
        await assert.rejects(listed([{ ...setup, source }, row]));
    },
  );
  await t.test("serial groups span lines and reject conflicting membership", async () => {
    const step = { ...row, serialId: "serial::tests/a.ts::sequence" };
    const serial = await listed([step, { ...step, source: { ...row.source, line: 5 } }]);
    assert.deepEqual(
      serial.tests.map((test) => test.group),
      [step.serialId, step.serialId],
    );
    await assert.rejects(listed([step, { ...step, serialId: "other" }]));
  });
  await t.test(
    "a nested e2e invocation resolves setup and tests from the nearest config",
    async () => {
      write("e2e.config.ts", "");
      write("web/e2e.config.mjs", "");
      write("web/tests/a.ts", "");
      const inv = await inventory(
        config({ framework: "e2e", "working-directory": "web/tests" }),
        root,
        temp,
        temp,
        async (_node, _args, cwd) => {
          assert.equal(cwd, join(root, "web/tests"));
          return JSON.stringify({
            pairs: [{ ...row, kind: "setup", source: { file: "sessions.ts", line: 2 } }, row],
          });
        },
      );
      assert.equal(inv.tests[0]?.id, "tests/a.ts:4");
      assert.equal(inv.tests[0]?.sourcePath, "web/tests/a.ts");
      assert.deepEqual(inv.sharedSources, new Set(["web/tests/a.ts", "web/sessions.ts"]));
    },
  );
  for (const bad of [
    { kind: "unknown" },
    { serialId: "" },
    { serialId: "sequence" },
    { source: null },
    { file: "../outside.ts" },
    { disposition: "unknown" },
    { filter: "changed" },
  ]) {
    await assert.rejects(listed([row, { ...row, ...bad }]));
  }
});
test("configured test paths stay local and scoring only sees neutral metadata", async (t) => {
  const { write, commit, temp, env } = fixture(t);
  write("src/Session.swift", "let ttl=0\n");
  const base = commit();
  write("src/Session.swift", "let ttl=1\n");
  write("probes/Cart.py", "PRIVATE_BODY");
  commit();
  const file = join(temp, "inventory.json");
  const options = {
    base,
    "min-tests": "1",
    "test-paths": "probes/**",
    "share-code-paths": "./src/\nprobes",
    "allow-experimental": "true",
    "tests-file": file,
    mode: "select",
  };
  writeFileSync(file, '["a","b","c"]');
  let calls = 0;
  const exercise = () =>
    select(config(options), "offline-key", {
      run,
      env,
      now: Date.now,
      score: async ({ change, tests }) => {
        calls++;
        assert.deepEqual(Object.keys(change).sort(), ["code", "patch", "paths"]);
        assert.equal(change.code, "production-diff");
        assert.ok(change.patch.includes("ttl=1"));
        assert.ok(!change.patch.includes("PRIVATE_BODY"));
        assert.deepEqual(
          tests.map((t) => Object.keys(t).sort()),
          tests.map(() => ["id", "name"]),
        );
        return new Map([
          ["a", 0.9],
          ["b", 0.1],
          ["c", 0.1],
        ]);
      },
    });
  assert.equal((await exercise()).decision.detail, "unmapped-test");
  assert.equal(calls, 0);
  writeFileSync(file, '["a","b",{"id":"c","sourcePath":"probes/Cart.py"}]');
  const { decision } = await exercise();
  assert.equal(decision.reason, "subset");
  assert.deepEqual(decision.proposal?.ids, ["a", "c"]);
  assert.equal(calls, 1);
});
test("Xcode rejects slashes inside raw names without rejecting multiple quoted components", () => {
  for (const id of [
    "AppTests/Cart/`loads /items`()",
    "AppTests/`loads /root`()",
    "AppTests/`a/b`/check()",
  ])
    assert.throws(() => filterArgs("xcode", ["AppTests/Cart/open()", id], ""), /Ambiguous Xcode/);
  const safe = "AppTests/`Cart tests`/`loads items`()";
  assert.deepEqual(filterArgs("xcode", [safe], ""), [`-only-testing:${safe}`]);
});
test("Xcode refuses disabled or conditional traits in unchanged Swift test sources", async (t) => {
  const { write, commit, env, temp } = fixture(t);
  const file = join(temp, "flat.json");
  const ids = ["ProbeTests/Guarded/gated()", "ProbeTests/Modern/answer()"];
  writeFileSync(
    file,
    JSON.stringify({ values: [{ enabledTests: ids.map((identifier) => ({ identifier })) }] }),
  );
  write("Sources/View.swift", "let button = Button().disabled(true)");
  for (const testSource of [
    '@Test(.disabled("fixture")) func gated() {}',
    "@Suite(\n  .disabled(if: true)\n) struct Guarded {}",
    "@Testing.Test(.enabled(if: false)) func gated() {}",
  ]) {
    write("Tests/ProbeTests/Guarded.swift", testSource);
    write("Sources/Cart.swift", "let total = 1");
    const base = commit();
    write("Sources/Cart.swift", "let total = 2");
    commit();
    const { decision } = await select(
      config({ base, framework: "xcode", "tests-file": file, "min-tests": "1", mode: "select" }),
      "offline-key",
      {
        env,
        run,
        now: Date.now,
        score: async () => assert.fail("Conditional tests reached scoring"),
      },
    );
    assert.equal(decision.reason, "unsafe-change");
    assert.equal(decision.detail, "conditional-tests");
    assert.equal(decision.args, undefined);
  }
});
test("a top-level Swift test alongside a suite prevents partial mapping and scoring", async (t) => {
  const { write, commit, env } = fixture(t);
  const path = "Tests/CartTests.swift";
  const suite = "@Suite struct CartTests { @Test func opens() {} }\n";
  write(path, suite);
  const base = commit();
  write(path, `${suite}@Test func newRegression() {}\n`);
  commit();
  const ids = ["AppTests/CartTests/opens()", "AppTests/newRegression()", "AppTests/Other/check()"];
  const { decision } = await select(
    config({
      base,
      project: "App.xcodeproj",
      scheme: "App",
      destination: "platform=macOS",
      "min-tests": "1",
      mode: "select",
    }),
    "test-credential",
    {
      env,
      now: Date.now,
      run: async (cmd, args, ...rest) => {
        if (cmd !== "xcodebuild") return run(cmd, args, ...rest);
        const output = args[args.indexOf("-test-enumeration-output-path") + 1];
        assert.ok(output);
        writeFileSync(
          output,
          JSON.stringify({ values: [{ enabledTests: ids.map((identifier) => ({ identifier })) }] }),
        );
        return "";
      },
      score: async () => assert.fail("Ambiguous mappings must bypass scoring"),
    },
  );
  assert.equal(decision.reason, "unsafe-change");
  assert.equal(decision.detail, "shared-test-source");
  assert.equal(decision.proposal, undefined);
  assert.equal(decision.args, undefined);
});

test("Rust subtracts ignored tests per harness and rejects inconsistent or empty inventories", async (t) => {
  const { root, write, temp } = fixture(t);
  write("Cargo.toml", "[package]\nname = 'cart'\n");
  const manifest_path = join(root, "Cargo.toml");
  const messages = [
    {
      reason: "compiler-artifact",
      profile: { test: true },
      executable: "probe",
      target: { name: "cart", kind: ["test"], src_path: join(root, "tests/cart.rs") },
      manifest_path,
    },
    { reason: "build-finished", success: true },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  const collect = (ignored: string) =>
    inventory(
      config(),
      root,
      temp,
      temp,
      async (cmd, args) => {
        if (cmd === "cargo")
          return args[0] === "metadata"
            ? JSON.stringify({ packages: [{ manifest_path }] })
            : messages;
        assert.equal(cmd, "probe");
        assert.ok(args.includes("--list"));
        return args.includes("--ignored") ? ignored : "active: test\r\nunavailable: test\r\n";
      },
      {},
    );
  assert.deepEqual(
    (await collect("unavailable: test\r\n")).tests.map((t) => t.id),
    ["active"],
  );
  assert.equal((await collect("")).tests.length, 2);
  for (const ignored of [
    "active: test\nunavailable: test\n",
    "missing: test\n",
    "unavailable: benchmark\n",
    "invalid output\n",
  ])
    await assert.rejects(collect(ignored));
});

test("Jest accepts omitted wouldRun only for pending and todo assertions", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"jest":{}}');
  write("node_modules/jest/package.json", '{"name":"jest"}');
  const collect = (row: unknown) =>
    inventory(config(), root, temp, temp, async (_cmd, args) => {
      if (args.includes("--help")) return "--collectTests";
      const results = [{ status: "passed", wouldRun: true, fullName: "active" }, row];
      writeFileSync(
        join(temp, "jest.json"),
        JSON.stringify({
          success: true,
          wasInterrupted: false,
          numFailedTestSuites: 0,
          numTotalTests: results.length,
          testResults: [{ name: "cart.test.js", assertionResults: results }],
        }),
      );
      return "";
    });
  for (const status of ["pending", "todo"]) {
    assert.deepEqual(
      (await collect({ status, fullName: "unavailable" })).tests.map((t) => t.id),
      ["active"],
    );
  }
  await assert.rejects(collect({ status: "passed", fullName: "unknown" }));
  await assert.rejects(collect({ status: "pending", wouldRun: true, fullName: "contradiction" }));
});
test("Jest file exports use exact paths and refuse mixed formats or outside files", async (t) => {
  const { write, root, temp } = fixture(t);
  const load = (ids: string[]) => {
    write("ids.json", JSON.stringify(ids));
    return inventory(
      config({ framework: "jest", "tests-file": "ids.json", "jest-inventory": "files" }),
      root,
      temp,
      temp,
      async () => assert.fail(),
    );
  };
  write("tests/a.test.ts", "");
  write("tests/b.test.cjs", "");
  const ids = [join(root, "tests/a.test.ts"), "tests/b.test.cjs"];
  const inv = await load(ids);
  assert.equal(inv.kind, "jest-files");
  assert.deepEqual(
    inv.tests.map((test) => test.sourcePath),
    ["tests/a.test.ts", "tests/b.test.cjs"],
  );
  assert.deepEqual(filterArgs(inv.kind, ids, ""), ["--runTestsByPath", ...ids]);
  await assert.rejects(load(["checkout adds", "checkout removes"]));
  await assert.rejects(load(["missing.test.ts"]));
  await assert.rejects(load(["../other.test.js"]));
  await assert.rejects(load([...ids, "checkout adds"]));
});

test("unsafe runner overrides force fallback before discovery", async (t) => {
  const { root, temp } = fixture(t);
  for (const [framework, key] of [
    ["go", "GOFLAGS"],
    ["rust", "RUSTFLAGS"],
    ["pytest", "PYTEST_ADDOPTS"],
    ["rust", "CARGO_ENCODED_RUSTFLAGS"],
    ["rust", "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS"],
    ["rust", "CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS"],
    ["pytest", "PYTHONPATH"],
  ] as const) {
    let calls = 0;
    await assert.rejects(
      inventory(
        config({ framework }),
        root,
        temp,
        temp,
        async () => {
          calls++;
          return "";
        },
        { [key]: "flags" },
      ),
      Unsupported,
    );
    assert.equal(calls, 0);
  }
});
test("discovery preserves CI even when explicitly false or empty without exposing other variables", () => {
  for (const CI of ["true", "false", "", undefined]) {
    const env = {
      CI,
      CI_TOKEN: "private",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: "private",
      GITHUB_TOKEN: "private",
    };
    const child = childEnvironment(env, { profile: "vitest" });
    assert.equal(child.CI, CI);
    assert.equal(child.GITHUB_ACTIONS, "true");
    assert.equal(child.GITHUB_EVENT_NAME, "push");
    assert.ok(!JSON.stringify(child).includes("private"));
    assert.equal(childEnvironment(env, { gitRoot: "/checkout" }).CI, undefined);
  }
});

test("Jest full names that are also existing filenames require a declared inventory format", async (t) => {
  const { root, temp, write } = fixture(t);
  const ids = ["a.test.js", "b.test.js"];
  write("a.test.js", "test('b.test.js', () => {})");
  write("b.test.js", "test('a.test.js', () => {})");
  write("names.json", JSON.stringify(ids));
  const load = (mode: string) =>
    inventory(
      config({ framework: "jest", "tests-file": "names.json", "jest-inventory": mode }),
      root,
      temp,
      temp,
      async () => assert.fail(),
    );
  await assert.rejects(load(""));
  const names = await load("names");
  assert.equal(names.kind, "jest");
  assert.equal(names.tests[0]?.sourcePath, undefined);
  assert.deepEqual(filterArgs(names.kind, ["a.test.js"], ""), [
    "--testNamePattern=^(?:a\\.test\\.js)$",
  ]);
  assert.equal((await load("files")).kind, "jest-files");
  write("names.json", JSON.stringify(["Checkout", "checkout"]));
  await assert.rejects(load("names"));
});

test("custom discovery refuses target flags and only forwards PYTHONPATH by explicit opt-in", async (t) => {
  const { root, temp } = fixture(t);
  const vars = { PYTHONPATH: "optional-modules" };
  const load = (env: NodeJS.ProcessEnv, extra = "") =>
    inventory(
      config({ "list-command": "list", "discovery-env": extra }),
      root,
      temp,
      temp,
      async (_program, _args, _cwd, _limit, _timeout, options) => {
        assert.equal(childEnvironment(env, options).PYTHONPATH, "optional-modules");
        return '["test"]';
      },
      env,
    );
  await assert.rejects(load(vars), Unsupported);
  await assert.rejects(
    load({ ...vars, CARGO_TARGET_MY_CUSTOM_TARGET_RUSTFLAGS: "--cfg x" }, "PYTHONPATH"),
    Unsupported,
  );
  assert.equal((await load(vars, "PYTHONPATH")).kind, "custom");
});
test("empty Rust flags still override Cargo configuration for native and custom discovery", async (t) => {
  const { root, temp } = fixture(t);
  for (const options of [{ framework: "rust" }, { "list-command": "list" }]) {
    for (const key of [
      "RUSTFLAGS",
      "CARGO_ENCODED_RUSTFLAGS",
      "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS",
    ]) {
      await assert.rejects(
        inventory(
          config(options),
          root,
          temp,
          temp,
          async () => assert.fail("Discovery must not run"),
          { [key]: "" },
        ),
        Unsupported,
      );
    }
  }
});
test("Vitest enables dynamic parsing only when advertised and normalizes display titles", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"devDependencies":{"vitest":"*"}}');
  write("node_modules/vitest/package.json", '{"name":"vitest"}');
  for (const flags of ["", "--staticParse", "--static-parse"]) {
    const inv = await inventory(config(), root, temp, temp, async (_node, args) => {
      if (args.includes("--help"))
        return args.includes("list") ? `--includeTaskLocation ${flags}` : "  list [filters]";
      assert.equal(args.includes("--no-static-parse"), Boolean(flags));
      assert.ok(args.includes("--includeTaskLocation"));
      writeFileSync(
        join(temp, "vitest.json"),
        JSON.stringify([
          { file: "cart.test.ts", location: { line: 4 }, name: "checkout\nline\titem" },
        ]),
      );
      return "";
    });
    assert.equal(inv.tests[0]?.id, "cart.test.ts:4");
    assert.equal(inv.tests[0]?.name, "cart.test.ts › checkout line item");
  }
});

test("MTP removes known skipped methods and classes, and refuses an ambiguous skip mapping", () => {
  const tests = ["Checked", "Omitted"].map((methodName) => ({
    type: { namespace: "Probe", typeName: "Cart", methodName },
    uid: methodName,
    displayName: methodName,
  }));
  const payload = JSON.stringify({ schemaVersion: 1, tests });
  assert.deepEqual(
    parseMtp(payload, ".", new Set(["Probe.Cart.Omitted"])).map((t) => t.id),
    ["Checked"],
  );
  assert.throws(() => parseMtp(payload, ".", new Set(["Probe.Cart."])));
  assert.throws(() => parseMtp(payload, ".", new Set(["Probe.Cart.Missing"])));
});

test("Vitest verifies file filters in the checkout and under custom test directories", async (t) => {
  const check = (
    selected: string[],
    rest: string[],
    listVitestLocations?: Inventory["listVitestLocations"],
  ) =>
    checkVitestFiles(selected, {
      kind: "vitest",
      tests: normalize(JSON.stringify([...selected, ...rest])),
      listVitestLocations,
    });
  for (const [file, collision] of [
    ["cart.test.ts:4", "legacy/cart.test.ts:2"],
    ["cart.test.ts:4", "MyCart.test.ts:1"],
    ["cart.test.ts:4", "cart.test.tsx:2"],
    ["packages/ui/cart.test.ts:4", "packages/ui/legacy/cart.test.ts:1"],
    ["ui/cart.test.ts:4", "ui/archive/CART.test.ts:1"],
    ["pkg/cart.test.ts:4", "legacy/cart.test.ts:2"],
  ] as const) {
    await assert.rejects(check([file], [collision]), /Ambiguous Vitest/);
    await assert.rejects(
      check([file], [collision], async () => [file, collision]),
      /Ambiguous Vitest/,
    );
    await check([collision], [file], async () => [collision]);
  }
  await check(["cart.test.ts:4"], ["cart.test.ts:8", "product.test.ts:1"]);
  await t.test("sharding must preserve every selected file even with distinct names", async () => {
    const distinct = ["cart.test.ts:4", "product.test.ts:1"];
    await assert.rejects(
      check(distinct, ["user.test.ts:2"], async () => ["cart.test.ts:4"]),
      /Ambiguous Vitest/,
    );
    await check(distinct, ["user.test.ts:2"], async (args) => {
      assert.deepEqual(args, distinct);
      return ["product.test.ts:1", "cart.test.ts:4"];
    });
  });
  await check(["[slug]/cart.test.ts:4"], ["admin/cart.test.ts:1"], async (args) => {
    assert.deepEqual(args, ["[slug]/cart.test.ts:4"]);
    return ["[slug]/cart.test.ts:4"];
  });
  for (const mismatch of [[], ["wrong.test.ts:4"], ["pkg/cart.test.ts:5"]]) {
    await assert.rejects(
      check(["pkg/cart.test.ts:4"], ["legacy/cart.test.ts:2"], async () => mismatch),
      /Ambiguous Vitest/,
    );
  }
  await assert.rejects(check(["cart.test.ts:4"], ["../other.test.ts:1"]));
});
test("Vitest verifies every unlocated helper test before allowing a whole-file filter", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"devDependencies":{"vitest":"*"}}');
  write("node_modules/vitest/package.json", '{"name":"vitest"}');
  const file = "shared.test.js";
  const rows = [
    { file, name: "local", location: { line: 2 } },
    { file, name: "helper > registered" },
  ];
  let filtered = rows;
  const inv = await inventory(config(), root, temp, temp, async (_node, args) => {
    if (args.includes("--help"))
      return args.includes("list") ? "--includeTaskLocation" : "  list [filters]";
    const output = args.find((arg) => arg.startsWith("--json="))?.slice(7);
    assert.ok(output);
    writeFileSync(output, JSON.stringify(args.includes(file) ? filtered : rows));
    return "";
  });
  assert.deepEqual(
    inv.tests.map((test) => test.id),
    [file],
  );
  assert.deepEqual(filterArgs("vitest", [file], "", inv.vitestWholeFiles), [file]);
  assert.throws(() => filterArgs("vitest", [file], ""));
  assert.throws(() => filterArgs("e2e", [file], "", inv.vitestWholeFiles));
  await checkVitestFiles([file], inv);
  filtered = rows.slice(1);
  await assert.rejects(checkVitestFiles([file], inv));
  filtered = [...rows, { file: "legacy/shared.test.js", name: "collision" }];
  await assert.rejects(checkVitestFiles([file], inv));
});
test("Vitest refuses extra tasks and project-specific lines in a shared file", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"devDependencies":{"vitest":"*"}}');
  write("node_modules/vitest/package.json", '{"name":"vitest"}');
  const file = "shared.test.ts";
  const task = (projectName: string, line: number, name: string) => ({
    file,
    projectName,
    location: { line },
    name,
  });
  const common = [task("foo", 2, "common"), task("bar", 2, "common")];
  const onlyFoo = task("foo", 3, "foo only");
  let filtered = common;
  const inv = await inventory(config(), root, temp, temp, async (_node, args) => {
    if (args.includes("--help"))
      return args.includes("list") ? "--includeTaskLocation --staticParse" : "  list [filters]";
    const output = args.find((arg) => arg.startsWith("--json="))?.slice(7);
    assert.ok(output);
    assert.ok(args.includes("--includeTaskLocation") && args.includes("--no-static-parse"));
    const rows = args.some((arg) => arg.startsWith(`${file}:`)) ? filtered : [...common, onlyFoo];
    writeFileSync(output, JSON.stringify(rows));
    return "";
  });
  const check = (line: number) => checkVitestFiles([`${file}:${line}`], inv);
  await check(2);
  filtered = [onlyFoo];
  await assert.rejects(check(3));
  filtered = [...common, onlyFoo];
  await assert.rejects(check(2));
  filtered = [task("foo", 2, "common"), task("foo", 2, "common")];
  await assert.rejects(check(2));
  filtered = [task("foo", 2, "different"), task("bar", 2, "common")];
  await assert.rejects(check(2));
});
test("Vitest file verification shares the command budget without charging provider latency", async (t) => {
  const { write, commit, env, git } = fixture(t);
  write("package.json", '{"devDependencies":{"vitest":"*"}}');
  write("node_modules/vitest/package.json", '{"name":"vitest"}');
  write("src/cart.ts", "export const total = 1;\n");
  const base = commit();
  write("src/cart.ts", "export const total = 2;\n");
  const head = commit();
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const budgets: (number | undefined)[] = [];
  const selected = "pkg/cart.test.js";
  const verify = (switchHead: boolean) =>
    select(
      config({
        base,
        head,
        mode: "select",
        "share-code-paths": "src",
        "allow-experimental": "true",
        "min-tests": "1",
        "discovery-timeout": "2",
      }),
      "offline-key",
      {
        env,
        now: Date.now,
        run: async (cmd, args, cwd, limit, timeout, options) => {
          if (cmd === "git") return run(cmd, args, cwd, limit, timeout, options);
          budgets.push(timeout);
          time += 100;
          if (args.includes("--help"))
            return args.includes("list") ? "--includeTaskLocation" : "  list [filters]";
          const output = args.find((arg) => arg.startsWith("--json="))?.slice(7);
          assert.ok(output);
          const filtered = args.includes(`${selected}:3`);
          if (switchHead && filtered) git("switch", "--quiet", "--detach", base);
          const files = filtered ? [selected] : [selected, "legacy/cart.test.js"];
          const rows = files.map((file) => ({
            file,
            name: "cart",
            location: { line: 3 },
          }));
          writeFileSync(output, JSON.stringify(rows));
          return "";
        },
        score: async ({ tests }) => {
          time += 2200;
          return new Map(tests.map(({ id }) => [id, id === selected + ":3" ? 0.9 : 0.1]));
        },
      },
    );
  const { decision } = await verify(false);
  assert.equal(decision.reason, "subset");
  assert.deepEqual(decision.args, ["pkg/cart.test.js:3"]);
  assert.deepEqual(budgets, [2000, 1900, 1800, 1700]);
  await t.test(
    "a clean HEAD switch during filtered collection invalidates the subset",
    async () => {
      const changed = (await verify(true)).decision;
      assert.equal(git("rev-parse", "HEAD"), base);
      assert.equal(changed.reason, "unsafe-change");
      assert.equal(changed.detail, "checkout-changed");
      assert.equal(changed.proposal, undefined);
      assert.equal(changed.args, undefined);
    },
  );
});
test("Swift and C# test edits default to a full run, including mapped MTP and NUnit IDs", () => {
  for (const [path, id] of [
    ["Tests/CartTests.swift", "CartTests/CartTests/testOpens()"],
    ["Tests/Helpers.SWIFT", "CartTests/OtherTests/testHelper()"],
    ["App.IntegrationTests/Base.cs", "opaque-mtp-uid"],
    ["tests/AssemblySetup.cs", "Probe.ClassSetup.Load"],
    ["CartTests.cs", "Probe.CartTests.Custom.Name"],
    ["checks/Wallet.CS", "Probe.ÉpargneTests.New"],
  ] as const) {
    for (const tests of [[], [{ id, name: "test", sourcePath: path }]]) {
      for (const status of ["A", "M", "D", "R"]) {
        const paths = status === "R" ? [path, "src/other.ts"] : [path];
        assert.throws(
          () => evidence([{ paths, status }], tests, ["checks/**"]),
          /shared-test-source/,
        );
      }
    }
  }
});
test("VSTest rejects ambiguous NUnit custom names before execution", () => {
  for (const id of [
    "Probe.Cart.A&B",
    "Probe.Cart.A|B",
    "Probe.Cart.A=B",
    "Probe.Cart.A!B",
    "Probe.Cart.A~B",
    "Probe.Cart.A B",
    "Probe.Cart.Test(hello world)",
  ])
    assert.throws(() => filterArgs("vstest", ["Probe.Cart.Safe", id], ""), /Ambiguous/);
  assert.deepEqual(
    filterArgs("vstest", ["Probe.Cart.Name.With.Dots", "Probe.Cart.Test(1,2)"], ""),
    [
      "--TestCaseFilter:FullyQualifiedName=Probe.Cart.Name.With.Dots|FullyQualifiedName=Probe.Cart.Test\\(1,2\\)",
    ],
  );
});
test("persistent Go settings and Cargo profile overrides block native and custom discovery", async (t) => {
  const { root, temp, write } = fixture(t);
  const local =
    process.platform === "darwin"
      ? "Library/Application Support/go/env"
      : process.platform === "win32"
        ? "go/env"
        : ".config/go/env";
  write(local, "GOFLAGS=-tags=integration\n");
  for (const [framework, env] of [
    ["go", { HOME: root, APPDATA: root }],
    ["go", { GOENV: join(root, local) }],
    ["go", { GOEXPERIMENT: "none" }],
    ["go", { GOTOOLCHAIN: "go1.25.0" }],
    ["go", { GOAMD64: "v3" }],
    ["go", { CGO_CFLAGS: "-DTEST" }],
    ["rust", { CARGO_PROFILE_TEST_DEBUG_ASSERTIONS: "false" }],
    ["rust", { CARGO_PROFILE_DEV_DEBUG_ASSERTIONS: "true" }],
    ["rust", { CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_DEBUG_ASSERTIONS: "" }],
  ] as const) {
    for (const options of [{ framework }, { "list-command": "collect" }]) {
      await assert.rejects(
        inventory(config(options), root, temp, temp, async () => assert.fail("ran discovery"), env),
        Unsupported,
      );
    }
  }
});
test("Go toolchain checks respect workspace precedence and compare releases numerically", async () => {
  for (const [version, compatible] of [
    [undefined, true],
    ["default", true],
    ["go1.25.10", true],
    ["go1.25.9", true],
    ["go1.25.11", false],
    ["go1.26rc1", false],
  ] as const) {
    for (const workspace of ["", "/work/go.work"]) {
      const result = await compatibleGoToolchain(async (cmd, args) => {
        assert.equal(cmd, "go");
        if (args[0] === "env") return JSON.stringify({ GOVERSION: "go1.25.10", GOWORK: workspace });
        if (args[2] === "-print") return "go 1.22\nuse .\n";
        assert.deepEqual(args, [workspace ? "work" : "mod", "edit", "-json"]);
        return JSON.stringify({ Toolchain: version });
      }, "/work");
      assert.equal(result, compatible, version);
    }
  }
});
test("Go workspaces still check toolchains when older Go omits the JSON field", async () => {
  const compatible = await compatibleGoToolchain(async (_cmd, args) => {
    if (args[0] === "env") return JSON.stringify({ GOVERSION: "go1.24.0", GOWORK: "/go.work" });
    if (args[2] === "-json") return '{"Go":"1.22"}';
    assert.deepEqual(args, ["work", "edit", "-print"]);
    return "go 1.22\n\ntoolchain go1.99.0\n\nuse .\n";
  }, "/work");
  assert.equal(compatible, false);
});
test("multiple Gradle test outputs require a full run before invoking Java", async (t) => {
  const { root, temp, write } = fixture(t);
  write("build.gradle", "");
  write("build/classes/java/test/cart/Test.class", "");
  write("build/classes/groovy/test/cart/Other.class", "");
  await assert.rejects(
    inventory(config(), root, temp, temp, async () => assert.fail("partial scan")),
    Ambiguous,
  );
});
test("pytest file inventories preserve order and decline unverified nested configuration", async (t) => {
  const { root, temp, write, env } = fixture(t);
  const ids = ["sub/test_cart.py::test_z", "sub/test_cart.py::test_a"];
  write("inventory.json", JSON.stringify(ids));
  const read = () =>
    inventory(
      config({ framework: "pytest", "tests-file": "inventory.json" }),
      root,
      temp,
      temp,
      async () => assert.fail("file inventories do not run discovery"),
      env,
    );
  assert.deepEqual(
    (await read()).tests.map((test) => test.id),
    ids,
  );
  write("sub/pytest.ini", "[pytest]\n");
  await assert.rejects(read(), /Invalid or incomplete inventory/);
});
test("nested setup.py cannot silently become the pytest root", async (t) => {
  const { root, temp, write, env } = fixture(t);
  write("sub/setup.py", "");
  write("cases.json", '["sub/test_cart.py::test_order"]');
  await assert.rejects(
    inventory(
      config({ framework: "pytest", "tests-file": "cases.json" }),
      root,
      temp,
      temp,
      async () => assert.fail(),
      env,
    ),
    /Invalid or incomplete inventory/,
  );
});
