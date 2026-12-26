/** @jest-environment node */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { marked, type Token, type Tokens } from "marked";
import {
  BountyReportError,
  bountyReportSections,
  canExportBountyReport,
  checkBountyReport,
  checkBountyReportWith,
  findBountyReportSecrets,
  MAX_CURL_ARGUMENT_BYTES,
  MAX_REQUEST_BODY_BYTES,
  MAX_REQUEST_HEAD_BYTES,
  redactBountyReport,
  renderBountyReportMarkdown,
  renderRedactedBountyReportMarkdown,
  renderCurlCommand,
  renderRawHttpRequest,
  renderRawHttpResponse,
  type BountyReport,
  type BountyRequest,
} from "../bounty-report";
import { parseCvss40Vector, type Cvss40Basis } from "../cvss40";

const cvss40 = (vector: string) => {
  const result = parseCvss40Vector(vector);
  if (!result.ok) throw new Error(result.error);
  return result.metrics;
};

// Not a credential: a fixed, obviously synthetic value with the shape of an
// opaque session token (mixed case, digits, 40 characters).
const LEAKED_SESSION = "q7Rz2Lm9Xc4Vb8Nk1Ty6Hp3Wd5Fg0Js2Qa7Ue9Ko4";

const evidence = (...steps: number[]) => ({ kind: "evidence" as const, steps });
const assumption = (note: string) => ({ kind: "assumption" as const, note });

const basis: Cvss40Basis = {
  attack_vector: evidence(2),
  attack_complexity: evidence(2),
  attack_requirements: assumption("No precondition observed"),
  privileges_required: evidence(2),
  user_interaction: evidence(2),
  vulnerable_confidentiality: evidence(2),
  vulnerable_integrity: evidence(3, 4),
  vulnerable_availability: assumption("Availability not tested"),
  subsequent_confidentiality: assumption("Downstream not tested"),
  subsequent_integrity: assumption("Downstream not tested"),
  subsequent_availability: assumption("Downstream not tested"),
};

const draftsIdor = (): BountyReport => ({
  title:
    "IDOR in the drafts API lets any user read and overwrite another user's draft",
  asset: "https://app.example.test",
  cwe: { id: 639, name: "Authorization Bypass Through User-Controlled Key" },
  cvss31: {
    attack_vector: "N",
    attack_complexity: "L",
    privileges_required: "L",
    user_interaction: "N",
    scope: "U",
    confidentiality: "L",
    integrity: "L",
    availability: "N",
  },
  cvss40: {
    metrics: cvss40(
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N",
    ),
    basis,
  },
  impact:
    "Any signed-in user can read and replace the content of another user's unpublished draft.",
  accounts: [
    { name: "User A", role: "attacker", session: "<USER_A_SESSION>" },
    { name: "User B", role: "victim", session: "<USER_B_SESSION>" },
  ],
  steps: [
    {
      kind: "setup",
      actor: "User B",
      action: "Create a draft and note its ID (10482).",
      provenance: "reconstructed",
      request: {
        method: "POST",
        url: "https://app.example.test/api/v2/drafts",
        headers: [
          ["Cookie", "session=<USER_B_SESSION>"],
          ["Content-Type", "application/json"],
        ],
        body: '{"title":"Q3 plan","body":"Original text"}',
      },
      response: {
        status: 201,
        reason: "Created",
        headers: [["Content-Type", "application/json"]],
        body: '{"id":10482,"title":"Q3 plan"}',
      },
    },
    {
      kind: "exploit",
      actor: "User A",
      action: "Read User B's draft by its ID.",
      provenance: "captured",
      request: {
        method: "GET",
        url: "https://app.example.test/api/v2/drafts/10482",
        headers: [["Cookie", "session=<USER_A_SESSION>"]],
      },
      response: {
        status: 200,
        reason: "OK",
        headers: [["Content-Type", "application/json"]],
        // The server echoes the owner's live session: it must not survive.
        body: `{"id":10482,"owner":"user-b","title":"Q3 plan","body":"Original text","debug":{"owner_session":"${LEAKED_SESSION}"}}`,
      },
    },
    {
      kind: "exploit",
      actor: "User A",
      action: "Overwrite the draft.",
      provenance: "captured",
      request: {
        method: "PUT",
        url: "https://app.example.test/api/v2/drafts/10482",
        headers: [
          ["Cookie", "session=<USER_A_SESSION>"],
          ["Content-Type", "application/json"],
        ],
        body: '{"body":"Replaced by User A"}',
      },
      response: { status: 204, reason: "No Content", headers: [] },
    },
    {
      kind: "verify",
      actor: "User B",
      action: "Reload the draft and see User A's text.",
      provenance: "captured",
      request: {
        method: "GET",
        url: "https://app.example.test/api/v2/drafts/10482",
        headers: [["Cookie", "session=<USER_B_SESSION>"]],
      },
      response: {
        status: 200,
        reason: "OK",
        headers: [["Content-Type", "application/json"]],
        body: '{"id":10482,"title":"Q3 plan","body":"Replaced by User A"}',
      },
    },
    {
      kind: "control",
      actor: "User A",
      action: "List drafts: User B's draft is not among User A's own.",
      provenance: "captured",
      request: {
        method: "GET",
        url: "https://app.example.test/api/v2/drafts",
        headers: [["Cookie", "session=<USER_A_SESSION>"]],
      },
      response: {
        status: 200,
        reason: "OK",
        headers: [["Content-Type", "application/json"]],
        body: '{"drafts":[{"id":10477,"title":"Notes"}]}',
      },
    },
  ],
});

/**
 * Compare with a reviewed rendering in fixtures/bounty-report. After an
 * intended change, rerun with UPDATE_BOUNTY_GOLDENS=1 and review the diff.
 */
const expectGolden = (name: string, markdown: string) => {
  const path = join(__dirname, "fixtures", "bounty-report", name);
  if (process.env.UPDATE_BOUNTY_GOLDENS === "1") {
    writeFileSync(path, markdown);
  }
  expect(markdown).toBe(readFileSync(path, "utf8").replace(/\r\n/g, "\n"));
};

describe("bug bounty report Markdown", () => {
  it("renders a full report with accounts, steps, a control and the CVSS basis", () => {
    expectGolden("drafts-idor.md", renderBountyReportMarkdown(draftsIdor()));
  });

  it("renders a minimal report without optional sections", () => {
    const report: BountyReport = {
      title: "Stack trace on malformed export request",
      asset: "https://api.example.test",
      cvss40: {
        metrics: cvss40(
          "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N",
        ),
        basis: {},
      },
      impact: "The error page reveals internal file paths.",
      accounts: [],
      steps: [
        {
          kind: "exploit",
          action: "Request an export with an unknown format.",
          provenance: "reconstructed",
          request: {
            method: "GET",
            url: "https://api.example.test/v1/export?format=%00",
            headers: [],
          },
        },
      ],
    };
    expectGolden("minimal.md", renderBountyReportMarkdown(report));
  });

  it("keeps a backslash, a pipe and a newline inside one table cell", () => {
    const report = draftsIdor();
    const markdown = renderBountyReportMarkdown({
      ...report,
      cvss40: {
        ...report.cvss40,
        basis: {
          ...basis,
          // Runtime value: Filter a\|b, a line break, then "not tested".
          attack_requirements: assumption("Filter a\\|b\nnot tested"),
        },
      },
    });
    expect(markdown).toContain(
      "| Attack requirements (AT) | None | Assumption: Filter a\\\\\\|b not tested |",
    );

    // A GFM parser reads three cells and the original text, backslash kept.
    const basisTable = marked
      .lexer(markdown)
      .filter((token): token is Tokens.Table => token.type === "table")
      .at(-1)!;
    const row = basisTable.rows.find((cells) =>
      cells[0].text.startsWith("Attack requirements"),
    )!;
    expect(row).toHaveLength(3);
    expect(marked.parseInline(row[2].text)).toBe(
      "Assumption: Filter a\\|b not tested",
    );
  });

  it("never lets a live session echoed in a response body into the report", () => {
    const markdown = renderBountyReportMarkdown(draftsIdor(), {
      "credential-1": "keep",
    });
    expect(markdown).not.toContain(LEAKED_SESSION);
    expect(findBountyReportSecrets(draftsIdor())).toEqual([
      {
        id: "credential-1",
        kind: "credential",
        confidence: "high",
        steps: [2],
      },
    ]);
  });

  it("does not cut a long response body through a secret", () => {
    const report = draftsIdor();
    const step = report.steps[1];
    const padding = "x".repeat(1_990);
    const body = `${padding}"${LEAKED_SESSION}"${"y".repeat(500)}`;
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        report.steps[0],
        {
          ...step,
          request: {
            ...step.request!,
            headers: [["Authorization", `Bearer ${LEAKED_SESSION}`]],
          },
          response: { ...step.response!, body },
        },
      ],
    });
    // Neither the token nor a recognisable prefix of it survives the trim.
    expect(markdown).not.toContain(LEAKED_SESSION.slice(0, 8));
    expect(markdown).toContain(
      `${padding}"\n[... 542 more characters trimmed]`,
    );
  });
});

