import { matchesGlob } from "node:path/posix";
import { basename, resolve } from "node:path";
import type { Inventory } from "./adapters/types.ts";
import { type Change, looksLikeTest } from "./git.ts";
import { type Run, inside } from "./runtime.ts";

// Only ask Git for declaration tokens at the tested revision. Never use a
// filename alone, inspect test bodies for scoring, or infer a partial class.
export async function mapSources(
  inv: Inventory,
  changed: Change[],
  run: Run,
  root: string,
  scope: string,
  head: string,
  testPaths: string[] = [],
) {
  if (inv.kind !== "xcode" && inv.kind !== "vstest") return;
  const swift = inv.kind === "xcode";
  const ext = swift ? ".swift" : ".cs";
  const project = resolve(root, scope);
  const typeName = (path: string) => basename(path).slice(0, -ext.length);
  const paths = changed
    .filter((c) => c.status !== "D")
    .map((c) => c.paths.at(-1))
    .filter(
      (p): p is string =>
        !!p &&
        p.toLowerCase().endsWith(ext) &&
        inside(project, resolve(root, p)) &&
        (looksLikeTest(p) || testPaths.some((glob) => matchesGlob(p, glob))),
    );
  if (!paths.length) return;
  // Flat Xcode IDs don't say which file owns Target/function(). A matching
  // suite in the same target is insufficient to map the whole changed file.
  const targetsWithTopLevelTests = new Set<string>();
  if (swift) {
    for (const { id } of inv.tests) {
      const parts = id.split("/");
      if (parts.length === 2 && parts[0]) targetsWithTopLevelTests.add(parts[0]);
    }
  }
  // An external reference could be a derived test class (including a
  // qualified or multiline base type). Linked sources may be anywhere
  // in the checkout, even though we only map files inside the project.
  const types = new Set(
    paths.map(typeName).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
  );
  if (!types.size) return;
  // Capture a declaration keyword even if its name is on another line,
  // separated by a comment, escaped or outside our identifier grammar.
  const keywords = new Set([
    "class",
    "struct",
    "actor",
    "extension",
    "record",
    "enum",
    "protocol",
    "interface",
  ]);
  const pattern = `(partial[[:space:]]+)?(${[...keywords].join("|")})([[:space:]]+[a-zA-Z_][a-zA-Z0-9_]*)?`;
  const markers = swift
    ? "XCTestCase|@Suite|@Test"
    : "[[]([a-zA-Z0-9_.]+[.])?(TestClass|TestMethod|Fact|Theory|Test|TestCase|TestFixture)(Attribute)?";
  // Only the fixed, case-insensitive language pathspec uses glob matching.
  // Never interpret a changed filename as a Git pathspec.
  const grep = (...options: string[]) =>
    run(
      "git",
      [
        "--no-literal-pathspecs",
        "grep",
        "--no-textconv",
        "-z",
        ...options,
        head,
        "--",
        `:(icase)*${ext}`,
      ],
      root,
      2 * 1024 * 1024,
      10_000,
      { allowNoMatch: true },
    );
  // -I silently omits binary-classified sources, including UTF-16 C#.
  // Compare NUL-delimited names of all nonempty sources with the text scan.
  const all = await grep("-a", "-l", "-F", "-e", "");
  if (!all || all !== (await grep("-I", "-l", "-e", "^"))) return;
  const output = await grep(
    "-I",
    "-o",
    "-w",
    "-E",
    "-e",
    `${pattern}|${markers}|${[...types].join("|")}`,
  );
  const declarations = new Map<string, string[]>(),
    counts = new Map<string, number>(),
    marked = new Set<string>(),
    ambiguous = new Set<string>();
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [key, token] = line.split("\0");
    if (!key?.startsWith(`${head}:`) || !key.toLowerCase().endsWith(ext) || !token) continue;
    const path = key.slice(head.length + 1);
    if (keywords.has(token)) {
      ambiguous.add(path);
      continue;
    }
    if (types.has(token)) {
      // The single-declaration check below already excludes other suites in
      // this file. Its filename header and constructors are not inheritance.
      if (!paths.includes(path) || typeName(path) !== token)
        counts.set(token, (counts.get(token) ?? 0) + 1);
      continue;
    }
    if (swift && /^class\s+(?:func|var|subscript)$/.test(token)) continue;
    const parts = token.split(/\s+/);
    const name = parts.at(-1);
    if (parts.length < 2 || !name) {
      marked.add(path);
      continue;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const list = declarations.get(path) ?? [];
    list.push(parts[0] === "class" || parts[0] === "struct" ? name : "");
    declarations.set(path, list);
  }
  for (const path of paths) {
    const name = typeName(path);
    const declared = declarations.get(path);
    if (
      ambiguous.has(path) ||
      !marked.has(path) ||
      declared?.length !== 1 ||
      declared[0] !== name ||
      counts.get(name) !== 1
    )
      continue;
    const candidates = inv.tests.filter((t) =>
      swift ? t.id.split("/")[1] === name : t.id.split("(")[0]?.split(".").at(-2) === name,
    );
    const owners = new Set(
      candidates.map((t) =>
        swift ? t.id.split("/")[0] : t.id.split("(")[0]?.split(".").slice(0, -1).join("."),
      ),
    );
    const [owner] = owners;
    if (
      !owner ||
      owners.size !== 1 ||
      targetsWithTopLevelTests.has(owner) ||
      candidates.some((t) => t.sourcePath && t.sourcePath !== path)
    )
      continue;
    for (const test of candidates) test.sourcePath = path;
  }
}
