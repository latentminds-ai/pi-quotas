// Providers may serialize percentages as numbers or numeric strings.
export function parseUsagePercent(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const percent = Number(value);
  return Number.isFinite(percent) ? percent : undefined;
}
