import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { fixture } from "./helpers.ts";

const A = "AppTests/Links/test open()";
const B = "AppTests/Session/λ; $(touch INJECTED) ' 🌏 ";
const C = "AppTests/Smoke/test[✓]";
const D = "AppTests/Other/run";
const ids = [A, B, C, D];
const scores = { [A]: 0.91, [B]: 0.57, [C]: 0.08, [D]: 0.02 };
const read = (path: string) => readFileSync(path, "utf8");
const manifest = parse(read("action.yml"));
const optedIn = { "INPUT_SHARE-CODE-PATHS": "src\nTests", "INPUT_ALLOW-EXPERIMENTAL": "true" };
function setup(t: TestContext, testPath = "Tests/SmokeTests.py") {
  const { write, commit, temp, env, root } = fixture(t);
  const out = join(temp, "out");
  const summary = join(temp, "summary");
  const trace = join(temp, "requests");
  const bundle = join(temp, "index.js");
  copyFileSync("dist/index.js", bundle);
  writeFileSync(join(temp, "package.json"), '{"type":"module"}');
  write("src/Session.swift", "let ttl=3600\n");
  const base = commit();
  write("src/Session.swift", "let ttl=1800\n");
  write(testPath, "PRIVATE_TEST_BODY");
  const head = commit();
  const inventory = join(temp, "tests.json");
  writeFileSync(inventory, JSON.stringify([A, B, { id: C, sourcePath: testPath }, D]));
  const inputs = {
    "INPUT_API-KEY": "offline-secret",
    "INPUT_TESTS-FILE": inventory,
    INPUT_BASE: base,
    INPUT_HEAD: head,
    "INPUT_MIN-TESTS": "2",
    INPUT_THRESHOLD: "0.60",
    "INPUT_ALWAYS-INCLUDE": "AppTests/Smoke/**",
  };
  function invoke(extra: NodeJS.ProcessEnv = {}, fail = false) {
    for (const path of [out, summary, trace]) writeFileSync(path, "");
    const child = spawnSync(
      process.execPath,
      ["--import", resolve("tests/fixtures/fake-jev.mjs"), bundle],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...env,
          ...inputs,
          GITHUB_OUTPUT: out,
          GITHUB_STEP_SUMMARY: summary,
          TRACE: trace,
          SCORES: JSON.stringify(scores),
          ...extra,
        },
      },
    );
    const logs = (child.stdout + child.stderr).replace("::add-mask::offline-secret", "");
    assert.doesNotMatch(
      logs + read(summary) + read(out) + read(trace),
      /offline-secret|PRIVATE_TEST_BODY|PRIVATE_PROVIDER_DETAIL|PRIVATE_COMMAND_OUTPUT/,
    );
    assert.equal(child.status, fail ? 1 : 0, logs);
    const values: Record<string, string> = {};
    for (const m of read(out).matchAll(/^([a-z-]+)<<([^\n]+)\n(.*?)\n\2$/gms))
      values[String(m[1])] = String(m[3]);
    if (!fail) assert.deepEqual(Object.keys(values).sort(), Object.keys(manifest.outputs).sort());
    const get = (name: string) => values[name] ?? "";
    if (!fail && get("run-all") === "true") {
      for (const name of [
        "runner-args",
        "runner-args-file",
        "selection",
        "filter",
        "dotnet-filter",
        "dotnet-settings-file",
      ])
        assert.equal(get(name), "");
      assert.equal(get("selected-tests-file"), "");
      assert.equal(get("selected-tests"), "");
      assert.equal(get("reduction-percentage"), "0");
      assert.equal(get("selected-count"), get("total-count"));
    }
    const report = fail ? "{}" : read(get("report"));
    assert.doesNotMatch(
      report + read(summary) + logs,
      /let ttl|offline-secret|PRIVATE_TEST_BODY|PRIVATE_PROVIDER_DETAIL|PRIVATE_COMMAND_OUTPUT/,
    );
    return { get, report: JSON.parse(report), trace: read(trace), summary: read(summary), logs };
  }
  return { invoke, base, head, temp, root, inventory, write, commit };
}
test("the changed-line limit skips discovery and scoring and explains a full run", (t) => {
  const { invoke, write, commit, root } = setup(t);
  write("src/Session.swift", "let value = 42\n".repeat(499));
  const head = commit();
  for (const mode of ["shadow", "select"]) {
    const { get, report, trace, logs, summary } = invoke({
      ...optedIn,
      INPUT_MODE: mode,
      INPUT_HEAD: head,
      "INPUT_TESTS-FILE": "",
      "INPUT_LIST-COMMAND": "touch unexpected-discovery",
    });
    assert.equal(existsSync(join(root, "unexpected-discovery")), false);
    assert.equal(trace, "");
    assert.equal(get("run-all"), "true");
    assert.equal(get("total-count"), "");
    assert.equal(get("reason"), "unsafe-change");
    assert.equal(get("reason-detail"), "changed-lines-exceeded");
    assert.equal(get("changed-lines"), "501");
    assert.equal(report.additions, 500);
    assert.equal(report.deletions, 1);
    assert.equal(report.changedLines, 501);
    assert.equal(report.maxChangedLines, 500);
    assert.equal(report.scoring.requests, 0);
    assert.equal(report.proposedCount, null);
    assert.match(logs, /::warning/);
    for (const text of [summary, logs.replaceAll("%25", "%"), get("decision-message")]) {
      assert.match(text, /Full suite · 0% reduction in inventory IDs/);
      assert.match(text, /unsafe-change \(changed-lines-exceeded\)/);
      assert.match(text, /501 changed lines \(\+500 \/ -1\) exceed max-changed-lines \(500\)/);
      assert.doesNotMatch(text, /Session\.swift|SmokeTests|let value/);
    }
  }
  const atLimit = invoke({
    ...optedIn,
    INPUT_MODE: "select",
    INPUT_HEAD: head,
    "INPUT_MAX-CHANGED-LINES": "501",
  });
  assert.equal(atLimit.get("reason"), "subset");
  assert.equal(atLimit.get("changed-lines"), "501");
  assert.equal(atLimit.report.maxChangedLines, 501);
  assert.match(atLimit.logs, /::notice/);
  assert.match(atLimit.get("decision-message"), /Selected 3 of 4 inventory IDs · 25% fewer/);
  assert.ok(atLimit.trace);
});
test("selection and proposal messages count JUnit classes and Jest files", (t) => {
  const { invoke, write, commit, head, inventory } = setup(t);
  write("src/Session.swift", "let ttl = 120\n");
  const revision = commit();
  for (const [framework, unit, first, second] of [
    ["junit", "JUnit classes", "example.LargeTests", "example.SmallTests"],
    ["jest", "Jest test files", "large.test.js", "small.test.js"],
  ] as const) {
    if (framework === "jest") {
      write(first, "");
      write(second, "");
    }
    writeFileSync(inventory, JSON.stringify([first, second]));
    for (const mode of ["select", "shadow"]) {
      const { get, summary, logs } = invoke({
        ...optedIn,
        INPUT_BASE: head,
        INPUT_HEAD: revision,
        INPUT_FRAMEWORK: framework,
        INPUT_MODE: mode,
        "INPUT_JEST-INVENTORY": framework === "jest" ? "files" : "",
        "INPUT_MIN-TESTS": "1",
        "INPUT_ALWAYS-INCLUDE": "",
        SCORES: JSON.stringify({ [first]: 0.9 }),
      });
      assert.equal(get("reason"), mode === "select" ? "subset" : "shadow");
      assert.equal(get("proposed-reduction-percentage"), "50");
      assert.equal(get("reduction-percentage"), mode === "select" ? "50" : "0");
      const headline =
        mode === "select"
          ? `Selected 1 of 2 ${unit} · 50% fewer`
          : `Full suite · 0% reduction in ${unit}`;
      assert.ok(summary.includes(headline));
      for (const text of [get("decision-message"), logs.replaceAll("%25", "%")]) {
        assert.ok(text.includes(headline));
        if (mode === "shadow") assert.ok(text.includes(`Proposed 1 of 2 ${unit} (50% fewer)`));
      }
    }
  }
});
test("long lines report the independent patch limit without disclosing content", (t) => {
  const { invoke, write, commit } = setup(t);
  write("src/Session.swift", "PRIVATE_TEST_BODY".repeat(2000));
  const { get, trace, logs, summary } = invoke({
    ...optedIn,
    INPUT_HEAD: commit(),
    INPUT_MODE: "select",
  });
  assert.equal(get("reason"), "unsafe-change");
  assert.equal(get("reason-detail"), "patch-too-large");
  assert.equal(get("run-all"), "true");
  assert.equal(get("changed-lines"), "3");
  assert.equal(trace, "");
  for (const text of [summary, logs, get("decision-message")]) {
    assert.match(text, /24,000-byte safety limit/);
    assert.doesNotMatch(text, /changed-lines-exceeded/);
  }
});
test("reviewed mixed changes reach Jev without hunks or executable filters", (t) => {
  const { invoke, write, commit, inventory } = setup(t, "Tests/CheckoutTests.cs");
  const extra = [
    ".agents/skills/design/SKILL.md",
    "docs/cart.md",
    "ios/project.yml",
    "ios/Tests/CartSnapshotTests.swift",
    "ios/scripts/cart.test.cjs",
  ];
  for (const path of extra) write(path, "PRIVATE_TEST_BODY");
  write("docs/cart.png", Buffer.from([1, 0, 2]));
  write("src/Session.swift", "let ttl = 123\n".repeat(3000));
  const inputs = {
    INPUT_HEAD: commit(),
    "INPUT_MAX-CHANGED-LINES": "4000",
    INPUT_MODE: "select",
    "INPUT_ALLOW-EXPERIMENTAL": "true",
    "INPUT_SHARE-CODE-PATHS": ".",
    "INPUT_SCORE-ONLY-PATHS": [
      ".agents/skills/**/SKILL.md",
      "docs/**",
      "ios/project.yml",
      "ios/Tests/**/*.swift",
      "ios/scripts/*.test.cjs",
      "Tests/**/*.cs",
    ].join("\n"),
  };
  const paths = [...extra, "docs/cart.png", "Tests/CheckoutTests.cs", "src/Session.swift"].sort();
  for (const framework of ["xcode", "dotnet"]) {
    const names = framework === "xcode" ? ids : ids.map((_, i) => `Example.Cart.Test${i}`);
    writeFileSync(inventory, JSON.stringify(names));
    const { get, report, trace, summary } = invoke({
      ...inputs,
      INPUT_FRAMEWORK: framework,
      "INPUT_DOTNET-RUNNER": framework === "dotnet" ? "vstest" : "auto",
    });
    assert.deepEqual(JSON.parse(trace).request.state, {
      changed_paths: paths,
      code_withheld: true,
    });
    assert.equal(report.scoring.requests, 1);
    assert.equal(report.detail, "score-only-path");
    assert.equal(report.codeContext, "paths-only");
    assert.match(summary, /Scoring requests/);
    assert.equal(get("reason"), "code-withheld");
    assert.equal(get("run-all"), "true");
    assert.ok(report.proposedIds.length < names.length);
  }
  const failed = invoke({ ...inputs, BROKEN: "auth" });
  assert.equal(failed.get("reason"), "api-error");
  assert.equal(failed.get("run-all"), "true");
  for (const [extra, expected] of [
    [{ "INPUT_SCORE-ONLY-PATHS": "" }, "unsafe-change"],
    [{ "INPUT_SCORE-ONLY-PATHS": "../docs/**" }, "invalid-score-only-paths"],
    [{ "INPUT_FORCE-FULL-PATHS": "ios/project.yml" }, "unsafe-change"],
    [{ "INPUT_API-KEY": "" }, "missing-key"],
    [{ GITHUB_EVENT_NAME: "push" }, "full-suite-event"],
  ] as const) {
    const result = invoke({ ...inputs, ...extra });
    assert.equal(result.get("reason"), expected);
    assert.equal(result.trace, "");
  }
  write("src/Session.swift", 'let password = "placeholder"');
  const sensitive = invoke({ ...inputs, INPUT_HEAD: commit() });
  assert.equal(sensitive.get("reason"), "unsafe-change");
  assert.equal(sensitive.trace, "");
});

