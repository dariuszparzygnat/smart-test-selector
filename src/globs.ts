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

function anyOf(variants: Set<string>) {
  const rules = [...variants].map(compile);
  return (value: string) => rules.some((rule) => rule.match(value));
}

export function routeGlob(pattern: string) {
  const raw = pattern.replaceAll("\\", "\\\\");
  const routes = escapeRoutes(raw);
  if (routes === raw) return;
  // Route precedence applies to the directory, not the interpretation
  // of a tag. Preserve a literal [smoke] title even when another title
  // matches the class, including when the file uses an extension class.
  const variants = new Set([routes, literal(raw)]);
  const separator = raw.search(/::| › /);
  if (separator >= 0)
    variants.add(escapeRoutes(raw.slice(0, separator)) + literal(raw.slice(separator)));
  return anyOf(variants);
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
  return anyOf(variants);
}

export function pathRule(pattern: string) {
  const matches = glob(pattern);
  return (path: string) => path === pattern || matches(path);
}
