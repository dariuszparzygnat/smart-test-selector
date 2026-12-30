import { type TestCase, validPath } from "../inventory.ts";
import { goName } from "./go.ts";
import { javaName } from "./junit.ts";
import type { FilterKind } from "./types.ts";

// Vitest first matches filenames by case-insensitive substring. It only
// restricts lines for exact paths, so an extra matched file runs in full.
function checkVitestFiles(ids: string[], tests: readonly Pick<TestCase, "id">[]) {
  const file = (id: string) => {
    const path = /^([^:]+):[1-9]\d*$/.exec(id)?.[1];
    if (!path || !validPath(path)) throw new Error("Invalid Vitest location");
    return path;
  };
  const selected = new Set(ids.map(file));
  const others = new Set<string>();
  for (const test of tests) {
    const path = file(test.id);
    if (!selected.has(path)) others.add(path);
  }
  const candidates = [...others].map((path) => path.toLocaleLowerCase());
  // Neither the project root nor test.dir is in Vitest's list output.
  // Any shared directory prefix can be stripped before substring matching.
  const filenames = candidates.join("\n");
  for (const path of selected) {
    const filter = path.toLocaleLowerCase();
    if (!filenames.includes(filter.slice(filter.lastIndexOf("/") + 1))) continue;
    for (let start = 0; ; ) {
      const prefix = filter.slice(0, start);
      const relative = filter.slice(start);
      if (candidates.some((other) => other.startsWith(prefix) && other.includes(relative, start)))
        throw new Error("Ambiguous Vitest filter");
      const slash = filter.indexOf("/", start);
      if (slash < 0) break;
      start = slash + 1;
    }
  }
}

// Only data for the caller's existing command. Never emit a program name or shell text.
export function filterArgs(
  kind: FilterKind,
  ids: string[],
  selectedFile: string,
  tests?: readonly Pick<TestCase, "id">[],
): string[] {
  if (
    ["e2e", "vitest"].includes(kind) &&
    ids.some(
      (id) =>
        /^[-@]|[?*{}!]/.test(id) ||
        (kind === "e2e" && /[[\]]/.test(id)) ||
        !/^([^:]+):[1-9]\d*$/.test(id),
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
      return ids.map((id) => `-only-testing:${id}`);
    case "vstest": {
      // VSTest parses an expression, not a series of literal command arguments.
      if (ids.some((id) => /[%"'\\]|^\s|\s$/.test(id)))
        throw new Error("Ambiguous VSTest identifier");
      const expr = ids
        .map((id) => `FullyQualifiedName=${id.replace(/[()&|=!~]/g, "\\$&")}`)
        .join("|");
      return [`--TestCaseFilter:${expr}`];
    }
    case "mtp":
      return ["--filter-uid", ...ids];
    case "pytest":
      return ["--", ...ids];
    case "playwright":
      return ["--test-list", selectedFile];
    case "vitest":
      if (!tests?.length) throw new Error("Missing Vitest inventory");
      checkVitestFiles(ids, tests);
      return ids;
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
