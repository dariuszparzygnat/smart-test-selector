import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigurationError } from "../src/config.ts";
import { AmbiguousXcode, discover, normalize, xcodeArgs } from "../src/discovery.ts";
import { run, childEnvironment, maxInventory } from "../src/runtime.ts";
import { config, fixture } from "./helpers.ts";

test("strict configuration, no source guessing", () => {
  assert.equal(config().threshold, 0.4);
  assert.equal(config().min, 10);
  assert.equal(config().mode, "shadow");
  assert.equal(config({ model: "jev-1.14.0" }).model, "jev-1.14.0");
  for (const bad of [
    { threshold: "1.01" },
    { threshold: "0e2" },
    { threshold: "NaN" },
    { "min-tests": "1.0" },
    { "min-tests": "0" },
    { "force-full": "yes" },
    { mode: "run" },
    { analysis: "bodies" },
    { framework: "custom" },
    { framework: "other" },
    { base: "--help" },
    { head: "refs/../heads" },
    { workspace: "W", project: "P" },
    { xctestrun: "A.xctestrun", scheme: "A", destination: "D" },
    { xctestrun: "foo" },
    { "tests-file": "x", "list-command": "y" },
    { "tests-file": "x", scheme: "Y" },
    { "jest-inventory": "files", framework: "jest" },
    { "jest-inventory": "names", framework: "vitest", "tests-file": "x" },
    { "jest-inventory": "auto", framework: "jest", "tests-file": "x" },
    { framework: "xcode", "list-command": "y" },
    { "working-directory": "../x" },
    { scheme: "-help" },
  ]) {
    assert.throws(() => config(bad), ConfigurationError);
  }
});
test("real flat enumeration, multiple plans, two-part and nested IDs", () => {
  const sample = JSON.parse(readFileSync("tests/fixtures/flat.json", "utf8"));
  sample.values.push({
    enabledTests: [
      { identifier: "UITests/login()" },
      { identifier: "UITests/Links/表示/opens(_:)" },
    ],
    disabledTests: [{ identifier: "UITests/disabled" }],
  });
  const raw = JSON.stringify(sample);
  assert.deepEqual(
    normalize(raw, true).map((x) => x.id),
    [
      "ProbeTests/Classic/testAnswer()",
      "ProbeTests/Modern/answer()",
      "ProbeTests/Modern/parameter(_:)",
      "UITests/Links/表示/opens(_:)",
      "UITests/login()",
    ],
  );
  for (const broken of [
    { ...sample, errors: [{ message: "partial" }] },
    { values: [...sample.values, {}] },
    { values: [{ enabledTests: [{ identifier: "A/B" }], errors: ["incomplete"] }] },
    { values: [{ enabledTests: [{ name: "only" }] }] },
  ])
    assert.throws(() => normalize(JSON.stringify(broken), true));
  assert.throws(() => normalize('["A/B"]', true));
});
test("records and line IDs preserve exact identity without accepting arbitrary logs", () => {
  const id = "Suite/🔥/a b('x';$(exit 1))*[1]  ";
  assert.deepEqual(
    normalize(`${id}\r\n${id}\r\n`).map((t) => t.id),
    [id],
  );
  const rows = [
    { id: "1", name: id, sourcePath: "Tests/A.swift" },
    { id: "2", name: id },
  ];
  assert.deepEqual(
    normalize(JSON.stringify(rows)).map((t) => t.id),
    ["1", "2"],
  );
  assert.equal(normalize('["Z","Z","A"]').length, 2);
  for (const raw of [
    "",
    "[]",
    "A/B\n\nA/B",
    "A/B\n1 test collected in 0.3s",
    "Listing tests:\nA/B",
    "A/B\nbacktrace",
    "[",
    "[1]",
    '["x\\ny"]',
    '["x\\u0000"]',
    '[{"id":"a","sourcePath":"../a"}]',
    '[{"id":"z","name":"a"},"z"]',
    '[{"id":"a","body":"x"}]',
    '[{"id":"a","group":"x"},{"id":"a","group":"y"}]',
    '[{"id":"a","group":123}]',
    "a/".repeat(4096),
    "x".repeat(maxInventory + 1),
  ])
    assert.throws(() => normalize(raw));
});
test("file-only inventory under workspace or runner temp, refusals for escapes and bad bytes", async (t) => {
  const { root, temp, write } = fixture(t);
  const dir = join(temp, "out");
  mkdirSync(dir);
  write("web/a.json", '["a","b"]');
  const load = (file: string, work = "web") =>
    discover(config({ "tests-file": file, "working-directory": work }), root, temp, dir, async () =>
      assert.fail("no child"),
    );
  assert.equal((await load("a.json")).length, 2);
  const path = join(temp, "file");
  writeFileSync(path, "A/B");
  assert.equal((await load(path)).length, 1);
  symlinkSync(path, join(root, "web", "link"));
  symlinkSync(dir, join(root, "escape"));
  for (const p of ["link", "../../file", "/etc/passwd", "missing", "../web"])
    await assert.rejects(load(p));
  await assert.rejects(load("a.json", "escape"), ConfigurationError);
  write("web/bad", Buffer.from([65, 47, 255]));
  await assert.rejects(load("bad"));
});
test("trusted inline, multiline and external commands, limits and minimal environment", async (t) => {
  const { root, temp, write } = fixture(t);
  write("ci/list.sh", "#!/bin/bash\necho 'A/B'\n");
  chmodSync(join(root, "ci/list.sh"), 0o700);
  const load = (command: string) =>
    discover(config({ "list-command": command }), root, temp, temp, run, {});
  assert.deepEqual(
    (await load("echo 'A/B'")).map((x) => x.id),
    ["A/B"],
  );
  await load('echo "diagnostic" >&2\nprintf \'["A","B"]\'');
  await load("./ci/list.sh");
  await assert.rejects(load("echo 'A/B'; exit 2"));
  await assert.rejects(load("false | echo A/B"));
  await assert.rejects(run("/bin/bash", ["-c", "sleep 10"], root, 64, 30));
  await assert.rejects(run("/bin/bash", ["-c", "echo invalid"], root, 3));
  const env = childEnvironment({
    PATH: "ok",
    "INPUT_API-KEY": "private",
    GITHUB_TOKEN: "private",
    GITHUB_OUTPUT: "private",
    GITHUB_ENV: "private",
    AWS_ACCESS_KEY_ID: "private",
    BASH_ENV: "private",
  });
  assert.equal(env.PATH, "ok");
  assert.ok(!JSON.stringify(env).includes("private"));
});
test("native invocation uses arrays with enumeration flags even if input contains spaces", async (t) => {
  const { root, temp, write } = fixture(t);
  const args = await xcodeArgs(
    config({
      workspace: "My App.xcworkspace",
      scheme: "My App",
      "test-plan": "UI Plan",
      destination: "id=a",
      "derived-data-path": "a b",
    }).xcode,
    root,
    "target",
    run,
  );
  assert.deepEqual(args, [
    "test-without-building",
    "-enumerate-tests",
    "-test-enumeration-style",
    "flat",
    "-test-enumeration-format",
    "json",
    "-test-enumeration-output-path",
    "target",
    "-workspace",
    "My App.xcworkspace",
    "-scheme",
    "My App",
    "-derivedDataPath",
    "a b",
    "-testPlan",
    "UI Plan",
    "-destination",
    "id=a",
  ]);
  assert.deepEqual(
    (
      await xcodeArgs(
        config({ xctestrun: "A.xctestrun", destination: "id=b" }).xcode,
        root,
        "target",
        run,
      )
    ).slice(-4),
    ["-xctestrun", "A.xctestrun", "-destination", "id=b"],
  );
  const traces: string[][] = [];
  write("Package.swift", "");
  const found = await discover(config(), root, temp, temp, async (program, args) => {
    assert.equal(program, "xcodebuild");
    traces.push(args);
    if (args.includes("-list")) return '{"workspace":{"schemes":["Probe"]}}';
    if (args.includes("-showdestinations"))
      return "{ platform:iOS Simulator, id:ABC-123, name:Example }";
    writeFileSync(join(temp, "enumeration.json"), readFileSync("tests/fixtures/flat.json"));
    return "";
  });
  assert.equal(found.length, 3);
  assert.deepEqual(traces.at(-1)?.slice(-4), ["-scheme", "Probe", "-destination", "id=ABC-123"]);
  await assert.rejects(
    xcodeArgs(config().xcode, root, "target", async () => '{"project":{"schemes":["one","two"]}}'),
    AmbiguousXcode,
  );
  await assert.rejects(
    xcodeArgs(
      config({ scheme: "A" }).xcode,
      root,
      "target",
      async () => "platform:macOS, id:abc,\nplatform:macOS, id:def,",
    ),
    AmbiguousXcode,
  );
  write("Other.xcodeproj/file", "");
  await assert.rejects(xcodeArgs(config().xcode, root, "target", run), AmbiguousXcode);
});
