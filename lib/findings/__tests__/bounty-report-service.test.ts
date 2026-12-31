/** @jest-environment node */
import { getFunctionName } from "convex/server";

jest.mock("@/convex/lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("@/convex/lib/utils", () => ({ validateServiceKey: jest.fn() }));
jest.mock("@/convex/lib/suspensionGuards", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => undefined),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => mockClient,
}));

import * as reports from "@/convex/findingBountyReports";
import { BOUNTY_RESTORE_FIELDS } from "@/convex/findingBountyReportValidators";
import {
  renderBountyReportMarkdown,
  type BountyReport,
  type BountyStep,
} from "../bounty-report";
import {
  buildBountyReport,
  composeBountyReport,
  getBountyReportView,
  renderBountyReportDownload,
  setBountySecretDecision,
  type BountyReportAgentInput,
  type BountyStepAgentInput,
  type CaptureFileReader,
} from "../bounty-report-service";
import { MAX_CAPTURE_EXCHANGES } from "../bounty-capture-verification";
import { parseCvss40Vector, type Cvss40Basis } from "../cvss40";

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;

/** In-memory Convex reader/writer for the bounty report functions. */
function createCtx(tables: Tables) {
  let nextId = 1;
  const query = (table: string) => ({
    withIndex: (index: string, build?: (q: any) => any) => {
      const filters: Array<(row: Row) => boolean> = [];
      const q: any = {
        eq: (field: string, value: unknown) => {
          filters.push((row) => row[field] === value);
          return q;
        },
        lte: (field: string, value: number) => {
          filters.push((row) => row[field] <= value);
          return q;
        },
      };
      build?.(q);
      let direction: "asc" | "desc" = "asc";
      const rows = () => {
        const matched = (tables[table] ?? []).filter((row) =>
          filters.every((filter) => filter(row)),
        );
        if (index === "by_finding_and_version")
          matched.sort((a, b) => a.version - b.version);
        return direction === "desc" ? [...matched].reverse() : matched;
      };
      const result: any = {
        order: (d: "asc" | "desc") => {
          direction = d;
          return result;
        },
        first: async () => rows()[0] ?? null,
        unique: async () => rows()[0] ?? null,
        take: async (n: number) => rows().slice(0, n),
      };
      return result;
    },
  });
  const find = (id: string) =>
    Object.values(tables)
      .flat()
      .find((row) => row._id === id);
  return {
    db: {
      query,
      insert: async (table: string, value: Record<string, unknown>) => {
        const row = { _id: `${table}:${nextId++}`, ...value };
        (tables[table] ??= []).push(row);
        return row._id;
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        Object.assign(find(id)!, value);
      },
      delete: async (id: string) => {
        for (const [table, rows] of Object.entries(tables))
          tables[table] = rows.filter((row) => row._id !== id);
      },
    },
    scheduler: { runAfter: jest.fn() },
  } as any;
}

// Synthetic values. The labelled session is a credential (high confidence);
// the unlabelled build value is only a likely secret (low confidence).
const LEAKED_SESSION = "q7Rz2Lm9Xc4Vb8Nk1Ty6Hp3Wd5Fg0Js2Qa7Ue9Ko4";
const BUILD_VALUE = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
const OTHER_BUILD_VALUE = "Hc3Wq8Ln5Rv2Kx7Tb4Ym9Pd6Js1Fg0Za5Ue8Mo3";

let tables: Tables;
let ctx: any;
let finding: Record<string, any>;
let check: Record<string, unknown> | null;
const mockClient = {
  query: async (ref: any, args: any) => {
    const name = getFunctionName(ref);
    if (name === "findings:getReportForBackend")
      return args.userId === finding.user_id &&
        args.chatId === finding.chat_id &&
        args.findingId === finding.finding_id
        ? { success: true, report: finding }
        : { success: false, error: "not_found", message: "Not found." };
    if (name === "findingIndependentChecks:getLatestCheckForBackend") {
      if (check === null) throw new Error("the check must not be read");
      return check;
    }
    return dispatch(name, args);
  },
  mutation: async (ref: any, args: any) => dispatch(getFunctionName(ref), args),
};
const dispatch = (name: string, args: unknown) => {
  const handler = (reports as Record<string, any>)[
    name.replace("findingBountyReports:", "")
  ];
  if (!name.startsWith("findingBountyReports:") || !handler)
    throw new Error(`unexpected ${name}`);
  return handler.handler(ctx, args);
};

