import { z } from "zod";
import {
  EVIDENCE_BASIS_FIELDS,
  FINDING_EVIDENCE_LABELS,
  FINDING_EVIDENCE_STATUSES,
  findingEvidenceLabel,
  type FindingEvidenceStatus,
} from "./evidence-status-constants";

export {
  EVIDENCE_BASIS_FIELDS,
  FINDING_EVIDENCE_LABELS,
  FINDING_EVIDENCE_STATUSES,
  findingEvidenceLabel,
  type FindingEvidenceStatus,
};

export const findingEvidenceStatusSchema = z.enum(FINDING_EVIDENCE_STATUSES);