test("mixed PRs share only approved production hunks and run the union with edited files", (t) => {
  const edited = "Api.Tests/PartialTests.cs";
  const added = "Api.Tests/NewTests.cs";
  const { invoke, write, commit, inventory } = setup(t, edited);
  write("src/Api.cs", "public class Api {}");
  const base = commit();
  write("src/Api.cs", "public class Api { public int Limit => 5; }");
  write(edited, "PRIVATE_TEST_BODY edited");
  write(added, "PRIVATE_TEST_BODY added");
  write("docs/cart.md", "PRIVATE_TEST_BODY");
  write("docs/cart.png", Buffer.from([1, 0, 2]));
  write(".agents/skills/design/SKILL.md", "PRIVATE_TEST_BODY");
  write("ios/project.yml", "PRIVATE_TEST_BODY");
  write("ios/Tests/CartTests.swift", "PRIVATE_TEST_BODY");
  write("ios/Cart.swift", "PRIVATE_TEST_BODY".repeat(3000));
  const settings = {
    INPUT_BASE: base,
    INPUT_HEAD: commit(),
    INPUT_MODE: "select",
    INPUT_FRAMEWORK: "dotnet",
    "INPUT_DOTNET-RUNNER": "vstest",
    "INPUT_WORKING-DIRECTORY": "Api.Tests",
    "INPUT_ALLOW-EXPERIMENTAL": "true",
    "INPUT_SHARE-CODE-PATHS": "src",
    "INPUT_DOCUMENTATION-PATHS": "docs/**\n.agents/skills/**/SKILL.md",
    "INPUT_MANDATORY-TEST-PATHS": "Api.Tests/**/*.cs",
    "INPUT_MAX-CHANGED-LINES": "5",
    "INPUT_EXCLUDE-DIRECTORIES": "ios",
    "INPUT_ALWAYS-INCLUDE": "",
    "INPUT_MIN-TESTS": "1",
    SCORES: JSON.stringify({
      "App.Other.Selected": 0.9,
      "App.Cart.Existing": 0.8,
      "App.New.Zero": 0,
    }),
  };
  const cases = [
    { id: "App.Other.Selected", sourcePath: "Api.Tests/Other.cs" },
    { id: "App.Other.Unrelated", sourcePath: "Api.Tests/Other.cs" },
    { id: "App.Cart.Existing", sourcePath: edited },
    { id: "App.Cart.Low", sourcePath: edited },
    { id: "App.New.Zero", sourcePath: added },
  ];
  writeFileSync(inventory, JSON.stringify(cases));
  const { get, report, trace, summary } = invoke(settings);
  const { state } = JSON.parse(trace).request;
  assert.equal(state.code_withheld, false);
  assert.deepEqual(state.changed_paths, [added, edited, "src/Api.cs"]);
  assert.match(state.patch, /Limit => 5/);
  assert.doesNotMatch(state.patch, /Api\.Tests|SKILL|docs|ios/);
  assert.equal(get("reason"), "subset");
  assert.equal(get("changed-lines"), "5");
  assert.equal(report.additions, 3);
  assert.equal(report.deletions, 2);
  assert.equal(get("run-all"), "false");
  assert.equal(get("selected-count"), "4");
  assert.ok(get("selection"));
  assert.match(summary, /3 mandatory IDs/);
  assert.match(get("decision-message"), /Selected 4 of 5 VSTest IDs · 20% fewer/);
  assert.match(summary, /unique VSTest IDs/);
  assert.deepEqual(report.reasons["App.Cart.Existing"], ["changed-test", "above-threshold"]);
  assert.deepEqual(report.reasons["App.Cart.Low"], ["changed-test"]);
  assert.deepEqual(report.reasons["App.New.Zero"], ["changed-test"]);
  assert.deepEqual(
    new Set(JSON.parse(get("selected-tests"))),
    new Set(["App.Other.Selected", "App.Cart.Existing", "App.Cart.Low", "App.New.Zero"]),
  );
  assert.doesNotMatch(read(get("dotnet-settings-file")), /Unrelated/);
  assert.equal(invoke({ ...settings, INPUT_MODE: "shadow" }).get("reason"), "shadow");
  const withheld = invoke({ ...settings, "INPUT_SHARE-CODE-PATHS": "other" });
  assert.equal(withheld.get("reason"), "code-withheld");
  assert.equal(JSON.parse(withheld.trace).request.state.patch, undefined);
  for (const [extra, expected] of [
    [{ "INPUT_FORCE-FULL-PATHS": "ios/**" }, "unsafe-change"],
    [{ "INPUT_FORCE-FULL-PATHS": "docs/**" }, "unsafe-change"],
    [{ "INPUT_FORCE-FULL-PATHS": edited }, "unsafe-change"],
    [{ "INPUT_MANDATORY-TEST-PATHS": "../**" }, "invalid-mandatory-test-paths"],
    [{ "INPUT_DOCUMENTATION-PATHS": "/docs/**" }, "invalid-documentation-paths"],
  ] as const) {
    const result = invoke({ ...settings, ...extra });
    assert.equal(result.get("reason"), expected);
    assert.equal(result.trace, "");
  }
  for (const rows of [
    cases.map((c) => c.id),
    cases.slice(0, -1),
    [...cases, "App.Other.Unknown"],
  ]) {
    writeFileSync(inventory, JSON.stringify(rows));
    const result = invoke(settings);
    assert.equal(result.get("run-all"), "true");
    assert.equal(result.report.detail, "unmapped-test");
    assert.equal(result.trace, "");
  }
});

