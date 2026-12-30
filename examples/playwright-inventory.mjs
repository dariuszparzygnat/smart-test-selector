import { realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const posix = (file) => file.split(sep).join("/");

// --test-list matches complete title components, including all descendants.
function hasAncestor(ids, id) {
  for (let end = id.indexOf(" › "); end !== -1; end = id.indexOf(" › ", end + 3)) {
    if (ids.has(id.slice(0, end))) return true;
  }
  return false;
}

// Use the native --test-list grammar, without parsing human-facing logs.
export default class Inventory {
  onBegin(config, suite) {
    // Applying --test-list before sharding would shard the subset again.
    // --list keeps unfocused tests that execution drops for test.only or describe.only.
    if (config.shard || suite._getOnlyItems?.().length !== 0) return;
    // Playwright automatically runs dependencies and teardowns when a
    // primary project is selected. They cannot satisfy the selection floor.
    const support = new Set(
      config.projects.flatMap((project) =>
        [...project.dependencies, project.teardown].filter(Boolean),
      ),
    );
    this.sharedSources = new Set();
    const required = new Set();
    const groups = new Map();
    this.rows = suite
      .allTests()
      .filter((test) => {
        const name = test.parent.project().name;
        if (!support.has(name) && test.expectedStatus !== "skipped") return true;
        if (test.expectedStatus !== "skipped") required.add(name);
        // A custom testMatch can point at an ordinary-looking source file.
        // Keep both the loaded spec and any helper declaring the hook.
        const [, , spec] = test.titlePath();
        this.sharedSources.add(posix(relative(process.cwd(), join(config.rootDir, spec))));
        this.sharedSources.add(posix(relative(process.cwd(), test.location.file)));
        return false;
      })
      .map((test) => {
        const [, project, spec, ...titles] = test.titlePath();
        // --test-list filters both the loaded spec and the test's declaration.
        // A test registered by a separate helper cannot satisfy both filters.
        const file = posix(relative(config.rootDir, test.location.file));
        if (posix(spec) !== file) throw new Error("Unaddressable Playwright test location");
        const parts = [...(project ? [`[${project}]`] : []), file, ...titles];
        if (
          parts.some((part) => !part || /[›\r\n]/.test(part) || part.trim() !== part) ||
          /[[\]]/.test(project) ||
          /^[#[]/.test(file)
        ) {
          throw new Error("Ambiguous --test-list component");
        }
        const id = parts.join(" › ");
        // A nested test can rely on every preceding step in the outermost
        // serial suite. Keep full test IDs for --test-list and always-include.
        let serial;
        for (let parent = test.parent; parent; parent = parent.parent) {
          if (parent.type !== "describe" && parent.type !== "file") continue;
          if (!["none", "default", "parallel", "serial"].includes(parent._parallelMode))
            throw new Error("Cannot determine Playwright suite mode");
          if (parent._parallelMode === "serial") serial = parent;
        }
        if (serial && !groups.has(serial)) groups.set(serial, id);
        return {
          id,
          group: groups.get(serial),
          sourcePath: posix(relative(process.cwd(), join(config.rootDir, spec))),
        };
      });
    // A project filter only triggers dependencies reachable from a selected
    // primary project. Record which primaries can cover each support project.
    const byName = new Map(config.projects.map((p) => [p.name, p]));
    if (required.size && byName.size !== config.projects.length) {
      this.rows = undefined;
      return;
    }
    const consumers = new Map([...required].map((name) => [name, []]));
    for (const project of config.projects) {
      if (support.has(project.name)) continue;
      const reachable = new Set([project.name]);
      for (const name of reachable) {
        const current = byName.get(name);
        for (const dep of current.dependencies) reachable.add(dep);
        if (current.teardown) reachable.add(current.teardown);
        consumers.get(name)?.push(project.name);
      }
    }
    this.requiredProjects = [...consumers.values()];
  }
  onEnd(result) {
    if (result.status !== "passed" || !this.rows?.length) return { status: "failed" };
    const ids = new Set(this.rows.map((t) => t.id));
    if (ids.size !== this.rows.length) return { status: "failed" };
    // An entry without a project name applies to every project.
    for (const id of ids) {
      if (hasAncestor(ids, id)) return { status: "failed" };
      const unscoped = id.replace(/^\[[^\]]+\] › /, "");
      if (id !== unscoped && (ids.has(unscoped) || hasAncestor(ids, unscoped)))
        return { status: "failed" };
    }
    // Exported paths are relative to the listing step. Keep that directory
    // relative to the checkout so a different runner can verify it too.
    const directory = process.env.GITHUB_WORKSPACE
      ? posix(relative(realpathSync(process.env.GITHUB_WORKSPACE), process.cwd()))
      : undefined;
    // A bare array is safe only when the listing is known to be at the root.
    const inventory =
      this.sharedSources.size || directory !== ""
        ? {
            format: "playwright-v1",
            directory,
            tests: this.rows,
            sharedSources: [...this.sharedSources],
            requiredProjects: this.requiredProjects,
          }
        : this.rows;
    writeFileSync(
      join(process.env.RUNNER_TEMP, "playwright-tests.json"),
      JSON.stringify(inventory),
      { flag: "wx", mode: 0o600 },
    );
  }
}
