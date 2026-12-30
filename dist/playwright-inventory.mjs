import { writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const posix = (file) => file.split(sep).join("/");

// Use the native --test-list grammar, without parsing human-facing logs.
export default class Inventory {
  onBegin(config, suite) {
    this.rows = suite
      .allTests()
      .filter((test) => test.expectedStatus !== "skipped")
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
        return {
          id: parts.join(" › "),
          sourcePath: posix(relative(process.cwd(), join(config.rootDir, spec))),
        };
      });
  }
  onEnd(result) {
    if (
      result.status !== "passed" ||
      !this.rows?.length ||
      new Set(this.rows.map((t) => t.id)).size !== this.rows.length
    )
      return { status: "failed" };
    writeFileSync(
      join(process.env.RUNNER_TEMP, "playwright-tests.json"),
      JSON.stringify(this.rows),
      { flag: "wx", mode: 0o600 },
    );
  }
}