test("score-only rules leave eligible production changes selectable", (t) => {
  const { invoke } = setup(t);
  const { get, trace } = invoke({
    ...optedIn,
    INPUT_MODE: "select",
    INPUT_FRAMEWORK: "xcode",
    "INPUT_SCORE-ONLY-PATHS": "docs/**",
  });
  assert.equal(get("reason"), "subset");
  assert.match(JSON.parse(trace).request.state.patch, /let ttl=1800/);
});
test("the bundled Xcode selector rejects a raw slash only when it would emit that filter", (t) => {
  const { invoke, inventory } = setup(t);
  const raw = "AppTests/Cart/`loads /items`()";
  writeFileSync(
    inventory,
    JSON.stringify([A, B, { id: C, sourcePath: "Tests/SmokeTests.py" }, raw]),
  );
  const inputs = { ...optedIn, INPUT_MODE: "select", INPUT_FRAMEWORK: "xcode" };
  const safe = invoke(inputs);
  assert.equal(safe.get("reason"), "subset");
  assert.deepEqual(
    JSON.parse(read(safe.get("runner-args-file"))),
    [A, B, C].map((id) => `-only-testing:${id}`),
  );
  const unsafe = invoke({ ...inputs, SCORES: JSON.stringify({ [raw]: 0.99, [A]: 0.9 }) });
  assert.equal(unsafe.get("reason"), "unsafe-filter");
  assert.equal(unsafe.get("run-all"), "true");
});
test("bundled shadow and select with the actual Xcode consumer step and an external stub", (t) => {
  const { invoke, base, head, temp, root } = setup(t);
  const bin = join(temp, "bin");
  mkdirSync(bin);
  const runner = join(bin, "xcodebuild");
  writeFileSync(
    runner,
    "#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs'; writeFileSync(process.env.CAPTURE,JSON.stringify(process.argv.slice(2)))",
  );
  chmodSync(runner, 0o700);
  const step = parse(read("examples/xcode.yml")).jobs.tests.steps.at(-1).with;
  for (const mode of ["shadow", "select"]) {
    const capture = join(temp, mode);
    const { get, report, trace, summary } = invoke({
      ...optedIn,
      INPUT_MODE: mode,
      INPUT_FRAMEWORK: "xcode",
      PATH: `${bin}:${process.env.PATH}`,
      CAPTURE: capture,
    });
    assert.equal(existsSync(capture), false);
    assert.equal(get("reason"), mode === "shadow" ? "shadow" : "subset");
    assert.equal(get("total-count"), "4");
    assert.equal(get("proposed-count"), "3");
    assert.equal(get("proposed-reduction-percentage"), "25");
    assert.equal(get("selected-count"), mode === "shadow" ? "4" : "3");
    assert.equal(get("run-all"), String(mode === "shadow"));
    assert.equal(get("reduction-percentage"), mode === "shadow" ? "0" : "25");
    if (mode === "shadow") {
      assert.match(get("decision-message"), /Full suite · 0% reduction in inventory IDs/);
      assert.match(get("decision-message"), /Proposed 3 of 4 inventory IDs \(25% fewer\)/);
    }
    assert.equal(report.provider, "jev");
    assert.equal(report.runner, "xcode");
    assert.equal(report.version, 1);
    assert.deepEqual(report.revisions, { base, head });
    assert.deepEqual(report.proposedIds, [A, B, C]);
    assert.deepEqual(report.reasons[C], ["changed-test", "mandatory"]);
    assert.ok(report.proposedIds.every((id: string) => ids.includes(id)));
    assert.match(trace, /let ttl=1800/);
    assert.equal(report.codeContext, "production-diff");
    assert.equal(JSON.parse(trace).request.state.code_withheld, false);
    assert.match(summary, /25% fewer/);
    assert.doesNotMatch(summary, /AppTests/);
    assert.equal(statSync(get("report")).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(get("report"))).mode & 0o777, 0o700);
    if (mode === "select") {
      assert.deepEqual(JSON.parse(get("selected-tests")), [A, B, C]);
      assert.deepEqual(get("runner-args").split("\n"), JSON.parse(read(get("runner-args-file"))));
      assert.equal(read(get("selected-tests-file")), [A, B, C, ""].join("\n"));
      assert.equal(statSync(get("selected-tests-file")).mode & 0o777, 0o600);
    }
    const execute = (reference: string) => {
      execFileSync(process.execPath, [resolve("run/index.js")], {
        cwd: root,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          CAPTURE: capture,
          RUNNER_TEMP: temp,
          GITHUB_WORKSPACE: root,
          INPUT_FRAMEWORK: step.framework,
          INPUT_SELECTION: reference,
          INPUT_ARGS: step.args
            .replace("${{ env.DESTINATION }}", "id=fake value")
            .replace("${{ runner.temp }}", temp),
        },
      });
      assert.equal(existsSync(join(root, "INJECTED")), false);
      const args: string[] = JSON.parse(read(capture));
      assert.equal(args[0], "test-without-building");
      assert.ok(args.includes("id=fake value"));
      return args.filter((arg) => arg.startsWith("-only-testing:"));
    };
    assert.deepEqual(
      execute(get("selection")),
      mode === "shadow" ? [] : [A, B, C].map((id) => `-only-testing:${id}`),
    );
    assert.deepEqual(execute(""), []);
    assert.deepEqual(execute("invalid"), []);
    if (mode === "select") {
      assert.ok(!get("selection").includes("AppTests"));
      writeFileSync(get("runner-args-file"), '["-only-testing:other"]');
      assert.deepEqual(execute(get("selection")), []);
    }
  }
});
test("the companion ignores stale or mismatched filters, preserves argv and forwards failures", (t) => {
  const { invoke, root, temp } = setup(t);
  const { get } = invoke({ ...optedIn, INPUT_MODE: "select", INPUT_FRAMEWORK: "xcode" });
  const bin = join(temp, "bin");
  mkdirSync(bin);
  for (const program of ["xcodebuild", "cargo"]) {
    const path = join(bin, program);
    writeFileSync(
      path,
      `#!/usr/bin/env node
      console.log(JSON.stringify(process.argv.slice(2)));
      process.exitCode = Number(process.env.RESULT || 0);
    `,
    );
    chmodSync(path, 0o700);
  }
  const execute = (framework: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [resolve("run/index.js")], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GITHUB_WORKSPACE: root,
        INPUT_FRAMEWORK: framework,
        INPUT_SELECTION: get("selection"),
        ...extra,
      },
    });
  const failed = execute("xcode", { RESULT: "7" });
  assert.equal(failed.status, 7);
  assert.deepEqual(JSON.parse(failed.stdout), [
    "test-without-building",
    ...JSON.parse(read(get("runner-args-file"))),
  ]);
  const wrong = execute("rust");
  assert.deepEqual(JSON.parse(wrong.stdout), ["test", "--locked", "--offline", "--tests"]);
  mkdirSync(join(root, "nested"));
  assert.deepEqual(JSON.parse(execute("xcode", { "INPUT_WORKING-DIRECTORY": "nested" }).stdout), [
    "test-without-building",
  ]);
  execFileSync("git", ["commit", "--allow-empty", "-qm", "advance"], { cwd: root });
  assert.deepEqual(JSON.parse(execute("xcode").stdout), ["test-without-building"]);
  assert.equal(execute("unknown").status, 1);
});
test("code stays local by default, on partial grants and at directory boundaries", (t) => {
  const { invoke } = setup(t);
  for (const mode of ["shadow", "select"]) {
    for (const directories of ["", "src", "Tests", "s\nTests", "SRC\nTests"]) {
      const { get, report, trace } = invoke({
        ...optedIn,
        INPUT_MODE: mode,
        "INPUT_SHARE-CODE-PATHS": directories,
      });
      assert.equal(get("run-all"), "true");
      assert.equal(get("reason"), mode === "shadow" ? "shadow" : "code-withheld");
      assert.equal(report.codeContext, "paths-only");
      assert.deepEqual(report.proposedIds, [A, B, C]);
      assert.doesNotMatch(trace, /let ttl|3600|1800|diff --git/);
      const { request } = JSON.parse(trace);
      assert.deepEqual(request.state, {
        changed_paths: ["Tests/SmokeTests.py", "src/Session.swift"],
        code_withheld: true,
      });
      assert.ok(Object.values(request.questions).length === ids.length);
    }
  }
  for (const rule of [
    "../src",
    "/src",
    "C:/src",
    "src\\sub",
    "**",
    "src/**",
    "./",
    "src/../other",
    "src//lib",
  ]) {
    const { logs, trace } = invoke({ "INPUT_SHARE-CODE-PATHS": `Tests\nsrc\n${rule}` }, true);
    assert.match(logs, /share-code-paths/);
    assert.equal(trace, "");
  }
});
test("experimental selection requires an explicit opt-in even with approved code sharing", (t) => {
  const { invoke } = setup(t);
  for (const framework of ["auto", "xcode", "custom"]) {
    const settings = {
      INPUT_FRAMEWORK: framework,
      INPUT_MODE: "select",
      "INPUT_SHARE-CODE-PATHS": "src\nTests",
    };
    const { get, report, summary } = invoke(settings);
    assert.equal(get("reason"), "experimental-runner");
    assert.equal(get("run-all"), "true");
    assert.equal(get("runner-tier"), "experimental");
    assert.equal(report.runnerTier, "experimental");
    assert.equal(report.inventorySource, "file");
    assert.equal(report.allowExperimental, false);
    assert.equal(report.fallback, "experimental-runner");
    assert.deepEqual(report.proposedIds, [A, B, C]);
    assert.match(summary, /experimental-runner/);
    assert.equal(invoke({ ...settings, ...optedIn }).get("reason"), "subset");
    assert.equal(invoke({ ...settings, ...optedIn, INPUT_MODE: "shadow" }).get("run-all"), "true");
  }
  const invalid = invoke({ "INPUT_ALLOW-EXPERIMENTAL": "yes" }, true);
  assert.match(invalid.logs, /allow-experimental/);
  assert.equal(invalid.trace, "");
});
test("a custom list command cannot bypass code sharing or experimental consent", (t) => {
  const { invoke } = setup(t);
  const settings = {
    INPUT_MODE: "select",
    "INPUT_TESTS-FILE": "",
    "INPUT_LIST-COMMAND": "cat ../tests.json",
  };
  const preview = invoke({ ...settings, "INPUT_SHARE-CODE-PATHS": "src\nTests" });
  assert.equal(preview.get("reason"), "experimental-runner");
  assert.equal(preview.report.inventorySource, "command");
  assert.equal(preview.get("run-all"), "true");
  const local = invoke({ ...settings, "INPUT_ALLOW-EXPERIMENTAL": "true" });
  assert.equal(local.get("reason"), "code-withheld");
  assert.equal(local.get("run-all"), "true");
  assert.doesNotMatch(local.trace, /let ttl/);
  const filtered = invoke({ ...settings, ...optedIn });
  assert.equal(filtered.get("reason"), "subset");
  assert.equal(filtered.get("runner"), "custom");
  assert.deepEqual(JSON.parse(filtered.get("selected-tests")), [A, B, C]);
});
test("push and merge queue runs bypass discovery and scoring even with a base and credentials", (t) => {
  const { invoke, root } = setup(t);
  for (const event of ["push", "merge_group"]) {
    for (const mode of ["shadow", "select"]) {
      const marker = join(root, "unexpected-discovery");
      const { get, report, trace, logs } = invoke({
        ...optedIn,
        INPUT_MODE: mode,
        GITHUB_EVENT_NAME: event,
        "INPUT_TESTS-FILE": "",
        "INPUT_LIST-COMMAND": "touch unexpected-discovery",
      });
      assert.equal(get("reason"), "full-suite-event");
      assert.equal(get("changed-lines"), "");
      assert.equal(report.changedLines, null);
      assert.match(get("decision-message"), /Full suite · 0% reduction in inventory IDs/);
      assert.match(logs, /::notice/);
      assert.equal(get("run-all"), "true");
      assert.equal(report.revisions, null);
      assert.equal(existsSync(marker), false);
      assert.equal(trace, "");
      assert.doesNotMatch(logs, /::warning/);
    }
  }
});
test("no executable subset for full proposals, zero signal, failed discovery, bad history or API failure", (t) => {
  const { invoke, head } = setup(t);
  const cases: [string, NodeJS.ProcessEnv][] = [
    ["missing-key", { "INPUT_API-KEY": "" }],
    ["force-full", { "INPUT_FORCE-FULL": "true" }],
    ["untrusted-pr", { GITHUB_EVENT_NAME: "workflow_run" }],
    ["untrusted-pr", { GITHUB_EVENT_NAME: "issue_comment" }],
    [
      "discovery-environment",
      { "INPUT_TESTS-FILE": "", INPUT_FRAMEWORK: "go", GOFLAGS: "-tags=integration" },
    ],
    [
      "discovery-environment",
      { "INPUT_TESTS-FILE": "", INPUT_FRAMEWORK: "pytest", PYTHONPATH: "modules" },
    ],
    [
      "discovery-environment",
      {
        "INPUT_TESTS-FILE": "",
        INPUT_FRAMEWORK: "rust",
        CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: "--cfg extended",
      },
    ],
    ["ambiguous-jest-inventory", { INPUT_FRAMEWORK: "jest" }],
    ["api-error", { BROKEN: "partial" }],
    ["api-error", { BROKEN: "auth" }],
    ["git-unavailable", { INPUT_BASE: "absent" }],
    ["empty-diff", { INPUT_BASE: head }],
    ["unsafe-change", { "INPUT_FORCE-FULL-PATHS": "src/**" }],
    ["unsafe-change", { "INPUT_FORCE-FULL-PATHS": "./src/**" }],
    ["unsafe-change", { "INPUT_FORCE-FULL-PATHS": "src/" }],
    ["invalid-force-full-paths", { "INPUT_FORCE-FULL-PATHS": "../infra/**" }],
    ["invalid-force-full-paths", { "INPUT_FORCE-FULL-PATHS": "/src/**" }],
    [
      "discovery-failed",
      { "INPUT_TESTS-FILE": "", "INPUT_LIST-COMMAND": "echo PRIVATE_COMMAND_OUTPUT >&2\nexit 1" },
    ],
    ["minimum-covers-all", { "INPUT_MIN-TESTS": "10" }],
    ["no-signal", { SCORES: JSON.stringify(Object.fromEntries(ids.map((id) => [id, 0]))) }],
    ["all-selected", { SCORES: JSON.stringify({ ...scores, [B]: 0.8, [D]: 0.7 }) }],
  ];
  for (const [reason, env] of cases) {
    const { get, trace, logs } = invoke({ INPUT_MODE: "select", ...env });
    assert.equal(get("reason"), reason);
    assert.ok(get("decision-message").includes(reason));
    assert.match(get("decision-message"), /0% reduction in inventory IDs/);
    if (reason === "unsafe-change") {
      assert.equal(get("reason-detail"), "force-full-path");
      assert.match(logs, /A changed path matched force-full-paths/);
    }
    assert.equal(get("run-all"), "true");
    assert.equal(get("proposed-count"), reason === "all-selected" ? "4" : "");
    if (!["api-error", "no-signal", "all-selected"].includes(reason)) assert.equal(trace, "");
    if (!["force-full", "all-selected"].includes(reason)) assert.match(logs, /::warning/);
  }
  assert.match(invoke({ INPUT_THRESHOLD: "nonsense" }, true).logs, /threshold/);
  assert.match(
    invoke({ "INPUT_TESTS-FILE": "", INPUT_FRAMEWORK: "vitest", CI: "offline-secret" }, true).logs,
    /API key in discovery variables/,
  );
  assert.match(invoke({ GITHUB_OUTPUT: "" }, true).logs, /Unable to publish/);
});
test("large subset is file-backed and complete across multiple batches", (t) => {
  const { invoke, inventory } = setup(t);
  const rows = Array.from(
    { length: 500 },
    (_, i) => `AppTests/All/a very long example identifier ${i}`,
  );
  writeFileSync(
    inventory,
    JSON.stringify([...rows, D, { id: C, sourcePath: "Tests/SmokeTests.py" }]),
  );
  const { get, report } = invoke({
    ...optedIn,
    INPUT_MODE: "select",
    "INPUT_ALWAYS-INCLUDE": "AppTests/All/**",
  });
  assert.equal(get("run-all"), "false");
  assert.equal(get("selected-tests"), "");
  assert.equal(get("selected-count"), "501");
  assert.ok(report.scoring.requests > 1);
  assert.deepEqual(read(get("selected-tests-file")).split("\n"), [...rows.sort(), C, ""]);
});

