import { readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { type Run, inside, maxInventory, record, readBounded, workingDir } from "./runtime.ts";

export type TestCase = { id: string; name: string; sourcePath?: string };
export class AmbiguousXcode extends Error {}
function invalid(): never {
  throw new Error("Invalid or incomplete inventory");
}

export function validPath(path: string) {
  return (
    !isAbsolute(path) &&
    !/^[A-Za-z]:|[\p{Cc}\\\u2028\u2029]/u.test(path) &&
    path.split("/").every((p) => p && p !== "." && p !== "..")
  );
}
function field(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    /[\p{Cc}\u2028\u2029]/u.test(value) ||
    Buffer.byteLength(value) > 4096
  )
    invalid();
  return value;
}
function noErrors(data: Record<string, unknown>) {
  if (
    data.error ||
    (data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length))
  )
    invalid();
}
function flat(data: unknown): string[] {
  if (!record(data) || !Array.isArray(data.values)) invalid();
  noErrors(data);
  return data.values.flatMap((plan: unknown) => {
    if (!record(plan) || !Array.isArray(plan.enabledTests)) invalid();
    noErrors(plan);
    return plan.enabledTests.map((test: unknown) => {
      if (!record(test)) invalid();
      noErrors(test);
      const id = field(test.identifier);
      if (!id.includes("/") || id.split("/").some((part) => !part.trim())) invalid();
      return id;
    });
  });
}

export function normalize(raw: string, native = false): TestCase[] {
  if (Buffer.byteLength(raw) > maxInventory) invalid();
  let rows: unknown[];
  if (native || /^\s*[[{]/.test(raw)) {
    const data: unknown = JSON.parse(raw);
    rows = !native && Array.isArray(data) ? data : flat(data);
  } else {
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    // Free-form runner logs are never a supported inventory format.
    if (
      lines.some(
        (id) =>
          !(/\S(?:\/|::|#)\S/u.test(id) || /^\S+\.\S+$/u.test(id)) ||
          /^(?:\s*(?:total|collected|error|warning|listing tests|platform|={2,})\b|.*\s(?:passed|failed|collected)\b)/i.test(
            id,
          ),
      )
    )
      invalid();
    rows = lines;
  }
  const byId = new Map<string, TestCase>();
  if (!rows.length || rows.length > 50_000) invalid();
  for (const row of rows) {
    const item = typeof row === "string" ? { id: row } : row;
    if (!record(item) || Object.keys(item).some((k) => !["id", "name", "sourcePath"].includes(k)))
      invalid();
    const id = field(item.id);
    const name = item.name === undefined ? id : field(item.name);
    const sourcePath = item.sourcePath === undefined ? undefined : field(item.sourcePath);
    if (sourcePath && !validPath(sourcePath)) invalid();
    const old = byId.get(id);
    if (old && (old.name !== name || old.sourcePath !== sourcePath)) invalid();
    byId.set(id, { id, name, sourcePath });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function singleDestination(list: string): string {
  const devices = list
    .split("\n")
    .filter((line) => line.includes("platform:") && !line.includes("name:Any "));
  const device = devices[0];
  const id = device?.match(/\bid:([a-f0-9-]+),/i)?.[1];
  if (
    devices.length !== 1 ||
    !device ||
    !id ||
    device.includes("variant:") ||
    !/platform:(?:macOS|\w+ Simulator),/.test(device)
  )
    throw new AmbiguousXcode();
  return `id=${id}`;
}

export async function xcodeArgs(x: Config["xcode"], cwd: string, output: string, run: Run) {
  const args = [
    "test-without-building",
    "-enumerate-tests",
    "-test-enumeration-style",
    "flat",
    "-test-enumeration-format",
    "json",
    "-test-enumeration-output-path",
    output,
  ];
  const { derived, plan } = x;
  let { workspace, project, scheme, destination, run: product } = x;
  if (!product && !workspace && !project) {
    const containers = (await readdir(cwd)).filter(
      (p) =>
        /\.(xcworkspace|xcodeproj)$/.test(p) ||
        p === "Package.swift" ||
        (!scheme && p.endsWith(".xctestrun")),
    );
    if (containers.length !== 1) throw new AmbiguousXcode();
    const [container] = containers;
    if (container?.endsWith(".xcworkspace")) workspace = join(cwd, container);
    if (container?.endsWith(".xcodeproj")) project = join(cwd, container);
    if (container?.endsWith(".xctestrun")) product = join(cwd, container);
  }
  if (product) {
    if (!destination || derived || plan) throw new AmbiguousXcode();
    return [...args, "-xctestrun", product, "-destination", destination];
  }
  const options = workspace ? ["-workspace", workspace] : project ? ["-project", project] : [];
  if (!scheme) {
    const data: unknown = JSON.parse(await run("xcodebuild", ["-list", "-json", ...options], cwd));
    if (!record(data) || (data.workspace && data.project)) throw new AmbiguousXcode();
    noErrors(data);
    const container = data.workspace ?? data.project;
    if (!record(container) || !Array.isArray(container.schemes) || container.schemes.length !== 1)
      throw new AmbiguousXcode();
    noErrors(container);
    scheme = field(container.schemes[0]);
    if (/^[-@]/.test(scheme)) throw new AmbiguousXcode();
  }
  options.push("-scheme", scheme);
  if (derived) options.push("-derivedDataPath", derived);
  if (plan) options.push("-testPlan", plan);
  if (!destination)
    destination = singleDestination(
      await run("xcodebuild", [...options, "-showdestinations"], cwd),
    );
  return [...args, ...options, "-destination", destination];
}

export async function discover(config: Config, root: string, temp: string, dir: string, run: Run) {
  const cwd = await workingDir(root, config.workingDirectory);
  if (config.file) {
    const path = resolve(cwd, config.file);
    if (!isAbsolute(config.file) && !inside(root, path)) invalid();
    return normalize(
      await readBounded(path, maxInventory, isAbsolute(config.file) ? [temp] : [root]),
    );
  }
  if (config.command) {
    return normalize(
      await run(
        "/bin/bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", config.command],
        cwd,
      ),
    );
  }
  const path = join(dir, "enumeration.json");
  const args = await xcodeArgs(config.xcode, cwd, path, run);
  await run("xcodebuild", args, cwd);
  return normalize(await readBounded(path, maxInventory, [dir]), true);
}