describe("redaction before rendering", () => {
  const withSteps = (steps: BountyReport["steps"]): BountyReport => ({
    ...draftsIdor(),
    steps,
  });

  it("redacts a token with a quote in both raw HTTP and curl, and where a later step echoes it", () => {
    const [setup, read] = draftsIdor().steps;
    const token = "Sess'ion42xyz";
    const markdown = renderBountyReportMarkdown(
      withSteps([
        {
          ...setup,
          request: {
            ...setup.request!,
            headers: [["Authorization", `Bearer ${token}`]],
          },
        },
        {
          ...read,
          request: {
            ...read.request!,
            method: "POST",
            body: `{"note":"${token}"}`,
          },
        },
      ]),
    );
    // Covers the raw form and curl's shell-quoted form (Sess'\''ion42xyz).
    expect(markdown).not.toContain("ion42xyz");
    expect(markdown).toContain("Bearer <REDACTED_CREDENTIAL_1>");
    expect(markdown).toContain(`{"note":"<REDACTED_CREDENTIAL_1>"}`);
  });

  it("redacts a password with a pipe and a backslash in the CVSS table", () => {
    const report = draftsIdor();
    const password = "pa|ss\\wd99x";
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        {
          ...report.steps[0],
          request: {
            ...report.steps[0].request!,
            body: `user=alice&password=${password}`,
          },
        },
        ...report.steps.slice(1),
      ],
      cvss40: {
        ...report.cvss40,
        basis: {
          ...basis,
          attack_requirements: assumption(`Signed in with ${password}`),
        },
      },
    });
    expect(markdown).not.toContain("wd99x");
    expect(markdown).toContain(
      "| Attack requirements (AT) | None | Assumption: Signed in with &lt;REDACTED_CREDENTIAL_1&gt; |",
    );
  });

  it("redacts a key first seen in the asset or a CVSS note wherever a step echoes it", () => {
    const report = draftsIdor();
    const fromAsset = "Zk3yValue77x";
    const fromNote = "Bk3yNote88xq";
    const read = report.steps[1];
    const markdown = renderBountyReportMarkdown({
      ...report,
      asset: `https://app.example.test/?api_key=${fromAsset}`,
      steps: [
        report.steps[0],
        {
          ...read,
          response: {
            ...read.response!,
            body: `{"echo":"${fromAsset}","other":"${fromNote}"}`,
          },
        },
        ...report.steps.slice(2),
      ],
      cvss40: {
        ...report.cvss40,
        basis: {
          ...basis,
          attack_requirements: assumption(`Sent {"api_key":"${fromNote}"}`),
        },
      },
    });
    expect(markdown).not.toContain(fromAsset);
    expect(markdown).not.toContain(fromNote);
  });

  it("keeps a redacted URL parseable", () => {
    const report = draftsIdor();
    const password = "S3cr3tP4ss!";
    const apiKey = "Qk3yUrl99xyz";
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        {
          ...report.steps[1],
          request: {
            method: "GET",
            url: `https://app.example.test/v1?api_key=${apiKey}&password=${password}`,
            headers: [],
          },
        },
      ],
    });
    expect(markdown).not.toContain(password);
    expect(markdown).not.toContain(apiKey);
    expect(markdown).toContain(
      "GET /v1?api_key=<REDACTED_CREDENTIAL_1>&password=<REDACTED_CREDENTIAL_2> HTTP/1.1\nHost: app.example.test",
    );
    expect(markdown).toContain(
      "'https://app.example.test/v1?api_key=<REDACTED_CREDENTIAL_1>&password=<REDACTED_CREDENTIAL_2>'",
    );
  });

  it("never puts the URL or a header value in an error message", () => {
    const secret = "K3yK3yK3y99";
    const requests: BountyRequest[] = [
      {
        method: "GET",
        url: `https://alice:${secret}@exa mple.test/?api_key=${secret}`,
        headers: [],
      },
      { method: "GET", url: `not a url?api_key=${secret}`, headers: [] },
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [["X-Api-Key", `${secret}\r\nX-Injected: 1`]],
      },
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [[`X-Key ${secret}`, "1"]],
      },
      {
        method: `GET ${secret}`,
        url: "https://app.example.test/",
        headers: [],
      },
    ];
    for (const request of requests) {
      let message = "";
      try {
        renderCurlCommand(request);
      } catch (error) {
        expect(error).toBeInstanceOf(BountyReportError);
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(secret);
    }
  });
});

/** Every token in a marked token tree, depth first. */
const allTokens = (tokens: readonly Token[]): Token[] =>
  tokens.flatMap((token) => {
    const children: Token[] = [];
    const node = token as Token & {
      tokens?: Token[];
      header?: Tokens.TableCell[];
      rows?: Tokens.TableCell[][];
      items?: Tokens.ListItem[];
    };
    if (node.tokens) children.push(...node.tokens);
    for (const cell of node.header ?? []) children.push(...cell.tokens);
    for (const row of node.rows ?? []) {
      for (const cell of row) children.push(...cell.tokens);
    }
    for (const item of node.items ?? []) children.push(...item.tokens);
    return [token, ...allTokens(children)];
  });

