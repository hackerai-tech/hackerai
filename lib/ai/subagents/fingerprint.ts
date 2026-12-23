import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { SubagentProfile } from "./contracts";

const normalize = (value: string): string =>
  value.trim().replace(/\s+/g, " ").toLowerCase();

export const createAgentFingerprint = ({
  profile,
  name,
  task,
  successCriteria,
  skills,
  dependencyIds,
}: {
  profile: SubagentProfile;
  name: string;
  task: string;
  successCriteria: string[];
  skills: string[];
  dependencyIds: string[];
}): string => {
  const canonical = JSON.stringify({
    profile,
    name: normalize(name),
    task: normalize(task),
    successCriteria: successCriteria.map(normalize),
    skills: skills.map(normalize).sort(),
    // Preserve fingerprints already stored for dependency-free tasks.
    ...(dependencyIds.length > 0 && {
      dependencyIds: dependencyIds.map(normalize).sort(),
    }),
  });
  return createHash("sha256").update(canonical).digest("hex");
};

export const createSubagentId = (): string =>
  `sa_${randomUUID().replaceAll("-", "")}`;

export const createSubagentUpdateMessageId = (
  parentTriggerRunId: string,
  targetAgentId: string,
  parentToolCallId: string,
): string =>
  `msg_${createHash("sha256")
    .update(
      JSON.stringify({
        parentTriggerRunId,
        targetAgentId,
        parentToolCallId,
      }),
    )
    .digest("hex")
    .slice(0, 16)}`;
