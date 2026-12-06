import { v } from "convex/values";

export const reportTiming = v.union(
  v.object({ type: v.literal("once"), at: v.number() }),
  v.object({ type: v.literal("interval"), minutes: v.number() }),
  v.object({
    type: v.literal("weekly"),
    time: v.string(),
    weekdays: v.array(v.number()),
    timezone: v.string(),
  }),
);

export const reportEntry = v.object({
  findingId: v.id("findings"),
  repeated: v.boolean(),
});

export const reportStatus = v.union(
  v.literal("completed"),
  v.literal("skipped"),
  v.literal("failed"),
);

export const reportRun = v.object({
  at: v.number(),
  entries: v.array(reportEntry),
  clipped: v.boolean(),
  status: reportStatus,
});
