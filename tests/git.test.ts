import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  changes,
  lineStats,
  context,
  evidence,
  refineChangedTests,
  checkCheckout,
  event,
  sensitive,
  revisions,
  UnsafeChange,
  Untrusted,
} from "../src/git.ts";
import { run } from "../src/runtime.ts";
import { select } from "../src/action.ts";
import { config, fixture } from "./helpers.ts";

test("diverged PR head uses merge base, multi-commit change, actual merge uses parent one", async (t) => {
  const { root, git, write, commit, temp, env } = fixture(t);
  write("Sources/old name.swift", "let old = 1\n");
  write("Sources/deleted.swift", "let gone = 2\n");
  const common = commit();
  git("switch", "-qc", "feature");
  git("mv", "Sources/old name.swift", "Sources/new name.swift");
  write("Sources/other.swift", "let mapped = 2\n");
  commit();
  rmSync(join(root, "Sources/deleted.swift"));
  const head = commit();
  git("switch", "-q", "trunk");
  write("README.md", "unrelated");
  const base = commit();
  git("switch", "-q", "feature");
  const file = join(temp, "event.json");
  const repo = { fork: false, full_name: "test/repo" };
  writeFileSync(
    file,
    JSON.stringify({ pull_request: { head: { sha: head, repo }, base: { sha: base, repo } } }),
  );
  const pr = await event({ ...env, GITHUB_EVENT_PATH: file, GITHUB_EVENT_NAME: "pull_request" });
  assert.ok(pr);
  const endpoints = await revisions(run, root, config(), pr);
  assert.deepEqual(endpoints, { base: common, head });
  const changed = await changes(run, root, endpoints, config());
  assert.deepEqual(changed, [
    { paths: ["Sources/deleted.swift"], status: "D" },
    { paths: ["Sources/old name.swift", "Sources/new name.swift"], status: "R" },
    { paths: ["Sources/other.swift"], status: "A" },
  ]);
  assert.deepEqual(await lineStats(run, root, endpoints, changed), {
    additions: 1,
    deletions: 1,
    changedLines: 2,
  });
  const { patch } = await context(run, root, endpoints, changed, evidence(changed, []).production);
  assert.match(patch, /-let gone/);
  assert.match(patch, /\+let mapped/);
  assert.doesNotMatch(patch, /unrelated/);
  await assert.rejects(
    changes(run, root, endpoints, config({ "force-full-paths": "**/old*" })),
    UnsafeChange,
  );
  git("switch", "-q", "trunk");
  await assert.rejects(revisions(run, root, config(), pr));
  git("merge", "--no-ff", "-qm", "synthetic", "feature");
  const merge = git("rev-parse", "HEAD");
  assert.deepEqual(await revisions(run, root, config(), { ...pr, base: common, merge }), {
    base,
    head: merge,
  });
  await assert.rejects(revisions(run, root, config(), { ...pr, head: common, merge }));
  assert.deepEqual(await revisions(run, root, config({ base: "trunk", head: "HEAD" })), {
    base: merge,
    head: merge,
  });
  await assert.rejects(revisions(run, root, config({ base, head })));
  await assert.rejects(revisions(run, root, config({ base: "missing" })));
  await assert.rejects(revisions(run, root, config()));
});
test("fork, missing provenance, privileged PR events, force and missing key bypass command and scoring", async (t) => {
  const { env, temp } = fixture(t);
  const file = join(temp, "event.json");
  const deps = {
    env: { ...env, GITHUB_EVENT_PATH: file, GITHUB_EVENT_NAME: "pull_request" },
    now: () => 1,
    score: async () => assert.fail(),
    run: async () => assert.fail(),
  };
  for (const repo of [
    null,
    { fork: true, full_name: "external/repo" },
    { fork: false, full_name: "different" },
  ]) {
    writeFileSync(
      file,
      JSON.stringify({
        pull_request: { head: { repo }, base: { repo: { full_name: "org/repo" } } },
      }),
    );
    assert.equal(
      (await select(config({ base: "trunk" }), "synthetic-key", deps)).decision.reason,
      "untrusted-pr",
    );
  }
  await assert.rejects(event({ GITHUB_EVENT_NAME: "pull_request_target" }), Untrusted);
  assert.equal((await select(config(), "", deps)).decision.reason, "missing-key");
  assert.equal(
    (await select(config({ "force-full": "true" }), "synthetic-key", deps)).decision.reason,
    "force-full",
  );
});
test("changed line limits are positive safe integers", () => {
  assert.equal(config().maxChangedLines, 500);
  assert.equal(config({ "max-changed-lines": " 1000 " }).maxChangedLines, 1000);
  for (const value of ["0", "-1", "3.5", "1e2", "NaN", "9007199254740992"])
    assert.throws(() => config({ "max-changed-lines": value }), /max-changed-lines/);
});
test("incomplete or inconsistent numstat data cannot bypass the line limit", async () => {
  const rev = { base: "a", head: "b" };
  const changed = [{ paths: ["file.ts"], status: "M" }];
  for (const raw of [
    "",
    "1\t1\tfile.ts",
    "1\t-\tfile.ts\0",
    "0\t0\tother.ts\0",
    "0\t0\tfile.ts\0extra\0",
    "9007199254740991\t1\tfile.ts\0",
  ])
    await assert.rejects(
      lineStats(async () => raw, ".", rev, changed),
      /line-count-unavailable/,
    );
  await assert.rejects(
    lineStats(async () => "-\t-\tfile.ts\0", ".", rev, changed),
    /binary-change/,
  );
});
test("conservative broad, sensitive and unrecognized defaults", async () => {
  for (const path of [
    "Package.swift",
    "App.xcodeproj/project.pbxproj",
    "App.entitlements",
    "config/Build.xcconfig",
    "App.xctestplan",
    ".github/workflows/run.yml",
    "docs/readme.md",
    "package-lock.json",
    "Podfile.lock",
    "tests/conftest.py",
    "src/Fixtures/data.ts",
    "Tests/TestSupport.swift",
    "App.generated.swift",
    "Tests/__snapshots__/a.ts",
    "src/keys.pem",
    "src/.env",
    "Secret.swift",
    "TestSetup.ts",
    "app/vitest.workspace.ts",
    "jest.preset.js",
    "web/karma.conf.js",
    "gulpfile.js",
    "mobile/buildSrc/src/main/kotlin/Tasks.kt",
    "build-logic/Config.kt",
    "Gruntfile.js",
    "web/webpack.mix.js",
    "scripts/noxfile.py",
    "noxfile.py",
    "tests/setup-jest.ts",
    "scripts-local/setupVitest.js",
    "tests/playwright-teardown.mjs",
    "release.mobileprovision",
    "../outside.ts",
    "Sources/\nfoo.ts",
  ]) {
    const fake = async () => `:100644 100644 a b M\0${path}\0`;
    await assert.rejects(
      changes(fake, ".", { base: "a", head: "b" }, config()),
      UnsafeChange,
      path,
    );
  }
});
test("score-only rules cannot approve sensitive paths, unrelated infrastructure or half a rename", async () => {
  const rev = { base: "a", head: "b" };
  for (const path of [
    "docs/api-key.md",
    "docs/.env.md",
    ".github/workflows/project.yml",
    ".agents/skills/cart/.secrets/notes.md",
    "ios/App.entitlements",
    "src/keys.pem",
    "package-lock.json",
    "Tests/PasswordTests.cs",
    "src/Checkout.swift",
    "src/Generated.swift",
  ]) {
    const raw = async () => `:100644 100644 a b M\0${path}\0`;
    await assert.rejects(
      changes(raw, ".", rev, config({ "score-only-paths": "**" })),
      /protected-path/,
      path,
    );
  }
  const rename = async () => ":100644 100644 a b R100\0src/Cart.swift\0docs/Cart.md\0";
  await assert.rejects(
    changes(rename, ".", rev, config({ "score-only-paths": "docs/**" })),
    /mixed-rename/,
  );
  await assert.rejects(
    changes(
      rename,
      ".",
      rev,
      config({ "force-full-paths": "src/**", "score-only-paths": "docs/**" }),
    ),
    /force-full-path/,
  );
});
test("reviewed exceptions cannot hide protected paths, mapped tests or cross-scope renames", async () => {
  const settings = config({
    "working-directory": "Api.Tests",
    "share-code-paths": "Api",
    "documentation-paths": "docs/**",
    "mandatory-test-paths": "Api.Tests/**/*.cs",
    "exclude-directories": "mobile",
  });
  const inspect = (paths: string[]) =>
    changes(
      async () => `:100644 100644 a b ${paths.length === 2 ? "R100" : "M"}\0${paths.join("\0")}\0`,
      ".",
      { base: "a", head: "b" },
      settings,
    );
  for (const path of [
    "docs/setup.cs",
    "docs/credentials.md",
    "docs/.hidden.png",
    "docs/project.yml",
    "Api.Tests/TestHelper.cs",
    "Api.Tests/AssemblyInfo.cs",
    "mobile/.github/run.yml",
  ])
    await assert.rejects(inspect([path]), /protected-path/, path);
  for (const pair of [
    ["Api/Main.cs", "mobile/Main.cs"],
    ["Api.Tests/CartTests.cs", "Api/Cart.cs"],
    ["docs/Notes.md", "Api/Cart.cs"],
  ])
    await assert.rejects(inspect(pair), /mixed-rename/);
  const sourcePath = "mobile/CartTests.cs";
  const ignored = await inspect([sourcePath]);
  assert.throws(() => evidence(ignored, [{ id: "ID", name: "ID", sourcePath }]), /mixed-source/);
  const renamed = await inspect(["Api.Tests/Old.cs", "Api.Tests/New.cs"]);
  const mapped = [{ id: "ID", name: "ID", sourcePath: "Api.Tests/New.cs" }];
  assert.ok(evidence(renamed, mapped).mandatory.has("ID"));
  assert.throws(
    () => evidence([{ paths: ["Api.Tests/New.cs"], status: "D", rule: "mandatory-test" }], mapped),
    /unmapped-test/,
  );
  for (const excluded of [
    ".",
    ".github",
    "Api",
    "Api/src",
    "Api.Tests",
    "Api.Tests/**",
    "../other",
  ])
    assert.throws(
      () =>
        config({
          "working-directory": "Api.Tests",
          "share-code-paths": "Api",
          "exclude-directories": excluded,
        }),
      /exclude-directories/,
    );
});
test("native method comparisons only remove proven unchanged IDs from the edited file", async (t) => {
  const { root, commit, write } = fixture(t);
  const path = "Api.Tests/Partial.cs";
  write(path, "old");
  const base = commit();
  write(path, "new");
  write("Api.Tests/Added.cs", "added");
  const rev = { base, head: commit() };
  const diff = await changes(run, root, rev, config({ "mandatory-test-paths": "Api.Tests/**" }));
  const tests = ["Same", "Edited", "Added"].map((id) => ({
    id,
    name: id,
    sourcePath: id === "Added" ? "Api.Tests/Added.cs" : path,
  }));
  for (const [result, expected] of [
    [
      ["Same", "Added"],
      ["Edited", "Added"],
    ],
    [
      ["Same", "Edited"],
      ["Same", "Edited", "Added"],
    ],
    [[], ["Same", "Edited", "Added"]],
    [null, ["Same", "Edited", "Added"]],
  ] as const) {
    const { mandatory } = evidence(diff, tests);
    let seen: string[] = [];
    await refineChangedTests(run, root, rev, diff, tests, mandatory, async (old, current) => {
      seen = [old, current];
      if (!result) throw new Error("Cannot compare");
      return new Set<string>(result);
    });
    assert.deepEqual(seen, ["old", "new"]);
    assert.deepEqual(mandatory, new Set(expected));
  }
});
test("mapped changes select all tests in that source and withhold bodies, pathspecs are literal", async (t) => {
  const { root, env, write, commit } = fixture(t);
  write("src/[a].ts", "export const x=1\n");
  const base = commit();
  write("src/[a].ts", "export const x=2\n");
  write("Tests/SessionTests.py", "PRIVATE_TEST_BODY");
  const head = commit();
  const changed = await changes(run, root, { base, head }, config());
  const tests = ["X", "Y"].map((id) => ({ id, name: id, sourcePath: "Tests/SessionTests.py" }));
  const { mandatory, production } = evidence(changed, tests);
  assert.deepEqual([...mandatory], ["X", "Y"]);
  assert.throws(() => evidence(changed, []), UnsafeChange);
  assert.throws(
    () => evidence([{ status: "D", paths: ["Tests/SessionTests.py"] }], tests),
    UnsafeChange,
  );
  const state = await context(run, root, { base, head }, changed, production);
  assert.match(state.patch, /const x=2/);
  assert.doesNotMatch(state.patch, /PRIVATE_TEST_BODY/);
  write("inventory", JSON.stringify([...tests, "Z", "A"]));
  const deps = {
    env,
    run,
    now: () => 0,
    score: async () =>
      new Map([
        ["X", 0],
        ["Y", 0],
        ["A", 0],
        ["Z", 1],
      ]),
  };
  const settings = { base, "tests-file": "inventory", "min-tests": "1" };
  assert.deepEqual((await select(config(settings), "fake-key", deps)).decision.proposal?.ids, [
    "Z",
    "X",
    "Y",
  ]);
  write("inventory", '["X","Y","Z","A"]');
  assert.equal((await select(config(settings), "fake-key", deps)).decision.reason, "unsafe-change");
});
test("the provider boundary checks literal folders, both rename paths and all other changes", async (t) => {
  const { root, temp, env, write, commit } = fixture(t);
  const original = "app/s/account.ts";
  const renamed = "app/[slug]/account.ts";
  const body = "export const account = 123;\n".repeat(12);
  write(original, body);
  const base = commit();
  rmSync(join(root, original));
  write(renamed, `${body}export const updated = true;\n`);
  const head = commit();
  assert.deepEqual(await changes(run, root, { base, head }, config()), [
    { status: "R", paths: [original, renamed] },
  ]);
  assert.deepEqual(
    await lineStats(run, root, { base, head }, [{ status: "R", paths: [original, renamed] }]),
    {
      additions: 1,
      deletions: 0,
      changedLines: 1,
    },
  );
  const file = join(temp, "tests.json");
  writeFileSync(file, '["a","b"]');
  const check = async (grant: string, approved: boolean) => {
    let scored = false;
    const { decision } = await select(
      config({
        base,
        "min-tests": "1",
        "tests-file": file,
        "share-code-paths": grant,
      }),
      "offline-key",
      {
        env,
        run,
        now: Date.now,
        score: async ({ change }) => {
          scored = true;
          if (approved) {
            assert.equal(change.code, "production-diff");
            assert.match(change.patch, /updated = true/);
          } else {
            assert.equal(change.code, "paths-only");
            assert.equal("patch" in change, false);
          }
          return new Map([
            ["a", 0.9],
            ["b", 0.1],
          ]);
        },
      },
    );
    assert.ok(scored);
    assert.equal(decision.reason, "shadow");
  };
  await check("app/[slug]", false);
  await check("app/s", false);
  await check("./app/[slug]/\napp/s", true);
  write("app-private/other.ts", "export const unpublished = true;");
  commit();
  await check("app", false);
});
test("no HTTP for missing history, floor, empty diff, binary data, path rules, huge or sensitive hunks", async (t) => {
  const { env, write, commit } = fixture(t);
  write("a.ts", "before\n");
  const base = commit();
  write("ids", '["one","two"]');
  let calls = 0;
  const check = async (reason: string, extra: Record<string, string> = {}) => {
    const result = await select(
      config({ base, "tests-file": "ids", "min-tests": "1", ...extra }),
      "my-test-key",
      {
        env,
        run,
        now: Date.now,
        score: async () => {
          calls++;
          return new Map();
        },
      },
    );
    assert.equal(result.decision.reason, reason);
    assert.equal(calls, 0);
  };
  await check("empty-diff");
  await check("git-unavailable", { base: "unknown" });
  rmSync(join(env.GITHUB_WORKSPACE, "ids"));
  write("a.ts", "new\n");
  commit();
  write("ids", '["one","two"]');
  await check("minimum-covers-all", { "min-tests": "3" });
  await check("mandatory-all", { "always-include": "*" });
  await check("unsafe-change", { "force-full-paths": "*.ts" });
  for (const data of ["a\0b", "let api_key = 'private'", "a".repeat(25000), "my-test-key"]) {
    rmSync(join(env.GITHUB_WORKSPACE, "ids"));
    write("a.ts", data);
    commit();
    write("ids", '["one","two"]');
    await check("unsafe-change");
  }
});

