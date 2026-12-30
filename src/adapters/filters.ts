import { dirname, join } from "node:path";
import { maxInlineFilter, settingsName, vstestFilter } from "../vstest.ts";
import { validPath } from "../inventory.ts";
import { goName } from "./go.ts";
import { javaName } from "./junit.ts";
import type { FilterKind, Inventory } from "./types.ts";

// Vitest first matches filenames by case-insensitive substring. It only
// restricts lines for exact paths, so an extra matched file runs in full.
export async function checkVitestFiles(ids: string[], { tests, listVitestLocations }: Inventory) {
  const file = (id: string) => {
    const path = /^([^:]+):[1-9]\d*$/.exec(id)?.[1];
    if (!path || !validPath(path)) throw new Error("Invalid Vitest location");
    return path;
  };
  // Sharding can remove a file and a suite declaration can add lines.
  // Check exact locations on every native selection, even with unique names.
  if (listVitestLocations) {
    const matched = new Set(await listVitestLocations(ids));
    if (matched.size !== ids.length || ids.some((id) => !matched.has(id)))
      throw new Error("Ambiguous Vitest filter");
    return;
  }
  const selected = new Set(ids.map(file));
  const others = new Set<string>();
  for (const test of tests) {
    const path = file(test.id);
    if (!selected.has(path)) others.add(path);
  }
  // A supplied inventory must not launch project code. Guard against
  // collisions even when test.dir strips every parent of the filter.
  const filenames = [...others].join("\n").toLocaleLowerCase();
  const collision = [...selected].some((path) =>
    filenames.includes(path.slice(path.lastIndexOf("/") + 1).toLocaleLowerCase()),
  );
  if (collision) throw new Error("Ambiguous Vitest filter");
}

// Only data for the caller's existing command. Never emit a program name or shell text.
export function filterArgs(
  kind: FilterKind,
  ids: string[],
  selectedFile: string,
  vitestWholeFiles?: ReadonlySet<string>,
): string[] {
  if (
    ["e2e", "vitest"].includes(kind) &&
    ids.some(
      (id) =>
        /^[-@]|[?*{}!]/.test(id) ||
        (kind === "e2e" && /[[\]]/.test(id)) ||
        (!/^([^:]+):[1-9]\d*$/.test(id) &&
          !(kind === "vitest" && vitestWholeFiles?.has(id) && !id.includes(":") && validPath(id))),
    )
  )
    throw new Error("Unsafe location filter");
  if (["rust", "mtp", "pytest"].includes(kind) && ids.some((id) => /^[-@]/.test(id)))
    throw new Error("Unsafe runner ID");
  switch (kind) {
    case "go":
      if (ids.some((id) => !goName.test(id))) throw new Error("Unsafe Go name");
      return ["-run", `^(${ids.join("|")})$`];
    case "junit":
      if (ids.some((id) => !javaName.test(id))) throw new Error("Unsafe JUnit class");
      return ids.map((id) => `--select-class=${id}`);
    case "xcode":
      // Xcode treats slashes as hierarchy separators even inside a Swift
      // raw identifier. It can accept the filter and run zero tests.
      for (const id of ids)
        for (const [name] of id.matchAll(/`[^`]*`/g))
          if (name.includes("/")) throw new Error("Ambiguous Xcode identifier");
      return ids.map((id) => `-only-testing:${id}`);
    case "vstest": {
      const expression = vstestFilter(ids);
      return Buffer.byteLength(expression) <= maxInlineFilter
        ? [`--TestCaseFilter:${expression}`]
        : [`--Settings:${join(dirname(selectedFile), settingsName)}`];
    }
    case "mtp":
      return ["--filter-uid", ...ids];
    case "pytest":
      return ["--", ...ids];
    case "playwright":
      return ["--test-list", selectedFile];
    case "vitest":
    case "e2e":
      return ids;
    case "jest-files":
      if (ids.some((id) => /^[-@]/.test(id))) throw new Error("Unsafe Jest path");
      return ["--runTestsByPath", ...ids];
    case "jest":
      return [
        "--testNamePattern=^(?:" +
          ids.map((id) => id.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&")).join("|") +
          ")$",
      ];
    case "rust":
      return ["--", "--exact", ...ids];
    case "custom":
      return [];
  }
}