describe("redacted reports", () => {
  // A likely secret in a request body that has a Content-Length, and the
  // owner's session leaked in a response.
  const unlabelled = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
  const withLikelySecret = (): BountyReport => {
    const report = draftsIdor();
    const [setup, ...rest] = report.steps;
    const body = `{"title":"Q3 plan","build":"${unlabelled}"}`;
    return {
      ...report,
      steps: [
        {
          ...setup,
          request: {
            ...setup.request!,
            headers: [
              ...setup.request!.headers,
              ["Content-Length", String(Buffer.byteLength(body))],
            ],
            body,
          },
        },
        ...rest,
      ],
    };
  };

  it("holds no secret value of either confidence", () => {
    const { lowConfidenceValues, ...redacted } =
      redactBountyReport(withLikelySecret());
    const stored = JSON.stringify(redacted);
    expect(stored).not.toContain(LEAKED_SESSION);
    expect(stored).not.toContain(unlabelled);
    expect(
      redacted.secrets.map(({ id, confidence }) => [id, confidence]),
    ).toEqual([
      ["high_entropy-1", "low"],
      ["credential-1", "high"],
    ]);
    expect([...lowConfidenceValues]).toEqual([["high_entropy-1", unlabelled]]);
  });

  test.each<[string, Record<string, "keep" | "redact">]>([
    ["undecided", {}],
    ["redacted", { "high_entropy-1": "redact" }],
    ["kept", { "high_entropy-1": "keep" }],
  ])(
    "renders the same Markdown from the redacted report when %s",
    (_name, decisions) => {
      const report = withLikelySecret();
      const { lowConfidenceValues, ...redacted } = redactBountyReport(report);
      const kept = new Map(
        [...lowConfidenceValues].filter(([id]) => decisions[id] === "keep"),
      );
      expect(renderRedactedBountyReportMarkdown(redacted, kept)).toBe(
        renderBountyReportMarkdown(report, decisions),
      );
    },
  );

  it("lays out the same redacted text as the Markdown, request by request", () => {
    const report = withLikelySecret();
    const { lowConfidenceValues: _values, ...redacted } =
      redactBountyReport(report);
    const sections = bountyReportSections(redacted);
    const markdown = renderRedactedBountyReportMarkdown(redacted);
    const serialized = JSON.stringify(sections);
    expect(serialized).not.toContain(unlabelled);
    expect(serialized).not.toContain(LEAKED_SESSION);
    expect(sections.steps.map((step) => step.number)).toEqual(
      report.steps.map((_step, index) => index + 1),
    );
    for (const step of sections.steps) {
      if (step.request) {
        expect(markdown).toContain(step.request.raw);
        expect(markdown).toContain(step.request.curl);
      }
      if (step.response) expect(markdown).toContain(step.response);
    }
    // The redacted body states its own length; curl computes it.
    const first = sections.steps[0].request!;
    expect(first.raw).toContain("<REDACTED_HIGH_ENTROPY_1>");
    expect(first.curl).not.toMatch(/Content-Length/i);
    expect(sections.title).toBe(report.title);
    expect(sections.cvss40.vector.startsWith("CVSS:4.0/")).toBe(true);
    expect(markdown).toContain(sections.cvss40.vector);
    expect(sections.basis).toHaveLength(11);
    expect(sections.basis.map((row) => row.kind)).not.toContain("missing");
  });

  it("refuses to lay out a stored report that does not match its secret list", () => {
    const { lowConfidenceValues: _values, ...redacted } =
      redactBountyReport(withLikelySecret());
    const [first, ...rest] = redacted.secrets;
    const shifted = {
      ...redacted,
      secrets: [
        {
          ...first,
          at: first.at.map((at) => ({ ...at, offset: at.offset + 1 })),
        },
        ...rest,
      ],
    };
    expect(() => bountyReportSections(shifted)).toThrow(BountyReportError);
  });

  it("restores a kept value with the Content-Length it was sent with", () => {
    const report = withLikelySecret();
    const { lowConfidenceValues, ...redacted } = redactBountyReport(report);
    const kept = renderRedactedBountyReportMarkdown(
      redacted,
      lowConfidenceValues,
    );
    const length = Buffer.byteLength(report.steps[0].request!.body!);
    expect(kept).toContain(unlabelled);
    expect(kept).toContain(`-H 'Content-Length: ${length}'`);
    const shown = renderRedactedBountyReportMarkdown(redacted);
    expect(shown).not.toContain(unlabelled);
    expect(shown).not.toContain(`-H 'Content-Length: ${length}'`);
  });

  it("never restores a high-confidence secret", () => {
    const { ...redacted } = redactBountyReport(withLikelySecret());
    const markdown = renderRedactedBountyReportMarkdown(
      redacted,
      new Map([["credential-1", LEAKED_SESSION]]),
    );
    expect(markdown).not.toContain(LEAKED_SESSION);
  });

  const occurrences = (text: string, value: string) =>
    text.split(value).length - 1;

  it("restores only the placeholders redaction wrote, never literal look-alikes", () => {
    const keepAll = (report: BountyReport) => {
      const { lowConfidenceValues, ...redacted } = redactBountyReport(report);
      return renderRedactedBountyReportMarkdown(redacted, lowConfidenceValues);
    };
    const expected = occurrences(keepAll(withLikelySecret()), unlabelled);
    expect(expected).toBeGreaterThan(0);
    // The impact already reads like the hit's placeholder.
    const literal = {
      ...withLikelySecret(),
      impact: "Literal text <REDACTED_HIGH_ENTROPY_1> stays as written.",
    };
    const markdown = keepAll(literal);
    expect(occurrences(markdown, unlabelled)).toBe(expected);
    expect(markdown).toContain("REDACTED_HIGH_ENTROPY_1");
  });

  it("keeps the recorded Content-Length for a body with only a literal look-alike", () => {
    // The leaked session in step 2 is credential-1; this body only quotes
    // its placeholder's text.
    const report = draftsIdor();
    const [setup, ...rest] = report.steps;
    const body = '{"note":"<REDACTED_CREDENTIAL_1>"}';
    const length = Buffer.byteLength(body);
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        {
          ...setup,
          request: {
            ...setup.request!,
            headers: [
              ...setup.request!.headers,
              ["Content-Length", String(length)],
            ],
            body,
          },
        },
        ...rest,
      ],
    });
    expect(markdown).toContain("<REDACTED_CREDENTIAL_1>");
    expect(markdown).toContain(`-H 'Content-Length: ${length}'`);
  });

  it("redacts a credential the source labels wherever the report repeats it", () => {
    const short = "tk9Q2wPz";
    const report = draftsIdor();
    const [setup, ...rest] = report.steps;
    const repeated = {
      ...report,
      steps: [
        {
          ...setup,
          response: {
            ...setup.response!,
            body: `{"id":10482,"ref":"${short}"}`,
          },
        },
        ...rest,
      ],
    };
    const source = `Replayed with:\nAuthorization: Bearer ${short}`;
    // Without the source, nothing marks the value as a credential.
    expect(JSON.stringify(redactBountyReport(repeated))).toContain(short);
    const redacted = redactBountyReport(repeated, { sourceTexts: [source] });
    expect(JSON.stringify(redacted)).not.toContain(short);
    expect(JSON.stringify(redacted)).not.toContain("Replayed with");
    expect(redacted.secrets).toContainEqual(
      expect.objectContaining({ kind: "credential", confidence: "high" }),
    );
    expect(renderRedactedBountyReportMarkdown(redacted)).not.toContain(short);
  });

  test.each<[string, Record<string, "keep" | "redact">]>([
    ["undecided", {}],
    ["kept", { "high_entropy-1": "keep" }],
    ["redacted", { "high_entropy-1": "redact" }],
  ])(
    "checks the redacted report like the raw one when %s",
    (_name, decisions) => {
      const report = withLikelySecret();
      const redacted = redactBountyReport(report);
      expect(
        checkBountyReportWith(redacted.report, redacted.secrets, decisions),
      ).toEqual(checkBountyReport(report, decisions));
    },
  );
});

