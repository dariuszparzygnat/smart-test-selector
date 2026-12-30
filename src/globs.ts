import { Minimatch } from "minimatch";

function compile(pattern: string) {
  return new Minimatch(pattern, {
    platform: "linux",
    dot: true,
    nonegate: true,
    nocomment: true,
  });
}

const literal = (text: string) => text.replace(/[[\]]/g, "\\$&");
// Preserve extension classes in patterns like [[...slug]]/[id].[jt]s.
// In normalized test titles NUL represents a slash. It still delimits
// a literal route segment even though wildcards can match across it.
function escapeRoutes(pattern: string) {
  return pattern.replace(/(^|[/\0])\[{1,2}(?:\.\.\.)?[\w-]+\]{1,2}(?=[/\0.]|$)/g, literal);
}

export function routeGlob(pattern: string) {
  const raw = pattern.replaceAll("\\", "\\\\");
  const routes = escapeRoutes(raw);
  if (routes === raw) return;
  const rule = compile(routes);
  return (value: string) => rule.match(value);
}

// Repository paths use "/" on all hosts. A backslash in a test ID (such
// as a PHP namespace) is data, never a path separator or an escape.
export function glob(pattern: string) {
  const raw = pattern.replaceAll("\\", "\\\\");
  const variants = new Set([raw]);
  if (raw.includes("[")) {
    variants.add(literal(raw));
    variants.add(escapeRoutes(raw));
  }
  const rules = [...variants].map(compile);
  return (value: string) => rules.some((rule) => rule.match(value));
}

export function pathRule(pattern: string) {
  const matches = glob(pattern);
  return (path: string) => path === pattern || matches(path);
}
