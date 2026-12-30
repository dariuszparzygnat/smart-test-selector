import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { projectNode } from "../src/adapters/javascript.ts";
import { Unsupported } from "../src/adapters/types.ts";
import { inventory } from "../src/discovery.ts";
import { childEnvironment, run } from "../src/runtime.ts";
import { config, fixture } from "./helpers.ts";

test("Git trusts only the checkout and custom scripts keep wildcard pathspecs", async (t) => {
  const { root, write, commit, temp } = fixture(t);
  write("tests/first.test.js", "");
  write("tests/second.test.js", "");
  commit();
  const env = childEnvironment(
    {
      PATH: process.env.PATH,
      TMPDIR: temp,
      RUNNER_TRACKING_ID: "tracking",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_VALUE_0: "*",
    },
    { gitRoot: root },
  );
  assert.equal(env.GIT_LITERAL_PATHSPECS, "1");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_VALUE_0, root);
  assert.equal(env.RUNNER_TRACKING_ID, "tracking");
  const actual = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: root,
    env: { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
    encoding: "utf8",
  });
  assert.equal(actual.trim(), root);
  const inv = await inventory(
    config({ "list-command": "git ls-files -- '*.test.js'" }),
    root,
    temp,
    temp,
    run,
    {},
  );
  assert.deepEqual(
    inv.tests.map((t) => t.id),
    ["tests/first.test.js", "tests/second.test.js"],
  );
});

test("JS discovery uses the first executable node on the project PATH", async (t) => {
  const { root, write, temp } = fixture(t);
  const dir = join(root, "bin");
  const node = join(dir, "node");
  write("bin/node", "#!/bin/sh\nexit 1\n");
  chmodSync(node, 0o700);
  assert.equal(projectNode(dir), node);
  assert.equal(projectNode(temp), process.execPath);
  write("package.json", '{"jest":{}}');
  write("node_modules/jest/package.json", '{"name":"jest"}');
  const previous = process.env.PATH;
  try {
    process.env.PATH = dir;
    const calls: string[] = [];
    await assert.rejects(
      inventory(config(), root, temp, temp, async (cmd) => {
        calls.push(cmd);
        return "--listTests --runTestsByPath";
      }),
      Unsupported,
    );
    assert.deepEqual(calls, [node]);
  } finally {
    process.env.PATH = previous;
  }
});

test("cancellation is armed before spawn and cleaned up even on synchronous failure", async () => {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const counts = () => signals.map((signal) => process.listenerCount(signal));
  const before = counts();
  const events = channel("child_process");
  const observed: number[][] = [];
  const inspect = () => {
    observed.push(counts());
  };
  events.subscribe(inspect);
  try {
    await run(process.execPath, ["-e", ""], process.cwd());
    assert.deepEqual(observed, [before.map((count) => count + 1)]);
    assert.deepEqual(counts(), before);
    await assert.rejects(run("invalid\0command", [], process.cwd()), {
      code: "ERR_INVALID_ARG_VALUE",
    });
    assert.deepEqual(counts(), before);
  } finally {
    events.unsubscribe(inspect);
  }
});

test("cancelling discovery stops the detached process group and exits on the original signal", {
  timeout: 10000,
}, async (t) => {
  const { root } = fixture(t);
  const moduleUrl = new URL("../src/runtime.ts", import.meta.url).href;
  const command = "(sleep 1; touch orphan) & echo ready > ready; wait";
  const code =
    "import {run} from " +
    JSON.stringify(moduleUrl) +
    "; await run('/bin/bash',['-c'," +
    JSON.stringify(command) +
    "],process.cwd(),1024,5000).catch(()=>{});";
  const parent = spawn(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    stdio: "ignore",
  });
  t.after(() => {
    if (parent.exitCode === null && !parent.signalCode) parent.kill("SIGKILL");
  });
  const exited = once(parent, "exit");
  for (let i = 0; i < 200 && !existsSync(join(root, "ready")); i++) await delay(15);
  assert.ok(existsSync(join(root, "ready")));
  parent.kill("SIGTERM");
  const [, signal] = await exited;
  assert.equal(signal, "SIGTERM");
  await delay(1150);
  assert.equal(existsSync(join(root, "orphan")), false);
});
