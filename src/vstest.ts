export const settingsName = "selection.runsettings";
export const maxInlineFilter = 16_384;

export function vstestFilter(ids: string[]) {
  // Reject ambiguous VSTest operators, escape literal parameter parentheses.
  if (ids.some((id) => /[%"'\\&|=!~\s\uFFFE\uFFFF]/.test(id)))
    throw new Error("Ambiguous VSTest identifier");
  return ids.map((id) => `FullyQualifiedName=${id.replace(/[()]/g, "\\$&")}`).join("|");
}

export function runSettings(expression: string) {
  const xml = expression.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<?xml version="1.0" encoding="utf-8"?>
<RunSettings>
  <RunConfiguration>
    <TestCaseFilter>${xml}</TestCaseFilter>
    <TreatNoTestsAsError>true</TreatNoTestsAsError>
  </RunConfiguration>
</RunSettings>
`;
}
