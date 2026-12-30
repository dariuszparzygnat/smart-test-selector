import { build } from "esbuild";
import { readFile, mkdir, writeFile } from "node:fs/promises";
const result = await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: "dist/index.js",
  write: false,
  metafile: true,
  banner: {
    js: "import {createRequire as __load} from 'node:module'; const require = __load(import.meta.url);",
  },
});
const assets = new Map([["index.js", result.outputFiles[0].contents]]);
for (const name of [
  "list_pytest.py",
  "playwright-inventory.mjs",
  "SelectorInventory.java",
  "SelectorSkips.cs",
])
  assets.set(name, await readFile(`examples/${name}`));
const names = new Set(
  Object.keys(result.metafile.inputs)
    .map((path) => path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1])
    .filter(Boolean),
);
const notices = [];
for (const name of [...names].sort()) {
  const license = await readFile(
    `node_modules/${name}${name.startsWith("@actions/") && name !== "@actions/http-client" ? "/LICENSE.md" : "/LICENSE"}`,
    "utf8",
  );
  notices.push(`${name}\n${license.trim()}`);
}
assets.set("LICENSES.txt", Buffer.from(`${notices.join("\n\n")}\n`));
await mkdir("dist", { recursive: true });
for (const [name, bytes] of assets) {
  const path = `dist/${name}`;
  if (process.argv.includes("--check")) {
    if (!(await readFile(path)).equals(bytes)) throw new Error(`Stale ${path} — run npm run build`);
  } else await writeFile(path, bytes);
}
