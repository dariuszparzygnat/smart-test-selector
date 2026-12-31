import { copyFile, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { normalize, invalid, field, noErrors, validPath, type TestCase } from "../inventory.ts";
import { asset } from "../assets.ts";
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

// VSTest's FQN list and MTP's JSON both include disabled tests without a
// reliable skip bit. Derived attributes can come from referenced assemblies,
// so searching the test DLL for known strings cannot exclude them.
async function methodFlags(ctx: Context, dll: string, mapSources: boolean) {
  if ((await stat(dll)).size > 64 * 1024 * 1024) invalid();
  if (mapSources) {
    const pdb = `${dll.slice(0, -4)}.pdb`;
    const info = await stat(pdb);
    if (!info.isFile() || info.size > 64 * 1024 * 1024 || (await realpath(pdb)) !== pdb) invalid();
  }

  // Compile only the bundled metadata reader in the private temp directory.
  // No project evaluation, restore, test assembly execution or NuGet access.
  const dotnet = (...args: string[]) => ctx.run("dotnet", args, ctx.dir);
  const sdks = await dotnet("--list-sdks");
  const sdk = [...sdks.matchAll(/^(\d+\.\d+\.\d+) \[(.+)\]\r?$/gm)].at(-1);
  if (!sdk?.[1] || !sdk[2] || parseInt(sdk[1], 10) < 8) throw new Unsupported();
  const version = sdk[1].split(".").slice(0, 2).join(".");
  const runtimes = await dotnet("--list-runtimes");
  const runtime = [...runtimes.matchAll(/^Microsoft\.NETCore\.App (\d+\.\d+\.\d+) \[(.+)\]\r?$/gm)]
    .filter((entry) => entry[1]?.startsWith(`${version}.`))
    .at(-1);
  if (!runtime?.[1] || !runtime[2]) throw new Unsupported();
  // Prefer the newest patch of each installed shared framework for the
  // test target. Its major version can differ from the compiler SDK.
  const runtimeConfig: unknown = JSON.parse(
    await readBounded(`${dll.slice(0, -4)}.runtimeconfig.json`, maxInventory, [ctx.cwd]),
  );
  if (!record(runtimeConfig) || !record(runtimeConfig.runtimeOptions)) invalid();
  const target = field(runtimeConfig.runtimeOptions.tfm).match(/^net(\d+\.\d+)/)?.[1];
  if (!target) invalid();
  const frameworks = new Map<string, string>();
  for (const [, name, release, directory] of runtimes.matchAll(
    /^(\S+) (\d+\.\d+\.\d+) \[(.+)\]\r?$/gm,
  )) {
    if (name && name !== "Microsoft.NETCore.App" && directory && release?.startsWith(`${target}.`))
      frameworks.set(name, join(directory, release));
  }
  const sdkDir = join(sdk[2], sdk[1]);
  const compiler = join(sdkDir, "Roslyn", "bincore", "csc");
  const support = "System.Reflection.MetadataLoadContext.dll";
  await copyFile(join(sdkDir, support), join(ctx.dir, support));
  const analysis: string[] = [];
  if (mapSources) {
    analysis.push("-define:MAP_SOURCES");
    for (const name of ["Microsoft.CodeAnalysis.dll", "Microsoft.CodeAnalysis.CSharp.dll"]) {
      await copyFile(join(sdkDir, "Roslyn", "bincore", name), join(ctx.dir, name));
      analysis.push(`-r:${name}`);
    }
  }
  const libraries = [
    "System.Private.CoreLib",
    "System.Runtime",
    "System.Console",
    "System.Linq",
    "System.Collections",
    "System.Reflection.Metadata",
    "System.Collections.Immutable",
    "System.Threading",
  ];
  const shared = join(runtime[2], runtime[1]);
  await dotnet(
    `${compiler}.dll`,
    "-nologo",
    "-noconfig",
    "-nostdlib",
    "-out:SelectorSkips.dll",
    `-r:${support}`,
    ...analysis,
    ...libraries.map((lib) => `-r:${join(shared, `${lib}.dll`)}`),
    asset("SelectorSkips.cs"),
  );
  const reader = (...args: string[]) =>
    dotnet(
      "exec",
      "--runtimeconfig",
      `${compiler}.runtimeconfig.json`,
      "SelectorSkips.dll",
      ...args,
    );
  const text = await reader(dll, mapSources ? "sources" : "flags", ...frameworks.values());
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.pop() !== "complete") invalid();
  const disabled = new Set<string>();
  const conditional = new Set<string>();
  const sources = new Map<string, string | undefined>();
  for (const line of lines) {
    if (mapSources && line.startsWith("file:")) {
      const [method, file, ...rest] = line.slice(5).split("\t");
      if (!method || !file || rest.length || !isAbsolute(file)) invalid();
      const source = posixRelative(ctx.root, file);
      // An overloaded method in different files cannot be mapped by FQN.
      sources.set(
        method,
        validPath(source) && (!sources.has(method) || sources.get(method) === source)
          ? source
          : undefined,
      );
      continue;
    }
    if (!/^(skip|keep):/.test(line)) invalid();
    const method = field(line.slice(5));
    if (disabled.has(method) || conditional.has(method)) invalid();
    (line.startsWith("skip:") ? disabled : conditional).add(method);
  }
  // Only the SDK parser reads these snapshots. Never compile them or put
  // source text in process arguments, logs, the report or the scoring state.
  const unchangedMethods = async (before: string, after: string) => {
    const dir = await mkdtemp(join(ctx.dir, "compare-"));
    try {
      const base = join(dir, "base.txt");
      const head = join(dir, "head.txt");
      await writeFile(base, before, { mode: 0o600, flag: "wx" });
      await writeFile(head, after, { mode: 0o600, flag: "wx" });
      const lines = (await reader("--compare", base, head)).trimEnd().split(/\r?\n/);
      if (lines.pop() !== "complete" || lines.some((line) => !line.startsWith("same:"))) invalid();
      return new Set(lines.map((line) => field(line.slice(5))));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { disabled, conditional, sources, unchangedMethods };
}

function skipFilter(disabled: Set<string>, conditional: Set<string>) {
  const unmatched = new Set([...disabled, ...conditional]);
  const keep = new Set<string>();
  return {
    include(method: string, id: string) {
      const suite = method.slice(0, method.lastIndexOf(".") + 1);
      const key = disabled.has(suite) ? suite : method;
      unmatched.delete(key);
      if (conditional.has(key)) keep.add(id);
      return !disabled.has(key);
    },
    finish(rows: unknown[]) {
      if (unmatched.size) invalid();
      const tests = normalize(JSON.stringify(rows));
      for (const test of tests) if (keep.has(test.id)) test.conditional = true;
      return tests;
    },
  };
}

export function parseMtp(
  raw: string,
  root: string,
  disabled = new Set<string>(),
  conditional = new Set<string>(),
) {
  const data: unknown = JSON.parse(raw);
  if (!record(data) || data.schemaVersion !== 1 || !Array.isArray(data.tests)) invalid();
  noErrors(data);
  const filter = skipFilter(disabled, conditional);
  const tests = data.tests.flatMap((row: unknown) => {
    if (!record(row)) invalid();
    const id = field(row.uid);
    if (/^[-@]/.test(id)) invalid();
    if (disabled.size || conditional.size) {
      if (!record(row.type)) invalid();
      const method = [row.type.namespace, field(row.type.typeName), field(row.type.methodName)]
        .filter(Boolean)
        .map(field)
        .join(".");
      if (!filter.include(method, id)) return [];
    }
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
  return filter.finish(tests);
}
export function validateVstest(tests: TestCase[]) {
  if (
    tests.some(({ id }) => !id.includes(".")) ||
    new Set(tests.map((t) => t.id.toLowerCase())).size !== tests.length
  )
    invalid();
}

export const dotnet: Adapter = {
  id: "dotnet",
  detect: ({ files }) => files.some((p) => p.endsWith(".csproj")),
  async list(ctx) {
    const { dll, kind } = await assembly(ctx);
    const mapSources = kind === "vstest" && ctx.config.mandatoryTestPaths.length > 0;
    const { disabled, conditional, sources, unchangedMethods } = await methodFlags(
      ctx,
      dll,
      mapSources,
    );
    if (kind === "mtp") {
      const raw = await ctx.run("dotnet", [dll, "--list-tests", "json", "--no-banner"], ctx.cwd);
      return { kind: "mtp", tests: parseMtp(raw, ctx.root, disabled, conditional) };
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
    const filter = skipFilter(disabled, conditional);
    const tests = filter.finish(ids.filter((id) => filter.include(id.split("(")[0] ?? "", id)));
    for (const test of tests) {
      if (mapSources) test.sourcePath = sources.get(test.id.split("(")[0] ?? "");
      if (ctx.config.scoreConditional) delete test.conditional;
    }
    validateVstest(tests);
    return { kind: "vstest", tests, ...(mapSources && { unchangedMethods }) };
  },
};
