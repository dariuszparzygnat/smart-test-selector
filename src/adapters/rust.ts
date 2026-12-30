import { resolve } from "node:path";
import { field, invalid, normalize, validPath } from "../inventory.ts";
import { readBounded, record, maxInventory } from "../runtime.ts";
import { type Adapter, posixRelative, Unsupported } from "./types.ts";

function parseListing(output: string) {
  const entries = new Map<string, string>();
  if (!output) return entries;
  for (const line of output.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")) {
    const match = /^(.+): (test|benchmark)$/.exec(line);
    if (!match?.[1] || !match[2]) invalid();
    const id = field(match[1]);
    if (id.startsWith("-") || entries.has(id)) throw new Unsupported();
    entries.set(id, match[2]);
  }
  return entries;
}

// cargo --tests runs libtest harnesses, excluding doctests. A custom harness
// might execute tests even when passed --list, so reject it before discovery.
export const rust: Adapter = {
  id: "rust",
  detect: ({ files }) => files.includes("Cargo.toml"),
  async list({ root, cwd, run }) {
    const options = ["--locked", "--offline"];
    const metadata: unknown = JSON.parse(
      await run("cargo", ["metadata", "--no-deps", "--format-version", "1", ...options], cwd),
    );
    if (
      !record(metadata) ||
      !Array.isArray(metadata.packages) ||
      !metadata.packages.length ||
      metadata.packages.length > 100
    )
      invalid();
    const manifests = new Set<string>();
    for (const pkg of metadata.packages) {
      if (!record(pkg)) invalid();
      const manifest = field(pkg.manifest_path);
      const text = await readBounded(manifest, 512 * 1024, [root]);
      if (/\bharness\b|\\[uU][\da-fA-F]{4}/.test(text)) throw new Unsupported();
      manifests.add(manifest);
    }
    const raw = await run(
      "cargo",
      ["test", ...options, "--tests", "--no-run", "--message-format=json"],
      cwd,
    );
    const messages = raw
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    if (messages.at(-1)?.reason !== "build-finished" || messages.at(-1)?.success !== true)
      invalid();
    const names = new Map<string, { id: string; name: string; sourcePath?: string }>();
    let bytes = 0;
    let count = 0;
    for (const row of messages) {
      if (row.reason !== "compiler-artifact" || !row.profile?.test || !row.executable) continue;
      if (!manifests.has(row.manifest_path) || ++count > 100) invalid();
      const file = posixRelative(root, resolve(field(row.target?.src_path)));
      if (!validPath(file)) invalid();
      const executable = field(row.executable);
      const procMacro = row.target.kind?.includes("proc-macro");
      const cargoArgs: string[] = [];
      if (procMacro) {
        // Listing one package in isolation can lose features enabled by
        // another workspace member. Reuse the built harness's feature set.
        if (!Array.isArray(row.features)) invalid();
        cargoArgs.push(
          "test",
          ...options,
          "--package",
          field(row.package_id),
          "--lib",
          "--no-default-features",
        );
        if (row.features.length) cargoArgs.push(`--features=${row.features.map(field).join(",")}`);
      }
      const list = async (...extra: string[]) => {
        const args = ["--list", "--format", "terse", ...extra];
        // Proc-macro harnesses can depend on the toolchain's shared libstd.
        // Cargo supplies the dynamic loader paths for the selected package.
        const output = procMacro
          ? await run("cargo", [...cargoArgs, "--", ...args], cwd)
          : await run(executable, args, cwd);
        bytes += Buffer.byteLength(output);
        if (bytes > maxInventory) invalid();
        return parseListing(output);
      };
      const entries = await list();
      if (!entries.size) continue;
      // libtest lists #[ignore] by default, but an ordinary --exact run skips it.
      for (const [id, kind] of await list("--ignored")) {
        if (entries.get(id) !== kind) invalid();
        entries.delete(id);
      }
      for (const id of entries.keys()) {
        if (names.has(id)) throw new Unsupported();
        const sourcePath = row.target.kind?.includes("test") ? file : undefined;
        names.set(id, { id, name: `${field(row.target.name)}::${id}`, sourcePath });
      }
    }
    return { kind: "rust", tests: normalize(JSON.stringify([...names.values()])) };
  },
};
