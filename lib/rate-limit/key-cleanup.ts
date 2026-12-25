export const isFreeQuotaSubjectRateLimitKey = (
  key: string,
  freeQuotaSubject: string,
): boolean => {
  return (
    key.startsWith(`free_limit:${freeQuotaSubject}:`) ||
    key === `free_referral_bonus:${freeQuotaSubject}` ||
    (key.startsWith("free_referral_bonus_grant:") &&
      key.endsWith(`:${freeQuotaSubject}`)) ||
    key.startsWith(`free_agent_limit:${freeQuotaSubject}:`) ||
    key.startsWith(`free_monthly_cost:${freeQuotaSubject}:`) ||
    key.startsWith(`free_monthly_subagent_cost:${freeQuotaSubject}:`) ||
    key.startsWith(`free_weekly_cost:v1:${freeQuotaSubject}:`) ||
    key === `free_weekly_allowance_owner:v1:${freeQuotaSubject}` ||
    key === `free_capped_refill_owner:v1:${freeQuotaSubject}` ||
    key === `free_recurring_weekly:v1:${freeQuotaSubject}` ||
    key === `free_usage_budget_started:v1:${freeQuotaSubject}` ||
    key === `free_run_lock:${freeQuotaSubject}` ||
    key === `free_agent_activation:v1:${freeQuotaSubject}`
  );
};

/** `free_agent_activation_assignment:v<version>:<userId>`, exact owner only. */
const isFreeAgentActivationAssignmentKey = (
  key: string,
  userId: string,
): boolean => {
  const match = /^free_agent_activation_assignment:v\d+:(.+)$/.exec(key);
  return match?.[1] === userId;
};

export const isUserRateLimitKey = (key: string, userId: string): boolean => {
  return (
    isFreeAgentActivationAssignmentKey(key, userId) ||
    key === `prepared_compaction:v1:${userId}` ||
    key.startsWith(`usage:monthly:${userId}:`) ||
    key === `upgrade:carryover:${userId}` ||
    key.startsWith(`upgrade:carryover:${userId}:`) ||
    isFreeQuotaSubjectRateLimitKey(key, userId) ||
    (key.startsWith("team:debt_applied:") && key.endsWith(`:${userId}`))
  );
};
