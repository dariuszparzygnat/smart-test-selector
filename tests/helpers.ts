import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { parseInputs } from "../src/config.ts";

export function config(values: Record<string, string | undefined> = {}) {
  return parseInputs((key) => values[key] ?? "");
}
export function fixture(t: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "selector-test-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "work tree");
  mkdirSync(root);
  const env = {
    PATH: process.env.PATH,
    TMPDIR: temp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GITHUB_WORKSPACE: root,
    RUNNER_TEMP: temp,
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path: string, data: string | Buffer) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "trunk");
  git("config", "user.name", "Example");
  git("config", "user.email", "test@example.invalid");
  return { root, temp, env, git, write, commit };
}
