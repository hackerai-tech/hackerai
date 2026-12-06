/** The only function the new-payer report key can call. */
export const NEW_PAYER_REPORT_FUNCTION = "newPayerEnforcementReport:daily";

/**
 * The dedicated read-only report key, or undefined when it is unset or equal
 * to a broader service key, so a shared secret never grants either scope.
 */
export function newPayerReportKey(): string | undefined {
  const key = process.env.CONVEX_NEW_PAYER_REPORT_KEY;
  if (
    !key ||
    key === process.env.CONVEX_SERVICE_ROLE_KEY ||
    key === process.env.CONVEX_USER_RESEARCH_SERVICE_KEY
  )
    return undefined;
  return key;
}

export function validateNewPayerReportKey(serviceKey: string): void {
  const expected = newPayerReportKey();
  if (!expected || serviceKey !== expected)
    throw new Error("Unauthorized: Invalid new payer report key");
}
