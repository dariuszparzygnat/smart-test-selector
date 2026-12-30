import { readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { normalize, invalid, field, noErrors, validPath } from "../inventory.ts";
import { inside, maxInventory, readBounded, record } from "../runtime.ts";
import { Ambiguous, Unsupported, type Adapter, type Context, posixRelative } from "./types.ts";

async function assembly(ctx: Context) {
  const { cwd, config } = ctx;
  const matches: string[] = [];
  if (config.assembly) matches.push(resolve(cwd, config.assembly));
  else {
    // Resolve only one prebuilt project/configuration/target framework.
    const projects = (await readdir(cwd)).filter((name) => name.endsWith(".csproj"));
    if (projects.length !== 1) throw new Ambiguous();
    const project = await readBounded(join(cwd, String(projects[0])), 512 * 1024, [cwd]);
    const name =
      project.match(/<AssemblyName>([^<]+)<\/AssemblyName>/)?.[1]?.trim() ??
      projects[0]?.slice(0, -7);
    const bin = join(cwd, "bin");
    for (const configuration of await readdir(bin, { withFileTypes: true })) {
      if (!configuration.isDirectory()) continue;
      const folder = join(bin, configuration.name);
      for (const tfm of await readdir(folder, { withFileTypes: true })) {
        if (!tfm.isDirectory()) continue;
        const directory = join(folder, tfm.name);
        if ((await readdir(directory)).includes(`${name}.runtimeconfig.json`))
          matches.push(join(directory, `${name}.dll`));
      }
    }
  }
  if (matches.length !== 1 || !matches[0]) throw new Ambiguous();
  const dll = await realpath(matches[0]);
  if (!inside(cwd, dll) || !dll.endsWith(".dll")) invalid();
  const deps: unknown = JSON.parse(
    await readBounded(`${dll.slice(0, -4)}.deps.json`, maxInventory, [cwd]),
  );
  if (!record(deps) || !record(deps.libraries)) invalid();
  const libraries = Object.keys(deps.libraries);
  const vstest = libraries.some((l) => /^Microsoft\.TestPlatform\.TestHost\//i.test(l));
  const mtp = libraries.some((l) =>
    /^Microsoft\.Testing\.Platform\/2\.(?:[3-9]|\d{2,})\./i.test(l),
  );
  const kind = config.platform === "auto" ? (vstest ? "vstest" : "mtp") : config.platform;
  if (kind === "mtp" ? !mtp : !vstest) throw new Unsupported();
  return { dll, kind };
}

export function parseMtp(raw: string, root: string) {
  const data: unknown = JSON.parse(raw);
  if (!record(data) || data.schemaVersion !== 1 || !Array.isArray(data.tests)) invalid();
  noErrors(data);
  const tests = data.tests.map((row: unknown) => {
    if (!record(row)) invalid();
    const id = field(row.uid);
    if (/^[-@]/.test(id)) invalid();
    const name = [
      ...(record(row.type)
        ? [row.type.namespace, row.type.typeName].filter(Boolean).map(field)
        : []),
      field(row.displayName),
    ].join(".");
    const sourcePath =
      record(row.location) && row.location.file
        ? posixRelative(root, resolve(root, field(row.location.file)))
        : undefined;
    return { id, name, sourcePath: sourcePath && validPath(sourcePath) ? sourcePath : undefined };
  });
  return normalize(JSON.stringify(tests));
}
export const dotnet: Adapter = {
  id: "dotnet",
  detect: ({ files }) => files.some((p) => p.endsWith(".csproj")),
  async list(ctx) {
    const { dll, kind } = await assembly(ctx);
    if (kind === "mtp") {
      const raw = await ctx.run("dotnet", [dll, "--list-tests", "json", "--no-banner"], ctx.cwd);
      return { kind: "mtp", tests: parseMtp(raw, ctx.root) };
    }
    const output = join(ctx.dir, "fully-qualified.txt");
    const log = await ctx.run(
      "dotnet",
      ["vstest", dll, "--ListFullyQualifiedTests", `--ListTestsTargetPath:${output}`],
      ctx.cwd,
    );
    if (/error|exception|skipped|warning|failed|unable to/i.test(log)) invalid();
    const ids = (await readBounded(output, maxInventory, [ctx.dir]))
      .replace(/\r\n/g, "\n")
      .replace(/\n$/, "")
      .split("\n");
    if (ids.some((id) => !id.includes("."))) invalid();
    const tests = normalize(JSON.stringify(ids));
    if (new Set(tests.map((t) => t.id.toLowerCase())).size !== tests.length) invalid();
    return { kind: "vstest", tests };
  },
};
