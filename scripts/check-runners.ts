import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { childEnvironment } from "../src/runtime.ts";

// Exercise the bundled Action on a synthetic PR in a fresh repository.
// Only this verification script executes the caller's separate fixture step.
const plans = [
  ["js", "vitest", "[slug]/route.test.js › from helper"],
  ["js", "jest", "cart.test.cjs › checkout cart.1"],
  ["js", "e2e", "tests/cart.e2e.ts › adds items [first] / adds items [second]"],
  ["js", "playwright", "cart.spec.js › adds > 0"],
  ["python", "pytest", "test_cart.py::test_add[first item]"],
  ["go", "go", "example.org/cart › TestAdd"],
  ["junit", "junit", "probe.CartTest"],
  ["junit", "gradle", "probe.CartTest"],
  ["rust", "rust", "cart::tests::adds_items"],
  ["dotnet", "Xunit", "Probe.CartTests.Quantity"],
  ["dotnet", "Nunit", "Probe.CartTests.Quantity(1,2)"],
  ["dotnet", "Mstest", "Probe.CartTests.Quantity"],
  ["dotnet", "Mtp", "Probe.CartTests.Quantity (1)"],
] as const;
const selected = plans.filter(
  ([group]) => !process.argv[2] || process.argv.slice(2).includes(group),
);
assert.ok(selected.length);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
for (const [group, runner, title] of selected) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "selector-runners-")));
  const cwd = join(temp, "test project");
  const profile = group === "dotnet" || group === "junit" ? group : runner;
  const classes = runner === "gradle" ? "build/classes/java/test" : "target/test-classes";
  const env = { ...childEnvironment(process.env, { profile }), TMPDIR: tmpdir() };
  const exec = (cmd: string, args: string[]) =>
    execFileSync(cmd, args, {
      cwd,
      env,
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
      exec("javac", ["-cp", jar, "-d", classes, "src/test/java/probe/CartTest.java"]);
    if (group === "js") symlinkSync(moduleDir, join(cwd, "node_modules"), "junction");
    if (group === "dotnet") exec("dotnet", ["build", "-p:NuGetAudit=false", "-v:q"]);
    const output = join(temp, "output"),
      summary = join(temp, "summary"),
      trace = join(temp, "requests");
    const invoke = (inputs: Record<string, string> = {}) => {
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
            RUNNER_TEMP: temp,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            "INPUT_API-KEY": "offline-secret",
            INPUT_BASE: base,
            "INPUT_MIN-TESTS": "1",
            INPUT_MODE: "select",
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
    const values = invoke();
    const report = json(values.report);
    const expected = group === "dotnet" ? (runner === "Mtp" ? "mtp" : "vstest") : profile;
    assert.equal(report.reason, "subset", JSON.stringify(report));
    assert.equal(report.provider, "jev");
    assert.equal(values.runner, expected);
    assert.equal(values["run-all"], "false");
    assert.equal(report.proposedIds.length, 1);
    assert.equal(report.scores[report.proposedIds[0]], 0.9, JSON.stringify(json(trace).questions));
    assert.equal(
      report.total,
      runner === "vitest"
        ? 4
        : group === "dotnet"
          ? runner === "Mtp" || runner === "Nunit"
            ? 4
            : 3
          : runner === "rust"
            ? 3
            : 2,
    );
    const args: string[] = json(values["runner-args-file"]);
    const results = join(temp, "results.json");
    switch (runner) {
      case "vitest":
        js(
          join(moduleDir, "vitest/vitest.mjs"),
          "run",
          "--reporter=json",
          `--outputFile=${results}`,
          ...args,
        );
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(
          json(results)
            .testResults.flatMap((suite: { assertionResults: unknown[] }) => suite.assertionResults)
            .find((r: { status: string }) => r.status === "passed").title,
          "from helper",
        );
        break;
      case "jest": {
        js(
          join(moduleDir, "jest/bin/jest.js"),
          "--runInBand",
          "--json",
          `--outputFile=${results}`,
          ...args,
        );
        assert.equal(json(results).numPassedTests, 1);
        assert.equal(json(results).testResults[0].assertionResults[0].status, "passed");
        // A --listTests inventory uses paths even on Jest versions that also
        // support individual test-name selection.
        const cli = join(moduleDir, "jest/bin/jest.js");
        writeFileSync(join(cwd, "other.test.cjs"), "test('other', () => {});");
        const exported = join(temp, "jest-files.json");
        writeFileSync(exported, js(cli, "--listTests", "--runInBand", "--json"));
        const files = invoke({
          INPUT_FRAMEWORK: "jest",
          "INPUT_TESTS-FILE": exported,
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
        break;
      }
      case "e2e": {
        const { run } = JSON.parse(
          js(join(moduleDir, "e2e/dist/cli/bin.js"), "run", "--reporter", "json", ...args),
        );
        assert.equal(run.summary.passed, 2);
        assert.deepEqual(
          run.results
            .filter((r: { selected: boolean }) => r.selected)
            .map((r: { titlePath: string[] }) => r.titlePath),
          [["adds items"], ["adds items"]],
        );
        break;
      }
      case "playwright": {
        const result = JSON.parse(
          js(join(moduleDir, "@playwright/test/cli.js"), "test", "--reporter=json", ...args),
        );
        assert.equal(result.stats.expected, 1);
        assert.equal(result.suites[0].specs[0].title, "adds > 0");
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
        break;
      }
      case "go": {
        const text = exec("go", ["test", "-v", ...args, "./..."]);
        assert.match(text, /PASS: TestAdd\/with_space/);
        assert.doesNotMatch(text, /TestAddLater/);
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
          ...args,
        ]);
        assert.match(text, /2 tests successful/);
        assert.doesNotMatch(text, /deferItem/);
        // One class is still loadable. A partial scan must never reach scoring.
        rmSync(join(cwd, classes, "probe", "Support.class"));
        const missing = invoke();
        assert.equal(missing.reason, "discovery-failed");
        assert.equal(missing["run-all"], "true");
        assert.equal(json(missing.report).scoring.requests, 0);
        break;
      }
      case "rust": {
        const text = exec("cargo", ["test", "--offline", "--locked", "--tests", ...args]);
        assert.match(text, /test tests::adds_items \.\.\. ok/);
        assert.doesNotMatch(text, /test (checkout|tests::removes_items) \.\.\. ok/);
        break;
      }
      case "Mtp": {
        const text = exec("dotnet", [dll, "--no-banner", ...args]);
        assert.match(text, /succeeded:\s*1\b/);
        const listed = JSON.parse(
          exec("dotnet", [dll, "--list-tests", "json", "--no-banner", ...args]),
        );
        assert.deepEqual(
          listed.tests.map((t: { uid: string }) => t.uid),
          report.proposedIds,
        );
        break;
      }
      default: {
        const text = exec("dotnet", [
          "vstest",
          dll,
          "--Logger:console;verbosity=detailed",
          ...args,
        ]);
        assert.match(text, /Passed .*Quantity/);
        if (runner === "Nunit") assert.match(text, /Passed .*Quantity\(1,2\)/);
        assert.doesNotMatch(text, /Passed .*(Opens|Closes)/);
        assert.match(text, runner === "Nunit" ? /Passed:\s*1\b/ : /Passed:\s*2\b/);
      }
    }
    console.log("Verified", runner, report.total, "runnable groups and exact filtering");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