test("a single missed failure counts even on a red subset, and passing PRs earn no evidence", (t) => {
  const { invoke, head, temp } = setup(t);
  const { get } = invoke();
  const file = join(temp, "failures.json");
  const audit = (
    reproducible: string[],
    sha = head,
    unexplained: string[] = [],
    complete = true,
  ) => {
    writeFileSync(
      file,
      JSON.stringify({
        head: sha,
        configuration: "cfg",
        complete,
        reproducible,
        unexplained,
        flaky: [C],
      }),
    );
    return JSON.parse(
      execFileSync(process.execPath, ["examples/audit.mjs", get("report"), "cfg", file], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  };
  assert.deepEqual(audit([D]), {
    runner: "custom",
    inventorySource: "file",
    codeContext: "paths-only",
    failingPR: true,
    missedFailingPR: true,
    reproducible: 1,
    missedReproducible: 1,
    unexplained: 0,
    missedUnexplained: 0,
    flaky: 1,
    missedFlaky: 0,
  });
  assert.equal(audit([A, D]).missedFailingPR, true);
  assert.equal(audit([A]).missedFailingPR, false);
  assert.equal(audit([]).failingPR, false);
  assert.equal(audit([], head, [D]).missedFailingPR, true);
  assert.equal(audit([A], head, [D]).missedUnexplained, 1);
  assert.throws(() => audit([D], head, [D]));
  assert.throws(() => audit([A], head, [], false));
  assert.throws(() => audit([D], "wrong"));
  assert.throws(() => audit(["not in inventory"]));
  const report = JSON.parse(read(get("report")));
  delete report.scores[A];
  report.reasons[A] = ["conditional"];
  writeFileSync(get("report"), JSON.stringify(report));
  assert.equal(audit([A]).missedFailingPR, false);
  writeFileSync(get("report"), JSON.stringify({ ...report, reason: "unsafe-filter" }));
  assert.throws(() => audit([A]));
});
test("the bundle emits native argument data only for a safe effective subset", (t) => {
  const { invoke } = setup(t);
  const inputs = { ...optedIn, INPUT_FRAMEWORK: "xcode", INPUT_MODE: "select" };
  const { get, report } = invoke(inputs);
  assert.equal(report.runner, "xcode");
  assert.deepEqual(
    JSON.parse(read(get("runner-args-file"))),
    [A, B, C].map((id) => `-only-testing:${id}`),
  );
  assert.equal(invoke({ ...inputs, INPUT_MODE: "shadow" }).get("runner-args-file"), "");
  const unsafe = invoke({ ...inputs, INPUT_FRAMEWORK: "vitest" });
  assert.equal(unsafe.get("reason"), "unsafe-filter");
  assert.equal(unsafe.get("runner-args-file"), "");
});
test("bracketed repository paths match exact and wildcard rules without disclosing test bodies", (t) => {
  const path = "app/[slug]/cart.ts";
  const { invoke, inventory } = setup(t, path);
  for (const rule of [
    path,
    "./app/[slug]/**",
    "app/[slug]/",
    "**/[slug]/*.ts",
    "app/[slug]/[a-z]*.ts",
  ]) {
    const full = invoke({ "INPUT_FORCE-FULL-PATHS": rule });
    assert.equal(full.report.detail, "force-full-path");
    assert.equal(full.trace, "");
    const mapped = invoke({ "INPUT_TEST-PATHS": rule });
    assert.ok(mapped.report.reasons[C].includes("changed-test"));
  }
  writeFileSync(inventory, JSON.stringify(ids));
  const blocked = invoke({ "INPUT_TEST-PATHS": "app/[slug]/**" });
  assert.equal(blocked.report.detail, "unmapped-test");
  assert.equal(blocked.trace, "");
});
test("mixed literal routes and extension classes keep test bodies out of scoring", (t) => {
  for (const [path, rule] of [
    ["app/[[...slug]]/cart.ts", "app/[[...slug]]/*.[jt]s"],
    ["app/[id].js", "app/[id].[jt]s"],
  ] as const) {
    const { invoke } = setup(t, path);
    const forced = invoke({ "INPUT_FORCE-FULL-PATHS": rule });
    assert.equal(forced.report.detail, "force-full-path");
    assert.equal(forced.trace, "");
    const mapped = invoke({ "INPUT_TEST-PATHS": rule });
    assert.ok(mapped.report.reasons[C].includes("changed-test"));
  }
});
test("supplied source mappings cannot exclude cross-file test dependents", (t) => {
  for (const ext of [
    "java",
    "kt",
    "kts",
    "go",
    "rb",
    "php",
    "scala",
    "dart",
    "m",
    "mm",
    "c",
    "cc",
    "cpp",
    "h",
    "hpp",
  ]) {
    const { invoke } = setup(t, `tests/Reusable.${ext}`);
    const { report, trace } = invoke();
    assert.equal(report.detail, "shared-test-source", ext);
    assert.equal(report.runAll, true);
    assert.equal(trace, "");
  }
});
test("unmatched path rules warn by number and never expose the paths", (t) => {
  const { invoke } = setup(t);
  const { logs, report } = invoke({
    "INPUT_FORCE-FULL-PATHS": "PRIVATE_MISSING/**",
    "INPUT_TEST-PATHS": "Tests/**\nPRIVATE_OTHER/**",
  });
  assert.deepEqual(report.unmatchedPaths, { "test-paths": [2], "force-full-paths": [1] });
  assert.match(logs, /::warning::.*test-paths/);
  assert.match(logs, /::warning::.*force-full-paths/);
  assert.doesNotMatch(logs, /PRIVATE_MISSING|PRIVATE_OTHER/);
});
test("unmatched mandatory rules warn without printing names or patterns", (t) => {
  const { invoke } = setup(t);
  const { logs, report } = invoke({ "INPUT_ALWAYS-INCLUDE": `${C}\nPRIVATE_UNMATCHED_RULE` });
  assert.deepEqual(report.unmatchedAlways, [2]);
  assert.ok(report.reasons[C].includes("mandatory"));
  assert.match(logs, /::warning::.*always-include/);
  assert.doesNotMatch(logs, /PRIVATE_UNMATCHED_RULE/);
});
test("test-paths normalization prevents scoring custom test bodies and rejects invalid paths", (t) => {
  const { invoke, inventory } = setup(t, "probes/Cart.py");
  for (const rule of ["./probes/**", "probes/", "./probes/"]) {
    for (const mode of ["shadow", "select"]) {
      const inputs = { "INPUT_TEST-PATHS": rule, INPUT_MODE: mode };
      writeFileSync(inventory, JSON.stringify(ids));
      const unmapped = invoke(inputs);
      assert.equal(unmapped.report.detail, "unmapped-test");
      assert.equal(unmapped.trace, "");
      assert.equal(unmapped.get("run-all"), "true");
      writeFileSync(inventory, JSON.stringify([A, B, { id: D, sourcePath: "probes/Cart.py" }, C]));
      const mapped = invoke(inputs);
      assert.ok(mapped.report.reasons[D].includes("changed-test"));
      assert.ok(mapped.trace);
    }
  }
  for (const rule of [
    "../probes/**",
    "/probes/**",
    "C:/probes/**",
    "./C:/probes/**",
    "probes\\**",
  ]) {
    const invalid = invoke({ "INPUT_TEST-PATHS": rule });
    assert.equal(invalid.get("reason"), "invalid-test-paths");
    assert.equal(invalid.trace, "");
    assert.equal(invalid.get("run-all"), "true");
    assert.match(invalid.logs, /::warning/);
  }
});
test("ambiguous Vitest filters never publish executable arguments from a supplied inventory", (t) => {
  const { invoke, inventory } = setup(t, "tests/cart.test.ts");
  const id = "tests/cart.test.ts:4";
  writeFileSync(
    inventory,
    JSON.stringify([
      { id, sourcePath: "tests/cart.test.ts" },
      "legacy/tests/cart.test.ts:8",
      "other.test.ts:1",
    ]),
  );
  for (const mode of ["shadow", "select"]) {
    const { get, report } = invoke({
      INPUT_MODE: mode,
      INPUT_FRAMEWORK: "vitest",
      "INPUT_MIN-TESTS": "1",
      "INPUT_ALWAYS-INCLUDE": "",
      SCORES: JSON.stringify({ [id]: 0.9 }),
    });
    assert.deepEqual(report.proposedIds, [id]);
    assert.equal(get("reason"), "unsafe-filter");
    assert.equal(get("run-all"), "true");
  }
});
test("a mapped Swift or C# edit requests a full suite in either mode, even with custom paths", (t) => {
  for (const path of ["Tests/CartTests.swift", "checks/Cart.cs"]) {
    const { invoke } = setup(t, path);
    for (const mode of ["shadow", "select"]) {
      const result = invoke({ INPUT_MODE: mode, "INPUT_TEST-PATHS": "./checks/**" });
      assert.equal(result.get("run-all"), "true");
      assert.equal(result.report.detail, "shared-test-source");
      assert.equal(result.trace, "");
    }
  }
});
test("Swift argument labels and authentication test titles survive both preflight checks", (t) => {
  const { invoke, inventory } = setup(t);
  const names = ["Auth/Login/login(token:)", "Basic Operations", "rejects bearer tokens"];
  writeFileSync(
    inventory,
    JSON.stringify([...names, A, { id: C, sourcePath: "Tests/SmokeTests.py" }]),
  );
  const result = invoke({ ...optedIn, INPUT_MODE: "select" });
  assert.equal(result.get("reason"), "subset");
  for (const name of names) assert.ok(result.trace.includes(name));
});
test("Secretlint catches vendor credentials in test names before any scoring request", (t) => {
  const { invoke, inventory } = setup(t);
  const secret = "lin_api_" + "1xArqX2b3".repeat(4);
  writeFileSync(
    inventory,
    JSON.stringify([{ id: A, name: secret }, B, { id: C, sourcePath: "Tests/SmokeTests.py" }, D]),
  );
  for (const mode of ["shadow", "select"]) {
    const result = invoke({ INPUT_MODE: mode });
    assert.equal(result.get("reason"), "unsafe-change");
    assert.equal(result.trace, "");
    assert.ok(!(result.logs + result.summary + JSON.stringify(result.report)).includes(secret));
  }
});
test("pytest publishes an argument file with literal node IDs in collection order", (t) => {
  const { invoke, inventory } = setup(t);
  const ids = ["nested/test_a.py::test_z[a/b c]", "nested/test_a.py::test_a"];
  writeFileSync(
    inventory,
    JSON.stringify([
      { id: ids[0], sourcePath: "Tests/SmokeTests.py" },
      ids[1],
      "nested/test_a.py::test_other",
    ]),
  );
  const { get } = invoke({
    ...optedIn,
    INPUT_FRAMEWORK: "pytest",
    INPUT_MODE: "select",
    "INPUT_MIN-TESTS": "1",
    SCORES: JSON.stringify({ [String(ids[1])]: 0.9 }),
  });
  assert.equal(get("reason"), "subset");
  const argument = JSON.parse(get("filter"));
  assert.equal(argument[0], "@");
  assert.equal(read(argument.slice(1)), [...ids, ""].join("\n"));
  assert.equal(get("dotnet-filter"), "");
  assert.equal(get("dotnet-settings-file"), "");
});

test("VSTest exports one expression and a private settings file, even over the argv limit", (t) => {
  const { invoke, inventory } = setup(t);
  const id = "Tests.Cart.Quantity(1,2)";
  const mapped = { id, sourcePath: "Tests/SmokeTests.py" };
  const inputs = {
    ...optedIn,
    INPUT_FRAMEWORK: "dotnet",
    "INPUT_DOTNET-RUNNER": "vstest",
    INPUT_MODE: "select",
    SCORES: JSON.stringify({ [id]: 0.9 }),
  };
  writeFileSync(inventory, JSON.stringify([mapped, "Tests.Cart.Generic<T>", "Tests.Cart.Other"]));
  const { get } = invoke(inputs);
  assert.equal(get("runner"), "vstest");
  assert.equal(
    get("dotnet-filter"),
    "FullyQualifiedName=Tests.Cart.Quantity\\(1,2\\)|FullyQualifiedName=Tests.Cart.Generic<T>",
  );
  const settings = get("dotnet-settings-file");
  assert.equal(get("filter"), settings);
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  assert.ok(
    read(settings).includes(
      "<TestCaseFilter>" + get("dotnet-filter").replace("<T>", "&lt;T&gt;") + "</TestCaseFilter>",
    ),
  );
  assert.match(read(settings), /<TreatNoTestsAsError>true/);
  const custom = invoke({ ...inputs, "INPUT_DOTNET-RUNNER": "auto" });
  assert.equal(custom.get("runner"), "custom");
  assert.equal(custom.get("selection"), "");
  assert.equal(custom.get("dotnet-settings-file"), "");
  const mtp = invoke({ ...inputs, "INPUT_DOTNET-RUNNER": "mtp" });
  assert.equal(mtp.get("runner"), "mtp");
  assert.equal(mtp.get("dotnet-filter"), "");
  assert.equal(mtp.get("dotnet-settings-file"), "");
  const many = Array.from(
    { length: 1000 },
    (_, i) => `Tests.Cart.Selection${i}_${"word".repeat(20)}`,
  );
  writeFileSync(inventory, JSON.stringify([mapped, ...many, "Tests.Cart.Other"]));
  const large = invoke({
    ...inputs,
    "INPUT_MIN-TESTS": "1",
    "INPUT_ALWAYS-INCLUDE": "Tests.Cart.Selection*",
  });
  assert.equal(large.get("reason"), "subset");
  assert.equal(large.get("dotnet-filter"), "");
  const path = large.get("dotnet-settings-file");
  assert.deepEqual(JSON.parse(read(large.get("runner-args-file"))), [`--Settings:${path}`]);
  const xml = read(path);
  assert.ok(Buffer.byteLength(xml) > 96000);
  assert.equal(xml.split("FullyQualifiedName=").length - 1, 1001);
  assert.doesNotMatch(xml, /Cart.Other/);
  writeFileSync(inventory, JSON.stringify([mapped, "Tests.Cart.A|B", "Tests.Cart.Other"]));
  assert.equal(invoke(inputs).get("reason"), "unsafe-filter");
  writeFileSync(inventory, JSON.stringify([mapped, id.toLowerCase(), "Tests.Cart.Other"]));
  assert.equal(invoke(inputs).get("reason"), "discovery-failed");
});
test("the Action omits documentation keys and still blocks Docker credentials before scoring", (t) => {
  const bundle = read("dist/index.js");
  assert.doesNotMatch(bundle, /SWMKEY-1-[A-Za-z0-9+/]{43}|shp(?:ss|at|ca|pa)_[A-Za-z0-9]{32,64}/);
  const { inventory, invoke } = setup(t);
  const ids = JSON.parse(read(inventory));
  ids.push(`SWMKEY-1-${"r1CxTyPt".repeat(6).slice(0, 43)}`);
  writeFileSync(inventory, JSON.stringify(ids));
  const { get, trace } = invoke();
  assert.equal(get("reason"), "unsafe-change");
  assert.equal(trace, "");
});