describe("Markdown safety", () => {
  const hostile = (value: string): BountyReport => {
    const report = draftsIdor();
    return {
      ...report,
      title: value,
      impact: value,
      asset: value,
      cwe: { id: 79, name: value },
      cve: value,
      accounts: [{ name: value, role: "attacker" }],
      steps: report.steps.map((step) => ({
        ...step,
        action: value,
        actor: value,
      })),
      cvss40: {
        ...report.cvss40,
        basis: { ...basis, attack_requirements: assumption(value) },
      },
    };
  };

  it("lets a bare carriage return inject no heading or table row", () => {
    const tokens = marked.lexer(
      renderBountyReportMarkdown(
        hostile("Plain text\r# Injected\r| a | b | c |\r## Also injected"),
      ),
    );
    const headings = tokens.filter(
      (token): token is Tokens.Heading => token.type === "heading",
    );
    expect(headings.filter((heading) => heading.depth === 1)).toHaveLength(1);
    expect(
      headings.some((heading) => heading.text.startsWith("Injected")),
    ).toBe(false);
    expect(headings.some((heading) => heading.text.startsWith("Also"))).toBe(
      false,
    );
    const tables = tokens.filter(
      (token): token is Tokens.Table => token.type === "table",
    );
    expect(tables.map((table) => table.rows.length)).toEqual([5, 1, 11]);
  });

  it("keeps HTML, links and images literal in every non-fenced field", () => {
    const value =
      "<img src=x onerror=alert(1)> <script>alert(1)</script> [x](javascript:alert(1)) ![](https://evil.test/p.png) *em* _u_ `c` ~~s~~ a&amp;b";
    const markdown = renderBountyReportMarkdown(hostile(value));
    const tokens = allTokens(marked.lexer(markdown));
    expect(tokens.filter((token) => token.type === "html")).toEqual([]);
    expect(tokens.filter((token) => token.type === "image")).toEqual([]);
    for (const type of ["em", "strong", "del"]) {
      expect(
        tokens.filter(
          (token) =>
            token.type === type && (token as Tokens.Generic).text.length <= 2,
        ),
      ).toEqual([]);
    }
    // Only bare URLs may become links, and then the visible text is the URL.
    for (const link of tokens.filter(
      (token): token is Tokens.Link => token.type === "link",
    )) {
      expect(link.href).not.toMatch(/^javascript:/i);
      expect(link.text).toBe(link.href);
    }
    const title = tokens.find(
      (token): token is Tokens.Heading =>
        token.type === "heading" && token.depth === 1,
    )!;
    const html = marked.parseInline(title.text) as string;
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("[x](javascript:alert(1))");
    expect(html).toContain("*em* _u_ <code>c</code> ~~s~~ a&amp;amp;b");
    // Besides the CVSS vectors, only the prose fields' own `c` span becomes code.
    expect(
      new Set(
        tokens
          .filter((token) => token.type === "codespan")
          .map((token) => (token as Tokens.Codespan).text)
          .filter((text) => !text.startsWith("CVSS:")),
      ),
    ).toEqual(new Set(["c"]));
  });

  it("shows well-formed backtick spans in prose as code and leaves the rest literal", () => {
    const value = "Send `GET /api/<id>?a=1&b=2` then `a|b` and ``x`` with `odd";
    const markdown = renderBountyReportMarkdown(hostile(value));
    const title = marked
      .lexer(markdown)
      .find(
        (token): token is Tokens.Heading =>
          token.type === "heading" && token.depth === 1,
      )!;
    expect(marked.parseInline(title.text)).toBe(
      "Send <code>GET /api/&lt;id&gt;?a=1&amp;b=2</code> then `a|b` and ``x`` with `odd",
    );
    expect(markdown).toContain(
      "**Impact:** Send `GET /api/<id>?a=1&b=2` then \\`a\\|b\\` and",
    );
    expect(markdown).toContain("### Step 2: Send `GET /api/<id>?a=1&b=2` then");
    // Identifiers stay plain text: their backticks are escaped.
    expect(markdown).toContain(
      "| Asset | Send \\`GET /api/&lt;id&gt;?a=1&amp;b=2\\` then",
    );
  });

  const accountsTable = (session: string) => {
    const markdown = renderBountyReportMarkdown({
      ...draftsIdor(),
      accounts: [{ name: "DOMAIN\\user", role: "victim", session }],
    });
    return marked
      .lexer(markdown)
      .filter((token): token is Tokens.Table => token.type === "table")[1];
  };

  test.each([
    ["x` [link](https://evil.test)", "x` [link](https://evil.test)"],
    ["``", "``"],
  ])("renders the session %j as one code span", (session, expected) => {
    const [name, , cell] = accountsTable(session).rows[0];
    expect(cell.tokens).toEqual([
      expect.objectContaining({ type: "codespan", text: expected }),
    ]);
    expect(marked.parseInline(name.text)).toBe("DOMAIN\\user");
  });

  it("renders a session with a backslash as text with one backslash", () => {
    const [, , cell] = accountsTable("<DOMAIN\\USER_SESSION>").rows[0];
    expect(allTokens(cell.tokens).map((token) => token.type)).not.toContain(
      "codespan",
    );
    expect(marked.parseInline(cell.text)).toBe("&lt;DOMAIN\\USER_SESSION&gt;");
  });

  test.each(["a\\|b", "a\\\\|b", "a|b"])(
    "keeps the session %j in one table cell",
    (session) => {
      const table = accountsTable(session);
      expect(table.header).toHaveLength(3);
      expect(table.rows).toHaveLength(1);
      expect(table.rows[0]).toHaveLength(3);
      expect(marked.parseInline(table.rows[0][2].text)).toBe(session);
    },
  );

  test.each<[string, Parameters<typeof renderRawHttpResponse>[0]]>([
    ["status 99", { status: 99, headers: [] }],
    ["status 600", { status: 600, headers: [] }],
    ["a fractional status", { status: 200.5, headers: [] }],
    ["NaN", { status: Number.NaN, headers: [] }],
    ["a reason with CRLF", { status: 200, reason: "OK\r\nX: 1", headers: [] }],
    ["a reason with NUL", { status: 200, reason: "OK\0", headers: [] }],
    ["a header value with LF", { status: 200, headers: [["X-A", "1\nX: 2"]] }],
    ["an invalid header name", { status: 200, headers: [["X A", "1"]] }],
  ])("refuses a response with %s", (_name, response) => {
    expect(() => renderRawHttpResponse(response)).toThrow(BountyReportError);
  });

  it("writes the response's HTTP version, HTTP/1.1 when it is absent", () => {
    const response = { status: 200, reason: "OK", headers: [] };
    expect(renderRawHttpResponse(response)).toBe("HTTP/1.1 200 OK");
    expect(
      renderRawHttpResponse({ ...response, http_version: "HTTP/1.0" }),
    ).toBe("HTTP/1.0 200 OK");
  });

  it("refuses an HTTP/2 response and asks for an HTTP/1.1 capture", () => {
    expect(() =>
      renderRawHttpResponse({
        http_version: "HTTP/2" as "HTTP/1.1",
        status: 200,
        headers: [],
      }),
    ).toThrow(/HTTP\/1\.0 or HTTP\/1\.1.*needs an HTTP\/1\.1 capture/);
  });

  it("keeps the HTTP version through redaction into the Markdown and the view", () => {
    const report = draftsIdor();
    report.steps[1] = {
      ...report.steps[1],
      response: { ...report.steps[1].response!, http_version: "HTTP/1.0" },
    };
    const { lowConfidenceValues: _values, ...redacted } =
      redactBountyReport(report);
    expect(renderRedactedBountyReportMarkdown(redacted)).toContain(
      "HTTP/1.0 200 OK",
    );
    const sections = bountyReportSections(redacted);
    expect(sections.steps[1].response).toMatch(/^HTTP\/1\.0 200 OK\n/);
    expect(sections.steps[0].response).toMatch(/^HTTP\/1\.1 201 Created\n/);
  });
});

describe("runtime validation", () => {
  test.each<[string, (report: BountyReport) => unknown]>([
    [
      "an unknown CVSS 4.0 value",
      (report) => ({
        ...report,
        cvss40: {
          ...report.cvss40,
          metrics: {
            ...report.cvss40.metrics,
            vulnerable_confidentiality: "X",
          },
        },
      }),
    ],
    [
      "an unknown CVSS 3.1 value",
      (report) => ({ ...report, cvss31: { ...report.cvss31, scope: "Q" } }),
    ],
    [
      "a CWE without a numeric id",
      (report) => ({ ...report, cwe: { id: NaN, name: "x" } }),
    ],
    [
      "an unknown account role",
      (report) => ({ ...report, accounts: [{ name: "A", role: "admin" }] }),
    ],
    [
      "an unknown step kind",
      (report) => ({
        ...report,
        steps: [{ ...report.steps[0], kind: "exploit-ish" }],
      }),
    ],
    ["a null CWE", (report) => ({ ...report, cwe: null })],
    ["a null CVSS 3.1", (report) => ({ ...report, cvss31: null })],
    ["null accounts", (report) => ({ ...report, accounts: null })],
    ["null steps", (report) => ({ ...report, steps: null })],
    [
      "a null CVSS 4.0 basis",
      (report) => ({ ...report, cvss40: { ...report.cvss40, basis: null } }),
    ],
  ])("fails closed on %s", (_name, mutate) => {
    const report = mutate(draftsIdor()) as BountyReport;
    expect(() => renderBountyReportMarkdown(report)).toThrow(BountyReportError);
    expect(() => checkBountyReport(report)).toThrow(BountyReportError);
  });

  it("turns C1 control characters into spaces", () => {
    const markdown = renderBountyReportMarkdown({
      ...draftsIdor(),
      title: "Plain\u009b31mRed\u0080text",
    });
    expect(markdown).toContain("# Plain 31mRed text");
    expect(markdown).not.toMatch(/[\u0080-\u009f]/);
  });
});

