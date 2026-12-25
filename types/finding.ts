import type { Cvss31Breakdown, FindingSeverity } from "@/lib/findings/cvss31";
import type { FindingCodeLocation } from "@/lib/findings/validation";
import type { FindingCategory } from "@/lib/findings/category";
import type {
  FindingClosureReason,
  FindingStatus,
} from "@/lib/findings/lifecycle";

export type {
  Cvss31Breakdown,
  FindingCategory,
  FindingClosureReason,
  FindingSeverity,
  FindingStatus,
  FindingCodeLocation,
};

export interface FindingSummary {
  finding_id: string;
  title: string;
  target: string;
  endpoint?: string;
  severity: FindingSeverity;
  cvss_score: number;
  category: FindingCategory;
  status: FindingStatus;
  chat_id: string;
  chat_title: string;
  created_at: number;
  first_seen_at?: number;
  last_seen_at?: number;
  seen_count?: number;
  project_id?: string;
  evidence_status?: import("@/lib/findings/evidence-status").FindingEvidenceStatus;
  /** Saved closure or latest material correction; absent when none was recorded. */
  disposition?: import("@/lib/findings/disposition").FindingDisposition;
}

export interface FindingDetailRecord extends FindingSummary {
  description: string;
  impact: string;
  technical_analysis: string;
  poc_description: string;
  poc_script_code: string;
  remediation_steps: string;
  evidence: string;
  evidence_refs?: string[];
  evidence_verification?: import("@/lib/ai/subagents/contracts").EvidenceVerification;
  assumptions: string;
  evidence_status_reason?: string;
  confidence?: "low" | "medium" | "high";
  confidence_rationale?: string;
  correction_history?: Array<{
    updated_at: number;
    message_id: string;
    reason: string;
    changed_fields: string[];
    previous_severity: string;
    severity: string;
    previous_cvss_score: number;
    cvss_score: number;
    previous_confidence?: string;
    confidence?: string;
  }>;
  correction_count?: number;
  usefulness_feedback?: {
    answer: "useful" | "needs_correction" | "not_checked";
    report_updated_at: number;
    submitted_at: number;
  };
  counterevidence?: string;
  severity_change_conditions?: string;
  fix_effort: "trivial" | "low" | "medium" | "high";
  cvss_breakdown: Cvss31Breakdown;
  cvss_vector: string;
  method?: string;
  cve?: string;
  cwe?: string;
  code_locations?: FindingCodeLocation[];
  message_id: string;
  closure_reason?: FindingClosureReason;
  closure_context?: string;
  closed_at?: number;
  updated_at: number;
  /** Added by an export only; the live check is a separate record. */
  independent_check?: Omit<
    import("@/lib/findings/independent-check").FindingCheckView,
    "origin" | "subagent_id" | "started_at"
  >;
}

/** One Agent retest assessment. `interrupted` runs ended without a result. */
export type FindingAgentRetestView = {
  retest_id: string;
  chat_id: string;
  source_chat_id?: string;
  source_chat_deleted?: boolean;
  assistant_message_id: string;
  status: "running" | "finished";
  started_at: number;
  finished_at?: number;
  outcome?: import("@/lib/findings/agent-retest").AgentRetestOutcome;
  interrupted?: boolean;
  summary?: string;
  reproduction_steps?: string[];
  expected_result?: string;
  observed_result?: string;
  evidence_refs?: string[];
  evidence_verification?: import("@/lib/ai/subagents/contracts").EvidenceVerification;
  limitations?: string[];
  environment?: { kind: "cloud" | "local" | "desktop"; name?: string };
};

/** Response of GET /api/finding-retests. */
export type FindingRetestState =
  | { enabled: false }
  | {
      enabled: true;
      chat_title: string;
      retests: FindingAgentRetestView[];
      /**
       * The user's arm in the retest reminder experiment; absent when they are
       * not in it. Only "test" is offered "Retest in 7 days" and "Retest weekly".
       */
      reminder_arm?: "control" | "test";
    };

/** One individually saved hunt candidate. Agent judgment, never a finding. */
export type FindingHuntCandidateView = {
  candidate_key: string;
  surface: string;
  rationale: string;
  outcome: import("@/lib/findings/variant-hunt").HuntCandidateOutcome;
  evidence_basis?: import("@/lib/findings/variant-hunt").HuntEvidenceBasis;
  /** Agent's claim of a successful same-surface authorized control. Older rows omit it. */
  authorized_control_succeeded?: boolean;
  reproduction_steps: string[];
  expected_result?: string;
  observed_result?: string;
  evidence_refs: string[];
  evidence_verification?: import("@/lib/ai/subagents/contracts").EvidenceVerification;
  limitations: string[];
  recorded_at: number;
};

/** One hunt. `interrupted` hunts ended early; saved candidates are kept. */
export type FindingHuntView = {
  hunt_id: string;
  chat_id: string;
  source_chat_id?: string;
  source_chat_deleted?: boolean;
  assistant_message_id: string;
  status: "running" | "finished";
  started_at: number;
  finished_at?: number;
  interrupted?: boolean;
  summary?: string;
  limitations?: string[];
  environment?: { kind: "cloud" | "local" | "desktop"; name?: string };
  candidates: FindingHuntCandidateView[];
};

/** Response of GET /api/finding-hunts. */
export type FindingHuntState =
  | { enabled: false }
  | {
      enabled: true;
      chat_title: string;
      hunts: FindingHuntView[];
    };

export interface FindingOccurrenceRecord {
  occurrence_id: string;
  finding_id: string;
  chat_id: string;
  chat_title: string;
  message_id: string;
  seen_at: number;
  severity?: FindingSeverity;
  evidence_status?: import("@/lib/findings/evidence-status").FindingEvidenceStatus;
  chat_deleted?: boolean;
}

export interface FindingSourceChat {
  chat_id: string;
  chat_title: string;
}
