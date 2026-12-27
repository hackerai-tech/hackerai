import { EVIDENCE_BASIS_FIELDS } from "./evidence-status";

// The check tests the weakness and required access too, which CWE, CVE and CVSS hold.
const CLAIM_FIELDS = [
  ...EVIDENCE_BASIS_FIELDS,
  "cwe",
  "cve",
  "cvss_vector",
] as const;

type Claim = Partial<Record<(typeof CLAIM_FIELDS)[number], unknown>>;

/**
 * Identify the claim and evidence of a saved finding. Closing it, or seeing it
 * again in another scan, changes updated_at but not this value.
 */
export const findingClaimRevision = async (finding: Claim): Promise<string> => {
  const claim = CLAIM_FIELDS.map((field) => finding[field] ?? null);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(claim)),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};