const evidence = (...steps: number[]) => ({ kind: "evidence" as const, steps });
const assumption = (note: string) => ({ kind: "assumption" as const, note });
const basis: Cvss40Basis = {
  attack_vector: evidence(2),
  attack_complexity: evidence(2),
  attack_requirements: assumption("No precondition observed"),
  privileges_required: evidence(2),
  user_interaction: evidence(2),
  vulnerable_confidentiality: evidence(2),
  vulnerable_integrity: assumption("Writes not tested"),
  vulnerable_availability: assumption("Availability not tested"),
  subsequent_confidentiality: assumption("Downstream not tested"),
  subsequent_integrity: assumption("Downstream not tested"),
  subsequent_availability: assumption("Downstream not tested"),
};
const metrics = (() => {
  const parsed = parseCvss40Vector(
    "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N",
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.metrics;
})();

const setupStep = (build: string): BountyStepAgentInput => {
  const body = `{"title":"Q3 plan","build":"${build}"}`;
  return {
    kind: "setup",
    actor: "User B",
    action: "Create a draft and note its ID (10482).",
    request: {
      method: "POST",
      url: "https://app.example.test/api/v2/drafts",
      headers: [
        ["Cookie", "session=<USER_B_SESSION>"],
        ["Content-Type", "application/json"],
        ["Content-Length", String(Buffer.byteLength(body))],
      ],
      body,
    },
  };
};

const input = (
  overrides: Partial<BountyReportAgentInput> & { build?: string } = {},
): BountyReportAgentInput => {
  const { build = BUILD_VALUE, ...rest } = overrides;
  return {
    cweName: "Authorization Bypass Through User-Controlled Key",
    accounts: [
      { name: "User A", role: "attacker", session: "<USER_A_SESSION>" },
      { name: "User B", role: "victim", session: "<USER_B_SESSION>" },
    ],
    steps: [
      setupStep(build),
      {
        kind: "exploit",
        actor: "User A",
        action: "Read User B's draft by its ID.",
        request: {
          method: "GET",
          url: "https://app.example.test/api/v2/drafts/10482",
          headers: [["Cookie", "session=<USER_A_SESSION>"]],
        },
        response: {
          status: 200,
          reason: "OK",
          headers: [["Content-Type", "application/json"]],
          body: `{"id":10482,"debug":{"owner_session":"${LEAKED_SESSION}"}}`,
        },
      },
    ],
    cvss40: { metrics, basis },
    ...rest,
  };
};

const ids = {
  userId: "user-1",
  chatId: "chat-1",
  findingId: "finding-1",
  assistantMessageId: "message-1",
};
const compose = (
  overrides: Partial<BountyReportAgentInput> & {
    build?: string;
    readCaptureFile?: CaptureFileReader;
    abortSignal?: AbortSignal;
  } = {},
) => {
  const { readCaptureFile, abortSignal, ...rest } = overrides;
  return composeBountyReport({
    ...ids,
    expectedUpdatedAt: finding.updated_at,
    input: input(rest),
    ...(readCaptureFile && { readCaptureFile }),
    ...(abortSignal && { abortSignal }),
  });
};
const read = { userId: "user-1", findingId: "finding-1" };

beforeEach(() => {
  check = null;
  finding = {
    finding_id: "finding-1",
    user_id: "user-1",
    chat_id: "chat-1",
    title: "IDOR in the drafts API exposes other users' drafts",
    target: "https://app.example.test",
    impact: "Any signed-in user can read another user's unpublished draft.",
    cwe: "CWE-639",
    cvss_breakdown: {
      attack_vector: "N",
      attack_complexity: "L",
      privileges_required: "L",
      user_interaction: "N",
      scope: "U",
      confidentiality: "L",
      integrity: "N",
      availability: "N",
    },
    updated_at: 100,
    description: "",
    technical_analysis: "",
    poc_description: "",
    poc_script_code: "",
    evidence: `POST /api/v2/drafts with build ${BUILD_VALUE} returned 201.`,
  };
  tables = {
    // The stored finding is the same finding the backend detail returns.
    findings: [
      Object.defineProperties(
        {
          _id: "f1",
          finding_id: "finding-1",
          user_id: "user-1",
          chat_id: "chat-1",
        },
        Object.fromEntries(
          ["updated_at", ...BOUNTY_RESTORE_FIELDS].map((field) => [
            field,
            { get: () => finding[field], enumerable: true },
          ]),
        ),
      ),
    ],
    chats: [{ _id: "c1", id: "chat-1", user_id: "user-1", title: "Drafts" }],
    user_deletion_fences: [],
    finding_bounty_reports: [],
  };
  // One context per test, so document ids stay unique across requests.
  ctx = createCtx(tables);
});

/** The report the Agent described, rendered from scratch with no storage. */
const freshRender = (decisions: Record<string, "keep" | "redact">) =>
  renderBountyReportMarkdown(
    buildBountyReport(finding as any, input()) as BountyReport,
    decisions,
  );

const secretsCheck = (result: { checks: { id: string; status: string }[] }) =>
  result.checks.find((check) => check.id === "secrets")!.status;

describe("composing a bug bounty report", () => {
  it("stores and returns no secret value of either confidence", async () => {
    const result = await compose();
    expect(result).toMatchObject({
      success: true,
      reportId: "finding-1@1",
      version: 1,
      rawCredentialsInSteps: 1,
    });
    const serialized = JSON.stringify(tables.finding_bounty_reports);
    for (const value of [LEAKED_SESSION, BUILD_VALUE]) {
      expect(serialized).not.toContain(value);
      expect(JSON.stringify(result)).not.toContain(value);
    }
    const [row] = tables.finding_bounty_reports;
    expect(
      row.secrets.map(({ id, confidence }: any) => [id, confidence]),
    ).toEqual([
      ["high_entropy-1", "low"],
      ["credential-1", "high"],
    ]);
    expect(row.secrets[0].restore).toEqual({
      field: "evidence",
      offset: finding.evidence.indexOf(BUILD_VALUE),
      length: BUILD_VALUE.length,
    });
    expect(row.markdown).toBe(freshRender({ "high_entropy-1": "redact" }));
  });

  it("marks steps without capture_ref reconstructed and takes title, asset and CVSS 3.1 from the finding", async () => {
    await compose({ asset: "https://drafts.example.test" });
    const stored = JSON.parse(tables.finding_bounty_reports[0].report);
    expect(stored).toMatchObject({
      title: finding.title,
      asset: "https://drafts.example.test",
      cwe: { id: 639 },
      cvss31: finding.cvss_breakdown,
      impact: finding.impact,
    });
    expect(stored.steps.map((step: BountyStep) => step.provenance)).toEqual([
      "reconstructed",
      "reconstructed",
    ]);
  });

  it("refuses a report with no exploit step, an unnamed CWE or a stale read", async () => {
    expect(await compose({ steps: [setupStep(BUILD_VALUE)] })).toMatchObject({
      success: false,
      error: "invalid",
    });
    expect(await compose({ cweName: " " })).toMatchObject({
      success: false,
      error: "invalid",
    });
    expect(
      await composeBountyReport({
        ...ids,
        expectedUpdatedAt: 99,
        input: input(),
      }),
    ).toMatchObject({ success: false, error: "conflict" });
    expect(tables.finding_bounty_reports).toHaveLength(0);
  });

  it("redacts a credential the finding labels wherever a step repeats it", async () => {
    const short = "tk9Q2wPz";
    finding.evidence += `\nReplayed with:\nAuthorization: Bearer ${short}`;
    const base = input();
    const [setup, exploit] = base.steps;
    const result = await composeBountyReport({
      ...ids,
      expectedUpdatedAt: finding.updated_at,
      input: {
        ...base,
        steps: [
          setup,
          {
            ...exploit,
            response: {
              ...exploit.response!,
              body: `{"id":10482,"ref":"${short}"}`,
            },
          },
        ],
      },
    });
    expect(result).toMatchObject({ success: true });
    const [row] = tables.finding_bounty_reports;
    expect(JSON.stringify(row)).not.toContain(short);
    // The finding's own text is not copied into the report.
    expect(JSON.stringify(row)).not.toContain("Replayed with");
    expect(row.markdown).toContain("<REDACTED_CREDENTIAL_");
  });

  it("refuses a value repeated past Convex's array limit before saving", async () => {
    const short = "ab12cd34";
    const base = input();
    const exploit = base.steps[1];
    // Three steps that repeat the labelled credential; each redacted body
    // stays under the 100 KiB cap.
    const composeRepeating = (perStep: number) =>
      composeBountyReport({
        ...ids,
        expectedUpdatedAt: finding.updated_at,
        input: {
          ...base,
          steps: [
            ...[1, 2, 3].map((n) => ({
              kind: "setup" as const,
              actor: "User B",
              action: `Create draft ${n}.`,
              request: {
                method: "POST",
                url: "https://app.example.test/api/v2/drafts",
                headers: [["Authorization", `Bearer ${short}`] as const],
                body: `${short},`.repeat(perStep),
              },
            })),
            exploit,
          ],
        },
      });
    const mutation = jest.spyOn(mockClient, "mutation");

    // 7,803 placeholders fit, so the report itself is within every cap.
    expect(await composeRepeating(2_600)).toMatchObject({ success: true });
    const [row] = tables.finding_bounty_reports;
    expect(
      row.secrets.find((secret: any) => secret.kind === "credential").at,
    ).toHaveLength(7_803);
    expect(mutation).toHaveBeenCalledTimes(1);

    // 8,403 do not: a typed failure, and the mutation is never called.
    expect(await composeRepeating(2_800)).toEqual({
      success: false,
      error: "too_large",
      message: expect.stringContaining("more than 8,192 redacted values"),
    });
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(tables.finding_bounty_reports).toHaveLength(1);
    mutation.mockRestore();
  });

  it("saves nothing when the run is stopped while the finding is read", async () => {
    const controller = new AbortController();
    const query = mockClient.query;
    mockClient.query = async (ref: any, args: any) => {
      const result = await query(ref, args);
      if (getFunctionName(ref) === "findings:getReportForBackend")
        controller.abort();
      return result;
    };
    try {
      await expect(
        composeBountyReport({
          ...ids,
          expectedUpdatedAt: finding.updated_at,
          input: input(),
          abortSignal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      mockClient.query = query;
    }
    expect(tables.finding_bounty_reports).toHaveLength(0);
  });

  it("does not offer Keep for a value that is not in the finding", async () => {
    const result = await compose({ build: OTHER_BUILD_VALUE });
    expect(result.success && result.secrets[0]).toMatchObject({
      confidence: "low",
      keepAvailable: false,
      keepUnavailable: "not_in_finding",
    });
    expect(tables.finding_bounty_reports[0].secrets[0].restore).toBeUndefined();
  });
});

describe("the checks lifecycle", () => {
  it("blocks while a hit is undecided and unblocks the checklist and download together", async () => {
    const composed = await compose();
    expect(composed).toMatchObject({ canExport: false });
    expect(secretsCheck(composed as any)).toBe("block");

    const refused = await renderBountyReportDownload(read);
    expect(refused).toMatchObject({ success: false, error: "blocked" });
    expect(refused.success === false && refused.checks).toEqual(
      (composed as any).checks,
    );

    const decided = await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "redact",
    });
    expect(decided).toMatchObject({ success: true, canExport: true });
    expect(secretsCheck(decided as any)).toBe("pass");
    expect(await renderBountyReportDownload(read)).toEqual({
      success: true,
      version: 1,
      markdown: freshRender({ "high_entropy-1": "redact" }),
    });
  });

  it("gives two values in the same steps the placeholders the report shows, never the values", async () => {
    finding.evidence = `Builds ${BUILD_VALUE} and ${OTHER_BUILD_VALUE}.`;
    const [setup, exploit] = input().steps;
    const headers: Array<[string, string]> = [
      ["X-Build", BUILD_VALUE],
      ["X-Trace", OTHER_BUILD_VALUE],
    ];
    const composed = await compose({
      steps: [setup, exploit].map((step) => ({
        ...step,
        request: {
          method: "GET",
          url: "https://app.example.test/api/v2/drafts/10482",
          headers,
        },
      })),
    });
    const kept = await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-2",
      decision: "keep",
    });
    if (!composed.success || !kept.success) throw new Error("not saved");

    for (const { secrets } of [composed, kept])
      expect(
        secrets
          .filter(({ confidence }) => confidence === "low")
          .map(({ steps, placeholder }) => [steps, placeholder]),
      ).toEqual([
        [[1, 2], "<REDACTED_HIGH_ENTROPY_1>"],
        [[1, 2], "<REDACTED_HIGH_ENTROPY_2>"],
      ]);
    expect(kept.sections!.steps[1].request!.raw).toContain(
      "X-Build: <REDACTED_HIGH_ENTROPY_1>\nX-Trace: <REDACTED_HIGH_ENTROPY_2>",
    );
    for (const value of [BUILD_VALUE, OTHER_BUILD_VALUE, LEAKED_SESSION]) {
      expect(JSON.stringify(composed)).not.toContain(value);
      expect(JSON.stringify(kept)).not.toContain(value);
    }
  });

  it("does not block on a carried-forward decision but blocks on a new value", async () => {
    await compose();
    await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "keep",
    });

    const carried = await compose();
    expect(carried).toMatchObject({ version: 2, canExport: true });
    expect(secretsCheck(carried as any)).toBe("pass");
    expect((carried as any).secrets[0]).toMatchObject({
      decision: "keep",
      keepAvailable: true,
    });

    const added = await compose({ build: OTHER_BUILD_VALUE });
    expect(added).toMatchObject({ version: 3, canExport: false });
    expect(secretsCheck(added as any)).toBe("block");
    expect(await renderBountyReportDownload(read)).toMatchObject({
      error: "blocked",
    });
    expect(await getBountyReportView(read)).toMatchObject({
      canExport: false,
      checks: (added as any).checks,
    });
  });

  it("restores a kept value only in the download, matching a fresh render", async () => {
    await compose();
    const before = JSON.stringify(tables.finding_bounty_reports);
    await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "keep",
    });
    const download = await renderBountyReportDownload(read);
    expect(download).toEqual({
      success: true,
      version: 1,
      markdown: freshRender({ "high_entropy-1": "keep" }),
    });
    expect(download.success && download.markdown).toContain(BUILD_VALUE);
    expect(download.success && download.markdown).not.toContain(LEAKED_SESSION);
    const view = await getBountyReportView(read);
    // Structured sections replace duplicate markdown in normal views.
    expect(view.success && view.markdown).toBeUndefined();
    // The structured view shows the same placeholders, never the kept value.
    const sections = JSON.stringify(view.success && view.sections);
    expect(sections).toContain("<REDACTED_HIGH_ENTROPY_1>");
    expect(sections).not.toContain(BUILD_VALUE);
    expect(sections).not.toContain(LEAKED_SESSION);
    // Only the decision changed; no value was written.
    const after = JSON.parse(JSON.stringify(tables.finding_bounty_reports));
    expect(after[0].secrets[0].decision).toBe("keep");
    delete after[0].secrets[0].decision;
    expect(after).toEqual(JSON.parse(before));
  });

  it("records a decision on its own version only", async () => {
    await compose();
    await compose();
    expect(
      await setBountySecretDecision({
        ...read,
        version: 2,
        secretId: "high_entropy-1",
        decision: "keep",
      }),
    ).toMatchObject({ success: true });
    const byVersion = new Map(
      tables.finding_bounty_reports.map((row) => [row.version, row]),
    );
    expect(byVersion.get(1)!.secrets[0].decision).toBeUndefined();
    expect(byVersion.get(2)!.secrets[0].decision).toBe("keep");
  });

  it("blocks the view and the download alike when a kept value grows a request past the cap", async () => {
    const short = "ab12cd34";
    const base = input();
    const [setup, exploit] = base.steps;
    // 97,000 bytes as written; 112,000 with the build value kept and the
    // credential still redacted.
    const body = `${short},`.repeat(1_000) + `${BUILD_VALUE},`.repeat(2_200);
    const composed = await composeBountyReport({
      ...ids,
      expectedUpdatedAt: finding.updated_at,
      input: {
        ...base,
        steps: [
          {
            ...setup,
            request: {
              ...setup.request!,
              headers: [["Authorization", `Bearer ${short}`]],
              body,
            },
          },
          exploit,
        ],
      },
    });
    expect(composed).toMatchObject({ success: true });
    const kept = await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "keep",
    });
    expect(kept).toMatchObject({ success: true, canExport: false });
    const check = (kept as any).checks.find(
      ({ id }: { id: string }) => id === "secrets",
    );
    expect(check).toEqual({
      id: "secrets",
      status: "block",
      message: expect.stringMatching(
        /Step 1: the request body is longer than 100 KiB.*Choose Redact/,
      ),
    });
    expect(await getBountyReportView(read)).toMatchObject({
      canExport: false,
      checks: (kept as any).checks,
    });
    expect(await renderBountyReportDownload(read)).toEqual({
      success: false,
      error: "blocked",
      message: "Resolve the checklist before downloading the report.",
      checks: (kept as any).checks,
    });

    // Redact instead: the report fits again and downloads.
    expect(
      await setBountySecretDecision({
        ...read,
        version: 1,
        secretId: "high_entropy-1",
        decision: "redact",
      }),
    ).toMatchObject({ success: true, canExport: true });
    expect(await renderBountyReportDownload(read)).toMatchObject({
      success: true,
    });
  });

  it("refuses a Keep after the finding's value changed and stores nothing", async () => {
    await compose();
    finding.evidence = finding.evidence.replace(BUILD_VALUE, OTHER_BUILD_VALUE);
    const before = JSON.stringify(tables.finding_bounty_reports);

    expect(
      await setBountySecretDecision({
        ...read,
        version: 1,
        secretId: "high_entropy-1",
        decision: "keep",
      }),
    ).toMatchObject({ success: false, error: "conflict" });
    expect(JSON.stringify(tables.finding_bounty_reports)).toBe(before);
    expect(await getBountyReportView(read)).toMatchObject({ canExport: false });
  });

  it("blocks the view and the download identically once a stored Keep is stale", async () => {
    await compose();
    const kept = await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "keep",
    });
    expect(kept).toMatchObject({ success: true, canExport: true });
    finding.evidence = finding.evidence.replace(BUILD_VALUE, OTHER_BUILD_VALUE);

    const view = await getBountyReportView(read);
    expect(view).toMatchObject({
      success: true,
      canExport: false,
      secrets: [
        expect.objectContaining({
          id: "high_entropy-1",
          keepAvailable: false,
          keepUnavailable: "finding_changed",
        }),
        expect.objectContaining({ id: "credential-1" }),
      ],
    });
    expect(secretsCheck(view as any)).toBe("block");
    const download = await renderBountyReportDownload(read);
    expect(download).toEqual({
      success: false,
      error: "blocked",
      message: "Resolve the checklist before downloading the report.",
      checks: (view as any).checks,
    });

    // The value back where it was: the same Keep downloads again.
    finding.evidence = finding.evidence.replace(OTHER_BUILD_VALUE, BUILD_VALUE);
    expect(await getBountyReportView(read)).toMatchObject({ canExport: true });
    expect(await renderBountyReportDownload(read)).toMatchObject({
      success: true,
      markdown: freshRender({ "high_entropy-1": "keep" }),
    });
  });

  it("skips the version list when rendering a download while keeping versions on the view", async () => {
    await compose();
    await compose();
    await setBountySecretDecision({
      ...read,
      version: 2,
      secretId: "high_entropy-1",
      decision: "redact",
    });

    const querySpy = jest.spyOn(mockClient, "query");
    try {
      const view = await getBountyReportView({ ...read, version: 2 });
      expect(view).toMatchObject({
        success: true,
        version: 2,
        versions: [2, 1],
      });
      const viewCall = querySpy.mock.calls.find(
        ([ref]) =>
          getFunctionName(ref) === "findingBountyReports:getForBackend",
      );
      expect(viewCall?.[1]).not.toHaveProperty("includeVersions");

      querySpy.mockClear();
      const download = await renderBountyReportDownload({
        ...read,
        version: 2,
      });
      expect(download).toMatchObject({ success: true, version: 2 });
      const downloadCall = querySpy.mock.calls.find(
        ([ref]) =>
          getFunctionName(ref) === "findingBountyReports:getForBackend",
      );
      expect(downloadCall?.[1]).toMatchObject({
        findingId: "finding-1",
        version: 2,
        includeVersions: false,
      });
    } finally {
      querySpy.mockRestore();
    }
  });
});