describe("report size bounds", () => {
  // Best of three: other Jest workers can stall one run past its budget, but a
  // quadratic scan misses it every time.
  const within = (budgetMs: number, run: () => void) => {
    let fastest = Infinity;
    for (let i = 0; i < 3 && fastest >= budgetMs; i++) {
      const started = performance.now();
      run();
      fastest = Math.min(fastest, performance.now() - started);
    }
    expect(fastest).toBeLessThan(budgetMs);
  };

  it("renders a 1 MiB response with thousands of tokens from a bounded window", () => {
    const report = draftsIdor();
    const read = report.steps[1];
    const body = Array.from(
      { length: 23_000 },
      (_, index) => `{"token":"tok${index % 1_500}x${"Ab9".repeat(8)}"}`,
    ).join(",");
    expect(body.length).toBeGreaterThan(1_000_000);
    expect(body.length).toBeLessThanOrEqual(1024 * 1024);
    within(5_000, () => {
      const markdown = renderBountyReportMarkdown({
        ...report,
        steps: [{ ...read, response: { ...read.response!, body } }],
      });
      expect(markdown).not.toMatch(/tok\d+xAb9/);
      expect(markdown).toMatch(/more characters trimmed\]/);
    });
  });

  const withResponseBody = (body: string, requestBody?: string) => {
    const report = draftsIdor();
    const [setup, read] = report.steps;
    return {
      ...report,
      steps: [
        { ...setup, request: { ...setup.request!, body: requestBody } },
        { ...read, response: { ...read.response!, body } },
      ],
    };
  };

  it("redacts a credential that only appears far past the response preview", () => {
    const secret = "Pw9longsecret7";
    const body = `${"x".repeat(40_000)}{"password":"${secret}"}`;
    const markdown = renderBountyReportMarkdown(
      withResponseBody(body, `note=${secret}`),
    );
    expect(markdown).not.toContain(secret);
  });

  it("refuses a response body over the cap with a clear error", () => {
    expect(() =>
      renderBountyReportMarkdown(withResponseBody("a".repeat(1024 * 1024 + 1))),
    ).toThrow(/Step 2: the response body is longer than 1024 KiB/);
  });

  it("does not show part of a long quoted value cut by the preview", () => {
    const body = `{"note":"${"a".repeat(1_970)}","password":"${"Zq9".repeat(20_000)}"}`;
    expect(body.indexOf("Zq9")).toBeLessThan(2_000);
    const markdown = renderBountyReportMarkdown(withResponseBody(body));
    expect(markdown).not.toContain("Zq9");
    expect(markdown).toMatch(/more characters trimmed\]/);
  });

  it("refuses a request body over the cap with a clear error", () => {
    const report = draftsIdor();
    const setup = report.steps[0];
    expect(() =>
      renderBountyReportMarkdown({
        ...report,
        steps: [
          {
            ...setup,
            request: { ...setup.request!, body: "a".repeat(3_000_000) },
          },
        ],
      }),
    ).toThrow(/Step 1: the request body is longer than 100 KiB/);
  });

  it("measures the request body cap in UTF-8 bytes", () => {
    const report = draftsIdor();
    const setup = report.steps[0];
    // 60,000 characters, 120,000 bytes.
    const body = "é".repeat(60_000);
    expect(() =>
      renderBountyReportMarkdown({
        ...report,
        steps: [{ ...setup, request: { ...setup.request!, body } }],
      }),
    ).toThrow(/Step 1: the request body is longer than 100 KiB/);
  });

  it("fences a request with 150k backtick runs without a RangeError", () => {
    const report = draftsIdor();
    const setup = report.steps[0];
    const note = "`a".repeat(150_000);
    // A response header: request headers are capped for curl.
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        {
          ...setup,
          response: {
            ...setup.response!,
            headers: [...setup.response!.headers, ["X-Note", note]],
          },
        },
      ],
    });
    expect(markdown).toContain(`\`\`\`http\nPOST /api/v2/drafts HTTP/1.1`);
    const response = markdown.slice(markdown.indexOf("**Response**"));
    expect(response).toContain(`X-Note: ${note}`);
  });

  it("renders 2,000 values with one JWT prefix over a 512 KiB field", () => {
    const report = draftsIdor();
    const setup = report.steps[0];
    const values = Array.from(
      { length: 2_000 },
      (_, index) =>
        `eyJhbG${index.toString(36).padStart(3, "0")}${"Q7x".repeat(6)}`,
    );
    const body = values
      .map((value, index) => `token${index}=${value}`)
      .join("&");
    const impact = "eyJhbG!".repeat(Math.ceil((512 * 1024) / 7));
    within(200, () => {
      const markdown = renderBountyReportMarkdown({
        ...report,
        impact,
        steps: [{ ...setup, request: { ...setup.request!, body } }],
      });
      expect(markdown).not.toContain(values[0]);
    });
  });

  // A short labelled credential whose placeholder is about three times its
  // length.
  const SHORT = "ab12cd34";
  const withSetupRequest = (request: Partial<BountyRequest>) => {
    const report = draftsIdor();
    const setup = report.steps[0];
    return {
      ...report,
      steps: [
        { ...setup, request: { ...setup.request!, ...request } },
        report.steps[1],
      ],
    };
  };

  it("refuses a body that redaction grows past the cap", () => {
    const body = `${SHORT},`.repeat(Math.floor(MAX_REQUEST_BODY_BYTES / 9));
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES);
    const report = withSetupRequest({
      headers: [["Authorization", `Bearer ${SHORT}`]],
      body,
    });
    expect(() => renderBountyReportMarkdown(report)).toThrow(
      /Step 1: the request body is longer than 100 KiB/,
    );
    expect(() =>
      renderRedactedBountyReportMarkdown(redactBountyReport(report)),
    ).toThrow(/Step 1: the request body is longer than 100 KiB/);
  });

  it("refuses a URL and headers that redaction grows past the cap", () => {
    const url = "https://app.example.test/api/v2/drafts";
    const auth = `Authorization: Bearer ${SHORT}`;
    const fill =
      MAX_REQUEST_HEAD_BYTES -
      Buffer.byteLength(url) -
      Buffer.byteLength(auth) -
      "X-Fill: ".length;
    const report = withSetupRequest({
      url,
      headers: [
        ["Authorization", `Bearer ${SHORT}`],
        ["X-Fill", "f".repeat(fill)],
      ],
      body: undefined,
    });
    // Exactly at the cap as written.
    expect(() =>
      renderRawHttpRequest(report.steps[0].request as BountyRequest),
    ).not.toThrow();
    expect(() => renderBountyReportMarkdown(report)).toThrow(
      /Step 1: the URL and headers are longer than 64 KiB together/,
    );
  });

  it("refuses a download whose kept value grows the body past the cap", () => {
    const likely = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
    // 97,000 bytes as written; 81,200 with every hit redacted; 112,000 with
    // the likely secret kept and the credential still redacted.
    const body = `${SHORT},`.repeat(1_000) + `${likely},`.repeat(2_200);
    const report = withSetupRequest({
      headers: [["Authorization", `Bearer ${SHORT}`]],
      body,
    });
    const { lowConfidenceValues, ...redacted } = redactBountyReport(report);
    expect(lowConfidenceValues.get("high_entropy-1")).toBe(likely);
    expect(() => renderRedactedBountyReportMarkdown(redacted)).not.toThrow();
    expect(() =>
      renderRedactedBountyReportMarkdown(redacted, lowConfidenceValues),
    ).toThrow(/Step 1: the request body is longer than 100 KiB/);
  });

  it("refuses credential values too long in total with a clear error", () => {
    const report = draftsIdor();
    const setup = report.steps[0];
    const headers = Array.from(
      { length: 100 },
      (_, index) =>
        [`X-Api-Key-${index}`, `${"k".repeat(16_000)}${index}`] as const,
    );
    // Response headers: request headers are capped for curl.
    expect(() =>
      renderBountyReportMarkdown({
        ...report,
        steps: [{ ...setup, response: { ...setup.response!, headers } }],
      }),
    ).toThrow(/credential values are longer than .* in total/);
  });
});

