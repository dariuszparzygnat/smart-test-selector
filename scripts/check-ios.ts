import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInputs } from "../src/config.ts";
import { inventory } from "../src/discovery.ts";
import { filterArgs } from "../src/adapters/filters.ts";
import { run } from "../src/runtime.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "selector-ios-")));
const cwd = join(tmp, "fixture");
const derived = join(tmp, "dd");
cpSync("tests/fixtures/ios", cwd, { recursive: true });
const sim = (...args: string[]) =>
  execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 180000 }).trim();
let id = "";
try {
  execFileSync("xcodegen", ["generate"], { cwd, stdio: "inherit" });
  id = sim(
    "create",
    "Smart Test Selector Fixture",
    process.env.PROBE_DEVICE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    process.env.PROBE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
  );
  assert.match(id, /^[a-f0-9-]{36}$/i);
  sim("boot", id);
  sim("bootstatus", id, "-b");
  const destination = `id=${id}`;
  const options = [
    "-scheme",
    "Probe",
    "-destination",
    destination,
    "-derivedDataPath",
    derived,
    "-parallel-testing-enabled",
    "NO",
  ];
  execFileSync("xcodebuild", ["build-for-testing", ...options, "-quiet"], {
    cwd,
    stdio: "inherit",
    timeout: 180000,
  });
  const values: Record<string, string> = {
    destination,
    scheme: "Probe",
    "derived-data-path": derived,
    "discovery-timeout": "150",
  };
  const result = await inventory(
    parseInputs((k) => values[k] ?? ""),
    cwd,
    tmp,
    tmp,
    run,
  );
  const ids = result.tests.map((t) => t.id);
  console.log("iOS discovery", ids);
  assert.equal(result.kind, "xcode");
  assert.equal(ids.length, 3);
  const selected = ids.filter((id) => !id.includes("NumberTests"));
  assert.equal(selected.length, 2);
  const log = execFileSync(
    "xcodebuild",
    ["test-without-building", ...options, ...filterArgs(result.kind, selected, "")],
    { cwd, encoding: "utf8", timeout: 180000 },
  );
  assert.match(log, /LaunchTests.*testReady.*passed/);
  assert.match(log, /answer.*passed/);
  assert.doesNotMatch(log, /testNumber.*started/);
  console.log("Verified XCUITest and Swift Testing with XCTest excluded on an iPhone simulator.");
} finally {
  if (/^[a-f0-9-]{36}$/i.test(id)) {
    try {
      sim("shutdown", id);
    } finally {
      sim("delete", id);
    }
  }
  rmSync(tmp, { recursive: true, force: true });
}
