import { z } from "zod";

/**
 * Closed provider refusals that make a recorded failure definite. E2B refuses
 * to restore the memory of a snapshot taken while its guest agent was not
 * responding: nothing starts, the paused disk stays intact, and every later
 * memory restore is refused the same way until the sandbox is rebooted.
 */
export const RESUME_FAILURE_REASONS = ["guest_agent_unresponsive"] as const;
export type ResumeFailureReason = (typeof RESUME_FAILURE_REASONS)[number];

export const failureSchema = z.object({
  sandboxId: z.string().min(1),
  region: z.enum(["us-east-1", "us-west-2", "eu-central-1"]),
  template: z.string().min(1),
  sandboxVersion: z.string().min(1),
  attempts: z.array(z.string().uuid()).min(1).max(2),
  uncertain: z.boolean(),
  timeoutOnly: z.boolean().optional(),
  // Present only while this refusal is the latest recorded evidence.
  reason: z.enum(RESUME_FAILURE_REASONS).optional(),
  lastFailedAt: z.number(),
});
export type ResumeFailures = z.infer<typeof failureSchema>;
