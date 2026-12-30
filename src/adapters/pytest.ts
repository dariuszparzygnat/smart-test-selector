import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalize, invalid } from "../inventory.ts";
import { type Adapter, posixRelative } from "./types.ts";
import { asset } from "../assets.ts";

export const pytest: Adapter = {
  id: "pytest",
  detect: (markers) => markers.pytest,
  async list({ run, cwd, root }) {
    const local = join(
      cwd,
      ".venv",
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    const python = existsSync(local) ? local : process.platform === "win32" ? "python" : "python3";
    const rows = normalize(await run(python, [asset("list_pytest.py")], cwd));
    return {
      kind: "pytest",
      tests: rows.map((t) => {
        if (!t.sourcePath || !t.id.startsWith(`${t.sourcePath}::`)) invalid();
        return { ...t, sourcePath: posixRelative(root, resolve(cwd, t.sourcePath)) };
      }),
    };
  },
};
