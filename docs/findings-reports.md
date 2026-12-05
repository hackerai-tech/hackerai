# Finding projects and report exports

A finding belongs to its source chat. Its project index follows that chat's
current project. Moving a task or deleting a project schedules bounded membership
updates; the project query checks current chat membership while those updates
finish, so old-project results are hidden immediately. Deleting a project keeps
the findings available globally. Existing chat/account deletion still removes
its findings.

After deploying this schema to an explicitly verified environment, run
`findings:backfillFindingProjects` with `{"cursor":null}` using that environment's
explicit deployment selector **before enabling project navigation**. The internal
mutation processes bounded pages and schedules continuations. Wait for those
jobs to finish and verify existing findings in both the global and project views.
Never select a deployment from its `dev` or `prod` label alone. Local and Preview
acceptance do not authorize running this migration in Production.

The Severity sort on the Findings page reads `severity_rank`, a numeric copy of
severity saved with every new or corrected finding. After deploying that schema
to an explicitly verified environment, and before the page that offers the sort,
run `findings:backfillFindingSeverityRank` with `{"cursor":null}` under the same
rules. Until it finishes, findings without a rank are listed after every ranked
finding in Severity order; Newest order and the totals do not use the rank. The
mutation writes only rows whose rank is missing or wrong, so it can be run again.

To roll the Severity sort back, revert the page first. Keep
`severity_rank: v.optional(v.number())` and the two rank indexes in
`convex/schema.ts` for as long as any finding holds a rank: Convex rejects a
schema that omits a field stored documents contain, so reverting the schema with
the code fails the deploy. Remove the field and the indexes in a later deploy,
after a cleanup has unset `severity_rank` on every finding.

The totals above the list are counted on the server for the current project and
filters, not from loaded rows. One count reads at most 1,000 findings or 8 MB,
newest first (best matches first for a search); beyond that every number is a
floor with a plus sign, and all five severities are listed because a severity
outside the counted rows can still be in the list. A project total
follows each finding's stored project, so after a task moves between projects it
can briefly include findings the list already hides, until the membership update
has finished.

Evidence basis is an Agent-reported assessment, separate from severity,
confidence and active/closed lifecycle. Source review, runtime reproduction and
inconclusive are explicit saved fields with a factual reason. Older records stay
"Not recorded". File-reference availability never upgrades the evidence basis.
Corrections that change the target, analysis, PoC or evidence clear an earlier
label unless the Agent supplies a fresh status and reason together. Retesting
prepares an editable request in the original chat; it neither starts work nor
closes a finding automatically and preserves existing drafts.

Linked cards in private chats and Findings summaries read the saved decision.
A false-positive closure is Dismissed, and a revised active report is Corrected.
An out-of-scope closure records a valid finding that a program won't accept, so
it keeps its Out of scope label instead of becoming Dismissed.
Unreviewed means there is no saved correction or closure decision. Closed reports
are excluded from the active severity counts. The original transcript remains
available.

Selected exports retrieve each exact, authorized saved record. Missing records
fail the whole export. Reports are limited to 50 findings and 8 MiB of structured
input; the limits reject rather than truncate. They describe selected findings,
not full assessment coverage. Markdown, HTML, JSON, SARIF and PDF retain evidence,
limitations, correction/closure context and source provenance. These private
exports can include PoCs and captures; public shared-chat projections remain
separate.

Download PDF on a linked card exports that saved finding. Each PDF includes
its generated date, the decision and evidence limitations as of export time.

HTML is self-contained, escaped and has no active report links, images or scripts.
SARIF keeps evidence basis, lifecycle and the complete record in result properties;
none of those fields is emitted as a SARIF verification pass. PDF embeds a local
OFL-licensed Noto Sans font and attaches the exact JSON record. Characters outside
that font are visibly represented as Unicode code points, with a font note; the
attachment retains the original Unicode and unwrapped captures.

Text exports keep the existing native save command. PDF uses a distinct binary
save command and the same atomic replacement writer. Older Desktop shells fail
with an update instruction instead of writing base64 or corrupting the PDF.
Browser download initiation, confirmed native save, cancellation and failure are
separate telemetry outcomes. No export starts a model request or sandbox.