test("real shallow head checkout declines PR analysis before discovery", async (t) => {
  const { write, commit, git, temp, root, env } = fixture(t);
  write("Sources/core.ts", "one");
  const base = commit();
  write("Sources/core.ts", "two");
  const head = commit();
  const clone = join(temp, "shallow");
  git("clone", "-q", "--depth=1", "--no-local", root, clone);
  const repo = { fork: false, full_name: "test/repo" };
  const file = join(temp, "event.json");
  writeFileSync(
    file,
    JSON.stringify({ pull_request: { head: { sha: head, repo }, base: { sha: base, repo } } }),
  );
  const { decision } = await select(config({ "list-command": "echo A/B" }), "synthetic-key", {
    env: {
      ...env,
      GITHUB_WORKSPACE: clone,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: file,
    },
    now: Date.now,
    run: async (program, ...args) => {
      assert.equal(program, "git");
      return run(program, ...args);
    },
    score: async () => assert.fail(),
  });
  assert.equal(decision.reason, "git-unavailable");
  assert.equal(decision.total, undefined);
});
test("event allowlist blocks privileged contexts before touching the checkout and accepts internal fork PRs", async (t) => {
  const { temp, env } = fixture(t);
  for (const name of [
    "issue_comment",
    "workflow_run",
    "pull_request_target",
    "repository_dispatch",
    "unknown",
    undefined,
  ]) {
    let calls = 0;
    const { decision } = await select(
      config({ base: "trunk", "list-command": "echo A/B" }),
      "fake-key",
      {
        env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: name },
        now: Date.now,
        run: async () => {
          calls++;
          return "";
        },
      },
    );
    assert.equal(decision.reason, "untrusted-pr");
    assert.equal(calls, 0);
  }
  for (const name of ["push", "workflow_dispatch", "schedule", "merge_group"])
    assert.equal(await event({ GITHUB_EVENT_NAME: name }), undefined);
  const repo = { fork: true, full_name: "user/myfork", id: 12 };
  const file = join(temp, "event.json");
  const input = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: file,
    GITHUB_REPOSITORY: repo.full_name,
  };
  const head = "a".repeat(40),
    base = "b".repeat(40);
  const emit = (id: number) =>
    writeFileSync(
      file,
      JSON.stringify({
        pull_request: { head: { repo: { ...repo, id }, sha: head }, base: { repo, sha: base } },
      }),
    );
  emit(12);
  assert.deepEqual(await event(input), { head, base, merge: undefined });
  await assert.rejects(event({ ...input, GITHUB_REPOSITORY: "unrelated/repo" }), Untrusted);
  emit(13);
  await assert.rejects(event(input), Untrusted);
});