describe("per-step capture provenance", () => {
  const SETUP_REF = "/workspace/evidence/setup.http";
  const EXPLOIT_REF = "/workspace/evidence/exploit.http";

  const setupBody = `{"title":"Q3 plan","build":"${BUILD_VALUE}"}`;
  const setupCapture = [
    "POST /api/v2/drafts HTTP/1.1",
    "Host: app.example.test",
    "Cookie: session=real_victim_session",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(setupBody)}`,
    "",
    setupBody,
    "",
    "HTTP/1.1 201 Created",
    "Content-Type: application/json",
    "",
    '{"id":10482}',
  ].join("\n");

  const exploitCapture = [
    "GET /api/v2/drafts/10482 HTTP/1.1",
    "Host: app.example.test",
    "Cookie: session=real_attacker_session",
    "",
    "HTTP/1.1 200 OK",
    "Content-Type: application/json",
    "",
    `{"id":10482,"debug":{"owner_session":"${LEAKED_SESSION}"}}`,
  ].join("\n");

  const filesReader = (files: Record<string, string | Error>) =>
    jest.fn(async (path: string) => {
      if (!(path in files)) return null;
      const entry = files[path];
      if (entry instanceof Error) throw entry;
      return entry;
    });

  it("marks verified capture_ref steps captured, strips capture_ref from stored JSON, and passes the steps check", async () => {
    finding.evidence_refs = [SETUP_REF, EXPLOIT_REF];
    const reader = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture,
    });
    const base = input();
    const result = await compose({
      readCaptureFile: reader,
      steps: [
        { ...base.steps[0], capture_ref: SETUP_REF },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    expect(result).toMatchObject({ success: true });
    const [row] = tables.finding_bounty_reports;
    const stored = JSON.parse(row.report) as BountyReport;
    expect(stored.steps.map((step) => step.provenance)).toEqual([
      "captured",
      "captured",
    ]);
    expect(JSON.stringify(stored)).not.toContain("capture_ref");
    expect(row.markdown).toContain(
      "A capture file was saved for this request.",
    );
    expect(row.markdown).not.toContain(
      "Reconstructed from the finding's evidence",
    );
    expect((result as any).checks).toContainEqual({
      id: "steps",
      status: "pass",
      message: "A capture file backs every request.",
    });

    // Later view and download preserve stored captured provenance with no sandbox.
    const view = await getBountyReportView(read);
    expect(view).toMatchObject({ success: true });
    expect((view as any).checks).toContainEqual({
      id: "steps",
      status: "pass",
      message: "A capture file backs every request.",
    });
  });

  it("keeps steps without capture_ref reconstructed alongside verified captured steps", async () => {
    finding.evidence_refs = [EXPLOIT_REF];
    const reader = filesReader({ [EXPLOIT_REF]: exploitCapture });
    const base = input();
    const result = await compose({
      readCaptureFile: reader,
      steps: [base.steps[0], { ...base.steps[1], capture_ref: EXPLOIT_REF }],
    });
    expect(result).toMatchObject({ success: true });
    const stored = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(stored.steps.map((step) => step.provenance)).toEqual([
      "reconstructed",
      "captured",
    ]);
    expect((result as any).checks).toContainEqual({
      id: "steps",
      status: "warn",
      message:
        "Step 1 is reconstructed, not captured: check it against the target.",
    });
  });

  it("fails closed to reconstructed when capture_ref is not in finding.evidence_refs or points outside evidence", async () => {
    finding.evidence_refs = [EXPLOIT_REF];
    const reader = filesReader({
      [SETUP_REF]: setupCapture,
      "/etc/passwd": exploitCapture,
      "/workspace/evidence/../secret.http": exploitCapture,
    });
    const base = input();
    await compose({
      readCaptureFile: reader,
      steps: [
        { ...base.steps[0], capture_ref: SETUP_REF },
        { ...base.steps[1], capture_ref: "/workspace/evidence/../secret.http" },
      ],
    });
    const stored1 = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(stored1.steps.map((step) => step.provenance)).toEqual([
      "reconstructed",
      "reconstructed",
    ]);
    expect(reader).not.toHaveBeenCalled();

    await compose({
      readCaptureFile: reader,
      steps: [base.steps[0], { ...base.steps[1], capture_ref: "/etc/passwd" }],
    });
    const stored2 = JSON.parse(
      tables.finding_bounty_reports[1].report,
    ) as BountyReport;
    expect(stored2.steps.map((step) => step.provenance)).toEqual([
      "reconstructed",
      "reconstructed",
    ]);
    expect(reader).not.toHaveBeenCalledWith("/etc/passwd", expect.anything());
  });

  it("fails closed to reconstructed when the capture file is missing, unreadable, or mismatched", async () => {
    finding.evidence_refs = [SETUP_REF, EXPLOIT_REF];
    const base = input();

    // Missing file and unreadable file.
    const unreadable = filesReader({
      [EXPLOIT_REF]: new Error("EACCES permission denied"),
    });
    await compose({
      readCaptureFile: unreadable,
      steps: [
        { ...base.steps[0], capture_ref: SETUP_REF },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    expect(
      (
        JSON.parse(tables.finding_bounty_reports[0].report) as BountyReport
      ).steps.map((step) => step.provenance),
    ).toEqual(["reconstructed", "reconstructed"]);

    // Content mismatch: setup file passed for exploit step, wrong status in exploit file.
    const mismatched = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture.replace(
        "HTTP/1.1 200 OK",
        "HTTP/1.1 403 Forbidden",
      ),
    });
    await compose({
      readCaptureFile: mismatched,
      steps: [
        {
          ...base.steps[0],
          request: {
            ...base.steps[0].request!,
            url: "https://app.example.test/api/v2/other",
          },
          capture_ref: SETUP_REF,
        },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    expect(
      (
        JSON.parse(tables.finding_bounty_reports[1].report) as BountyReport
      ).steps.map((step) => step.provenance),
    ).toEqual(["reconstructed", "reconstructed"]);

    // Request header mismatch (Cookie / Authorization) yields reconstructed.
    await compose({
      readCaptureFile: filesReader({
        [SETUP_REF]: setupCapture,
        [EXPLOIT_REF]: exploitCapture,
      }),
      steps: [
        {
          ...base.steps[0],
          request: {
            ...base.steps[0].request!,
            headers: [
              ["Cookie", "session=wrong_cookie"],
              ["Content-Type", "application/json"],
            ],
          },
          capture_ref: SETUP_REF,
        },
        {
          ...base.steps[1],
          request: {
            ...base.steps[1].request!,
            headers: [["Authorization", "Bearer <USER_A_TOKEN>"]],
          },
          capture_ref: EXPLOIT_REF,
        },
      ],
    });
    expect(
      (
        JSON.parse(tables.finding_bounty_reports[2].report) as BountyReport
      ).steps.map((step) => step.provenance),
    ).toEqual(["reconstructed", "reconstructed"]);
  });

  it("caches reads per path and aborts cleanly if stopped during capture verification", async () => {
    finding.evidence_refs = [EXPLOIT_REF];
    const combined = `${setupCapture}\n\n${exploitCapture}`;
    const reader = filesReader({ [EXPLOIT_REF]: combined });
    const base = input();
    await compose({
      readCaptureFile: reader,
      steps: [
        { ...base.steps[0], capture_ref: EXPLOIT_REF },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(
      (
        JSON.parse(tables.finding_bounty_reports[0].report) as BountyReport
      ).steps.map((step) => step.provenance),
    ).toEqual(["captured", "captured"]);

    const controller = new AbortController();
    const abortingReader: CaptureFileReader = async () => {
      controller.abort(new Error("stopped"));
      throw controller.signal.reason;
    };
    await expect(
      compose({
        readCaptureFile: abortingReader,
        abortSignal: controller.signal,
        steps: [base.steps[0], { ...base.steps[1], capture_ref: EXPLOIT_REF }],
      }),
    ).rejects.toThrow("stopped");
    expect(tables.finding_bounty_reports).toHaveLength(1);
  });

  it("auto-finds a unique matching capture in evidence_refs when capture_ref is omitted", async () => {
    finding.evidence_refs = [
      "https://app.example.test/api/v2/drafts",
      `file:${SETUP_REF}#L1-L15`,
      "/workspace/evidence/./setup.http",
      SETUP_REF,
      EXPLOIT_REF,
    ];
    const reader = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture,
    });
    const base = input();
    const result = await compose({
      readCaptureFile: reader,
      steps: [base.steps[0], base.steps[1]],
    });
    expect(result).toMatchObject({ success: true });
    const stored = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(stored.steps.map((step) => step.provenance)).toEqual([
      "captured",
      "captured",
    ]);
    // Each unique evidence file is read at most once across both steps.
    expect(reader).toHaveBeenCalledTimes(2);
    expect((result as any).checks).toContainEqual({
      id: "steps",
      status: "pass",
      message: "A capture file backs every request.",
    });
  });

  it("stays reconstructed when multiple evidence files match without capture_ref, and accepts capture_ref to disambiguate without scanning", async () => {
    const EXPLOIT_COPY_REF = "/workspace/evidence/exploit-copy.http";
    finding.evidence_refs = [SETUP_REF, EXPLOIT_REF, EXPLOIT_COPY_REF];
    const reader = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture,
      [EXPLOIT_COPY_REF]: exploitCapture,
    });
    const base = input();

    // Without capture_ref: step 1 has one match -> captured; step 2 matches two files -> reconstructed.
    await compose({
      readCaptureFile: reader,
      steps: [base.steps[0], base.steps[1]],
    });
    const ambiguous = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(ambiguous.steps.map((step) => step.provenance)).toEqual([
      "captured",
      "reconstructed",
    ]);

    // With explicit capture_ref on both steps: disambiguates step 2 and never reads the third file.
    const targetedReader = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture,
      [EXPLOIT_COPY_REF]: exploitCapture,
    });
    await compose({
      readCaptureFile: targetedReader,
      steps: [
        { ...base.steps[0], capture_ref: SETUP_REF },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    const disambiguated = JSON.parse(
      tables.finding_bounty_reports[1].report,
    ) as BountyReport;
    expect(disambiguated.steps.map((step) => step.provenance)).toEqual([
      "captured",
      "captured",
    ]);
    expect(targetedReader).toHaveBeenCalledTimes(2);
    expect(targetedReader).not.toHaveBeenCalledWith(
      EXPLOIT_COPY_REF,
      expect.anything(),
    );

    // When an explicit allowed capture_ref mismatches, do not fall back to scanning other evidence files.
    const mismatchReader = filesReader({
      [SETUP_REF]: setupCapture,
      [EXPLOIT_REF]: exploitCapture,
    });
    await compose({
      readCaptureFile: mismatchReader,
      steps: [
        { ...base.steps[0], capture_ref: EXPLOIT_REF },
        { ...base.steps[1], capture_ref: EXPLOIT_REF },
      ],
    });
    const noFallback = JSON.parse(
      tables.finding_bounty_reports[2].report,
    ) as BountyReport;
    expect(noFallback.steps.map((step) => step.provenance)).toEqual([
      "reconstructed",
      "captured",
    ]);
    expect(mismatchReader).toHaveBeenCalledTimes(1);
    expect(mismatchReader).not.toHaveBeenCalledWith(
      SETUP_REF,
      expect.anything(),
    );
  });

  it("parses each evidence file once for all steps, so long reports over large captures stay captured", async () => {
    // Four files of about 1.9 MB each. Re-parsing every file for each of 30
    // steps would spend the report's verification budget before the last steps.
    const refs = [0, 1, 2, 3].map(
      (i) => `/workspace/evidence/session-${i}.http`,
    );
    finding.evidence_refs = refs;
    const padding = "a".repeat(1_000);
    const file = (fileIndex: number) =>
      Array.from({ length: 1_850 }, (_, i) =>
        [
          `GET /api/items/${fileIndex}-${i} HTTP/1.1`,
          "Host: app.example.test",
          "",
          "HTTP/1.1 200 OK",
          `Content-Length: ${padding.length}`,
          "",
          padding,
          "",
        ].join("\n"),
      ).join("\n");
    const reader = filesReader(
      Object.fromEntries(refs.map((ref, i) => [ref, file(i)])),
    );
    const steps: BountyStepAgentInput[] = Array.from(
      { length: 30 },
      (_, k) => ({
        kind: k === 0 ? "exploit" : "verify",
        action: `Read item ${k}.`,
        request: {
          method: "GET",
          url: `https://app.example.test/api/items/${k % 4}-${k * 60}`,
          headers: [],
        },
      }),
    );

    const result = await compose({ readCaptureFile: reader, steps });

    expect(result).toMatchObject({ success: true });
    expect(reader).toHaveBeenCalledTimes(4);
    const stored = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(stored.steps.map((step) => step.provenance)).toEqual(
      steps.map(() => "captured"),
    );
  });

  it("does not count a match as unique when another evidence file is past the capture limits", async () => {
    const LARGE_REF = "/workspace/evidence/large.http";
    finding.evidence_refs = [EXPLOIT_REF, LARGE_REF];
    const filler = Array.from({ length: MAX_CAPTURE_EXCHANGES }, (_, i) =>
      [`GET /api/v2/health/${i} HTTP/1.1`, "Host: app.example.test", ""].join(
        "\n",
      ),
    );
    // The large file holds the same exchange, but past the exchange limit.
    const reader = filesReader({
      [EXPLOIT_REF]: exploitCapture,
      [LARGE_REF]: [...filler, exploitCapture].join("\n"),
    });
    const base = input();
    await compose({ readCaptureFile: reader, steps: [base.steps[1]] });
    await compose({
      readCaptureFile: reader,
      steps: [{ ...base.steps[1], capture_ref: EXPLOIT_REF }],
    });

    expect(
      tables.finding_bounty_reports.map(
        (row) => (JSON.parse(row.report) as BountyReport).steps[0].provenance,
      ),
    ).toEqual(["reconstructed", "captured"]);
  });

  it("stays reconstructed without capture_ref when no evidence file matches the step", async () => {
    const OTHER_REF = "/workspace/evidence/other.http";
    finding.evidence_refs = [OTHER_REF];
    const reader = filesReader({
      [OTHER_REF]: [
        "GET /api/v2/health HTTP/1.1",
        "Host: app.example.test",
        "",
        "HTTP/1.1 200 OK",
        "",
        "ok",
      ].join("\n"),
    });
    const base = input();
    await compose({
      readCaptureFile: reader,
      steps: [base.steps[0], base.steps[1]],
    });
    const stored = JSON.parse(
      tables.finding_bounty_reports[0].report,
    ) as BountyReport;
    expect(stored.steps.map((step) => step.provenance)).toEqual([
      "reconstructed",
      "reconstructed",
    ]);
  });
});

