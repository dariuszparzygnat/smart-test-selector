import { lintSource } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin/recommend";

// Use only the bundled rules. Neither checkout configuration nor inline
// secretlint-disable directives may suppress the preflight check.
const config = {
  rules: recommendedRules
    .filter((rule) => rule.meta.id !== "@secretlint/secretlint-rule-filter-comments")
    .map((rule) => ({ id: rule.meta.id, rule })),
};

// Basic credentials encode user:password, including the separator even
// when either field is empty. Avoid matching titles like "basic validation".
function basicCredentials(text: string) {
  for (const [, token] of text.matchAll(/\bbasic[ \t]+([a-z0-9+/]{2,}={0,2})/gi)) {
    if (!token) continue;
    const bytes = Buffer.from(token, "base64");
    // Node's decoder tolerates truncated words such as "Operations".
    if (
      bytes.includes(0x3a) &&
      bytes.toString("base64").replace(/=+$/, "") === token.replace(/=+$/, "")
    )
      return true;
  }
  return false;
}

// Read each identifier once. Matching suffixes by backtracking across
// repeated "_TOKEN" segments would repeatedly scan the rest of the line.
function credentialAssignment(text: string) {
  // Match at the end of the identifier without consuming the next one.
  // Swift selectors such as login(token:password:) have no argument values.
  const assignment =
    /['"]?\s*(?:\]\s*)?(?:(?:=|:(?!:|(?:[a-z_]\w*:){0,16}\)))\s*\S|[(,]\s*['"\x60][^'"\x60\r\n])/iy;
  for (const match of text.matchAll(/[a-z0-9_-]+/gi)) {
    assignment.lastIndex = match.index + match[0].length;
    if (!assignment.test(text)) continue;
    if (credentialName(match[0])) return true;
  }
  return false;
}

function credentialName(name: string) {
  const keyword =
    /password|passwd|passphrase|(?:^|[_-])(?:pass|pwd)|secret(?:[_-]?(?:access[_-]?)?key(?:[_-]?base)?)?|(?:api|access|account|client|private)[_-]?key|token|authorization/gi;
  for (const match of name.matchAll(keyword)) {
    // Only the keyword is case-insensitive. An uppercase suffix starts a
    // new word in passwordProd, while passwordless is a different word.
    const next = name[match.index + match[0].length];
    if (!next || /[A-Z0-9_-]/.test(next)) return true;
  }
  return false;
}

// Additional local policy covers short values, placeholders and credentials
// without a vendor-specific format. A double colon qualifies a test name.
export function sensitive(text: string) {
  return (
    /-----BEGIN [\w ]*PRIVATE KEY/i.test(text) ||
    // Keep short quoted or header values protected. In prose a bare
    // "bearer" can also introduce an ordinary word like "tokens".
    /(?:^|["'\x60:=]\s*)bearer[ \t]+[a-z0-9._~+/-]+|\bbearer[ \t]+(?:[a-z0-9._~+/-]{16,}|[a-z]*[0-9._~+/-])/i.test(
      text,
    ) ||
    basicCredentials(text) ||
    credentialAssignment(text) ||
    /\bx-api-key\b['"]?(?:\s*[:,=]\s*\S|\s+[^\s:,=])/i.test(text) ||
    /:\/\/[^\s/@:]*:[^\s/@]+@/i.test(text) ||
    /\beyJ[\w-]+\.[\w-]+\.[\w-]*/.test(text) ||
    /gh[pousr]_\w{15,}|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|\bsk-[a-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{10,}|AIza[\w-]{35}|npm_\w{30,}|pypi-[\w-]{20,}/i.test(
      text,
    )
  );
}

// A patch can embed a short bearer value in arbitrary surrounding code.
// Keep the stricter check here even when the same phrase is a plausible title.
export function sensitivePatch(patch: string) {
  return /\bbearer\s+[a-z0-9._~+/-]+/i.test(patch) || sensitive(patch);
}

export async function containsSecret(fields: string[]) {
  if (fields.some(sensitive)) return true;
  const { messages } = await lintSource({
    source: { content: fields.join("\n"), filePath: "selection.txt", contentType: "text" },
    options: { config, maskSecrets: true, noPhysicFilePath: true },
  });
  return messages.length > 0;
}
