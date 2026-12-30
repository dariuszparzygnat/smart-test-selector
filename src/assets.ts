import { fileURLToPath } from "node:url";
export function asset(name: string) {
  const base = import.meta.url.endsWith(".ts") ? "../examples/" : "./";
  return fileURLToPath(new URL(base + name, import.meta.url));
}
