import { v } from "convex/values";

/** Finding fields a kept value may be restored from at download time. */
export const BOUNTY_RESTORE_FIELDS = [
  "title",
  "description",
  "impact",
  "target",
  "technical_analysis",
  "poc_description",
  "poc_script_code",
  "evidence",
] as const;

export type BountyRestoreField = (typeof BOUNTY_RESTORE_FIELDS)[number];

export const bountyDecisionValidator = v.union(
  v.literal("redact"),
  v.literal("keep"),
);

/**
 * One secret found in a stored report. Only low-confidence hits carry a
 * decision, the SHA-256 of their value and, when the value is in the
 * finding itself, where to read it again. No value is ever stored.
 */
export const bountyStoredSecretValidator = v.object({
  id: v.string(),
  kind: v.string(),
  confidence: v.union(v.literal("high"), v.literal("low")),
  steps: v.array(v.number()),
  decision: v.optional(bountyDecisionValidator),
  value_sha256: v.optional(v.string()),
  restore: v.optional(
    v.object({
      field: v.union(
        v.literal("title"),
        v.literal("description"),
        v.literal("impact"),
        v.literal("target"),
        v.literal("technical_analysis"),
        v.literal("poc_description"),
        v.literal("poc_script_code"),
        v.literal("evidence"),
      ),
      offset: v.number(),
      length: v.number(),
    }),
  ),
});
