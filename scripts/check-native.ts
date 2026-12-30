import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseInputs } from "../src/config.ts";
import { discover, normalize } from "../src/discovery.ts";
import { run } from "../src/runtime.ts";
import { selectionRef } from "../src/selection.ts";

const cwd = await realpath("tests/fixtures/native");
const dir = await mkdtemp(join(await realpath(tmpdir()), "selector-xcode-"));
const destination = `platform=macOS,arch=${process.arch === "arm64" ? "arm64" : "x86_64"}`;
const config = (options: Record<string, string>) =>
  parseInputs((k) => (({ destination, ...options }) as Record<string, string>)[k] ?? "");
const scheme = config({ scheme: "Probe", "derived-data-path": dir });
try {
  execFileSync(
    "xcodebuild",
    [
      "build-for-testing",
      "-scheme",
      "Probe",
      "-destination",
      destination,
      "-derivedDataPath",
      dir,
      "-quiet",
    ],
    { cwd, stdio: "inherit" },
  );
  const expected = normalize(await readFile("tests/fixtures/flat.json", "utf8"), true);
  console.log("Checking scheme");
  const actual = await discover(scheme, cwd, dir, dir, run);
  assert.deepEqual(actual, expected);
  const products = join(dir, "Build/Products");
  const runs = (await readdir(products)).filter((p) => p.endsWith(".xctestrun"));
  assert.equal(runs.length, 1);
  const product = config({ xctestrun: join(products, String(runs[0])) });
  console.log("Checking product");
  assert.deepEqual(
    await discover(product, cwd, dir, await mkdtemp(join(dir, "result-")), run),
    expected,
  );

  // Xcode 27's filtered enumeration can omit Swift Testing IDs. Check actual
  // execution through the bundled companion on our own fixed fixture.
  const subset = [actual[0], actual[2]];
  const filters = await mkdtemp(join(dir, "smart-test-selector-"));
  const content = JSON.stringify(subset.map((t) => `-only-testing:${t?.id}`));
  await writeFile(join(filters, "runner-args.json"), content);
  const root = await realpath(".");
  const head = (await run("git", ["rev-parse", "HEAD"], root)).trim();
  const log = execFileSync(process.execPath, [resolve("run/index.js")], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GITHUB_WORKSPACE: root,
      RUNNER_TEMP: dir,
      INPUT_FRAMEWORK: "xcode",
      "INPUT_WORKING-DIRECTORY": "tests/fixtures/native",
      INPUT_SELECTION: selectionRef(filters, "xcode", cwd, head, content),
      INPUT_ARGS: ["-scheme", "Probe", "-destination", destination, "-derivedDataPath", dir].join(
        "\n",
      ),
    },
  });
  assert.match(log, /Classic testAnswer.*passed/);
  assert.match(log, /parameter.*passed/);
  assert.doesNotMatch(log, /Test answer\(\) started/);
  console.log(
    "Verified scheme, .xctestrun and exact -only-testing filters",
    actual.map((t) => t.id),
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