describe("credentials in quotes, sessions and encodings", () => {
  const withRequest = (
    request: Partial<BountyRequest>,
    responseBody: string,
    responseHeaders: BountyReport["steps"][number]["response"] = undefined,
  ): BountyReport => {
    const report = draftsIdor();
    const [setup, read] = report.steps;
    return {
      ...report,
      steps: [
        { ...setup, request: { ...setup.request!, ...request } },
        {
          ...read,
          response: {
            ...read.response!,
            ...(responseHeaders ?? {}),
            body: responseBody,
          },
        },
      ],
    };
  };

  test.each<[string, Partial<BountyRequest>, string]>([
    [
      "a quoted Cookie value",
      { headers: [["Cookie", 'session="MySecretCookie123"']] },
      "MySecretCookie123",
    ],
    [
      "a double-quoted form value",
      { body: 'api_key="MySecretKey12345"' },
      "MySecretKey12345",
    ],
    [
      "a form value ended by a semicolon",
      { body: "user=alice;password=MySecretPass123;role=admin" },
      "MySecretPass123",
    ],
    [
      "a single-quoted form value",
      { body: "password='MySecretPass123'" },
      "MySecretPass123",
    ],
    [
      "a percent-encoded query value",
      { url: "https://app.example.test/api/v2/drafts?token=abc%2Fdef%2B123" },
      "abc/def+123",
    ],
    [
      "a GraphQL inline argument",
      {
        body: 'mutation { login(user: "alice", password: "MyGqlPass12345") { ok } }',
      },
      "MyGqlPass12345",
    ],
    [
      "the password in Basic authorization",
      {
        headers: [
          [
            "Authorization",
            `Basic ${Buffer.from("alice:S3cretPassw0rd!").toString("base64")}`,
          ],
        ],
      },
      "S3cretPassw0rd!",
    ],
  ])("redacts %s and its echo", (_name, request, secret) => {
    const markdown = renderBountyReportMarkdown(
      withRequest(request, `echo: ${secret}`),
    );
    expect(markdown).not.toContain(secret);
  });

  it("redacts a token-like URL username in prose and its echo", () => {
    const report = withRequest({}, "echo: my_secret_token_123");
    const markdown = renderBountyReportMarkdown({
      ...report,
      impact:
        "The key leaks as https://my_secret_token_123@app.example.test/api.",
    });
    expect(markdown).not.toContain("my_secret_token_123");
  });

  // The body holds a JSON escape; the response echoes the decoded value.
  const backslash = "\\";
  test.each<[string, string, string]>([
    [
      "a JSON field with a \\u escape",
      `{"password":"sky${backslash}u0037blue"}`,
      "sky7blue",
    ],
    [
      "a JSON field with an escaped quote",
      `{"password":"abc${backslash}"def123456"}`,
      'abc"def123456',
    ],
    [
      "a GraphQL argument with a \\u escape",
      `mutation { login(password: "sky${backslash}u0037blue") { ok } }`,
      "sky7blue",
    ],
  ])("redacts the decoded echo of %s", (_name, body, decoded) => {
    const markdown = renderBountyReportMarkdown(
      withRequest({ body }, `echo: ${decoded}`),
    );
    expect(markdown).not.toContain(decoded);
  });

  test.each([
    'sid="MySecretCookie123"; HttpOnly; Secure',
    "sid=my'secret123456; HttpOnly",
  ])("redacts the Set-Cookie value in %j", (cookie) => {
    const secret = cookie.match(/^sid="?([^";]+)/)![1];
    const markdown = renderBountyReportMarkdown(
      withRequest({}, "{}", {
        status: 200,
        headers: [["Set-Cookie", cookie]],
      }),
    );
    expect(markdown).not.toContain(secret);
  });

  const accountsCell = (session: string) => {
    const markdown = renderBountyReportMarkdown({
      ...draftsIdor(),
      accounts: [{ name: "User A", role: "attacker", session }],
    });
    const table = marked
      .lexer(markdown)
      .filter((token): token is Tokens.Table => token.type === "table")[1];
    return { markdown, cell: table.rows[0][2] };
  };

  it("redacts the token after the scheme in a Bearer session", () => {
    const { markdown, cell } = accountsCell("Bearer LiveSessTok123");
    expect(markdown).not.toContain("LiveSessTok123");
    expect(cell.tokens).toEqual([
      expect.objectContaining({
        type: "codespan",
        text: "Bearer <REDACTED_CREDENTIAL_1>",
      }),
    ]);
  });

  it("shows a blank session as not recorded", () => {
    expect(accountsCell("   ").cell.text).toBe("Not recorded");
  });
});

describe("before you submit checks", () => {
  it("passes the secrets, control and CVSS checks, warning on scope and the reconstructed step", () => {
    const checks = checkBountyReport(draftsIdor());
    expect(checks).toEqual([
      {
        id: "scope",
        status: "warn",
        message:
          "Scope not checked: confirm the asset is in the program's scope before submitting.",
      },
      {
        id: "steps",
        status: "warn",
        message:
          "Step 1 is reconstructed, not captured: check it against the target.",
      },
      { id: "control", status: "pass", message: "Negative control in step 5." },
      { id: "secrets", status: "pass", message: "1 secret redacted." },
      {
        id: "cvss",
        status: "pass",
        message:
          "Every CVSS 4.0 metric cites a step or is marked as an assumption.",
      },
    ]);
    expect(canExportBountyReport(checks)).toBe(true);
  });

  it("warns when there is no control step", () => {
    const report = draftsIdor();
    const checks = checkBountyReport({
      ...report,
      steps: report.steps.slice(0, 4),
    });
    expect(checks.find((check) => check.id === "control")).toEqual({
      id: "control",
      status: "warn",
      message:
        "No control step: show that the request fails for an account that should not have access.",
    });
  });

  it("does not echo a step citation that is not a number", () => {
    const report = draftsIdor();
    const checks = checkBountyReport({
      ...report,
      cvss40: {
        ...report.cvss40,
        basis: {
          ...report.cvss40.basis,
          attack_vector: {
            kind: "evidence",
            steps: ["secret123456"] as unknown as number[],
          },
        },
      },
    });
    expect(JSON.stringify(checks)).not.toContain("secret123456");
    expect(checks.find((check) => check.id === "cvss")?.message).toContain(
      "AV cites an invalid step.",
    );
  });

  it("blocks export on a likely secret until the user chooses, then honours Keep", () => {
    // A long mixed-case value with no credential label: only a likely secret.
    const unlabelled = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
    const base = draftsIdor();
    const report: BountyReport = {
      ...base,
      steps: base.steps.map((step, index) =>
        index === 3
          ? {
              ...step,
              response: {
                ...step.response!,
                body: `{"id":10482,"build":"${unlabelled}"}`,
              },
            }
          : step,
      ),
    };
    const secret = findBountyReportSecrets(report).find(
      (candidate) => candidate.confidence === "low",
    );
    expect(secret).toEqual({
      id: "high_entropy-1",
      kind: "high_entropy",
      confidence: "low",
      steps: [4],
    });

    const undecided = checkBountyReport(report);
    expect(undecided.find((check) => check.id === "secrets")).toEqual({
      id: "secrets",
      status: "block",
      message: "Possible secret in step 4: choose Redact or Keep.",
    });
    expect(canExportBountyReport(undecided)).toBe(false);
    // Undecided means redacted, never shown.
    expect(renderBountyReportMarkdown(report)).toContain(
      '"build":"<REDACTED_HIGH_ENTROPY_1>"',
    );

    const keep = { "high_entropy-1": "keep" } as const;
    expect(canExportBountyReport(checkBountyReport(report, keep))).toBe(true);
    // A Keep is not "no secrets": the check says what stays in.
    expect(
      checkBountyReport(report, keep).find((check) => check.id === "secrets"),
    ).toEqual({
      id: "secrets",
      status: "pass",
      message: "1 secret redacted, 1 kept.",
    });
    expect(renderBountyReportMarkdown(report, keep)).toContain(unlabelled);
  });

  it("states what is kept when nothing is redacted", () => {
    // The build id is a possible secret; the leaked owner session is removed.
    const unlabelled = "Zt4Kq9Lm2Np7Rs1Vx8Wb3Yc6Hd0Jf5Gk2Mn9Pq4";
    const base = draftsIdor();
    const report: BountyReport = {
      ...base,
      steps: base.steps.map((step, index) =>
        index === 1 || index === 3
          ? {
              ...step,
              response: {
                ...step.response!,
                body: index === 3 ? `{"build":"${unlabelled}"}` : "{}",
              },
            }
          : step,
      ),
    };
    const message = (decisions: Record<string, "redact" | "keep">) =>
      checkBountyReport(report, decisions).find(
        (check) => check.id === "secrets",
      )?.message;
    expect(message({ "high_entropy-1": "keep" })).toBe(
      "1 secret kept, none redacted.",
    );
    expect(message({ "high_entropy-1": "redact" })).toBe("1 secret redacted.");
  });

  it("warns when an impact rated High has no cited step, and on a 3.1 mismatch", () => {
    const report = draftsIdor();
    const unsupported = checkBountyReport({
      ...report,
      cvss40: {
        metrics: { ...report.cvss40.metrics, vulnerable_confidentiality: "H" },
        basis: {
          ...basis,
          vulnerable_confidentiality: assumption("Probably every draft"),
        },
      },
    });
    expect(unsupported.find((check) => check.id === "cvss")).toEqual({
      id: "cvss",
      status: "warn",
      message: "VC is rated High, so it must cite a step.",
    });

    const mismatch = checkBountyReport({
      ...report,
      cvss31: {
        ...report.cvss31!,
        confidentiality: "H",
        user_interaction: "R",
      },
    });
    expect(mismatch.find((check) => check.id === "cvss")?.message).toBe(
      "CVSS 3.1 and 4.0 disagree on UI, C/VC.",
    );
  });
});

