import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readBounded, record } from "../runtime.ts";
import type { Config } from "../config.ts";
import { Ambiguous, Unsupported, type Adapter, type Markers } from "./types.ts";
import { xcode } from "./xcode.ts";
import { dotnet } from "./dotnet.ts";
import { pytest } from "./pytest.ts";
import { vitest, jest, playwright, e2e } from "./javascript.ts";
import { go } from "./go.ts";
import { junit } from "./junit.ts";
import { rust } from "./rust.ts";

const adapters: Adapter[] = [xcode, dotnet, pytest, vitest, jest, playwright, e2e, rust, go, junit];
export const frameworks = ["auto", "custom", ...adapters.map((a) => a.id)];

export async function inspect(cwd: string): Promise<Markers> {
  const files = await readdir(cwd);
  const read = (name: string) => readBounded(join(cwd, name), 512 * 1024, [cwd]);
  const packages = new Set<string>();
  if (files.includes("package.json")) {
    const pkg: unknown = JSON.parse(await read("package.json"));
    if (!record(pkg)) throw new Unsupported();
    for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const deps = pkg[key];
      if (record(deps)) for (const name of Object.keys(deps)) packages.add(name);
    }
    if (pkg.jest !== undefined) packages.add("jest");
  }
  let python = files.some((f) =>
    /^(?:pytest\.ini|\.pytest\.ini|pytest\.toml|conftest\.py|test_.*\.py|.*_test\.py)$/.test(f),
  );
  for (const name of files.filter((f) =>
    /^(?:pyproject\.toml|setup\.cfg|tox\.ini|requirements(?:[-_.]\w+)?\.txt)$/.test(f),
  )) {
    if (/\bpytest\b/.test((await read(name)).replace(/#.*$/gm, ""))) python = true;
  }
  if (
    !python &&
    files.includes("tests") &&
    (await readdir(cwd, { withFileTypes: true })).some((f) => f.name === "tests" && f.isDirectory())
  ) {
    python = (await readdir(join(cwd, "tests"))).some((f) =>
      /^(?:test_.*|.*_test|conftest)\.py$/.test(f),
    );
  }
  return { files, packages, pytest: python };
}

export async function adapterFor(config: Config, cwd: string) {
  const requested =
    config.framework !== "auto"
      ? config.framework
      : Object.values(config.xcode).some(Boolean)
        ? "xcode"
        : config.classpath
          ? "junit"
          : config.assembly || config.platform !== "auto"
            ? "dotnet"
            : undefined;
  if (requested) {
    const adapter = adapters.find((a) => a.id === requested);
    if (!adapter) throw new Unsupported();
    return adapter;
  }
  const markers = await inspect(cwd);
  const matches = adapters.filter((a) => a.detect(markers));
  if (matches.length > 1) throw new Ambiguous();
  if (!matches[0]) throw new Unsupported();
  return matches[0];
}
