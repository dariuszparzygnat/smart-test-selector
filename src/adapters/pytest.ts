import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalize, invalid, validPath, type TestCase } from "../inventory.ts";
import { record } from "../runtime.ts";
import { type Adapter, posixRelative } from "./types.ts";
import { asset } from "../assets.ts";

export const pytestConfigs = [
  "pytest.toml",
  ".pytest.toml",
  "pytest.ini",
  ".pytest.ini",
  "pyproject.toml",
  "tox.ini",
  "setup.cfg",
];

// Without a known root config, a nested config can change the rootdir and
// drop parent fixtures. A supplied inventory cannot identify the active one.
export function checkPytestRoots(tests: TestCase[], cwd: string) {
  const visited = new Set<string>();
  for (const test of tests) {
    const file = test.id.split("::")[0];
    if (!file || !validPath(file)) invalid();
    const parts = file.split("/");
    while (parts.length > 1) {
      parts.pop();
      const directory = parts.join("/");
      if (visited.has(directory)) break;
      visited.add(directory);
      if ([...pytestConfigs, "setup.py"].some((name) => existsSync(join(cwd, directory, name))))
        invalid();
    }
  }
}

export function pytestPython(cwd: string) {
  const local = join(
    cwd,
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  return existsSync(local) ? local : process.platform === "win32" ? "python" : "python3";
}

export const pytest: Adapter = {
  id: "pytest",
  detect: (markers) => markers.pytest,
  async list({ run, cwd, root }) {
    const python = pytestPython(cwd);
    const data: unknown = JSON.parse(
      await run(python, [asset("list_pytest.py"), "--selector"], cwd),
    );
    if (!record(data) || !Array.isArray(data.tests)) invalid();
    const config = data.config;
    if (config !== null && (typeof config !== "string" || !pytestConfigs.includes(config)))
      invalid();
    const rows = normalize(JSON.stringify(data.tests), false, "collection");
    if (!config) checkPytestRoots(rows, cwd);
    if (!Array.isArray(data.skippedSources)) invalid();
    const sharedSources = new Set<string>();
    for (const file of data.skippedSources) {
      if (typeof file !== "string" || !validPath(file)) invalid();
      sharedSources.add(posixRelative(root, resolve(cwd, file)));
    }
    return {
      kind: "pytest",
      sharedSources,
      pytestConfig: config ?? undefined,
      tests: rows.map((t) => {
        if (!t.sourcePath || !t.id.startsWith(`${t.sourcePath}::`)) invalid();
        return { ...t, sourcePath: posixRelative(root, resolve(cwd, t.sourcePath)) };
      }),
    };
  },
};