describe("raw HTTP and curl", () => {
  const run = promisify(execFile);

  type Received = {
    method: string;
    target: string;
    headers: Array<[string, string]>;
    body: string;
  };

  const startEchoServer = async () => {
    const received: Received[] = [];
    // Room for headers up to the request head cap; Node's default is 16 KiB.
    const options = { maxHeaderSize: 128 * 1024 };
    const server = createServer(
      options,
      (request: IncomingMessage, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const headers: Array<[string, string]> = [];
          for (let i = 0; i < request.rawHeaders.length; i += 2) {
            headers.push([request.rawHeaders[i], request.rawHeaders[i + 1]]);
          }
          received.push({
            method: request.method ?? "",
            target: request.url ?? "",
            headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
          response.writeHead(200, { "Content-Type": "text/plain" });
          response.end("ok");
        });
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    return {
      origin: `http://127.0.0.1:${port}`,
      received,
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    };
  };

  /** Parse the raw rendering the way a proxy would read it. */
  const parseRaw = (raw: string): Received => {
    const split = raw.indexOf("\n\n");
    const [requestLine, ...headerLines] = raw.slice(0, split).split("\n");
    const [method, target] = requestLine.split(" ");
    return {
      method,
      target,
      headers: headerLines.map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon), line.slice(colon + 1).trim()];
      }),
      body: raw.slice(split + 2),
    };
  };

  // curl adds these when the request does not set them.
  const CURL_DEFAULTS = new Set(["user-agent", "accept", "content-length"]);

  // The command is POSIX shell syntax, run with sh; Windows has no sh, so
  // this runs on Linux CI and macOS only.
  const posixTest = process.platform === "win32" ? test.skip : test;

  posixTest.each<[string, (origin: string) => BountyRequest]>([
    [
      "a JSON PUT with quotes in the body and an empty header",
      (origin) => ({
        method: "PUT",
        url: `${origin}/api/v2/drafts/10482?lang=en&q=a%20b`,
        headers: [
          ["Cookie", "session=<USER_A_SESSION>"],
          ["Content-Type", "application/json"],
          ["X-Empty", ""],
          ["X-Request-Note", 'it\'s "quoted" $HOME `id`'],
        ],
        body: '{"body":"Replaced by User A\'s text","tags":["a","b"]}',
      }),
    ],
    [
      "a form POST without a Content-Type",
      (origin) => ({
        method: "POST",
        url: `${origin}/login/../admin/[id]`,
        headers: [["Accept", "text/html"]],
        body: "user=alice&next=%2Fhome",
      }),
    ],
    [
      "a GET with a repeated header",
      (origin) => ({
        method: "GET",
        url: `${origin}/api/v2/drafts`,
        headers: [
          ["X-Forwarded-For", "10.0.0.1"],
          ["X-Forwarded-For", "10.0.0.2"],
        ],
      }),
    ],
    [
      "a supplied Host header",
      (origin) => ({
        method: "GET",
        url: `${origin}/admin`,
        headers: [["Host", "internal.example.test"]],
      }),
    ],
    [
      // Without -H 'Expect:', curl adds Expect: 100-continue to large bodies.
      "a 100 kB body",
      (origin) => ({
        method: "POST",
        url: `${origin}/upload`,
        headers: [["Content-Type", "text/plain"]],
        // Near the 100 KiB body cap, which keeps curl's --data-raw argument
        // under Linux's 128 KiB limit on one argument.
        body: "x".repeat(100_000),
      }),
    ],
  ])(
    "curl sends the same request as the raw HTTP for %s",
    async (_name, build) => {
      const server = await startEchoServer();
      try {
        const request = build(server.origin);
        const expected = parseRaw(renderRawHttpRequest(request));
        await run("sh", ["-c", `${renderCurlCommand(request)} -o /dev/null`]);

        expect(server.received).toHaveLength(1);
        const [actual] = server.received;
        expect(actual.method).toBe(expected.method);
        expect(actual.target).toBe(expected.target);
        expect(actual.body).toBe(expected.body);

        const remaining = [...actual.headers];
        for (const [name, value] of expected.headers) {
          const index = remaining.findIndex(
            ([otherName, otherValue]) =>
              otherName.toLowerCase() === name.toLowerCase() &&
              otherValue === value,
          );
          expect([name, index >= 0 ? value : undefined]).toEqual([name, value]);
          remaining.splice(index, 1);
        }
        expect(
          remaining.filter(([name]) => !CURL_DEFAULTS.has(name.toLowerCase())),
        ).toEqual([]);
        // A repeated header keeps its order.
        const valuesOf = (
          headers: ReadonlyArray<readonly [string, string]>,
          name: string,
        ) =>
          headers
            .filter(([other]) => other.toLowerCase() === name)
            .map(([, value]) => value);
        for (const name of new Set(
          expected.headers.map(([each]) => each.toLowerCase()),
        )) {
          expect([name, valuesOf(actual.headers, name)]).toEqual([
            name,
            valuesOf(expected.headers, name),
          ]);
        }
      } finally {
        await server.close();
      }
    },
  );

  const requestBlocks = (body: string) => {
    const report = draftsIdor();
    const setup = report.steps[0];
    const markdown = renderBountyReportMarkdown({
      ...report,
      steps: [
        {
          ...setup,
          request: {
            ...setup.request!,
            headers: [...setup.request!.headers, ["Content-Length", "5"]],
            body,
          },
        },
      ],
    });
    const code = marked
      .lexer(markdown)
      .filter((token): token is Tokens.Code => token.type === "code");
    return {
      raw: code.find((token) => token.text.startsWith("POST "))!.text,
      curl: code.find((token) => token.lang === "bash")!.text,
    };
  };

  it("recomputes Content-Length when redaction changes the body", () => {
    const { raw, curl } = requestBlocks("password=Zx9secretpw");
    const body = raw.slice(raw.indexOf("\n\n") + 2);
    expect(body).toBe("password=<REDACTED_CREDENTIAL_1>");
    expect(raw).toContain(`\nContent-Length: ${Buffer.byteLength(body)}\n`);
    expect(raw).not.toContain("Content-Length: 5");
    // curl computes the length of what it sends.
    expect(curl).not.toMatch(/content-length/i);
    expect(curl).toContain(`--data-raw 'password=<REDACTED_CREDENTIAL_1>'`);
  });

  it("keeps a supplied Content-Length when nothing in the body is redacted", () => {
    const { raw, curl } = requestBlocks("hello world");
    expect(raw).toContain("\nContent-Length: 5\n");
    expect(curl).toContain("-H 'Content-Length: 5'");
  });

  posixTest(
    "curl sends a request at the header and body limits intact",
    async () => {
      const server = await startEchoServer();
      const dir = mkdtempSync(join(tmpdir(), "bounty-curl-"));
      try {
        // Two headers that, with the URL, fill the 64 KiB head cap.
        const url = `${server.origin}/limits`;
        const fill =
          (MAX_REQUEST_HEAD_BYTES - Buffer.byteLength(url)) / 2 -
          "X-Fill-0: ".length;
        const request: BountyRequest = {
          method: "POST",
          url,
          headers: [
            ["X-Fill-1", "a".repeat(Math.floor(fill))],
            ["X-Fill-2", "b".repeat(Math.floor(fill))],
          ],
          body: "c".repeat(MAX_REQUEST_BODY_BYTES),
        };
        const expected = parseRaw(renderRawHttpRequest(request));
        // A script file, not sh -c: the command is not one argument, so
        // each curl argument meets the per-argument limit on its own.
        const script = join(dir, "request.sh");
        writeFileSync(script, `${renderCurlCommand(request)} -o /dev/null\n`);
        await run("sh", [script]);

        expect(server.received).toHaveLength(1);
        const [actual] = server.received;
        expect(actual.body).toBe(expected.body);
        for (const name of ["X-Fill-1", "X-Fill-2"]) {
          expect(actual.headers.find(([other]) => other === name)?.[1]).toBe(
            expected.headers.find(([other]) => other === name)?.[1],
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await server.close();
      }
    },
  );

  test.each([
    "https://alice:pw123456@app.example.test/",
    "https://my_secret_token_123@app.example.test/",
    "https://:pw123456@app.example.test/",
    // Empty userinfo: the URL parser drops it, curl still sends Basic auth.
    "https://:@example.com",
    "https://@example.com",
  ])("refuses the URL userinfo in %s in every rendering", (url) => {
    const request: BountyRequest = { method: "GET", url, headers: [] };
    const message =
      /the request URL has a user name or password; send credentials in an Authorization header instead/;
    expect(() => renderRawHttpRequest(request)).toThrow(message);
    expect(() => renderCurlCommand(request)).toThrow(message);
    const report = draftsIdor();
    expect(() =>
      renderBountyReportMarkdown({
        ...report,
        steps: [{ ...report.steps[1], request }],
      }),
    ).toThrow(message);
  });

  it("allows an @ after the authority", () => {
    const request: BountyRequest = {
      method: "GET",
      url: "https://app.example.test/users/@alice?cc=a@b.test#@top",
      headers: [],
    };
    expect(renderRawHttpRequest(request)).toContain(
      "GET /users/@alice?cc=a@b.test HTTP/1.1",
    );
  });

  it("refuses a header longer than one curl argument may be", () => {
    const request: BountyRequest = {
      method: "GET",
      url: "https://app.example.test/",
      headers: [
        ["Accept", "*/*"],
        ["X-Big", "a".repeat(MAX_CURL_ARGUMENT_BYTES - "X-Big: ".length + 1)],
      ],
    };
    expect(() => renderCurlCommand(request)).toThrow(
      /header 2 is longer than 100 KiB/,
    );
    // Exactly at the limit, the head cap applies instead.
    request.headers = [
      ["X-Big", "a".repeat(MAX_CURL_ARGUMENT_BYTES - "X-Big: ".length)],
    ];
    expect(() => renderCurlCommand(request)).toThrow(
      /the URL and headers are longer than 64 KiB together/,
    );
  });

  it("refuses headers longer than the head cap together, by UTF-8 bytes", () => {
    // 40,000 characters, 80,000 bytes, over two headers.
    const request: BountyRequest = {
      method: "GET",
      url: "https://app.example.test/",
      headers: [
        ["X-One", "é".repeat(20_000)],
        ["X-Two", "é".repeat(20_000)],
      ],
    };
    expect(() => renderRawHttpRequest(request)).toThrow(
      /the URL and headers are longer than 64 KiB together/,
    );
    request.headers = [["X-One", "é".repeat(15_000)]];
    expect(() => renderRawHttpRequest(request)).not.toThrow();
  });

  it("uses a supplied Host header in both renderings", () => {
    const request: BountyRequest = {
      method: "GET",
      url: "https://app.example.test/admin",
      headers: [
        ["Accept", "*/*"],
        ["Host", "internal.example.test"],
      ],
    };
    expect(renderRawHttpRequest(request)).toBe(
      "GET /admin HTTP/1.1\nHost: internal.example.test\nAccept: */*\n\n",
    );
    expect(renderCurlCommand(request)).toContain(
      "-H 'Host: internal.example.test'",
    );
  });

  it("stops curl from adding Expect: 100-continue to a body", () => {
    const request: BountyRequest = {
      method: "POST",
      url: "https://app.example.test/upload",
      headers: [],
      body: "a=1",
    };
    expect(renderCurlCommand(request)).toContain("-H 'Expect:'");
    expect(
      renderCurlCommand({
        ...request,
        headers: [["Expect", "100-continue"]],
      }),
    ).not.toContain("-H 'Expect:'");
  });

  test.each<[string, BountyRequest]>([
    [
      "a header value that would split the request",
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [["X-Note", "a\r\nX-Injected: 1"]],
      },
    ],
    [
      "a NUL in a header value",
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [["X-Note", "a\0b"]],
      },
    ],
    [
      "a C0 control in a header value",
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [["X-Note", "a\x1bb"]],
      },
    ],
    [
      // curl reads "Name:   " as "remove the header", so it would not be sent.
      "a whitespace-only header value",
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [["X-Note", "   "]],
      },
    ],
    [
      // curl --head never sends a body.
      "HEAD with a body",
      {
        method: "HEAD",
        url: "https://app.example.test/",
        headers: [],
        body: "a=1",
      },
    ],
    [
      // URL parsers turn "\" into "/", curl sends it raw.
      "a raw backslash in the URL",
      {
        method: "GET",
        url: "https://app.example.test/a\\..\\admin",
        headers: [],
      },
    ],
    [
      "two Host headers",
      {
        method: "GET",
        url: "https://app.example.test/",
        headers: [
          ["Host", "a.example.test"],
          ["Host", "b.example.test"],
        ],
      },
    ],
    [
      // execve cannot pass a NUL inside curl's --data-raw argument.
      "a NUL in the body",
      {
        method: "POST",
        url: "https://app.example.test/",
        headers: [],
        body: "a\0b",
      },
    ],
  ])("refuses %s", (_name, request) => {
    expect(() => renderCurlCommand(request)).toThrow(BountyReportError);
    expect(() => renderRawHttpRequest(request)).toThrow(BountyReportError);
  });

  it("still sends an empty header value, and a tab inside one", () => {
    expect(
      renderRawHttpRequest({
        method: "GET",
        url: "https://app.example.test/",
        headers: [
          ["X-Empty", ""],
          ["X-Tab", "a\tb"],
        ],
      }),
    ).toBe(
      "GET / HTTP/1.1\nHost: app.example.test\nX-Empty: \nX-Tab: a\tb\n\n",
    );
  });

  it("preserves earlier kept-redacted prefix when restoring a later low-confidence secret in the same field", () => {
    const opaque = "AbCdEfGh12345678IjKlMnOp90QrStUv";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigValue123";
    const report: BountyReport = {
      ...draftsIdor(),
      impact: `prefix ${jwt} middle ${opaque} suffix`,
    };
    const secrets = findBountyReportSecrets(report);
    const low = secrets.find((s) => s.kind === "high_entropy");
    expect(low).toBeDefined();
    const markdown = renderBountyReportMarkdown(report, { [low!.id]: "keep" });
    expect(markdown).toContain(
      `prefix &lt;REDACTED_JWT_1&gt; middle ${opaque} suffix`,
    );
    expect(markdown).not.toContain(jwt);
  });

  it("still redacts header-embedded Authorization credentials when scanning fields", () => {
    const base = draftsIdor();
    const token = "embedded_hdr_secret_99123";
    const markdown = renderBountyReportMarkdown({
      ...base,
      steps: [
        {
          ...base.steps[0],
          response: {
            ...base.steps[0].response!,
            headers: [
              ...base.steps[0].response!.headers,
              ["X-Note", `Authorization: Bearer ${token}`],
            ],
          },
        },
      ],
    });
    expect(markdown).not.toContain(token);
  });
});
