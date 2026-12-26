import { v } from "convex/values";

export const findingCheckOriginValidator = v.union(
  v.literal("automatic"),
  v.literal("on_demand"),
);

export const findingCheckStatusValidator = v.union(
  v.literal("checking"),
  v.literal("confirmed"),
  v.literal("refuted"),
  v.literal("inconclusive"),
  v.literal("not_checked"),
);

/** What the check reported. Absent while it runs. */
export const findingCheckResultFields = {
  reason: v.optional(v.string()),
  summary: v.optional(v.string()),
  steps: v.optional(v.array(v.string())),
  evidence_refs: v.optional(v.array(v.string())),
  limitations: v.optional(v.array(v.string())),
  unverified_assumptions: v.optional(v.array(v.string())),
};
