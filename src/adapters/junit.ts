import { readdir, realpath, stat } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { asset } from "../assets.ts";
import { invalid, normalize } from "../inventory.ts";
import { inside, readBounded, record } from "../runtime.ts";
import { type Adapter, Ambiguous, Unsupported } from "./types.ts";

export async function junitPaths(cwd: string, dependencies: string) {
  const paths: string[] = [];
  // Gradle has a separate output directory per compiler. A scan of
  // just the Java root would silently omit Groovy or Scala tests.
  const candidates = ["target/test-classes"];
  try {
    for (const entry of await readdir(join(cwd, "build/classes"), { withFileTypes: true }))
      if (entry.isDirectory() || entry.isSymbolicLink())
        candidates.push(`build/classes/${entry.name}/test`);
  } catch (error) {
    if (!record(error) || error.code !== "ENOENT") throw error;
  }
  for (const path of candidates) {
    try {
      if ((await stat(join(cwd, path))).isDirectory()) paths.push(path);
    } catch (error) {
      if (!record(error) || error.code !== "ENOENT") throw error;
    }
  }
  if (paths.length > 1) throw new Ambiguous();
  const jar = process.env.JUNIT_CONSOLE_JAR;
  if (!paths[0] || !jar) throw new Unsupported();
  const classes = await realpath(join(cwd, paths[0]));
  if (!inside(cwd, classes)) invalid();
  const consoleJar = await realpath(jar);
  const classpath = [
    consoleJar,
    classes,
    join(cwd, paths[0].replace(/test-classes$/, "classes").replace(/\/test$/, "/main")),
  ];
  if (paths[0].startsWith("build/"))
    classpath.push(join(cwd, "build/resources/test"), join(cwd, "build/resources/main"));
  if (classpath.some((p) => p.includes(delimiter))) invalid();
  if (dependencies) {
    const extra = (await readBounded(resolve(cwd, dependencies), 256 * 1024, [cwd])).trim();
    if (!extra || /[\r\n\0]/.test(extra) || extra.split(delimiter).includes("")) invalid();
    classpath.push(extra);
  }
  return { classes, jar: consoleJar, entries: classpath.slice(1).join(delimiter) };
}

export const junit: Adapter = {
  id: "junit",
  detect: ({ files }) =>
    files.some((f) => ["pom.xml", "build.gradle", "build.gradle.kts"].includes(f)),
  async list({ config, cwd, run }) {
    const { classes, jar, entries } = await junitPaths(cwd, config.classpath);
    const raw = await run(
      "java",
      ["-cp", [jar, entries].join(delimiter), asset("SelectorInventory.java"), classes],
      cwd,
    );
    const lines = raw.trimEnd().split(/\r?\n/);
    const count = lines.pop();
    if (count !== `count:${lines.length}`) invalid();
    const names = lines.map((line) => {
      if (!line.startsWith("class:")) invalid();
      return line.slice(6);
    });
    if (names.some((n) => !javaName.test(n))) invalid();
    return { kind: "junit", tests: normalize(JSON.stringify(names)) };
  },
};
export const javaName = /^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*$/u;
