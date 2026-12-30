import { Minimatch } from "minimatch";

// Paths and IDs are case-sensitive POSIX strings on every runner. Leading
// dots, exclamation marks and hashes can all be part of a test name.
export function glob(pattern: string) {
  return new Minimatch(pattern, {
    platform: "linux",
    dot: true,
    nonegate: true,
    nocomment: true,
    windowsPathsNoEscape: true,
  });
}

export function pathRule(pattern: string) {
  const normal = glob(pattern);
  // Keep character classes working while also recognizing route directories
  // such as [slug] and [...params] inside an otherwise wildcard pattern.
  if (!pattern.includes("[")) return (path: string) => path === pattern || normal.match(path);
  const escapeBrackets = (value: string) =>
    value.replace(/[[\]]/g, (c) => (c === "[" ? "[[]" : "[]]"));
  const literal = glob(escapeBrackets(pattern));
  // A file glob can still use a character class under a literal route.
  const routes = glob(pattern.replace(/\[[^/\]]+\](?=\/)/g, escapeBrackets));
  return (path: string) =>
    path === pattern || literal.match(path) || routes.match(path) || normal.match(path);
}
