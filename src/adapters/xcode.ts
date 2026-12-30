import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { normalize, noErrors, field } from "../inventory.ts";
import { type Run, record, maxInventory, readBounded } from "../runtime.ts";
import type { Adapter } from "./types.ts";
export class AmbiguousXcode extends Error {}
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

export const xcode: Adapter = {
  id: "xcode",
  detect: ({ files }) =>
    files.some((f) => /\.(?:xcworkspace|xcodeproj|xctestrun)$/.test(f) || f === "Package.swift"),
  async list({ config, cwd, dir, run }) {
    const path = join(dir, "enumeration.json");
    const args = await xcodeArgs(config.xcode, cwd, path, run);
    await run("xcodebuild", args, cwd);
    return { kind: "xcode", tests: normalize(await readBounded(path, maxInventory, [dir]), true) };
  },
};
