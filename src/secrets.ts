import { lintSource } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin/recommend";

// Use only the bundled rules. Neither checkout configuration nor inline
// secretlint-disable directives may suppress the preflight check.
const config = {
  rules: recommendedRules
    .filter((rule) => rule.meta.id !== "@secretlint/secretlint-rule-filter-comments")
    .map((rule) => ({ id: rule.meta.id, rule })),
};

// Additional local policy covers short values, placeholders and credentials
// without a vendor-specific format. A double colon qualifies a test name.
export function sensitive(text: string) {
  return (
    /-----BEGIN [\w ]*PRIVATE KEY|bearer\s+[a-z0-9._-]+/i.test(text) ||
    /(?:password|passwd|(?:\b|[_-])pass|secret(?:[_-]?(?:access[_-]?)?key(?:[_-]?base)?)?|api[_-]?key|token|authorization|client[_-]?key|private[_-]?key)['"]?\s*(?:\]\s*)?(?:=|:(?!:))\s*\S/i.test(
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