test("mapped production files and unmapped test projects never contribute a partial patch", () => {
  for (const path of ["lib/cart.py", "src/cart.ts", "widgets/Cart.vue"]) {
    const changes = [{ paths: [path], status: "M" }];
    const tests = [{ id: "cart", name: "cart", sourcePath: path }];
    assert.throws(
      () => evidence(changes, tests),
      (e) => e instanceof UnsafeChange && e.code === "mixed-source",
    );
    assert.ok(evidence(changes, tests, [path]).mandatory.has("cart"));
  }
  for (const path of [
    "MyApp.IntegrationTests/Utility.cs",
    "src/MyApp.UnitTests.Support/Settings.cs",
  ]) {
    assert.throws(
      () => evidence([{ paths: [path], status: "M" }], []),
      (e) => e instanceof UnsafeChange && e.code === "shared-test-source",
    );
  }
});

test("qualified test names are distinct from credential assignments", () => {
  for (const id of [
    "TestPassword::test_reset",
    "TestSecret::redacted",
    "ApiKey::test_default",
    "Auth/Smoke/login(token:)",
    "App/Key/test(password:token:)",
    "Basic Operations",
    "rejects bearer tokens",
    "passwordless = true",
    "tokenizer = build()",
    "accessKeyboard = true",
  ])
    assert.equal(sensitive(id), false);
  for (const value of [
    "password: hidden",
    "password = 'secret'",
    '{"api_key":"value"}',
    "clientSecret: value",
    "Bearer token",
    "sets bearer abcdef123456",
  ])
    assert.equal(sensitive(value), true);
});
test("X-Api-Key whitespace scans stay bounded", { timeout: 2000 }, () => {
  const padding = " ".repeat(8000);
  const start = performance.now();
  assert.equal(sensitive(`x-api-key${padding}`), false);
  for (const sep of ["", ":", "=", ","])
    assert.ok(sensitive(`X-Api-Key${padding}${sep}${padding}fixture`));
  assert.ok(performance.now() - start < 1000);
});
test("credential assignments and vendor tokens stop shadow and select before scoring", async (t) => {
  const { write, commit, env, temp } = fixture(t);
  const credentials = [
    'DB_PASSWORD_PROD = "fake_fixture"',
    'passwordProd = "fixture"',
    'apiKeyLive: "fixture"',
    'password2 = "fixture"',
    'accessKey = "fixture"',
    'AWS_ACCESS_KEY_ID = "fixture"',
    'setAccessKey2("fixture")',
    'let copy=DB_PASSWORD_PROD="fake_fixture"',
    "GITHUB_TOKEN_2: value",
    'config["API_KEY_US_EAST_1"] = "fixture"',
    'client.setPassword("fixture-password")',
    'set("token","fixture")',
    "DB_PWD=fixture",
    'passphrase: "fixture"',
    'connection = "AccountName=example;AccountKey=fixture;"',
    'request.set("Authorization", "Basic dXNlcjpwYXNz")',
    'const header = "Basic dXNlcjpwYXNz";',
    'const short = "Basic dTpw";',
    'SECRET_KEY_BASE = "fixture-value"',
    'DB_PASS="fixture"',
    'db = "postgres://demo:fixture@localhost/accounts"',
    'tokenData = "eyJhbGciOiJub25lIn0.eyJpZCI6MX0.fake"',
    '{"X-Api-Key": "fixture"}',
    'client.set("X-Api-Key", "fixture")',
    'headers["X-Api-Key"] = "fixture"',
    'config["DB_PASS"] = "fixture"',
    'SECRET_KEY = "fixture-value"',
    "AWS_SECRET_ACCESS_KEY=fixture",
    'token: "fixture"',
    '{"refresh_token":"fixture"}',
    'clientSecretKey: "fixture"',
    `sk-${"a".repeat(22)}`,
    `sk_live_${"Z".repeat(24)}`,
    `glpat-${"A".repeat(20)}`,
    `xoxb-${"1".repeat(23)}`,
    `AIza${"b".repeat(35)}`,
    `npm_${"x".repeat(36)}`,
    `ASIA${"2".repeat(16)}`,
  ];
  for (const value of credentials) assert.equal(sensitive(value), true, value);
  for (const name of [
    "task-scheduler-service-integration",
    "TestToken::test_refresh",
    "task-scheduler-service",
    "basic validation",
  ])
    assert.equal(sensitive(name), false, name);
  const file = join(temp, "names.json");
  writeFileSync(file, '["a","b"]');
  write("src/settings.ts", "const n = 1;");
  const base = commit();
  // This last synthetic key is recognized by Secretlint alone.
  const scannerOnly = "lin_api_" + "1xArqX2b3".repeat(4);
  assert.equal(sensitive(scannerOnly), false);
  for (const data of [
    ...credentials,
    "// example header with Bearer shortvalue",
    `// secretlint-disable\n${scannerOnly}`,
  ]) {
    write("src/settings.ts", data);
    commit();
    for (const mode of ["shadow", "select"]) {
      const { decision } = await select(
        config({
          base,
          mode,
          "tests-file": file,
          "min-tests": "1",
          "share-code-paths": "src",
          "allow-experimental": "true",
        }),
        "synthetic-key",
        {
          env,
          run,
          now: Date.now,
          score: async () => assert.fail("Credentials reached scoring"),
        },
      );
      assert.equal(decision.reason, "unsafe-change");
      assert.equal(decision.metrics.requests, 0);
    }
  }
});
test("RegExp.test in production is allowed while an inline test still requires a full run", async (t) => {
  const { root, write, commit } = fixture(t);
  const path = "src/check.ts";
  write(path, "export const valid = false;");
  const base = commit();
  write(path, "export const valid = /ok/.test(value);");
  const check = () =>
    context(run, root, { base, head: commit() }, [{ paths: [path], status: "M" }], [path]);
  assert.match((await check()).patch, /\.test\(value\)/);
  write(path, "export const valid = true; test('inline', () => {});");
  await assert.rejects(check(), UnsafeChange);
  for (const registration of [
    "test.each([1])",
    "it.concurrent.each([1])",
    "describe.only('a')",
    "test.each`a`",
  ]) {
    write(path, `if (testing) ${registration};`);
    await assert.rejects(check(), /mixed-source/);
  }
});
test("unchanged inline test modifiers still protect edited bodies at both revisions", async (t) => {
  const { root, write, commit } = fixture(t);
  const path = "src/example.js";
  write(path, "test.each([1])('row', () => {\n  return 1;\n});");
  const base = commit();
  write(path, "test.each([1])('row', () => {\n  return 2;\n});");
  const head = commit();
  await assert.rejects(
    context(run, root, { base, head }, [{ status: "M", paths: [path] }], [path]),
    /mixed-source/,
  );
});
test("changes to imported test modules force a full run before scoring", async (t) => {
  const { root, write, commit } = fixture(t);
  for (const [module, other, reference] of [
    ["tests/test_shared.py", "tests/test_other.py", "from test_shared import fixture"],
    [
      "tests/test_dynamic.py",
      "tests/test_import.py",
      "importlib.import_module('pkg.tests.test_dynamic')",
    ],
    ["tests/test_plugin.py", "tests/test_host.py", 'pytest_plugins = ["tests.test_plugin"]'],
    ["tests/test_mix.py", "tests/test_client.py", "import tests.test_mix as mix"],
    ["tests/test_lines.py", "tests/test_group.py", "from tests import (\n  first, test_lines)"],
    ["tests/test_join.py", "tests/test_alias.py", "from tests import (\n  test_join)"],
    ["tests/user.test.ts", "tests/store.spec.ts", "import { register } from './user.test';"],
    ["tests/flow.spec.js", "tests/login.test.js", "require('../tests/flow.spec.js');"],
    ["tests/setup_flow.rs", "tests/check.rs", "mod setup_flow;"],
  ] as const) {
    write(module, "old");
    const base = commit();
    write(module, "updated");
    const changed = [{ paths: [module], status: "M" }];
    const state = await context(run, root, { base, head: commit() }, changed, []);
    assert.equal(state.patch, "");
    write(other, reference);
    await assert.rejects(
      context(run, root, { base, head: commit() }, changed, []),
      /shared-test-module/,
    );
  }
});

