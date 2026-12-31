import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { childEnvironment } from "../src/runtime.ts";

// Exercise the bundled Action on a synthetic PR in a fresh repository.
// Exercise both the native filter outputs and the isolated companion step.
const plans = [
  ["js", "vitest", "[slug]/route.test.js › from helper", 4],
  ["js", "jest", "cart.test.cjs › checkout cart.1", 2],
  ["js", "e2e", "tests/cart.e2e.ts › adds items [first] / adds items [second]", 6],
  ["js", "playwright", "cart.spec.js › adds > 0", 4],
  ["python", "pytest", "test_cart.py::test_add[first item]", 2],
  ["go", "go", "example.org/cart › TestAdd", 2],
  ["junit", "junit", "probe.CartTest", 2],
  ["junit", "gradle", "probe.CartTest", 2],
  ["rust", "rust", "cart::tests::adds_items", 5],
  ["dotnet", "Xunit", "Probe.CartTests.Quantity", 3],
  ["dotnet", "Nunit", "Probe.CartTests.Quantity(1,2)", 5],
  ["dotnet", "Mstest", "Probe.CartTests.Quantity", 3],
  ["dotnet", "Mtp", "Probe.CartTests.Quantity (1)", 4],
  ["dotnet", "Tunit", "Probe.CartTests.Opens", 2],
] as const;
const selected = plans.filter(
  ([group]) => !process.argv[2] || process.argv.slice(2).includes(group),
);
assert.ok(selected.length);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
for (const [group, runner, title, total] of selected) {
  // Use the same native realpath as the Action. On Windows the OS temp
  // path can contain an 8.3 alias that breaks Vitest's exact file lookup.
  const temp = realpathSync.native(
    mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "selector-runners-")),
  );
  const cwd = join(temp, "test project");
  const profile = group === "dotnet" || group === "junit" ? group : runner;
  const classes = runner === "gradle" ? "build/classes/java/test" : "target/test-classes";
  const env = {
    ...childEnvironment(process.env, { profile }),
    // Simulate an internal pull request independently of the hosting CI event.
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    TMPDIR: tmpdir(),
  };
  const exec = (cmd: string, args: string[], overrides: NodeJS.ProcessEnv = {}, directory = cwd) =>
    execFileSync(cmd, args, {
      cwd: directory,
      env: { ...env, ...overrides },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  const git = (...args: string[]) => exec("git", args).trim();
  const js = (...args: string[]) => exec(process.execPath, args);
  const moduleDir = resolve(
    runner === "playwright" ? "node_modules" : "tests/runners/node_modules",
  );
  const dll = "bin/Debug/net8.0/Probe.Tests.dll";
  try {
    console.log("Checking", runner);
    const source =
      group === "js"
        ? `tests/runners/${runner}`
        : `tests/fixtures/${group === "dotnet" ? "dotnet/" : ""}${profile === "junit" ? "junit" : runner}`;
    cpSync(source, cwd, {
      recursive: true,
      filter: (path) =>
        ![
          "target",
          "bin",
          "obj",
          "TestResults",
          "node_modules",
          ".vitest",
          ".e2e",
          "__pycache__",
          ".pytest_cache",
        ].includes(basename(path)),
    });
    if (group === "dotnet") cpSync("tests/fixtures/dotnet/NuGet.Config", join(cwd, "NuGet.Config"));
    if (runner === "gradle") {
      rmSync(join(cwd, "pom.xml"));
      writeFileSync(join(cwd, "build.gradle.kts"), "plugins { java }");
    }
    git("init", "-q");
    git("config", "user.name", "Example");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(cwd, "Session.ts"), "const ttl=100\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "Session.ts"), "const ttl=200\n");
    git("commit", "-qam", "change");
    const jar = process.env.JUNIT_CONSOLE_JAR ?? "";
    if (group === "junit")
      exec("javac", [
        "-cp",
        jar,
        "-d",
        classes,
        "src/test/java/probe/CartTest.java",
        "src/test/java/probe/DisabledOnlyTest.java",
      ]);
    if (group === "js") symlinkSync(moduleDir, join(cwd, "node_modules"), "junction");
    if (group === "dotnet") exec("dotnet", ["build", "-p:NuGetAudit=false", "-v:q"]);
    const output = join(temp, "output"),
      summary = join(temp, "summary"),
      trace = join(temp, "requests");
    const invoke = (inputs: Record<string, string> = {}) => {
      const eventPath = join(temp, "event.json");
      const repo = { full_name: "example/fixture" };
      writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            base: { repo, sha: inputs.INPUT_BASE ?? base },
            head: { repo, sha: git("rev-parse", "HEAD") },
          },
        }),
      );
      writeFileSync(output, "");
      writeFileSync(summary, "");
      execFileSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(resolve("tests/fixtures/fake-jev.mjs")).href,
          resolve("dist/index.js"),
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            ...env,
            GITHUB_WORKSPACE: cwd,
            GITHUB_EVENT_PATH: eventPath,
            RUNNER_TEMP: temp,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            "INPUT_API-KEY": "offline-secret",
            INPUT_BASE: base,
            "INPUT_MIN-TESTS": "1",
            INPUT_MODE: "select",
            "INPUT_SHARE-CODE-PATHS": ".",
            "INPUT_ALLOW-EXPERIMENTAL": "true",
            TRACE: trace,
            SCORES: JSON.stringify({ [title]: 0.9 }),
            ...inputs,
          },
        },
      );
      const values = Object.fromEntries(
        [
          ...readFileSync(output, "utf8")
            .replaceAll("\r\n", "\n")
            .matchAll(/^([a-z-]+)<<([^\n]+)\n(.*?)\n\2$/gms),
        ].map((m) => [m[1], m[3]]),
      );
      return values;
    };
    const expectFull = (inputs: Record<string, string>, reason: string) => {
      const full = invoke(inputs);
      const report = json(full.report);
      assert.equal(full.reason, reason, JSON.stringify(report));
      assert.equal(full["run-all"], "true");
      assert.equal(report.scoring.requests, 0);
      return report;
    };
    const commitFiles = (...paths: string[]) => {
      git("add", "--", ...paths);
      git("commit", "-qm", "test fixture");
      return git("rev-parse", "HEAD");
    };
    // A listing may omit a conditionally skipped test from an otherwise
    // runnable file. Editing it must not yield a subset of its siblings.
    const conditional: Record<string, [string, string]> = {
      vitest: [
        "conditional.test.js",
        "import {test} from 'vitest'; test('active',()=>{}); test.skipIf(!process.env.FEATURE)('gated',()=>{});",
      ],
      jest: [
        "conditional.test.cjs",
        "test('active',()=>{}); (process.env.FEATURE ? test : test.skip)('gated',()=>{});",
      ],
      playwright: [
        "conditional.spec.js",
        "import {test} from '@playwright/test'; test('active',async()=>{}); (process.env.FEATURE ? test : test.skip)('gated',async()=>{});",
      ],
      pytest: [
        "test_conditional.py",
        "import os, pytest\ndef test_active(): pass\n@pytest.mark.skipif(not os.getenv('FEATURE'), reason='optional')\ndef test_gated(): pass\n",
      ],
    };
    const example = conditional[runner];
    if (example) {
      const [path, content] = example;
      writeFileSync(join(cwd, path), content);
      commitFiles(path);
      const guarded = expectFull({}, "unsafe-change");
      assert.ok(
        ["conditional-tests", "shared-test-source"].includes(guarded.detail),
        JSON.stringify(guarded),
      );
      rmSync(join(cwd, path));
      commitFiles(path);
    }
    const values = invoke();
    const report = json(values.report);
    const expected =
      group === "dotnet" ? (runner === "Mtp" || runner === "Tunit" ? "mtp" : "vstest") : profile;
    assert.equal(report.reason, "subset", JSON.stringify(report));
    assert.equal(report.provider, "jev");
    assert.equal(
      report.scores[report.proposedIds[0]],
      0.9,
      JSON.stringify(json(trace).request.questions),
    );
    assert.equal(values.runner, expected);
    assert.equal(values["runner-tier"], "experimental");
    const preview = invoke({ "INPUT_ALLOW-EXPERIMENTAL": "false" });
    assert.equal(preview.reason, "experimental-runner", JSON.stringify(json(preview.report)));
    assert.equal(preview["run-all"], "true");
    assert.equal(preview["runner-args-file"], "");
    assert.equal(preview["selected-tests-file"], "");
    assert.deepEqual(json(preview.report).proposedIds, report.proposedIds);
    assert.equal(values["run-all"], "false");
    assert.equal(report.proposedIds.length, 1);
    assert.equal(report.total, total);
    const args: string[] = json(values["runner-args-file"]);
    const results = join(temp, "results.json");
    assert.ok(values.selection);
    assert.equal(preview.selection, "");
    assert.equal(preview.filter, "");
    const selectedRun = (args: string[] = [], selection = values.selection) =>
      exec(process.execPath, [resolve("run/index.js")], {
        RUNNER_TEMP: temp,
        GITHUB_WORKSPACE: cwd,
        INPUT_FRAMEWORK: expected === "vstest" ? "dotnet" : expected,
        INPUT_SELECTION: selection,
        INPUT_ARGS: args.join("\n"),
      });
    switch (runner) {
      case "vitest": {
        selectedRun(["--reporter=json", `--outputFile=${results}`]);
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(
          json(results)
            .testResults.flatMap((suite: { assertionResults: unknown[] }) => suite.assertionResults)
            .find((r: { status: string }) => r.status === "passed").title,
          "from helper",
        );
        // Vitest treats a filename filter as a case-insensitive substring.
        mkdirSync(join(cwd, "legacy"));
        writeFileSync(
          join(cwd, "legacy/cart.test.js"),
          "import {test} from 'vitest';\ntest('archived', () => {});\ntest('also archived', () => {});",
        );
        const collision = invoke({
          SCORES: JSON.stringify({ "cart.test.js › checkout > cart.1": 0.9 }),
        });
        assert.deepEqual(json(collision.report).proposedIds, ["cart.test.js:3"]);
        assert.equal(collision.reason, "unsafe-filter", JSON.stringify(json(collision.report)));
        assert.equal(collision["run-all"], "true");
        assert.equal(collision["runner-args-file"], "");
        assert.equal(collision["selected-tests-file"], "");
        const precise = invoke({
          SCORES: JSON.stringify({ "legacy/cart.test.js › archived": 0.9 }),
        });
        assert.equal(precise.reason, "subset");
        js(
          join(moduleDir, "vitest/vitest.mjs"),
          "run",
          "--reporter=json",
          "--outputFile=" + results,
          ...json(precise["runner-args-file"]),
        );
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(
          json(results).testResults[0].assertionResults.find(
            (r: { status: string }) => r.status === "passed",
          ).title,
          "archived",
        );
        // A custom test.dir strips the common directory before matching.
        mkdirSync(join(cwd, "pkg"));
        cpSync(join(cwd, "cart.test.js"), join(cwd, "pkg/cart.test.js"));
        cpSync(join(cwd, "legacy"), join(cwd, "pkg/legacy"), { recursive: true });
        writeFileSync(join(cwd, "vitest.config.mjs"), 'export default { test: { dir: "./pkg" } };');
        const scoped = invoke({
          SCORES: JSON.stringify({ "pkg/cart.test.js › checkout > cart.1": 0.9 }),
        });
        assert.deepEqual(json(scoped.report).proposedIds, ["pkg/cart.test.js:3"]);
        assert.equal(scoped.reason, "unsafe-filter", JSON.stringify(json(scoped.report)));
        // A sibling included from outside test.dir also matches the short filter.
        rmSync(join(cwd, "pkg/legacy"), { recursive: true, force: true });
        writeFileSync(
          join(cwd, "vitest.config.mjs"),
          'export default { test: { dir: "./pkg", include: ["**/*.test.js", "../legacy/**/*.test.js"] } };',
        );
        const sibling = invoke({
          SCORES: JSON.stringify({ "pkg/cart.test.js › checkout > cart.1": 0.9 }),
        });
        assert.equal(json(sibling.report).total, 4);
        assert.deepEqual(json(sibling.report).proposedIds, ["pkg/cart.test.js:3"]);
        assert.equal(sibling.reason, "unsafe-filter", JSON.stringify(json(sibling.report)));
        assert.equal(sibling["run-all"], "true");
        assert.equal(sibling["runner-args-file"], "");
        rmSync(join(cwd, "vitest.config.mjs"));
        rmSync(join(cwd, "pkg"), { recursive: true, force: true });
        rmSync(join(cwd, "legacy"), { recursive: true, force: true });

        // A shard of six distinct files lists three. Filtering to two of
        // those files shards again and silently drops one selected file.
        mkdirSync(join(cwd, "shards"));
        for (const name of "abcdef") {
          writeFileSync(
            join(cwd, `shards/${name}.test.js`),
            `import {test} from 'vitest'; test('${name}', () => {});`,
          );
        }
        writeFileSync(
          join(cwd, "vitest.config.mjs"),
          'export default { test: { shard: "1/2", include: ["shards/*.test.js"] } };',
        );
        const shard = invoke({ "INPUT_MIN-TESTS": "2" });
        const sharded = json(shard.report);
        assert.equal(sharded.total, 3, JSON.stringify(sharded));
        assert.equal(sharded.proposedIds.length, 2);
        assert.equal(shard.reason, "unsafe-filter");
        assert.equal(shard["run-all"], "true");
        assert.equal(shard["runner-args-file"], "");
        assert.equal(shard["selected-tests-file"], "");
        // The shard can also drop just one of two projects for the same file.
        const projects =
          'projects: ["foo", "bar"].map(name => ({test:{name,include:["shards/*.test.js"]}}))';
        writeFileSync(join(cwd, "vitest.config.mjs"), `export default {test:{${projects}}};`);
        const both = invoke();
        assert.equal(both.reason, "subset", JSON.stringify(json(both.report)));
        js(
          join(moduleDir, "vitest/vitest.mjs"),
          "run",
          "--reporter=json",
          `--outputFile=${results}`,
          ...json(both["runner-args-file"]),
        );
        assert.equal(json(results).numPassedTests, 2);
        writeFileSync(
          join(cwd, "vitest.config.mjs"),
          `export default {test:{shard:"1/2",${projects}}};`,
        );
        const partial = invoke();
        assert.equal(json(partial.report).proposedIds.length, 1);
        assert.equal(partial.reason, "unsafe-filter");
        assert.equal(partial["run-all"], "true");
        rmSync(join(cwd, "vitest.config.mjs"));
        rmSync(join(cwd, "shards"), { recursive: true, force: true });

        // Both projects load this file. Only one registers the test on line 3.
        // Filtering line 5 also loads a suite with an extra test on line 6.
        writeFileSync(
          join(cwd, "vitest.config.mjs"),
          'export default {test:{projects:["foo","bar"].map(name=>({test:{name,env:{MODE_NAME:name},include:["shared.test.js"]}}))}};',
        );
        writeFileSync(
          join(cwd, "shared.test.js"),
          [
            "import { test, describe } from 'vitest';",
            "test('common',()=>{});",
            "if(process.env.MODE_NAME==='foo') test('foo',()=>{});",
            "if(process.env.MODE_NAME==='bar') test('bar',()=>{});",
            "test('another',()=>{}); describe('suite',()=>{",
            "  test('nested',()=>{});",
            "});",
          ].join("\n"),
        );
        const choose = (name: string) =>
          invoke({ SCORES: JSON.stringify({ [`shared.test.js › ${name}`]: 0.9 }) });
        for (const [name, line] of [
          ["foo", 3],
          ["another", 5],
        ] as const) {
          const unsafe = choose(name);
          assert.deepEqual(json(unsafe.report).proposedIds, [`shared.test.js:${line}`]);
          assert.equal(unsafe.reason, "unsafe-filter");
          assert.equal(unsafe["run-all"], "true");
          assert.equal(unsafe["runner-args-file"], "");
        }
        const common = choose("common");
        assert.equal(common.reason, "subset");
        js(
          join(moduleDir, "vitest/vitest.mjs"),
          "run",
          "--reporter=json",
          `--outputFile=${results}`,
          ...json(common["runner-args-file"]),
        );
        assert.equal(json(results).numPassedTests, 2);
        rmSync(join(cwd, "shared.test.js"));
        rmSync(join(cwd, "vitest.config.mjs"));

        // A shared describe block has no task location in the importing
        // file. The filter must preserve the located sibling as well.
        writeFileSync(
          join(cwd, "suite.js"),
          [
            "import { describe, test } from 'vitest';",
            "export function register() {",
            "  describe('external', () => { test('from suite', () => {}); });",
            "}",
          ].join("\n"),
        );
        writeFileSync(
          join(cwd, "shared.test.js"),
          [
            "import { test } from 'vitest';",
            "import { register } from './suite.js';",
            "test('local', () => {});",
            "register();",
          ].join("\n"),
        );
        const whole = invoke({
          SCORES: JSON.stringify({ "shared.test.js › external > from suite / local": 0.9 }),
        });
        assert.equal(whole.reason, "subset", JSON.stringify(json(whole.report)));
        const wholeArgs = json(whole["runner-args-file"]);
        assert.deepEqual(wholeArgs, ["shared.test.js"]);
        js(
          join(moduleDir, "vitest/vitest.mjs"),
          "run",
          "--reporter=json",
          `--outputFile=${results}`,
          ...wholeArgs,
        );
        assert.equal(json(results).numPassedTests, 2);
        const lineRule = invoke({ "INPUT_ALWAYS-INCLUDE": "shared.test.js:3" });
        assert.deepEqual(json(lineRule.report).reasons["shared.test.js"], ["mandatory"]);
        rmSync(join(cwd, "shared.test.js"));
        rmSync(join(cwd, "suite.js"));

        writeFileSync(
          join(cwd, "ci.test.js"),
          [
            "import { test } from 'vitest';",
            "test('always', () => {});",
            "if (process.env.CI === 'true') test('on CI', () => {});",
            "if (!process.env.CI || process.env.GITHUB_ACTIONS) test('local or Actions', () => {});",
            "if (!process.env.CI || process.env.GITHUB_EVENT_NAME === 'pull_request') test('local or PR', () => {});",
          ].join("\n"),
        );
        commitFiles("ci.test.js");
        const ci = invoke({ CI: "true" });
        const collected = json(ci.report);
        assert.equal(collected.total, 8, JSON.stringify(collected));
        for (const line of [3, 4, 5])
          assert.deepEqual(collected.reasons[`ci.test.js:${line}`], ["changed-test"]);
        exec(
          process.execPath,
          [
            join(moduleDir, "vitest/vitest.mjs"),
            "run",
            "--reporter=json",
            `--outputFile=${results}`,
            ...json(ci["runner-args-file"]),
          ],
          { CI: "true" },
        );
        assert.equal(json(results).numPassedTests, 5);

        writeFileSync(join(cwd, "Session.ts"), 'const SECRET_KEY = "fixture-only";\n');
        commitFiles("Session.ts");
        for (const INPUT_MODE of ["shadow", "select"]) {
          const guarded = expectFull({ INPUT_MODE }, "unsafe-change");
          assert.equal(guarded.detail, "unsafe-patch");
        }
        break;
      }
      case "jest": {
        js(
          join(moduleDir, "jest/bin/jest.js"),
          "--runInBand",
          "--json",
          `--outputFile=${results}`,
          `--testNamePattern=${values.filter}`,
        );
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(json(results).testResults[0].assertionResults[0].status, "passed");
        const cli = join(moduleDir, "jest/bin/jest.js");
        writeFileSync(join(cwd, "other.test.cjs"), "test('checkout cart.1', () => {});");
        const duplicates = invoke({ SCORES: JSON.stringify({ "other.test.cjs": 0.9 }) });
        assert.equal(duplicates.runner, "jest-files");
        const duplicateArgs = json(duplicates["runner-args-file"]);
        assert.deepEqual(duplicateArgs, ["--runTestsByPath", "other.test.cjs"]);
        selectedRun(["--runInBand", "--json", `--outputFile=${results}`], duplicates.selection);
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(basename(json(results).testResults[0].name), "other.test.cjs");
        // A duplicate elsewhere changes the filter to paths. A full-name
        // rule must still schedule the smoke test in its own file.
        const smoke = join(cwd, "auth.test.cjs");
        const disabled = join(cwd, "disabled.test.cjs");
        writeFileSync(smoke, "test('sign in [smoke]', () => {});");
        writeFileSync(disabled, "test.todo('not runnable');");
        const mandatory = invoke({
          "INPUT_ALWAYS-INCLUDE": "sign in [smoke]",
          SCORES: JSON.stringify({ "other.test.cjs": 0.9, "disabled.test.cjs": 1 }),
        });
        const selected = json(mandatory["runner-args-file"]);
        assert.deepEqual(selected, ["--runTestsByPath", "other.test.cjs", "auth.test.cjs"]);
        assert.deepEqual(json(mandatory.report).unmatchedAlways, []);
        js(cli, "--runInBand", "--json", `--outputFile=${results}`, ...selected);
        assert.equal(json(results).numPassedTests, 2);
        assert.equal(json(results).numPassedTestSuites, 2);
        rmSync(smoke);
        rmSync(disabled);
        // Both remaining files are known to contain runnable tests.
        const exported = join(temp, "jest-files.json");
        writeFileSync(exported, js(cli, "--listTests", "--runInBand", "--json"));
        const files = invoke({
          INPUT_FRAMEWORK: "jest",
          "INPUT_TESTS-FILE": exported,
          "INPUT_JEST-INVENTORY": "files",
          SCORES: JSON.stringify({ "cart.test.cjs": 0.9 }),
        });
        assert.equal(files.runner, "jest-files");
        assert.equal(files["run-all"], "false");
        const paths = json(files["runner-args-file"]);
        assert.equal(paths[0], "--runTestsByPath");
        js(cli, "--runInBand", "--json", `--outputFile=${results}`, ...paths);
        assert.equal(json(results).numPassedTests, 2);
        assert.equal(json(results).numPassedTestSuites, 1);
        assert.equal(basename(json(results).testResults[0].name), "cart.test.cjs");

        // Both IDs also exist as paths. File mode would run the opposite test.
        writeFileSync(join(cwd, "cart.test.cjs"), "test('other.test.cjs', () => {});");
        writeFileSync(join(cwd, "other.test.cjs"), "test('cart.test.cjs', () => {});");
        const nameBase = commitFiles("cart.test.cjs", "other.test.cjs");
        writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
        commitFiles("Session.ts");
        const names = join(temp, "jest-names.json");
        writeFileSync(names, JSON.stringify(["cart.test.cjs", "other.test.cjs"]));
        const inputs = {
          INPUT_BASE: nameBase,
          INPUT_FRAMEWORK: "jest",
          "INPUT_TESTS-FILE": names,
          SCORES: JSON.stringify({ "cart.test.cjs": 0.9 }),
        };
        expectFull(inputs, "ambiguous-jest-inventory");
        const named = invoke({ ...inputs, "INPUT_JEST-INVENTORY": "names" });
        assert.equal(named.runner, "jest");
        js(
          cli,
          "--runInBand",
          "--json",
          `--outputFile=${results}`,
          ...json(named["runner-args-file"]),
        );
        const run = json(results);
        assert.equal(run.numPassedTests, 1);
        const passed = run.testResults.find(
          (suite: { status: string }) => suite.status === "passed",
        );
        assert.equal(basename(passed.name), "other.test.cjs");
        assert.equal(passed.assertionResults[0].fullName, "cart.test.cjs");
        break;
      }
      case "e2e": {
        const cli = join(moduleDir, "e2e/dist/cli/bin.js");
        const { run } = JSON.parse(selectedRun(["--reporter", "json"]));
        assert.equal(run.summary.passed, 2);
        assert.deepEqual(
          run.results
            .filter((r: { selected: boolean }) => r.selected)
            .map((r: { titlePath: string[] }) => r.titlePath),
          [["adds items"], ["adds items"]],
        );
        const file = "tests/flow.e2e.ts";
        const question = (name: string) => `${file} › ${name} [first] / ${name} [second]`;
        const consumer = invoke({
          SCORES: JSON.stringify({ [question("sign in")]: 0.99, [question("checkout")]: 0.9 }),
        });
        const chosen = json(consumer.report);
        assert.equal(chosen.total, 6, JSON.stringify(chosen));
        assert.deepEqual(chosen.proposedIds, [`${file}:3`]);
        assert.equal(chosen.scores[`${file}:2`], undefined);
        // Only the consumer is selected. The runner adds setup for each target.
        const { run: session } = JSON.parse(
          js(cli, "run", "--reporter", "json", ...json(consumer["runner-args-file"])),
        );
        assert.equal(session.summary.passed, 4);
        assert.deepEqual(
          session.results
            .filter((r: { selected: boolean }) => r.selected)
            .map((r: { targetId: string; kind: string }) => [r.targetId, r.kind])
            .sort(),
          [
            ["first", "setup"],
            ["first", "test"],
            ["second", "setup"],
            ["second", "test"],
          ],
        );
        const group = invoke({ SCORES: JSON.stringify({ [question("sequence › middle")]: 0.9 }) });
        const included = json(group.report);
        assert.equal(included.reason, "subset");
        assert.deepEqual(included.proposedIds.toSorted(), [`${file}:5`, `${file}:6`, `${file}:7`]);
        for (const line of [5, 7])
          assert.deepEqual(included.reasons[`${file}:${line}`], ["run-together"]);
        const serial = JSON.parse(
          js(cli, "run", "--reporter", "json", ...json(group["runner-args-file"])),
        );
        assert.equal(serial.run.summary.passed, 6);
        const nested = { INPUT_FRAMEWORK: "e2e", "INPUT_WORKING-DIRECTORY": "tests" };
        const scoped = invoke(nested);
        assert.equal(scoped.reason, "subset");
        assert.deepEqual(json(scoped["runner-args-file"]), ["tests/cart.e2e.ts:2"]);
        assert.equal(json(scoped.report).scores["tests/cart.e2e.ts:2"], 0.9);
        // The setup is imported from a file outside the test directory.
        // Neither the declaration nor the importing spec may enter scoring.
        const before = readFileSync(trace, "utf8");
        const helper = join(cwd, "sessions.ts");
        writeFileSync(helper, readFileSync(helper, "utf8").replace("sign in", "log in"));
        const afterSetup = commitFiles("sessions.ts");
        for (const INPUT_MODE of ["select", "shadow"]) {
          assert.equal(expectFull({ INPUT_MODE }, "unsafe-change").detail, "shared-test-source");
          assert.equal(
            expectFull({ ...nested, INPUT_MODE }, "unsafe-change").detail,
            "shared-test-source",
          );
        }
        writeFileSync(
          join(cwd, file),
          readFileSync(join(cwd, file), "utf8").replace("checkout", "order"),
        );
        commitFiles(file);
        assert.equal(
          expectFull({ INPUT_BASE: afterSetup }, "unsafe-change").detail,
          "shared-test-source",
        );
        assert.equal(readFileSync(trace, "utf8"), before);
        break;
      }
      case "playwright": {
        const result = JSON.parse(
          js(
            join(moduleDir, "@playwright/test/cli.js"),
            "test",
            "--reporter=json",
            `--test-list=${values.filter}`,
          ),
        );
        assert.equal(result.stats.expected, 1);
        assert.equal(JSON.parse(selectedRun(["--reporter=json"])).stats.expected, 1);
        const full = JSON.parse(
          js(
            join(moduleDir, "@playwright/test/cli.js"),
            "test",
            "--reporter=json",
            `--test-list=${preview.filter}`,
          ),
        );
        assert.equal(full.stats.expected, 4);
        assert.equal(result.suites[0].specs[0].title, "adds > 0");
        const step = "cart.spec.js › order › nested › use cart";
        const group = invoke({ SCORES: JSON.stringify({ [step]: 0.9 }) });
        const included = json(group.report);
        assert.equal(included.reason, "subset");
        assert.deepEqual(included.reasons["cart.spec.js › order › setup"], ["run-together"]);
        const serial = JSON.parse(
          js(
            join(moduleDir, "@playwright/test/cli.js"),
            "test",
            "--reporter=json",
            ...json(group["runner-args-file"]),
          ),
        );
        assert.equal(serial.stats.expected, 2);
        for (const code of [
          "test.only('focused', async()=>{});",
          "test.describe.only('focused', ()=>test('nested', async()=>{}));",
          "test('open', async()=>{}); test.describe('open', ()=>test('item', async()=>{}));",
        ]) {
          writeFileSync(
            join(cwd, "extra.spec.js"),
            `import {test} from '@playwright/test'; ${code}`,
          );
          expectFull({}, "discovery-failed");
        }
        writeFileSync(
          join(cwd, "extra.spec.js"),
          "import {test} from '@playwright/test'; test('open', async()=>{}); test.describe('opening', ()=>test('item', async()=>{}));",
        );
        assert.equal(invoke().reason, "subset");
        // The setup project is outside the working directory but in the checkout.
        const directory = "apps/web";
        const web = join(cwd, directory);
        mkdirSync(web, { recursive: true });
        for (const spec of ["cart.spec.js", "extra.spec.js"])
          cpSync(join(cwd, spec), join(web, spec));
        writeFileSync(
          join(web, "playwright.config.js"),
          `export default { projects: [
          {name:"prepare",testDir:"..",testMatch:"**/auth.js",teardown:"cleanup"},
          {name:"cleanup",testMatch:"**/logout.js"},
          {name:"web",testMatch:"**/cart.spec.js",dependencies:["prepare"]},
          {name:"api",testMatch:"**/extra.spec.js"},
        ] };`,
        );
        const support = ["apps/auth.js", "apps/web/logout.js"];
        for (const path of support) {
          writeFileSync(
            join(cwd, path),
            `import {test as setup} from "@playwright/test";
setup("${path}", async () => {
  const version = 1;
});
`,
          );
        }
        const configBase = commitFiles("apps");
        writeFileSync(join(cwd, "lib.js"), "export const ttl = 200;\n");
        let previous = commitFiles("lib.js");
        const inputs = {
          "INPUT_WORKING-DIRECTORY": directory,
          SCORES: JSON.stringify({ "[api] › extra.spec.js › open": 0.9 }),
        };
        const cli = join(moduleDir, "@playwright/test/cli.js");
        const inventory = join(temp, "playwright-tests.json");
        const exportInventory = () =>
          exec(
            process.execPath,
            [cli, "test", "--list", `--reporter=${resolve("examples/playwright-inventory.mjs")}`],
            { RUNNER_TEMP: temp, GITHUB_WORKSPACE: cwd },
            web,
          );
        exportInventory();
        for (const fileOnly of [false, true]) {
          const api = invoke({
            ...inputs,
            INPUT_BASE: configBase,
            ...(fileOnly && { "INPUT_TESTS-FILE": inventory }),
          });
          assert.equal(api.reason, "unsafe-filter", JSON.stringify(json(api.report)));
          assert.equal(json(api.report).detail, "missing-support-project");
          assert.equal(api["run-all"], "true");
          assert.deepEqual(json(api.report).proposedIds, ["[api] › extra.spec.js › open"]);
          const covered = invoke({
            ...inputs,
            INPUT_BASE: configBase,
            SCORES: JSON.stringify({ "[web] › cart.spec.js › adds > 0": 0.9 }),
            ...(fileOnly && { "INPUT_TESTS-FILE": inventory }),
          });
          assert.equal(covered.reason, "subset", JSON.stringify(json(covered.report)));
          const filtered = JSON.parse(
            exec(
              process.execPath,
              [cli, "test", "--reporter=json", "--test-list", covered["selected-tests-file"]],
              {},
              web,
            ),
          );
          assert.equal(filtered.stats.expected, 3);
        }
        rmSync(inventory);
        const before = readFileSync(trace, "utf8");
        for (const path of support) {
          const file = join(cwd, path);
          writeFileSync(file, readFileSync(file, "utf8").replace("version = 1", "version = 2"));
          const head = commitFiles(path);
          const edit = { ...inputs, INPUT_BASE: previous };
          assert.equal(expectFull(edit, "unsafe-change").detail, "shared-test-source");
          exportInventory();
          assert.equal(
            expectFull(
              { ...edit, INPUT_MODE: "shadow", "INPUT_TESTS-FILE": inventory },
              "unsafe-change",
            ).detail,
            "shared-test-source",
          );
          rmSync(inventory);
          previous = head;
        }
        assert.equal(readFileSync(trace, "utf8"), before);
        break;
      }
      case "pytest": {
        const text = exec(process.platform === "win32" ? "python" : "python3", [
          "-m",
          "pytest",
          "-v",
          ...args,
        ]);
        assert.match(text, /test_add\[first item\] PASSED/);
        assert.match(text, /1 passed/);
        assert.match(selectedRun(["-v"]), /1 passed/);
        const withFilter = (filter: string) =>
          exec(process.platform === "win32" ? "python" : "python3", ["-m", "pytest", "-v"], {
            PYTEST_ADDOPTS: filter,
          });
        assert.match(withFilter(values.filter), /1 passed/);
        assert.match(withFilter(preview.filter), /2 passed/);
        // A subset wholly under nested/ must keep the original root and
        // collection order, even when the consumer has a higher score.
        mkdirSync(join(cwd, "nested"));
        writeFileSync(
          join(cwd, "conftest.py"),
          "import pytest\n@pytest.fixture\ndef parent(): return 42\n",
        );
        writeFileSync(join(cwd, "nested/pytest.ini"), "[pytest]\n");
        writeFileSync(
          join(cwd, "nested/test_order.py"),
          [
            "state = []",
            "def test_z_prepare(parent): state.append(parent)",
            "def test_a_consume(): assert state == [42]",
          ].join("\n"),
        );
        const prepare = "nested/test_order.py::test_z_prepare";
        const consume = "nested/test_order.py::test_a_consume";
        const ordered = invoke({ SCORES: JSON.stringify({ [consume]: 0.99, [prepare]: 0.7 }) });
        assert.equal(ordered.reason, "subset", JSON.stringify(json(ordered.report)));
        const orderedArgs = json(ordered["runner-args-file"]);
        assert.deepEqual(orderedArgs, ["-c", "pytest.ini", "--", prepare, consume]);
        assert.deepEqual(json(ordered.report).proposedIds, [prepare, consume]);
        const orderedRun = exec(process.platform === "win32" ? "python" : "python3", [
          "-m",
          "pytest",
          "-v",
          ...orderedArgs,
        ]);
        assert.match(orderedRun, /2 passed/);
        assert.match(withFilter(ordered.filter), /2 passed/);
        rmSync(join(cwd, "nested"), { recursive: true, force: true });
        rmSync(join(cwd, "conftest.py"));
        writeFileSync(join(temp, "selector_feature.py"), "");
        writeFileSync(
          join(cwd, "test_optional.py"),
          [
            "from importlib.util import find_spec",
            "def test_always(): pass",
            "if find_spec('selector_feature') is not None:",
            "    def test_feature(): pass",
          ].join("\n"),
        );
        commitFiles("test_optional.py");
        const settings = { PYTHONPATH: temp };
        expectFull(settings, "discovery-environment");
        const optional = invoke({ ...settings, "INPUT_DISCOVERY-ENV": "PYTHONPATH" });
        const collected = json(optional.report);
        assert.equal(collected.total, 4, JSON.stringify(collected));
        assert.deepEqual(collected.reasons["test_optional.py::test_feature"], ["changed-test"]);
        const filtered = exec(
          process.platform === "win32" ? "python" : "python3",
          ["-m", "pytest", "-v", ...json(optional["runner-args-file"])],
          settings,
        );
        assert.match(filtered, /test_feature PASSED/);

        // A different file imports the test. Its own node ID would otherwise
        // be scored independently and could disappear from the subset.
        writeFileSync(join(cwd, "test_consumer.py"), "from test_optional import test_always\n");
        const sharedBase = commitFiles("test_consumer.py");
        writeFileSync(join(cwd, "test_optional.py"), "def test_always(): assert True\n");
        commitFiles("test_optional.py");
        const shared = expectFull({ INPUT_BASE: sharedBase }, "unsafe-change");
        assert.equal(shared.detail, "shared-test-module");

        // The plugin can change collection without any test importing it.
        writeFileSync(join(cwd, "conftest.py"), 'pytest_plugins = [\n    "registration",\n]\n');
        writeFileSync(
          join(cwd, "registration.py"),
          "def pytest_collection_modifyitems(items): pass\n",
        );
        const pluginBase = commitFiles("registration.py", "conftest.py");
        writeFileSync(
          join(cwd, "registration.py"),
          "def pytest_collection_modifyitems(items): items.reverse()\n",
        );
        commitFiles("registration.py");
        const plugin = expectFull({ INPUT_BASE: pluginBase }, "unsafe-change");
        assert.equal(plugin.detail, "shared-test-source");

        writeFileSync(join(cwd, "conftest.py"), "");
        writeFileSync(join(cwd, "pytest.ini"), "[pytest]\naddopts = -p registration\n");
        const optionsBase = commitFiles("conftest.py", "pytest.ini");
        writeFileSync(
          join(cwd, "registration.py"),
          "def pytest_collection_modifyitems(items): pass\n",
        );
        commitFiles("registration.py");
        assert.equal(
          expectFull({ INPUT_BASE: optionsBase }, "unsafe-change").detail,
          "shared-test-source",
        );

        // With no root config to pin, pytest can pick a nested setup.py
        // as the root of a subset and lose the parent's conftest.py.
        rmSync(join(cwd, "pytest.ini"));
        mkdirSync(join(cwd, "nested"));
        writeFileSync(join(cwd, "nested/setup.py"), "");
        writeFileSync(
          join(cwd, "conftest.py"),
          "import pytest\n@pytest.fixture\ndef parent(): return 42\n",
        );
        writeFileSync(
          join(cwd, "nested/test_root.py"),
          "def test_root(parent): assert parent == 42\n",
        );
        const noConfig = commitFiles(
          "pytest.ini",
          "conftest.py",
          "nested/setup.py",
          "nested/test_root.py",
        );
        writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
        commitFiles("Session.ts");
        expectFull({ INPUT_BASE: noConfig }, "discovery-failed");
        break;
      }
      case "go": {
        const text = exec("go", ["test", "-v", "-run", values.filter, "./..."]);
        assert.doesNotMatch(selectedRun(["-v"]), /TestAddLater/);
        assert.match(text, /PASS: TestAdd\/with_space/);
        assert.doesNotMatch(text, /TestAddLater/);
        const GOENV = join(temp, "saved-go-env");
        exec("go", ["env", "-w", "GOFLAGS=-tags=integration"], { GOENV });
        expectFull({ GOENV }, "discovery-environment");
        expectFull({ GOEXPERIMENT: "none" }, "discovery-environment");
        // The fixture harness pins local Go. Simulate a normal job with
        // automatic switching, without fetching or executing another Go.
        const mod = join(cwd, "go.mod");
        const original = readFileSync(mod, "utf8");
        writeFileSync(mod, `${original}\ntoolchain go1.99.0\n`);
        const toolchainBase = commitFiles("go.mod");
        writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
        commitFiles("Session.ts");
        expectFull({ INPUT_BASE: toolchainBase, GOTOOLCHAIN: "" }, "discovery-environment");
        assert.equal(invoke({ INPUT_BASE: toolchainBase, GOTOOLCHAIN: "local" }).reason, "subset");
        writeFileSync(mod, original);
        commitFiles("go.mod");
        writeFileSync(join(cwd, "go.work"), "go 1.22\ntoolchain go1.99.0\nuse .\n");
        expectFull({ GOTOOLCHAIN: "" }, "discovery-environment");
        rmSync(join(cwd, "go.work"));
        mkdirSync(join(cwd, "early"));
        writeFileSync(
          join(cwd, "early/hidden_test.go"),
          [
            "package early",
            'import ("testing"; "os")',
            "func TestMain(m *testing.M) { os.Exit(0) }",
            "func TestHidden(t *testing.T) {}",
          ].join("\n"),
        );
        expectFull({}, "discovery-failed");
        rmSync(join(cwd, "early"), { recursive: true, force: true });
        writeFileSync(
          join(cwd, "startup_test.go"),
          'package cart\nfunc init() { println("TestEnvironment") }\n',
        );
        expectFull(
          { SCORES: JSON.stringify({ "example.org/cart › TestEnvironment": 0.99 }) },
          "discovery-failed",
        );
        break;
      }
      case "gradle":
      case "junit": {
        const text = exec("java", [
          "-jar",
          jar,
          "execute",
          "--disable-ansi-colors",
          "--class-path",
          classes,
          values.filter,
        ]);
        assert.match(selectedRun(["--disable-ansi-colors"]), /2 tests successful/);
        assert.match(text, /2 tests successful/);
        assert.doesNotMatch(text, /deferItem/);
        assert.deepEqual(Object.keys(report.scores).sort(), [
          "probe.CartTest",
          "probe.CartTestLater",
        ]);
        if (runner === "gradle") {
          for (const language of ["groovy", "scala"]) {
            const second = `build/classes/${language}/test`;
            exec("javac", ["-cp", jar, "-d", second, "src/test/java/probe/LegacyTest.java"]);
            expectFull({}, "ambiguous-framework");
            rmSync(join(cwd, second), { recursive: true });
            renameSync(join(cwd, classes), join(cwd, second));
            const single = invoke();
            assert.equal(single.reason, "subset");
            assert.deepEqual(json(single.report).scores, report.scores);
            renameSync(join(cwd, second), join(cwd, classes));
          }
        }
        // Vintage uses different ignore semantics for JUnit 3 and JUnit 4.
        const compile = (...names: string[]) =>
          exec("javac", [
            "-cp",
            jar,
            "-d",
            classes,
            ...names.map((name) => "src/test/java/probe/" + name + ".java"),
          ]);
        compile("LegacyTest");
        const mandatory = { "INPUT_ALWAYS-INCLUDE": "probe.LegacyTest" };
        const legacy = invoke(mandatory);
        assert.equal(legacy.reason, "subset");
        assert.deepEqual(json(legacy.report).proposedIds.sort(), [
          "probe.CartTest",
          "probe.LegacyTest",
        ]);
        // JUnit 4 parameter groups have no source. Only their methods indicate skips.
        compile("VintageTest", "IgnoredParametersTest");
        const vintage = invoke({
          ...mandatory,
          SCORES: JSON.stringify({ "probe.VintageTest": 0.9 }),
        });
        assert.equal(vintage.reason, "subset", JSON.stringify(json(vintage.report)));
        assert.equal(json(vintage.report).total, 4);
        assert.deepEqual(json(vintage.report).proposedIds.sort(), [
          "probe.LegacyTest",
          "probe.VintageTest",
        ]);
        const executed = exec("java", [
          "-jar",
          jar,
          "execute",
          "--disable-ansi-colors",
          "--class-path",
          classes,
          ...json(vintage["runner-args-file"]),
        ]);
        assert.match(executed, /testOld/);
        assert.match(executed, /4 tests successful/);
        assert.match(executed, /3 tests skipped/);
        if (exec("jar", ["tf", jar]).includes("org/junit/jupiter/api/ClassTemplate.class")) {
          compile("MatrixTest");
          const matrix = invoke({ SCORES: JSON.stringify({ "probe.MatrixTest": 0.9 }) });
          assert.equal(matrix.reason, "subset", JSON.stringify(json(matrix.report)));
          assert.equal(json(matrix.report).total, 5);
          assert.deepEqual(json(matrix.report).proposedIds, ["probe.MatrixTest"]);
          const rows = exec("java", [
            "-jar",
            jar,
            "execute",
            "--disable-ansi-colors",
            "--class-path",
            classes,
            ...json(matrix["runner-args-file"]),
          ]);
          assert.match(rows, /2 tests successful/);
        }
        // Overriding DisabledCondition may make the excluded tests runnable.
        const properties = join(cwd, classes, "junit-platform.properties");
        writeFileSync(
          properties,
          "junit.jupiter.conditions.deactivate = org.junit.*DisabledCondition\n",
        );
        expectFull({}, "discovery-failed");
        rmSync(properties);
        // One class is still loadable. A partial scan must never reach scoring.
        rmSync(join(cwd, classes, "probe", "Support.class"));
        const missing = invoke();
        assert.equal(missing.reason, "discovery-failed");
        assert.equal(missing["run-all"], "true");
        assert.equal(json(missing.report).scoring.requests, 0);
        // No statically enabled tests can satisfy the selection floor.
        rmSync(join(cwd, classes), { recursive: true, force: true });
        compile("DisabledOnlyTest", "IgnoredParametersTest");
        expectFull({}, "discovery-failed");
        break;
      }
      case "rust": {
        expectFull(
          { CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: "--cfg extended" },
          "discovery-environment",
        );
        expectFull({ CARGO_PROFILE_TEST_DEBUG_ASSERTIONS: "false" }, "discovery-environment");
        expectFull({ RUSTFLAGS: "" }, "discovery-environment");
        expectFull({ CARGO_ENCODED_RUSTFLAGS: "" }, "discovery-environment");
        const text = selectedRun();
        assert.match(text, /test tests::adds_items \.\.\. ok/);
        const proc = invoke({
          SCORES: JSON.stringify({ "cart_macros::checks_activated_feature": 0.9 }),
        });
        assert.deepEqual(json(proc.report).proposedIds, ["checks_activated_feature"]);
        const macro = exec("cargo", [
          "test",
          "--offline",
          "--locked",
          "--tests",
          ...json(proc["runner-args-file"]),
        ]);
        assert.match(macro, /test checks_activated_feature \.\.\. ok/);
        assert.doesNotMatch(text, /test (checkout|tests::removes_items) \.\.\. ok/);
        break;
      }
      case "Tunit":
      case "Mtp": {
        const text = selectedRun([dll, "--no-banner"]);
        assert.match(text, /succeeded:\s*1\b/);
        const listed = JSON.parse(
          exec("dotnet", [dll, "--list-tests", "json", "--no-banner", ...args]),
        );
        assert.deepEqual(
          listed.tests.map((t: { uid: string }) => t.uid),
          report.proposedIds,
        );
        if (runner === "Tunit") {
          const inventory = JSON.parse(
            exec("dotnet", [dll, "--list-tests", "json", "--no-banner"]),
          );
          const manual = inventory.tests.find(
            (test: { displayName: string }) => test.displayName === "OnlyByRequest",
          );
          assert.ok(manual?.uid);
          assert.ok(!(manual.uid in report.scores));
          // A UID filter would actively opt this harmless explicit test in.
          assert.match(
            exec("dotnet", [dll, "--no-banner", "--filter-uid", manual.uid]),
            /succeeded:\s*1\b/,
          );
          const all = exec("dotnet", [dll, "--no-banner", "--output", "Detailed"]);
          assert.match(all, /skipped:\s*3\b/);
          assert.match(all, /succeeded:\s*2\b/);
          break;
        }
        // MTP location metadata cannot establish dependents of a test class.
        const cart = join(cwd, "CartTests.cs");
        writeFileSync(
          cart,
          readFileSync(cart, "utf8") + "\n[TestClass] public class OtherTests : CartTests {}\n",
        );
        commitFiles("CartTests.cs");
        exec("dotnet", ["build", "--no-restore", "-v:q"]);
        assert.equal(expectFull({}, "unsafe-change").detail, "shared-test-source");
        break;
      }
      default: {
        const text = exec("dotnet", [
          "vstest",
          dll,
          "--Logger:console;verbosity=detailed",
          ...args,
        ]);
        assert.equal(values.filter, values["dotnet-settings-file"]);
        assert.equal(values["dotnet-filter"], args[0]?.slice("--TestCaseFilter:".length) ?? "");
        const test = ["test", "--no-build", "--logger", "console;verbosity=detailed"];
        for (const log of [
          exec("dotnet", test, { RunSettingsFilePath: values.filter }),
          exec("dotnet", [...test, "--filter", values["dotnet-filter"]]),
          selectedRun(["--logger", "console;verbosity=detailed"]),
        ]) {
          assert.match(log, /Passed .*Quantity/);
          assert.doesNotMatch(log, /Passed .*(Opens|Closes)/);
          assert.match(log, runner === "Nunit" ? /Passed:\s*1\b/ : /Passed:\s*2\b/);
        }
        assert.match(
          exec("dotnet", test, { RunSettingsFilePath: preview.filter }),
          /Passed .*Opens/,
        );
        assert.match(text, /Passed .*Quantity/);
        if (runner === "Nunit") assert.match(text, /Passed .*Quantity\(1,2\)/);
        assert.doesNotMatch(text, /Passed .*(Opens|Closes)/);
        assert.match(text, runner === "Nunit" ? /Passed:\s*1\b/ : /Passed:\s*2\b/);
        if (runner === "Nunit") {
          assert.ok("Probe.ReplacedFixture.Enabled" in report.scores);
          assert.ok("Probe.CartTests.Opens" in report.scores);
          assert.ok(!("Probe.InheritedFixture.FromFixture" in report.scores));
          const cart = join(cwd, "CartTests.cs");
          const original = readFileSync(cart, "utf8");
          writeFileSync(
            cart,
            original +
              `
public class NamedCases {
    [TestCase(1, TestName = "A&B"), TestCase(2, TestName = "With space"), TestCase(3, TestName = "Has.dot")]
    [TestCase(4, TestName = "A|B"), TestCase(5, TestName = "A=B"), TestCase(6, TestName = "A!B"), TestCase(7, TestName = "A~B")]
    public void Named(int n) { }
}
`,
          );
          const namedBase = commitFiles("CartTests.cs");
          writeFileSync(join(cwd, "Session.ts"), "const ttl=250\n");
          commitFiles("Session.ts");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          for (const name of ["A&B", "With space", "A|B", "A=B", "A!B", "A~B"]) {
            const id = "Probe.NamedCases." + name;
            const unsafe = invoke({ INPUT_BASE: namedBase, SCORES: JSON.stringify({ [id]: 0.9 }) });
            assert.equal(unsafe.reason, "unsafe-filter", JSON.stringify(json(unsafe.report)));
            assert.equal(unsafe["run-all"], "true");
            assert.equal(unsafe["runner-args-file"], "");
          }
          assert.equal(expectFull({}, "unsafe-change").detail, "shared-test-source");
          writeFileSync(
            cart,
            original.replace("TestCase(1,2)", 'TestCase(1,2, IgnoreReason = "disabled")'),
          );
          const prior = commitFiles("CartTests.cs");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
          commitFiles("Session.ts");
          expectFull({ INPUT_BASE: prior }, "discovery-failed");
          // A time-limited ignore can expire between discovery and execution.
          // Run the fixture to establish that NUnit actually re-enables it.
          writeFileSync(
            cart,
            `${original}
public class TimedCases {
    [Test, Ignore("temporary", Until = "2020-01-01")] public void Expired() { }
}
`,
          );
          const timedBase = commitFiles("CartTests.cs");
          writeFileSync(join(cwd, "Session.ts"), "const ttl=350\n");
          commitFiles("Session.ts");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          const full = exec("dotnet", ["vstest", dll, "--Logger:console;verbosity=detailed"]);
          assert.match(full, /Passed .*Expired/);
          expectFull(
            { INPUT_BASE: timedBase, "INPUT_ALWAYS-INCLUDE": "Probe.TimedCases.Expired" },
            "discovery-failed",
          );
        }
        if (runner === "Mstest") {
          const cart = join(cwd, "CartTests.cs");
          writeFileSync(
            cart,
            readFileSync(cart, "utf8") +
              `
public sealed class MaintenanceAttribute : ConditionBaseAttribute
{
    public MaintenanceAttribute() : base(ConditionMode.Include) { }
    public override string IgnoreMessage => "closed";
    public override bool ShouldRun => false;
    public override string GroupName => "Maintenance";
}
[TestClass] public class ConditionalTests {
    [TestMethod, Maintenance] public void OnlyDuringMaintenance() { throw new System.Exception(); }
}
`,
          );
          const conditionalBase = commitFiles("CartTests.cs");
          writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
          commitFiles("Session.ts");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          const full = exec("dotnet", ["vstest", dll, "--Logger:console;verbosity=detailed"]);
          assert.match(full, /Skipped .*OnlyDuringMaintenance/);
          expectFull({ INPUT_BASE: conditionalBase }, "discovery-failed");
        }
        if (runner === "Xunit") {
          assert.ok("Probe.CartTests.Opens" in report.scores);
          assert.ok(!("Probe.CartTests.InheritedSkip" in report.scores));
          // A second valid declaration spans two lines in a changed file.
          const cart = join(cwd, "CartTests.cs");
          writeFileSync(
            cart,
            readFileSync(cart, "utf8") +
              "\npublic class\n ExtraTests { [Fact] public void NewCase() { throw new System.Exception(); } }\n",
          );
          commitFiles("CartTests.cs");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          const split = expectFull({}, "unsafe-change");
          assert.equal(split.total, 4);
          assert.equal(split.detail, "shared-test-source");
          // A derived attribute can assign Skip in its constructor. The
          // metadata reader must not execute it or count this as runnable.
          writeFileSync(
            cart,
            readFileSync(cart, "utf8") +
              `
public sealed class ConditionalFactAttribute : FactAttribute {
    public ConditionalFactAttribute() {
        if (System.Environment.GetEnvironmentVariable("ENABLE_CASE") != "yes") Skip = "disabled";
    }
}
public class ConditionalTests {
    [ConditionalFact] public void Conditional() { }
    [LocalFact] public void AlwaysEnabled() { }
}
`,
          );
          const customBase = commitFiles("CartTests.cs");
          writeFileSync(join(cwd, "Session.ts"), "const ttl=300\n");
          commitFiles("Session.ts");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          const custom = invoke({ INPUT_BASE: customBase });
          const kept = json(custom.report);
          assert.equal(custom.reason, "subset", JSON.stringify(kept));
          assert.deepEqual(kept.proposedIds, [
            "Probe.CartTests.Quantity",
            "Probe.ConditionalTests.AlwaysEnabled",
            "Probe.ConditionalTests.Conditional",
          ]);
          assert.equal(kept.scores["Probe.ConditionalTests.Conditional"], undefined);
          assert.deepEqual(kept.reasons["Probe.ConditionalTests.Conditional"], ["conditional"]);
          assert.doesNotMatch(custom["dotnet-filter"], /CustomOmitted|InheritedSkip/);
          const disabled = exec("dotnet", test, { RunSettingsFilePath: custom.filter });
          assert.match(disabled, /Skipped .*ConditionalTests.Conditional/);
          assert.match(disabled, /Passed .*AlwaysEnabled/);
          assert.doesNotMatch(disabled, /Passed .*Opens/);
          const enabled = exec("dotnet", test, {
            RunSettingsFilePath: custom.filter,
            ENABLE_CASE: "yes",
          });
          assert.match(enabled, /Passed .*ConditionalTests.Conditional/);
          expectFull({ INPUT_BASE: customBase, "INPUT_MIN-TESTS": "4" }, "minimum-covers-all");
          // A separate partial declaration exercises portable PDB mapping,
          // including an async method whose sequence points live on MoveNext.
          const partial = "CheckoutTests.cs";
          writeFileSync(
            cart,
            readFileSync(cart, "utf8").replace("class CartTests", "partial class CartTests"),
          );
          const before = `
namespace Probe;
public partial class CartTests {
    public class Nested { [Xunit.Fact] public void Unchanged() { } }
    [Xunit.Fact] public void Edited() { Xunit.Assert.True(true); }
    [Xunit.Theory, Xunit.InlineData(1)] public void MoreRows(int n) { }
}`;
          writeFileSync(join(cwd, partial), before);
          const partialBase = commitFiles("CartTests.cs", partial);
          writeFileSync(
            join(cwd, partial),
            before
              .replace("True(true)", "False(false)")
              .replace("InlineData(1)", "InlineData(1), Xunit.InlineData(2)")
              .replace(
                /}$/,
                `
    [Xunit.Fact] public async System.Threading.Tasks.Task NewAsync() {
        await System.Threading.Tasks.Task.Yield();
    }
}`,
              ),
          );
          writeFileSync(join(cwd, "Session.ts"), "const ttl=400\n");
          commitFiles(partial, "Session.ts");
          exec("dotnet", ["build", "--no-restore", "-v:q"]);
          const mixed = invoke({
            INPUT_BASE: partialBase,
            INPUT_FRAMEWORK: "dotnet",
            "INPUT_DOTNET-RUNNER": "vstest",
            "INPUT_DOTNET-SCORE-CONDITIONAL": "true",
            "INPUT_MANDATORY-TEST-PATHS": "*.cs",
          });
          const mapped = json(mixed.report);
          assert.equal(mixed.reason, "subset", JSON.stringify(mapped));
          assert.deepEqual(mapped.proposedIds, [
            "Probe.CartTests.Quantity",
            "Probe.CartTests.Edited",
            "Probe.CartTests.MoreRows",
            "Probe.CartTests.NewAsync",
          ]);
          assert.equal(mapped.scores["Probe.ConditionalTests.Conditional"], 0.1);
          assert.deepEqual(mapped.reasons["Probe.CartTests.NewAsync"], ["changed-test"]);
          const actual = selectedRun(["--logger", "console;verbosity=detailed"], mixed.selection);
          assert.match(actual, /Passed:\s*6\b/);
          assert.match(actual, /Passed .*NewAsync/);
          assert.doesNotMatch(actual, /Passed .*(Opens|Unchanged)/);
          assert.doesNotMatch(readFileSync(trace, "utf8"), /Assert\.False|InlineData|Task\.Yield/);
          const project = "App.Tests/Probe.Tests.csproj";
          const source = "App.Tests/BasketTests.cs";
          mkdirSync(join(cwd, "App.Tests"));
          mkdirSync(join(cwd, "Common"));
          const original =
            "namespace Probe; public class BasketTests { [Xunit.Fact] public void Check() {} }";
          const derived = "namespace Probe; public class DerivedTests : BasketTests {}";
          const template = readFileSync(join(cwd, "Probe.Tests.csproj"), "utf8");
          for (const [linked, contents] of [
            ["Common/Reusable.cs", derived],
            ["Common/Upper.CS", derived],
            ["Common/Unicode.cs", Buffer.from(`\uFEFF${derived}`, "utf16le")],
          ] as const) {
            writeFileSync(
              join(cwd, project),
              template.replace(
                "</Project>",
                `<ItemGroup><Compile Include="../${linked}" Link="Reusable.cs" /></ItemGroup></Project>`,
              ),
            );
            writeFileSync(join(cwd, linked), contents);
            writeFileSync(join(cwd, source), original);
            const linkedBase = commitFiles(project, source, "Common");
            writeFileSync(
              join(cwd, source),
              original.replace("{}", "{ Xunit.Assert.True(true); }"),
            );
            commitFiles(source);
            exec("dotnet", ["build", project, "-p:NuGetAudit=false", "-v:q"]);
            const inherited = expectFull(
              {
                INPUT_BASE: linkedBase,
                "INPUT_WORKING-DIRECTORY": "App.Tests",
                SCORES: JSON.stringify({ "Probe.BasketTests.Check": 0.9 }),
              },
              "unsafe-change",
            );
            assert.equal(inherited.total, 2);
            assert.equal(inherited.detail, "shared-test-source");
            rmSync(join(cwd, linked));
          }
        }
      }
    }
    console.log("Verified", runner, report.total, "runnable groups and exact filtering");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