describe("the independent check in a bug bounty report", () => {
  const FINDING_PASSWORD = "Winter-2026-staging";
  const on = { ...read, independentCheck: true };
  beforeEach(async () => {
    finding.poc_description = `password=${FINDING_PASSWORD}`;
    await compose();
    await setBountySecretDecision({
      ...read,
      version: 1,
      secretId: "high_entropy-1",
      decision: "redact",
    });
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Read the draft with ${FINDING_PASSWORD} and ${BUILD_VALUE}.`,
      steps: ["Read the other draft"],
      evidence_refs: ["/tmp/check/pair.txt"],
      limitations: ["One tenant tested"],
    };
  });

  it("leaves the report as it was, and reads no check, unless asked for", async () => {
    check = null;
    const view = await getBountyReportView(read);
    expect(view).not.toHaveProperty("independentCheck");
    await expect(renderBountyReportDownload(read)).resolves.toMatchObject({
      markdown: freshRender({ "high_entropy-1": "redact" }),
    });
  });

  it("adds the result shown on the page to the download, redacted", async () => {
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    expect(view.independentCheck.refuted).toBe(false);
    expect(view.markdown).toBeUndefined();
    expect(view.sections).toBeDefined();
    expect(download.markdown).toContain(view.independentCheck.markdown);
    expect(
      download.markdown.startsWith(
        freshRender({ "high_entropy-1": "redact" }).trimEnd(),
      ),
    ).toBe(true);
    for (const text of [
      "Confirmed by independent check",
      "Read the other draft",
      "One tenant tested",
    ])
      expect(download.markdown).toContain(text);
    // Neither secrets nor private sandbox paths leave with the report.
    for (const value of [FINDING_PASSWORD, BUILD_VALUE, "/tmp/check"])
      expect(JSON.stringify([view, download])).not.toContain(value);
  });

  it("retains stored markdown when structured sections cannot be laid out", async () => {
    const storedRow = tables.finding_bounty_reports[0];
    const [firstSecret, ...restSecrets] = storedRow.secrets;
    storedRow.secrets = [
      {
        ...firstSecret,
        at: firstSecret.at.map((at: { offset: number }) => ({
          ...at,
          offset: at.offset + 1,
        })),
      },
      ...restSecrets,
    ];

    const view: any = await getBountyReportView(read);
    expect(view.success).toBe(true);
    expect(view.sections).toBeUndefined();
    expect(view.markdown).toBe(storedRow.markdown);
  });

  it("redacts raw credentials inside independent check bullet items and echoed values", async () => {
    const basicCred = "dXNlcjpwYXNz";
    const cookieVal = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const apiKey = "devkey_98765";
    const bearer = "raw_bearer_token_98765";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Confirmed with Authorization: Bearer ${bearer}.\nEchoed ${bearer} and ${apiKey}.`,
      steps: [
        `Sent Authorization: Basic ${basicCred} to /api/admin`,
        `Replayed Cookie: sid=${cookieVal} with X-Api-Key: ${apiKey}`,
      ],
      evidence_refs: ["/tmp/check/pair.txt"],
      limitations: [`Follow-up echoed ${cookieVal}`],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    const serialized = JSON.stringify([view, download]);
    expect(download.markdown).toContain("Confirmed by independent check");
    for (const secret of [basicCred, cookieVal, apiKey, bearer, "/tmp/check"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("redacts quoted and backtick-wrapped inline credentials and their echoes", async () => {
    const quotedBearer = "devkey_98765";
    const backtickKey = "tok_wrap_442211";
    const singleKey = "single_quote_key_99";
    const quotedCookie = "cookie_quoted_98765";
    const secondCookie = "cookie_second_44221";
    const backtickCookie = "cookie_bt_778899";
    const afterEmptyFirstCookie = "cookie_empty_778899";
    const afterEmptyMiddleCookie = "cookie_mid_empty_8899";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Authorization: Bearer "${quotedBearer}". Sent Cookie: sid="${quotedCookie}". Sent Cookie: theme=; sid="${afterEmptyFirstCookie}". Echoed ${quotedBearer}, ${quotedCookie}, and ${afterEmptyFirstCookie}.`,
      steps: [
        `Sent X-Api-Key: \`${backtickKey}\` and echoed ${backtickKey}`,
        `Also used X-Api-Key: '${singleKey}' then saw ${singleKey}`,
        `Replayed Cookie: theme=dark; auth='${secondCookie}'; bt=\`${backtickCookie}\`. Echoed ${secondCookie} and ${backtickCookie}.`,
        `Replayed Cookie: a=1; empty=; sid="${afterEmptyMiddleCookie}". Echoed ${afterEmptyMiddleCookie}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    const serialized = JSON.stringify([view, download]);
    expect(download.markdown).toContain("Confirmed by independent check");
    for (const secret of [
      quotedBearer,
      backtickKey,
      singleKey,
      quotedCookie,
      secondCookie,
      backtickCookie,
      afterEmptyFirstCookie,
      afterEmptyMiddleCookie,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("redacts inline Digest, Negotiate, and NTLM Authorization headers and their echoes", async () => {
    const digestNonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093";
    const digestCnonce = "0a4f113b8899aabb";
    const digestResponse = "6629fae49393a05397450978507c4ef1";
    const bareNonce = "99887766554433221100aabbccddeeff";
    const bareResponse = "11223344556677889900aabbccddeeff";
    const spacedSingleNonce = "nonce with spaces 778899";
    const spacedSingleResponse = "abc def 445566";
    const negotiateTok = "YIIG_negotiate_secret_blob_99";
    const ntlmTok = "TlRMTVNTUAADAAAAGAAYAHgAAAAYABgA";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Authorization: Digest username="Mufasa", realm="test", nonce="${digestNonce}", uri="/dir/index.html", response="${digestResponse}", cnonce="${digestCnonce}". Echoed ${digestResponse}.`,
      steps: [
        `Replayed Proxy-Authorization: Digest nonce=${bareNonce}, response=${bareResponse}. Echoed ${bareResponse}.`,
        `Sent Authorization: Digest username='bob', nonce='${spacedSingleNonce}', response='${spacedSingleResponse}'. Echoed ${spacedSingleNonce} and ${spacedSingleResponse}.`,
        `Sent Authorization: Negotiate ${negotiateTok} and Authorization: NTLM ${ntlmTok}`,
      ],
      limitations: [
        `Observed ${digestNonce}, ${digestCnonce}, ${negotiateTok}, and ${ntlmTok}`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    const serialized = JSON.stringify([view, download]);
    expect(download.markdown).toContain("Confirmed by independent check");
    for (const secret of [
      digestNonce,
      digestCnonce,
      digestResponse,
      bareNonce,
      bareResponse,
      spacedSingleNonce,
      spacedSingleResponse,
      negotiateTok,
      ntlmTok,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("redacts late inline Cookie pairs past 33 pairs and Digest values containing double quotes", async () => {
    const prefix = Array.from({ length: 34 }, (_, i) => `c${i}=x`).join("; ");
    const lateCookie = "cookie_late_778899";
    const quotedInnerNonce = 'nonce "with quotes" 778899';
    const quotedInnerResp = 'resp "inner" 554433';
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Cookie: ${prefix}; sid="${lateCookie}". Echoed ${lateCookie}.`,
      steps: [
        `Sent Authorization: Digest nonce='${quotedInnerNonce}', response=\`${quotedInnerResp}\`. Echoed ${quotedInnerNonce} and ${quotedInnerResp}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    expect(download.markdown).toContain("Confirmed by independent check");
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      for (const secret of [lateCookie, quotedInnerNonce, quotedInnerResp]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it("handles escaped quotes, long quoted Cookie values, RFC token names, and scheme-less Authorization headers", async () => {
    const escapedDigestNonce = "nonce_escaped_778899";
    const longCookieTail = "cookie_tail_778899";
    const plusNameTail = "cookie_plus_778899";
    const escapedCookieTail = "cookie_esc_778899";
    const schemelessToken = "7f3a9c2e1b8d4f6a0e5c";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Authorization: Digest realm="scope\\" a", nonce="${escapedDigestNonce}". Echoed ${escapedDigestNonce}. Sent Authorization: ${schemelessToken} to the API. Echoed ${schemelessToken}.`,
      steps: [
        `Sent Cookie: a="${"a".repeat(1025)}"; sid="${longCookieTail}". Echoed ${longCookieTail}.`,
        `Sent Cookie: a+b=1; sid="${plusNameTail}". Echoed ${plusNameTail}.`,
        `Sent Cookie: a="x\\"y"; sid="${escapedCookieTail}". Echoed ${escapedCookieTail}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    expect(download.markdown).toContain("Confirmed by independent check");
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      for (const secret of [
        escapedDigestNonce,
        longCookieTail,
        plusNameTail,
        escapedCookieTail,
        schemelessToken,
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it("withholds check prose when an inline quoted Cookie or Digest header is unclosed", async () => {
    const unclosedSecret = "unclosed_secret_value_9988";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Authorization: Digest nonce="${unclosedSecret}`,
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      expect(output).toContain("Withheld");
      expect(output).not.toContain(unclosedSecret);
    }
  });

  it("handles quoted escaped scheme-less Authorization, bare apostrophe cookies, FORM_FIELD trailing punctuation, and preserves explanatory Authorization prose", async () => {
    const quotedSchemelessRaw = 'scheme_less \\"tok\\" 9988';
    const quotedSchemelessEscapedMd = quotedSchemelessRaw.replaceAll(
      "\\",
      "\\\\",
    );
    const quotedSchemelessUnescaped = 'scheme_less "tok" 9988';
    const apostropheCookieTail = "cookie_tail_apostrophe_7788";
    const apostropheCookieVal = "ab'cd_secret_998877";
    const awsSig = "9f8e7d6c5b4a32109f8e7d6c5b4a3210";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent Authorization: "${quotedSchemelessRaw}". Echoed ${quotedSchemelessUnescaped}. Returns 401. Authorization: required for this endpoint.`,
      steps: [
        `Sent Cookie: a=x'y; sid="${apostropheCookieTail}". Echoed ${apostropheCookieTail}.`,
        `Sent Cookie: sid=${apostropheCookieVal}. Echoed ${apostropheCookieVal}.`,
        `Sent Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261228/us-east-1/s3/aws4_request, Signature=${awsSig}, Echoed ${awsSig}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      expect(output).toContain("Authorization: required for this endpoint.");
      for (const secret of [
        quotedSchemelessRaw,
        quotedSchemelessEscapedMd,
        quotedSchemelessUnescaped,
        apostropheCookieTail,
        apostropheCookieVal,
        awsSig,
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it("redacts backtick-wrapped inline headers, escaped wrappers, escaped scheme-prefixed Authorization, and colon-free punctuated credential assignments", async () => {
    const wrappedCookie = "cookie_wrap_778899";
    const escapedWrapCookie = "cookie_esc_wrap_8899";
    const wrappedDigestNonce = "nonce_wrap_556677";
    const wrappedAuth = "auth_wrap_334455";
    const escapedBearerRaw = 'devkey\\"part_98765';
    const escapedBearerUnescaped = 'devkey"part_98765';
    const colonFreeSig = "deadbeef99aabbcc";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent \`Cookie: sid=${wrappedCookie}\`. Echoed ${wrappedCookie}.`,
      steps: [
        `Sent Signature=${colonFreeSig}, Echoed ${colonFreeSig}.`,
        `Sent \`Authorization: Digest nonce=${wrappedDigestNonce}\`. Echoed ${wrappedDigestNonce}.`,
        `Sent \`Authorization: ${wrappedAuth}\`. Echoed ${wrappedAuth}.`,
        `Sent Authorization: Bearer "${escapedBearerRaw}". Echoed ${escapedBearerUnescaped}.`,
        `Sent \\\`Cookie: sid=${escapedWrapCookie}\\\`. Echoed ${escapedWrapCookie}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      expect(output).toContain("Confirmed by independent check");
      expect(output).toContain("Sent ");
      expect(output).not.toContain("Withheld");
      for (const secret of [
        wrappedCookie,
        escapedWrapCookie,
        wrappedDigestNonce,
        wrappedAuth,
        escapedBearerRaw,
        escapedBearerRaw.replaceAll("\\", "\\\\"),
        escapedBearerUnescaped,
        colonFreeSig,
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it("redacts JSON Authorization headers, quoted JSON Cookie headers, Unicode escapes, and balanced bracket wrappers", async () => {
    const jsonBearerRaw = 'json_devkey\\"part_98765';
    const jsonBearerUnescaped = 'json_devkey"part_98765';
    const jsonCookieVal = "marmalade_json_cookie";
    const jsonSpacedCookieVal = "marmalade_spaced_cookie";
    const jsonSpacedSetCookieVal = "marmalade_spaced_setcookie";
    const balancedCookieVal = "marma(lade)";
    const innerQuotedAuthVal = "marmalade_inner_auth";
    const unicodeEscapedAuth = "marma\\u006cade_u";
    const unicodeDecodedAuth = "marmalade_u";
    const parenTail = "marmalade_paren_99";
    const bracketTail = "marmalade_bracket_88";
    check = {
      status: "confirmed",
      outdated: false,
      summary: `Sent {"Authorization":"Bearer ${jsonBearerRaw}"}. Echoed ${jsonBearerUnescaped}. Sent {"Cookie":"sid=${jsonCookieVal}"}. Echoed ${jsonCookieVal}.`,
      steps: [
        `Sent {"Cookie":" sid=${jsonSpacedCookieVal}"}. Echoed ${jsonSpacedCookieVal}.`,
        `Sent {"Set-Cookie":"\\tsid=${jsonSpacedSetCookieVal}; Path=/"}. Echoed ${jsonSpacedSetCookieVal}.`,
        `Sent (Cookie: sid=${balancedCookieVal}). Echoed ${balancedCookieVal}.`,
        `Sent {"Authorization":"Bearer \\"${innerQuotedAuthVal}\\""}. Echoed ${innerQuotedAuthVal}.`,
        `Sent {"Authorization":"Bearer ${unicodeEscapedAuth}"}. Echoed ${unicodeDecodedAuth}.`,
        `Sent Cookie: a=x)y; sid="${parenTail}". Echoed ${parenTail}.`,
        `Sent Cookie: a=x]y; sid="${bracketTail}". Echoed ${bracketTail}.`,
      ],
    };
    const view: any = await getBountyReportView(on);
    const download: any = await renderBountyReportDownload(on);
    for (const output of [view.independentCheck.markdown, download.markdown]) {
      expect(output).toContain("Confirmed by independent check");
      expect(output).not.toContain("Withheld");
      for (const secret of [
        jsonBearerRaw,
        jsonBearerRaw.replaceAll("\\", "\\\\"),
        jsonBearerUnescaped,
        jsonCookieVal,
        jsonSpacedCookieVal,
        jsonSpacedSetCookieVal,
        balancedCookieVal,
        innerQuotedAuthVal,
        unicodeDecodedAuth,
        parenTail,
        bracketTail,
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it("downloads a refuted finding only with the user's confirmation", async () => {
    check = { ...check, status: "refuted" };
    await expect(renderBountyReportDownload(on)).resolves.toMatchObject({
      success: false,
      error: "refuted",
    });
    await expect(
      renderBountyReportDownload({ ...on, confirmRefuted: true }),
    ).resolves.toMatchObject({
      success: true,
      markdown: expect.stringContaining("Refuted by independent check"),
    });
  });

  it.each(["not_checked", "checking"])(
    "adds nothing for %s",
    async (status) => {
      check = { status, outdated: false };
      expect(await getBountyReportView(on)).not.toHaveProperty(
        "independentCheck",
      );
      await expect(renderBountyReportDownload(on)).resolves.toMatchObject({
        markdown: freshRender({ "high_entropy-1": "redact" }),
      });
    },
  );

  it("fails closed when the check query returns null", async () => {
    const query = mockClient.query;
    mockClient.query = async (ref: any, args: any) => {
      if (
        getFunctionName(ref) ===
        "findingIndependentChecks:getLatestCheckForBackend"
      )
        return null;
      return query(ref, args);
    };
    try {
      await expect(getBountyReportView(on)).rejects.toThrow(/unavailable/);
      await expect(renderBountyReportDownload(on)).rejects.toThrow(
        /unavailable/,
      );
    } finally {
      mockClient.query = query;
    }
  });

  it("withholds outdated check prose so removed finding credentials cannot leak while keeping refuted confirmation", async () => {
    // Password was removed from the finding after the check ran; report was
    // composed against the edited finding while the check remained outdated.
    finding.poc_description = "Password removed.";
    finding.updated_at = 200;
    await compose();
    await setBountySecretDecision({
      ...read,
      version: 2,
      secretId: "high_entropy-1",
      decision: "redact",
    });
    check = {
      status: "refuted",
      outdated: true,
      summary: `Old check echoed ${FINDING_PASSWORD} verbatim.`,
      steps: [`Reused ${FINDING_PASSWORD}`],
      limitations: [`Observed ${FINDING_PASSWORD}`],
    };

    const view: any = await getBountyReportView(on);
    expect(view.independentCheck.refuted).toBe(true);
    expect(view.independentCheck.markdown).toContain("withheld");
    expect(JSON.stringify(view)).not.toContain(FINDING_PASSWORD);

    await expect(renderBountyReportDownload(on)).resolves.toMatchObject({
      success: false,
      error: "refuted",
    });
    const download: any = await renderBountyReportDownload({
      ...on,
      confirmRefuted: true,
    });
    expect(download.success).toBe(true);
    expect(download.markdown).toContain("Refuted by independent check");
    expect(download.markdown).toContain("withheld");
    expect(download.markdown).not.toContain(FINDING_PASSWORD);
  });

  it("omits the check when the report was composed for an older finding revision", async () => {
    // Version 1 was composed at finding.updated_at = 100; the finding later changed.
    finding.updated_at = 200;
    check = {
      status: "confirmed",
      outdated: false,
      summary: "Confirmed the newer claim B.",
    };
    const view = await getBountyReportView({ ...on, version: 1 });
    expect(view).not.toHaveProperty("independentCheck");
    const download: any = await renderBountyReportDownload({
      ...on,
      version: 1,
    });
    expect(download.success).toBe(true);
    expect(download.markdown).not.toContain("Independent check");
    expect(download.markdown).not.toContain("claim B");
  });

  it("still requires refutation confirmation without attaching check text when a refuted finding updated_at changed", async () => {
    // Closing a refuted finding updates updated_at without changing the claim.
    finding.updated_at = 200;
    check = {
      status: "refuted",
      outdated: false,
      summary: "Refuted on the control account.",
    };
    const view: any = await getBountyReportView({ ...on, version: 1 });
    expect(view.independentCheck).toEqual({ refuted: true, markdown: "" });

    await expect(
      renderBountyReportDownload({ ...on, version: 1 }),
    ).resolves.toMatchObject({ success: false, error: "refuted" });

    const confirmed: any = await renderBountyReportDownload({
      ...on,
      version: 1,
      confirmRefuted: true,
    });
    expect(confirmed.success).toBe(true);
    expect(confirmed.markdown).not.toContain("## Independent check");
    expect(confirmed.markdown).not.toContain("Refuted on the control account.");
  });
});