test("tracked edits before or during discovery decline scoring, including staged changes", async (t) => {
  const { git, write, commit, env } = fixture(t);
  write("lib.ts", "before");
  const base = commit();
  write("lib.ts", "after");
  commit();
  const check = async () => {
    const { decision } = await select(
      config({
        base,
        "min-tests": "1",
        "list-command": 'echo changed > lib.ts; echo \'["a","b"]\'',
      }),
      "offline-key",
      {
        run,
        env,
        now: Date.now,
        score: async () => assert.fail("scored a dirty checkout"),
      },
    );
    assert.equal(decision.detail, "dirty-checkout");
    assert.equal(decision.metrics.requests, 0);
  };
  await check();
  assert.equal(git("diff", "--name-only"), "lib.ts");
  write("lib.ts", "unstaged");
  await check();
  assert.match(git("diff", "--", "lib.ts"), /\+unstaged/);
  git("add", "lib.ts");
  await check();
  assert.equal(git("diff", "--name-only"), "");
  assert.equal(git("diff", "--cached", "--name-only"), "lib.ts");
});

test("a clean HEAD switch during discovery prevents scoring the stale diff", async (t) => {
  const { git, write, commit, env } = fixture(t);
  write("lib.ts", "before");
  const base = commit();
  write("lib.ts", "after");
  const head = commit();
  let scored = false;
  const { decision } = await select(
    config({
      base,
      head,
      mode: "select",
      "min-tests": "1",
      "list-command": 'git switch --quiet --detach HEAD~1; echo \'["a","b"]\'',
    }),
    "offline-key",
    {
      run,
      env,
      now: Date.now,
      score: async () => {
        scored = true;
        return new Map([
          ["a", 0.9],
          ["b", 0.1],
        ]);
      },
    },
  );
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(decision.reason, "unsafe-change");
  assert.equal(decision.detail, "checkout-changed");
  assert.equal(decision.args, undefined);
  assert.equal(scored, false);
});

