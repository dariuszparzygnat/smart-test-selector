import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";

// Use the native --test-list grammar, without parsing human-facing logs.
export default class Inventory {
  onBegin(_config, suite) {
    this.rows = suite.allTests().map((test) => {
      const [, project, file, ...titles] = test.titlePath();
      const parts = [...(project ? [`[${project}]`] : []), file, ...titles];
      if (
        parts.some((part) => !part || /[›>\r\n]/.test(part) || part.trim() !== part) ||
        /[[\]]/.test(project) ||
        /^[#[]/.test(file)
      ) {
        throw new Error("Ambiguous --test-list component");
      }
      return {
        id: parts.join(" › "),
        sourcePath: relative(process.cwd(), test.location.file).replaceAll("\\", "/"),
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
