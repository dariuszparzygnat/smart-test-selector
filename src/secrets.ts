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
    if (token && Buffer.from(token, "base64").includes(0x3a)) return true;
  }
  return false;
}

// Additional local policy covers short values, placeholders and credentials
// without a vendor-specific format. A double colon qualifies a test name.
export function sensitive(text: string) {
  return (
    /-----BEGIN [\w ]*PRIVATE KEY|bearer\s+[a-z0-9._-]+/i.test(text) ||
    basicCredentials(text) ||
    /(?:password|passwd|passphrase|(?:\b|[_-])(?:pass|pwd)|secret(?:[_-]?(?:access[_-]?)?key(?:[_-]?base)?)?|(?:api|account|client|private)[_-]?key|token|authorization)['"]?\s*(?:\]\s*)?(?:(?:=|:(?!:))\s*\S|[(,]\s*['"\x60][^'"\x60\r\n])/i.test(
      text,
    ) ||
    /\bx-api-key\b['"]?\s*(?:[:,=]|\s+)\s*\S/i.test(text) ||
    /:\/\/[^\s/@:]*:[^\s/@]+@/i.test(text) ||
    /\beyJ[\w-]+\.[\w-]+\.[\w-]*/.test(text) ||
    /gh[pousr]_\w{15,}|github_pat_|(?:AKIA|ASIA)[A-Z0-9]{16}|\bsk-[a-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}|glpat-[\w-]{16,}|xox[baprs]-[\w-]{10,}|AIza[\w-]{35}|npm_\w{30,}|pypi-[\w-]{20,}/i.test(
      text,
    )
  );
}

export async function containsSecret(fields: string[]) {
  if (fields.some(sensitive)) return true;
  const { messages } = await lintSource({
    source: { content: fields.join("\n"), filePath: "selection.txt", contentType: "text" },
    options: { config, maskSecrets: true, noPhysicFilePath: true },
  });
  return messages.length > 0;
}
