import { relative, sep } from "node:path";
import type { Config } from "../config.ts";
import type { TestCase } from "../inventory.ts";
import type { Run } from "../runtime.ts";
export type Context = { config: Config; root: string; cwd: string; dir: string; run: Run };
export type Markers = { files: string[]; packages: Set<string>; pytest: boolean };
export type FilterKind =
  | "xcode"
  | "pytest"
  | "playwright"
  | "jest"
  | "jest-files"
  | "vitest"
  | "e2e"
  | "go"
  | "junit"
  | "rust"
  | "vstest"
  | "mtp"
  | "custom";
export type Inventory = {
  tests: TestCase[];
  kind: FilterKind;
  // Original runnable IDs retained locally when the runner needs a whole file.
  fileCases?: TestCase[];
  vitestWholeFiles?: ReadonlySet<string>;
  pytestConfig?: string;
  sharedSources?: ReadonlySet<string>;
  requiredProjects?: string[][];
  listVitestLocations?: (filters: string[]) => Promise<string[]>;
  unchangedMethods?: (before: string, after: string) => Promise<Set<string>>;
};
export interface Adapter {
  id: string;
  detect(markers: Markers): boolean;
  list(context: Context): Promise<Inventory>;
}
export class Ambiguous extends Error {}
export class Unsupported extends Error {}
export function posixRelative(root: string, file: string) {
  return relative(root, file).split(sep).join("/");
}
