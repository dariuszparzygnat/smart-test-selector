import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { adapterFor } from "../src/adapters/index.ts";
import { checkVitestFiles, filterArgs } from "../src/adapters/filters.ts";
import { goInventory } from "../src/adapters/go.ts";
import { parseMtp } from "../src/adapters/dotnet.ts";
import { Ambiguous, Unsupported, type Inventory } from "../src/adapters/types.ts";
import { customShell, inventory, normalize } from "../src/discovery.ts";
import { changes, evidence, looksLikeTest } from "../src/git.ts";
import { mapSources } from "../src/mapping.ts";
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
    VIRTUAL_ENV: "python",
    CARGO_HOME: "cargo",
    GITHUB_TOKEN: "private",
    "INPUT_API-KEY": "private",
    GITHUB_ENV: "private",
    NUGET_AUTH_TOKEN: "private",
    NODE_OPTIONS: "private",
  };
  for (const profile of ["dotnet", "rust", "pytest", "e2e", "custom", "xcode", "playwright"]) {
    const env = childEnvironment(vars, { profile });
    assert.ok(!JSON.stringify(env).includes("private"));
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
      [],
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

test("unique declarations map changed XCTest, Swift Testing and VSTest groups, duplicates and partial classes fall back", async (t) => {
  const { root, write, commit } = fixture(t);
  const swift = "ios/Tests/CartTests.swift",
    modern = "ios/Tests/ModernTests.swift",
    cs = "dotnet/CartTests.cs";
  write(
    swift,
    "//  CartTests.swift\nfinal class CartTests: XCTestCase { override class func setUp() {} }",
  );
  write(modern, "@Suite struct ModernTests {}");
  // An unscoped declaration scan would exhaust the 2 MiB Git output cap.
  write("unrelated/src/GeneratedTypeDefinitions.ts", "class Unrelated {}\n".repeat(30000));
  write(
    cs,
    "namespace Probe; public class CartTests { public CartTests() {} [Fact] public void Opens() {} }",
  );
  const head = commit();
  const x: Inventory = {
    kind: "xcode",
    tests: normalize(
      '["AppTests/CartTests/opens()","AppTests/CartTests/closes()","AppTests/ModernTests/example()","OtherTests/topLevel()"]',
    ),
  };
  const d: Inventory = {
    kind: "vstest",
    tests: normalize('["Probe.CartTests.Opens","Probe.CartTests.Closes"]'),
  };
  const touched = (...paths: string[]) => paths.map((p) => ({ status: "M", paths: [p] }));
  await mapSources(x, touched(swift, modern), run, root, "ios", head);
  await mapSources(d, touched(cs), run, root, "dotnet", head);
  assert.equal(evidence(touched(swift), x.tests).mandatory.size, 2);
  assert.equal(evidence(touched(modern), x.tests).mandatory.size, 1);
  assert.equal(evidence(touched(cs), d.tests).mandatory.size, 2);
  write("ios/Tests/Other.swift", "extension CartTests {}");
  write(cs, "public partial class CartTests { [Fact] public void Opens() {} }");
  const next = commit();
  for (const inv of [x, d]) {
    const path = inv === x ? swift : cs;
    for (const test of inv.tests) delete test.sourcePath;
    await mapSources(inv, touched(path), run, root, ".", next);
    assert.throws(() => evidence(touched(path), inv.tests));
  }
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
  assert.equal(env.NODE_ENV, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});
test("Go groups names across packages and rejects partial listing or runner output", () => {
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
  assert.equal(goInventory(output)[0]?.name, "a, b › TestAdd");
  const info = (Output: string) =>
    output.replace(/\n/, `\n${JSON.stringify({ Action: "output", Package: "b", Output })}\n`);
  assert.deepEqual(goInventory(info("initializing storage\n")), goInventory(output));
  assert.deepEqual(goInventory(info("Testing\n")), goInventory(output));
  assert.throws(() => goInventory(info("partial")));
  assert.throws(() => goInventory(info("init\nTestHidden\n")));
  assert.throws(() => goInventory(output.slice(0, output.lastIndexOf("\n"))));
  assert.throws(() => goInventory(output.replace("TestAdd", "RUN TestAdd")));
  assert.throws(() => filterArgs("go", ["TestAdd|.*"], ""));
  assert.throws(() => filterArgs("junit", ["--scan-classpath"], ""));
  assert.deepEqual(filterArgs("go", ["TestABC", "TestA"], ""), ["-run", "^(TestABC|TestA)$"]);
});
test("older Jest discovers files without ever trying a test execution command", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"jest":{}}');
  write("node_modules/jest/package.json", '{"name":"jest"}');
  const commands: string[][] = [];
  const inv = await inventory(config(), root, temp, temp, async (_node, args) => {
    commands.push(args.slice(1));
    return args.includes("--help")
      ? "--listTests --runTestsByPath"
      : JSON.stringify([join(root, "a b.test.js")]);
  });
  assert.equal(inv.kind, "jest-files");
  assert.deepEqual(commands, [
    ["--help"],
    ["--listTests", "--json", "--runInBand", "--watch=false"],
  ]);
  assert.deepEqual(
    filterArgs(
      inv.kind,
      inv.tests.map((t) => t.id),
      "",
    ),
    ["--runTestsByPath", "a b.test.js"],
  );
  await assert.rejects(
    inventory(config(), root, temp, temp, async (_node, args) => {
      assert.deepEqual(args.slice(1), ["--help"]);
      return "unknown CLI";
    }),
    Unsupported,
  );
});
test("e2e rejects missing locations, outside files and ambiguous dispositions", async (t) => {
  const { root, write, temp } = fixture(t);
  write("package.json", '{"devDependencies":{"e2e":"*"}}');
  write("node_modules/e2e/package.json", '{"name":"e2e","main":"index.js"}');
  write("node_modules/e2e/index.js", "");
  const row = {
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
  const inv = await listed([row, { ...row, target: "desktop" }]);
  assert.equal(inv.tests.length, 1);
  assert.equal(inv.tests[0]?.id, "tests/a.ts:4");
  for (const bad of [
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
  write("probes/Cart.swift", "PRIVATE_BODY");
  commit();
  const file = join(temp, "inventory.json");
  const options = {
    base,
    "min-tests": "1",
    "test-paths": "probes/**",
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
        assert.deepEqual(Object.keys(change).sort(), ["patch", "paths"]);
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
  writeFileSync(file, '["a","b",{"id":"c","sourcePath":"probes/Cart.swift"}]');
  const { decision } = await exercise();
  assert.equal(decision.reason, "subset");
  assert.deepEqual(decision.proposal?.ids, ["a", "c"]);
  assert.equal(calls, 1);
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
  assert.equal(decision.detail, "unmapped-test");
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

test("actor suites and inherited copies prevent incomplete class mappings", async (t) => {
  const { root, write, commit } = fixture(t);
  const path = "Tests/CartTests.swift",
    cs = "Tests/BasketTests.cs";
  write(
    path,
    "@Suite struct CartTests { @Test func opens() {} }\n@Suite actor Extra { @Test func other() {} }",
  );
  write(cs, "class BasketTests { [Fact] public void Opens() {} }");
  write("Tests/Child.cs", "class OtherTests :\n  Probe.BasketTests {}");
  const verify = async (file: string, kind: Inventory["kind"], ids: string[], head: string) => {
    const inv = { kind, tests: normalize(JSON.stringify(ids)) };
    const changed = [{ paths: [file], status: "M" }];
    await mapSources(inv, changed, run, root, ".", head);
    assert.throws(() => evidence(changed, inv.tests));
  };
  const head = commit();
  await verify(path, "xcode", ["App/CartTests/opens()", "App/Extra/other()"], head);
  await verify(cs, "vstest", ["Probe.BasketTests.Opens", "Probe.OtherTests.Opens"], head);
  write(path, "class CartTests: XCTestCase { func testOpens() {} }");
  write("Tests/Other.swift", "class DerivedTests: CartTests {}");
  await verify(
    path,
    "xcode",
    ["App/CartTests/testOpens()", "App/DerivedTests/testOpens()"],
    commit(),
  );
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

test("inherited VSTest cases in linked sources outside the project prevent a partial mapping", async (t) => {
  const { root, write, commit } = fixture(t);
  const path = "App.Tests/BasketTests.cs";
  write(path, "namespace Probe; public class BasketTests { [Fact] public void Check() {} }");
  const changed = [{ paths: [path], status: "M" }];
  const inv: Inventory = {
    kind: "vstest",
    tests: normalize('["Probe.BasketTests.Check","Probe.DerivedTests.Check"]'),
  };
  const derived = "namespace Probe; public class DerivedTests : BasketTests {}";
  write("Common/Reusable.cs", derived);
  await mapSources(inv, changed, run, root, "App.Tests", commit());
  assert.throws(() => evidence(changed, inv.tests), /unmapped-test/);
  write("Common/Reusable.cs", "");
  write("Common/Linked.CS", derived);
  await mapSources(inv, changed, run, root, "App.Tests", commit());
  assert.throws(() => evidence(changed, inv.tests), /unmapped-test/);
  write("Common/Linked.CS", "");
  write("Common/Reusable.cs", Buffer.from(`\uFEFF${derived}`, "utf16le"));
  await mapSources(inv, changed, run, root, "App.Tests", commit());
  assert.throws(() => evidence(changed, inv.tests), /unmapped-test/);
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
test("a second declaration without a same-line name prevents partial mapping", async (t) => {
  const { root, write, commit } = fixture(t);
  const path = "Tests/CartTests.cs";
  for (const declaration of [
    "class\nExtraTests",
    "class /* note */ ExtraTests",
    "class\r\n   ExtraTests",
    "class @ExtraTests",
  ]) {
    write(
      path,
      "namespace Probe; public class CartTests { [Fact] public void Opens() {} }\npublic " +
        declaration +
        " { [Fact] public void NewCase() {} }",
    );
    const inv: Inventory = {
      kind: "vstest",
      tests: normalize('["Probe.CartTests.Opens","Probe.ExtraTests.NewCase"]'),
    };
    const changed = [{ paths: [path], status: "M" }];
    await mapSources(inv, changed, run, root, ".", commit());
    assert.throws(() => evidence(changed, inv.tests), /unmapped-test/);
  }
});
test("Vitest guards substring collisions in the checkout and under custom test directories", async () => {
  const check = (
    selected: string[],
    rest: string[],
    listVitestFiles?: Inventory["listVitestFiles"],
  ) =>
    checkVitestFiles(selected, {
      kind: "vitest",
      tests: normalize(JSON.stringify([...selected, ...rest])),
      listVitestFiles,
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
    const nested = collision.slice(0, collision.indexOf(":"));
    const actual = [file.slice(0, file.indexOf(":")), nested];
    await assert.rejects(
      check([file], [collision], async () => actual),
      /Ambiguous Vitest/,
    );
    await check([collision], [file], async () => [nested]);
  }
  await check(["cart.test.ts:4"], ["cart.test.ts:8", "product.test.ts:1"], async () =>
    assert.fail("Unambiguous selectors do not need another CLI call"),
  );
  await check(["[slug]/cart.test.ts:4"], ["admin/cart.test.ts:1"], async (args) => {
    assert.deepEqual(args, ["[slug]/cart.test.ts:4"]);
    return ["[slug]/cart.test.ts"];
  });
  for (const mismatch of [[], ["wrong.test.ts"]]) {
    await assert.rejects(
      check(["pkg/cart.test.ts:4"], ["legacy/cart.test.ts:2"], async () => mismatch),
      /Ambiguous Vitest/,
    );
  }
  await assert.rejects(check(["cart.test.ts:4"], ["../other.test.ts:1"]));
});
test("Vitest file verification shares the command budget without charging provider latency", async (t) => {
  const { write, commit, env } = fixture(t);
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
  const { decision } = await select(
    config({ base, head, mode: "select", "min-tests": "1", "discovery-timeout": "2" }),
    "offline-key",
    {
      env,
      now: Date.now,
      run: async (cmd, args, cwd, limit, timeout, options) => {
        if (cmd === "git") return run(cmd, args, cwd, limit, timeout, options);
        budgets.push(timeout);
        time += 100;
        if (args.includes("--help"))
          return args.includes("list") ? "--includeTaskLocation --filesOnly" : "  list [filters]";
        const output = args.find((arg) => arg.startsWith("--json="))?.slice(7);
        assert.ok(output);
        const rows = args.includes("--filesOnly")
          ? [{ file: selected }]
          : [selected, "legacy/cart.test.js"].map((file) => ({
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
  assert.equal(decision.reason, "subset");
  assert.deepEqual(decision.args, ["pkg/cart.test.js:3"]);
  assert.deepEqual(budgets, [2000, 1900, 1800, 1700]);
});
