import { goName } from "./go.ts";
import { javaName } from "./junit.ts";
import type { FilterKind } from "./types.ts";

// Only data for the caller's existing command. Never emit a program name or shell text.
export function filterArgs(kind: FilterKind, ids: string[], selectedFile: string): string[] {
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
