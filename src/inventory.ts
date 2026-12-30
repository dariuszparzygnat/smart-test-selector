import { isAbsolute } from "node:path";
import { maxInventory, record } from "./runtime.ts";
export type TestCase = {
  id: string;
  name: string;
  sourcePath?: string;
  group?: string;
  // Native metadata only. Never accepted from an inventory file.
  conditional?: boolean;
};

export function invalid(): never {
  throw new Error("Invalid or incomplete inventory");
}

export function validPath(path: string) {
  return (
    !isAbsolute(path) &&
    !/^[A-Za-z]:|[\p{Cc}\\\u2028\u2029]/u.test(path) &&
    path.split("/").every((p) => p && p !== "." && p !== "..")
  );
}
export function field(value: unknown): string {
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
export function noErrors(data: Record<string, unknown>) {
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

export function normalize(
  raw: string,
  native = false,
  order: "id" | "collection" = "id",
): TestCase[] {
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
    if (
      !record(item) ||
      Object.keys(item).some((k) => !["id", "name", "sourcePath", "group"].includes(k))
    )
      invalid();
    const id = field(item.id);
    const name = item.name === undefined ? id : field(item.name);
    const sourcePath = item.sourcePath === undefined ? undefined : field(item.sourcePath);
    if (sourcePath && !validPath(sourcePath)) invalid();
    const group = item.group === undefined ? undefined : field(item.group);
    const old = byId.get(id);
    if (old && (old.name !== name || old.sourcePath !== sourcePath || old.group !== group))
      invalid();
    byId.set(id, { id, name, sourcePath, ...(group && { group }) });
  }
  const tests = [...byId.values()];
  return order === "collection"
    ? tests
    : tests.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
