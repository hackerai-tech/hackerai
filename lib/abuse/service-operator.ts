// Reserved for signed service calls. Never a WorkOS subject or browser role.
export const RESPONSE_SERVICE = "service:abuse-response";

export function responseServiceKey(env: NodeJS.ProcessEnv): string | undefined {
  const key = env.CONVEX_ABUSE_RESPONSE_KEY;
  if (
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    key === env.CONVEX_SERVICE_ROLE_KEY ||
    key === env.CONVEX_USER_RESEARCH_SERVICE_KEY ||
    key === env.CONVEX_NEW_PAYER_REPORT_KEY
  )
    return undefined;
  return key;
}