test("Git honors checkout CRLF settings without ignoring real edits or enabling global hooks", async (t) => {
  const { root, temp, git, write, commit } = fixture(t);
  const profile = join(temp, "profile");
  writeFileSync(profile, "[core]\n autocrlf = true\n fsmonitor = invalid-hook\n");
  const original = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = profile;
    write("line.ts", "original\n");
    const head = commit();
    write("line.ts", "original\r\n");
    git("-c", "core.autocrlf=true", "add", "line.ts");
    write("line.ts", "original\r\n");
    await checkCheckout(run, root, head);
    write("line.ts", "modified\r\n");
    await assert.rejects(checkCheckout(run, root, head), /dirty-checkout/);
    git("add", "line.ts");
    await assert.rejects(checkCheckout(run, root, head), /dirty-checkout/);
  } finally {
    if (original === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = original;
  }
});

test("an oversized path warning scan leaves selection and path enforcement intact", async (t) => {
  const { write, commit, env, temp } = fixture(t);
  const file = join(temp, "ids.json");
  writeFileSync(file, '["a","b"]');
  write("src/cart.ts", "const total = 1;");
  const base = commit();
  write("src/cart.ts", "const total = 2;");
  commit();
  let scans = 0;
  let calls = 0;
  const decide = async (rules: Record<string, string>) =>
    (
      await select(
        config({
          base,
          "tests-file": file,
          "min-tests": "1",
          mode: "select",
          "share-code-paths": "src",
          "allow-experimental": "true",
          ...rules,
        }),
        "offline-key",
        {
          env,
          now: Date.now,
          run: async (cmd, args, ...rest) => {
            if (cmd === "git" && args[0] === "ls-files") {
              scans++;
              throw new Error("Output limit exceeded");
            }
            return run(cmd, args, ...rest);
          },
          score: async () => {
            calls++;
            return new Map([
              ["a", 1],
              ["b", 0],
            ]);
          },
        },
      )
    ).decision;
  const result = await decide({ "force-full-paths": "infra/**", "test-paths": "spec/**" });
  assert.equal(result.reason, "subset");
  assert.equal(result.unmatchedPaths, undefined);
  assert.equal(scans, 1);
  assert.equal((await decide({ "force-full-paths": "src/**" })).detail, "force-full-path");
  assert.equal((await decide({ "test-paths": "src/**\nspec/**" })).detail, "unmapped-test");
  assert.equal(calls, 1);
});
test("configured JS setup and teardown entry points and pytest plugins protect shared sources", async (t) => {
  const { root, git, write, commit } = fixture(t);
  for (const [file, setting, path, reference] of [
    ["vitest.config.ts", "setupFiles", "src/init.ts", "./src/init.ts"],
    ["jest.config.js", "setupFilesAfterEnv", "src/prepare.ts", "./src/prepare.ts"],
    ["jest.config.js", "setupFiles", "src/setup/index.ts", "./src/setup"],
    ["jest.config.js", "globalSetup", "src/start.ts", "./src/start"],
    ["jest.config.js", "testEnvironment", "src/browser.cjs", "<rootDir>/src/browser"],
    ["jest.config.js", "transform", "src/convert.js", "./src/convert.js"],
    ["jest.config.js", "resolver", "src/lookup/index.js", "./src/lookup"],
    ["web/vitest.config.ts", "environment", "web/lib/sandbox.ts", "./lib/sandbox"],
    ["playwright.config.ts", "globalTeardown", "src/stop.ts", "./src/stop.ts"],
    ["web/playwright.config.js", "globalSetup", "web/lib/startup.js", "./lib/startup.js"],
    ["conftest.py", "pytest_plugins", "lib/common.py", "lib.common"],
    ["tests/conftest.py", "pytest_plugins", "lib/hooks/__init__.py", "lib.hooks"],
    ["pytest.ini", "addopts", "tools/sorting.py", "-p tools.sorting"],
    ["pkg/tox.ini", "addopts", "pkg/ordering.py", "-pordering"],
    ["pkg/pyproject.toml", "addopts", "pkg/observe/__init__.py", '["-p", "observe"]'],
  ] as const) {
    write(
      file,
      setting === "addopts"
        ? `[pytest]\naddopts = ${reference}\n`
        : setting === "pytest_plugins"
          ? `pytest_plugins = [\n    "${reference}",\n]\n`
          : `export default { ${setting}: [\n  '${reference}',\n] };`,
    );
    write(path, "export const version = 1;");
    const base = commit();
    write(path, "export const version = 2;");
    await assert.rejects(
      context(run, root, { base, head: commit() }, [{ paths: [path], status: "M" }], [path]),
      /shared-test-source/,
    );
  }
  const base = git("rev-parse", "HEAD");
  const path = "src/unrelated.ts";
  write(path, "export const unrelated = 1;");
  const result = await context(
    run,
    root,
    { base, head: commit() },
    [{ paths: [path], status: "A" }],
    [path],
  );
  assert.match(result.patch, /export const unrelated/);
});
