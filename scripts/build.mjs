import { build } from "esbuild";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
const result = await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: "dist/index.js",
  write: false,
  metafile: true,
  // Secretlint ships documentation credentials in comments and exception
  // lists. Omit those examples from the distributed Action. Keep the rules
  // active, including for values the upstream rules would exempt as examples.
  plugins: [
    {
      name: "omit-secretlint-examples",
      setup(build) {
        build.onLoad(
          {
            filter:
              /[\\/]@secretlint[\\/]core[\\/]module[\\/]builtin[\\/]rules[\\/](aws|docker|shopify)[\\/]index\.js$/,
          },
          async ({ path }) => {
            const source = await readFile(path, "utf8");
            return {
              contents: source
                .replace(/(const DOCKER_SWARM_UNLOCK_KEY_EXAMPLES = )\[[^\]]*\]/, "$1[]")
                .replace(/(AWS(?:AccountID|SecretAccessKey): )\["[^"]+"\]/g, "$1[]")
                .replace(/^ +\* e\.g\.\) shp\w+\r?\n/gm, ""),
            };
          },
        );
      },
    },
  ],
  banner: {
    js: "import {createRequire as __load} from 'node:module'; const require = __load(import.meta.url);",
  },
});
const runner = await build({
  entryPoints: ["src/run.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: "run/index.js",
  write: false,
});
const assets = new Map([
  ["dist/index.js", result.outputFiles[0].contents],
  ["run/index.js", runner.outputFiles[0].contents],
]);
for (const name of [
  "list_pytest.py",
  "playwright-inventory.mjs",
  "SelectorInventory.java",
  "SelectorSkips.cs",
])
  assets.set(`dist/${name}`, await readFile(`examples/${name}`));
const names = new Set(
  Object.keys(result.metafile.inputs)
    .map((path) => path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1])
    .filter(Boolean),
);
const notices = [];
for (const name of [...names].sort()) {
  const files = (await readdir(`node_modules/${name}`))
    .filter((file) => /^license(?:\.|$)/i.test(file))
    .sort();
  if (!files.length) throw new Error(`Missing license for ${name}`);
  for (const file of files) {
    const license = await readFile(`node_modules/${name}/${file}`, "utf8");
    notices.push(`${name}\n${license.trim()}`);
  }
}
assets.set("dist/LICENSES.txt", Buffer.from(`${notices.join("\n\n")}\n`));
await mkdir("dist", { recursive: true });
for (const [path, bytes] of assets) {
  if (process.argv.includes("--check")) {
    if (!(await readFile(path)).equals(bytes)) throw new Error(`Stale ${path} — run npm run build`);
  } else await writeFile(path, bytes);
}
