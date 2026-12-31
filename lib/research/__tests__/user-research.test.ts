import {
  assertResearchPromptIsSafe,
  buildCohortPrompt,
  buildUserProfilePrompt,
  containsUnredactedResearchSecret,
  normalizePmUserResearchGatewayInput,
  normalizeCohortSynthesis,
  normalizeResearchUserProfile,
  redactResearchSecrets,
  sanitizeResearchComparisonGroups,
  sanitizeResearchText,
  USER_RESEARCH_MAX_COHORT_CONTEXT_CHARS,
  USER_RESEARCH_MAX_CONTEXT_CHARS,
  USER_RESEARCH_MODEL_KEY,
  pmUserResearchGatewayRequestSchema,
  USER_RESEARCH_PROVIDER_OPTIONS,
} from "../user-research";
import { myProvider } from "@/lib/ai/providers";

const baseProfile = {
  summary: "A recurring security workflow.",
  userTypes: [
    {
      type: "bug_bounty_hunter" as const,
      evidenceCount: 9,
      confidence: "high" as const,
    },
  ],
  declaredContext: null,
  recurringJobs: [
    {
      label: "Validate findings",
      description: "Repeated validation work.",
      evidenceCount: 9,
      confidence: "high" as const,
    },
  ],
  workflowPatterns: [],
  toolsAndEnvironments: [],
  valueDrivers: [],
  frictionAndUnmetNeeds: [],
  reasonsToPay: [],
  confidence: "high" as const,
  uncertainty: [],
};

describe("user research privacy controls", () => {
  it.each([1, 20])(
    "accepts %i users without a Linear reference",
    (userCount) => {
      const request = {
        question: "What recurring work creates the most customer value?",
        cohortLabel: "PostHog top-spender research cohort",
        userIds: Array.from({ length: userCount }, (_, i) => `user-${i + 1}`),
        cohortSelectedAt: Date.UTC(2026, 7, 25),
        selectionQueryFingerprint:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        maxChatsPerUser: 12,
      };

      expect(pmUserResearchGatewayRequestSchema.parse(request)).toEqual({
        ...request,
        cohortSource: "posthog",
        posthogProjectId: 144137,
        selectionLimitations: [],
        samplingMode: "representative",
      });
      for (const userIds of [
        [],
        ["user-1", "user-1"],
        Array.from({ length: 21 }, (_, i) => `user-${i + 1}`),
      ]) {
        expect(
          pmUserResearchGatewayRequestSchema.safeParse({ ...request, userIds })
            .success,
        ).toBe(false);
      }
      expect(
        pmUserResearchGatewayRequestSchema.parse({
          ...request,
          linearIssueId: "HAC-65",
        }).linearIssueId,
      ).toBe("HAC-65");
      expect(
        pmUserResearchGatewayRequestSchema.safeParse({
          ...request,
          cohortSelectedAt: undefined,
        }).success,
      ).toBe(false);
      expect(
        pmUserResearchGatewayRequestSchema.safeParse({
          ...request,
          selectionQueryFingerprint: undefined,
        }).success,
      ).toBe(false);
    },
  );

  it("requires a bounded anchor for every user in pre-event research", () => {
    const request = {
      question: "What friction appeared before these users cancelled?",
      cohortLabel: "Recent paid cancellation cohort",
      userIds: ["user-1", "user-2", "user-3"],
      cohortSelectedAt: Date.UTC(2026, 7, 25),
      selectionQueryFingerprint:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      samplingMode: "pre_event",
      evidenceWindowDays: 60,
      evidenceAnchors: [
        { userId: "user-1", anchorAt: Date.UTC(2026, 7, 20) },
        { userId: "user-2", anchorAt: Date.UTC(2026, 7, 21) },
        { userId: "user-3", anchorAt: Date.UTC(2026, 7, 22) },
      ],
      maxChatsPerUser: 12,
    };

    expect(pmUserResearchGatewayRequestSchema.parse(request)).toMatchObject({
      samplingMode: "pre_event",
      evidenceWindowDays: 60,
      evidenceAnchors: request.evidenceAnchors,
    });
    expect(() =>
      pmUserResearchGatewayRequestSchema.parse({
        ...request,
        evidenceAnchors: request.evidenceAnchors.slice(0, 2),
      }),
    ).toThrow("one evidence anchor for every cohort user");
  });

  it("accepts complete comparison groups and rejects ambiguous membership", () => {
    const userIds = [
      "user-1",
      "user-2",
      "user-3",
      "user-4",
      "user-5",
      "user-6",
    ];
    const request = {
      question: "How do recurring jobs and friction differ by model cohort?",
      cohortLabel: "PostHog model conversion comparison",
      userIds,
      cohortSelectedAt: Date.UTC(2026, 7, 25),
      selectionQueryFingerprint:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      comparisonGroups: [
        { label: "Model A", userIds: userIds.slice(0, 3) },
        { label: "Model B", userIds: userIds.slice(3) },
      ],
    };

    expect(
      pmUserResearchGatewayRequestSchema.parse(request).comparisonGroups,
    ).toEqual(request.comparisonGroups);
    expect(() =>
      pmUserResearchGatewayRequestSchema.parse({
        ...request,
        comparisonGroups: [
          request.comparisonGroups[0],
          { label: "Model B", userIds: ["user-3", "user-4", "user-5"] },
        ],
      }),
    ).toThrow("each user may appear in only one comparison group");
    expect(() =>
      pmUserResearchGatewayRequestSchema.parse({
        ...request,
        comparisonGroups: [
          request.comparisonGroups[0],
          { label: "Model B", userIds: ["user-4", "user-5", "user-7"] },
        ],
      }),
    ).toThrow("assign every cohort user exactly once");
  });

  it("normalizes common PostHog handoff timestamp and fingerprint fields", () => {
    const normalized = normalizePmUserResearchGatewayInput({
      cohortSelectedAt: "2026-09-03T16:31:12.688Z",
      selectionQuerySha256:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      evidenceWindowDays: 30,
      evidenceAnchors: [{ userId: "user-1", anchorAt: "1785841937847" }],
    });

    expect(normalized).toEqual(
      expect.objectContaining({
        cohortSelectedAt: 1788453072688,
        selectionQueryFingerprint:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        samplingMode: "pre_event",
        evidenceAnchors: [{ userId: "user-1", anchorAt: 1785841937847 }],
      }),
    );
  });

  it("rejects comparison labels that collide after privacy sanitization", () => {
    expect(() =>
      sanitizeResearchComparisonGroups([
        {
          label: "first@example.com",
          userIds: ["user-1", "user-2", "user-3"],
        },
        {
          label: "second@example.com",
          userIds: ["user-4", "user-5", "user-6"],
        },
      ]),
    ).toThrow("must remain unique after privacy sanitization");
  });

  it("pins DeepSeek V4.1 Flash for text-only research with low reasoning", () => {
    expect(USER_RESEARCH_MODEL_KEY).toBe("model-deepseek-v4.1-flash-1214-pro");
    expect(
      (myProvider.languageModel(USER_RESEARCH_MODEL_KEY) as { modelId: string })
        .modelId,
    ).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(USER_RESEARCH_PROVIDER_OPTIONS).toEqual({
      openrouter: {
        reasoning: { enabled: true, effort: "low" },
        usage: { include: true },
        provider: { zdr: true },
      },
    });
  });

  it("removes direct identifiers, targets, secrets, code, and command arguments", () => {
    const sanitized =
      sanitizeResearchText(`Contact sam@example.com about https://target.example.com/a.
Host 192.168.10.20 and id 550e8400-e29b-41d4-a716-446655440000.
api_key=super-secret
\`\`\`bash
curl https://target.example.com/private -H "Authorization: Bearer token"
\`\`\`
nmap -sV target.example.com`);

    expect(sanitized).not.toContain("sam@example.com");
    expect(sanitized).not.toContain("target.example.com");
    expect(sanitized).not.toContain("192.168.10.20");
    expect(sanitized).not.toContain("550e8400");
    expect(sanitized).not.toContain("super-secret");
    expect(sanitized).not.toContain("-sV");
    expect(sanitized).toContain("[email omitted]");
    expect(sanitized).toContain("[code omitted]");
    expect(sanitized).toContain("nmap [arguments omitted]");
    expect(sanitizeResearchText("Open customer-report.pdf")).toBe(
      "Open [file omitted]",
    );
  });

  it("redacts standalone provider credentials and private keys", () => {
    const openAiKey = `sk-proj-${"a".repeat(48)}`;
    const githubToken = `ghp_${"b".repeat(36)}`;
    const awsAccessKey = `AKIA${"C".repeat(16)}`;
    const privateKey = `-----BEGIN PRIVATE KEY-----
${"QUJD".repeat(16)}
-----END PRIVATE KEY-----`;
    const sanitized = sanitizeResearchText(
      `Tokens: ${openAiKey} ${githubToken} ${awsAccessKey}\n${privateKey}`,
    );

    expect(sanitized).not.toContain(openAiKey);
    expect(sanitized).not.toContain(githubToken);
    expect(sanitized).not.toContain(awsAccessKey);
    expect(sanitized).not.toContain("BEGIN PRIVATE KEY");
    expect(sanitized.match(/\[secret omitted\]/g)).toHaveLength(4);

    const assigned = sanitizeResearchText(
      "OPENAI_API_KEY=unredacted-value\nAuthorization: Bearer bearer-value",
    );
    expect(assigned).not.toContain("unredacted-value");
    expect(assigned).not.toContain("bearer-value");
    expect(containsUnredactedResearchSecret(assigned)).toBe(false);
  });

  it("fails closed when recognizable secret material reaches a model prompt", () => {
    const leakedSecrets = [
      `sk-proj-${"a".repeat(48)}`,
      `github_pat_${"d".repeat(40)}`,
      `AKIA${"C".repeat(16)}`,
      "-----BEGIN RSA PRIVATE KEY-----",
      "OPENAI_API_KEY=unredacted-value",
      "Authorization: Bearer unredacted-value",
      "eyJheader.payload.signature",
    ];

    for (const leakedSecret of leakedSecrets) {
      expect(containsUnredactedResearchSecret(leakedSecret)).toBe(true);
      expect(() =>
        assertResearchPromptIsSafe(`Evidence: ${leakedSecret}`),
      ).toThrow("Research prompt contains unredacted secret material");
    }
    expect(() =>
      assertResearchPromptIsSafe("Evidence: recurring Agent workflows"),
    ).not.toThrow();
  });

  it("reports only the first matched closed category and keeps the guard error", () => {
    const cases = [
      ["OPENAI_API_KEY=synthetic-canary", "secret_assignment"],
      ["tool --client-secret synthetic-canary", "secret_assignment"],
      ["curl -u admin:synthetic-canary", "secret_assignment"],
      // The existing order checks assignments before bearer tokens.
      ["Authorization: Bearer synthetic-canary", "secret_assignment"],
      ["Bearer synthetic-canary", "bearer"],
      ["Bearer eyJsynthetic.canary.signature", "bearer"],
      ["eyJsynthetic.canary.signature", "jwt"],
      ["-----BEGIN RSA PRIVATE KEY-----", "private_key_marker"],
      [`sk-proj-${"a".repeat(48)}`, "standalone_key"],
      [`ghp_${"b".repeat(36)}`, "standalone_key"],
      [`AKIA${"C".repeat(16)}`, "standalone_key"],
    ] as const;
    const benign = "Evidence: recurring Agent workflows";

    // Repeat each input so shared global-regex state from a previous match
    // would surface as a missed secret or a wrong category.
    for (let round = 0; round < 3; round += 1) {
      for (const [leakedSecret, category] of cases) {
        const onUnsafe = jest.fn();
        expect(() =>
          assertResearchPromptIsSafe(`Evidence: ${leakedSecret}`, onUnsafe),
        ).toThrow(
          new Error("Research prompt contains unredacted secret material"),
        );
        expect(onUnsafe.mock.calls).toEqual([[category]]);
        expect(containsUnredactedResearchSecret(leakedSecret)).toBe(true);

        const onBenign = jest.fn();
        expect(() =>
          assertResearchPromptIsSafe(benign, onBenign),
        ).not.toThrow();
        expect(onBenign).not.toHaveBeenCalled();
        expect(containsUnredactedResearchSecret(benign)).toBe(false);
      }
    }
  });

  it("still rejects with the original plain error when the observer throws", () => {
    const observerError = new Error("observer failed");
    let thrown: unknown;
    try {
      assertResearchPromptIsSafe("Evidence: Bearer synthetic-canary", () => {
        throw observerError;
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).not.toBe(observerError);
    expect(Object.getPrototypeOf(thrown)).toBe(Error.prototype);
    expect((thrown as Error).message).toBe(
      "Research prompt contains unredacted secret material",
    );
  });

  it("removes standalone secrets before constructing the model prompt", () => {
    const leakedToken = `sk-svcacct-${"e".repeat(48)}`;
    const prompt = buildUserProfilePrompt({
      question: "What recurring workflows appear?",
      pseudonym: "U01",
      chats: [
        {
          chatId: "never-included",
          updatedAt: Date.UTC(2026, 7, 1),
          mode: "agent",
          truncated: false,
          messages: [{ role: "user", text: `Use ${leakedToken}` }],
        },
      ],
    });

    expect(prompt).not.toContain(leakedToken);
    expect(prompt).toContain("[secret omitted]");
    expect(() => assertResearchPromptIsSafe(prompt)).not.toThrow();
  });

  it("redacts evidence before constructing the model prompt", () => {
    const prompt = buildUserProfilePrompt({
      question: "What does this user repeatedly do?",
      pseudonym: "U01",
      chats: [
        {
          chatId: "never-included",
          updatedAt: Date.UTC(2026, 7, 1),
          mode: "agent",
          truncated: false,
          messages: [
            {
              role: "user",
              text: "Test https://private.example.com with api_key=abcd",
            },
          ],
        },
      ],
    });

    expect(prompt).not.toContain("never-included");
    expect(prompt).not.toContain("private.example.com");
    expect(prompt).not.toContain("abcd");
    expect(prompt).toContain("[url omitted]");
  });

  it("keeps first and last evidence from every chat within the context budget", () => {
    const chats = Array.from({ length: 12 }, (_, chatIndex) => ({
      chatId: `chat-${chatIndex}`,
      updatedAt: Date.UTC(2026, 7, chatIndex + 1),
      mode: "agent" as const,
      truncated: true,
      messages: Array.from({ length: 80 }, (_, messageIndex) => ({
        role: (messageIndex % 2 === 0 ? "user" : "assistant") as
          "user" | "assistant",
        text: `${
          messageIndex === 0
            ? `first-${chatIndex}`
            : messageIndex === 79
              ? `last-${chatIndex}`
              : "middle"
        } ${"x".repeat(2_500)}`,
      })),
    }));
    const prompt = buildUserProfilePrompt({
      question: "What recurring workflows appear?",
      pseudonym: "U01",
      chats,
    });

    expect(prompt.length).toBeLessThan(USER_RESEARCH_MAX_CONTEXT_CHARS);
    for (let index = 0; index < chats.length; index += 1) {
      expect(prompt).toContain(`first-${index}`);
      expect(prompt).toContain(`last-${index}`);
    }
  });

  it("keeps every profile in a valid bounded cohort payload", () => {
    const prompt = buildCohortPrompt({
      question: "Which recurring user types and jobs appear?",
      cohortLabel: "PostHog paid cohort",
      researchBasis: {
        cohortSource: "posthog",
        posthogProjectId: 144137,
        cohortSelectedAt: Date.UTC(2026, 7, 25),
        selectionQueryFingerprint:
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        selectionLimitations: [],
        samplingMode: "representative",
        comparisonGroups: [
          { label: "Model A", userCount: 10 },
          { label: "Model B", userCount: 10 },
        ],
        causalAttributionConfidence: "low",
      },
      comparisonGroups: [
        {
          label: "Model A",
          pseudonyms: Array.from(
            { length: 10 },
            (_, index) => `U${String(index + 1).padStart(2, "0")}`,
          ),
        },
        {
          label: "Model B",
          pseudonyms: Array.from(
            { length: 10 },
            (_, index) => `U${String(index + 11).padStart(2, "0")}`,
          ),
        },
      ],
      profiles: Array.from({ length: 20 }, (_, index) => ({
        pseudonym: `U${String(index + 1).padStart(2, "0")}`,
        profile: {
          ...baseProfile,
          summary: `profile-${index} ${"summary ".repeat(500)}`,
          recurringJobs: Array.from({ length: 8 }, (_, jobIndex) => ({
            label: `job-${jobIndex}`,
            description: "description ".repeat(100),
            evidenceCount: 10,
            confidence: "high" as const,
          })),
        },
        coverage: {
          chatsReviewed: 12,
          messagesReviewed: 240,
          askChats: 4,
          agentChats: 8,
          samplingMode: "representative" as const,
          truncatedChats: 2,
        },
      })),
    });
    const payload = prompt.split("Synthesize this cohort:\n")[1];
    const parsed = JSON.parse(payload) as {
      comparisonGroups: Array<{ label: string; pseudonyms: string[] }>;
      profiles: Array<unknown>;
    };

    expect(prompt.length).toBeLessThan(USER_RESEARCH_MAX_COHORT_CONTEXT_CHARS);
    expect(parsed.profiles).toHaveLength(20);
    expect(parsed.comparisonGroups).toEqual([
      {
        label: "Model A",
        pseudonyms: [
          "U01",
          "U02",
          "U03",
          "U04",
          "U05",
          "U06",
          "U07",
          "U08",
          "U09",
          "U10",
        ],
      },
      {
        label: "Model B",
        pseudonyms: [
          "U11",
          "U12",
          "U13",
          "U14",
          "U15",
          "U16",
          "U17",
          "U18",
          "U19",
          "U20",
        ],
      },
    ]);
    expect(payload).toContain("profile-0");
    expect(payload).toContain("profile-19");
    expect(payload).toContain("bug_bounty_hunter");
    expect(payload).toContain('"confidence":"high"');
    expect(payload).toContain('"causalAttributionConfidence":"low"');
    expect(payload).not.toContain(
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
  });

  it("caps model evidence counts and lowers confidence for sparse users", () => {
    const normalized = normalizeResearchUserProfile(baseProfile, 2);

    expect(normalized.userTypes[0].evidenceCount).toBe(2);
    expect(normalized.recurringJobs[0].evidenceCount).toBe(2);
    expect(normalized.confidence).toBe("low");
  });

  it("sanitizes structured model output before storage", () => {
    const normalized = normalizeResearchUserProfile(
      {
        ...baseProfile,
        summary: "Uses https://private.example.com and sam@example.com",
      },
      4,
    );

    expect(normalized.summary).toBe("Uses [url omitted] and [email omitted]");
  });

  it("normalizes cohort references, evidence counts, and identifiers", () => {
    const normalized = normalizeCohortSynthesis(
      {
        answerToQuestion: "See https://private.example.com",
        executiveSummary: "Aggregate summary",
        avatars: [
          {
            name: "Independent Operator",
            definition: "Uses sam@example.com for repeated work",
            mainJob: "Validate security issues",
            supportingUserTypes: ["bug_bounty_hunter"],
            pains: [],
            desiredOutcomes: [],
            reasonsToPay: [],
            productFeatures: [],
            objectionsAndTrustNeeds: [],
            acquisitionHypotheses: [],
            messageHypotheses: [],
            evidenceUserCount: 20,
            confidence: "high",
          },
          {
            name: "Security Learner",
            definition: "Learns practical workflows",
            mainJob: "Build skills",
            supportingUserTypes: ["security_student"],
            pains: [],
            desiredOutcomes: [],
            reasonsToPay: [],
            productFeatures: [],
            objectionsAndTrustNeeds: [],
            acquisitionHypotheses: [],
            messageHypotheses: [],
            evidenceUserCount: 2,
            confidence: "medium",
          },
        ],
        primaryAvatar: "Missing avatar",
        secondaryAvatars: [
          "Security Learner",
          "Missing avatar",
          "Security Learner",
        ],
        crossCohortPatterns: [
          {
            pattern: "Repeated multi-step Agent work",
            basis: "observed",
            evidenceUserCount: 20,
            confidence: "high",
          },
        ],
        unknowns: [],
        followUpExperiments: [],
        privacyNote: "Aggregate only",
      },
      4,
    );

    expect(normalized.answerToQuestion).toBe("See [url omitted]");
    expect(normalized.avatars[0].definition).toBe(
      "Uses [email omitted] for repeated work",
    );
    expect(normalized.avatars[0].evidenceUserCount).toBe(4);
    expect(normalized.crossCohortPatterns[0].evidenceUserCount).toBe(4);
    expect(normalized.primaryAvatar).toBe("Independent Operator");
    expect(normalized.secondaryAvatars).toEqual(["Security Learner"]);

    const singleUser = normalizeCohortSynthesis(normalized, 1);
    expect(singleUser.avatars).toEqual([
      { ...normalized.avatars[0], evidenceUserCount: 1, confidence: "low" },
    ]);
    expect(singleUser.primaryAvatar).toBe(singleUser.avatars[0].name);
    expect(singleUser.secondaryAvatars).toEqual([]);
    expect(singleUser.crossCohortPatterns).toEqual([]);
    expect(singleUser.unknowns).toEqual([
      expect.stringContaining("Sample size is one user"),
    ]);
    expect(singleUser.unknowns[0]).toContain("wider applicability");

    const boundedUnknowns = normalizeCohortSynthesis(
      {
        ...normalized,
        unknowns: Array.from({ length: 8 }, (_, i) => `Unknown ${i + 1}`),
      },
      1,
    );
    expect(boundedUnknowns.unknowns).toHaveLength(8);
    expect(boundedUnknowns.unknowns[0]).toContain("Sample size is one user");
    expect(normalizeCohortSynthesis(singleUser, 1)).toEqual(singleUser);
  });
});

describe("redactResearchSecrets", () => {
  it.each([
    [
      "a comma or semicolon inside an assigned value",
      "mysql --password=synthetic-first,synthetic-second;synthetic-third -h db",
      ["synthetic-second", "synthetic-third"],
      "mysql --[secret omitted] -h db",
    ],
    [
      "a private key without its END marker",
      "printf '-----BEGIN RSA PRIVATE KEY-----\nsyntheticKeyBody\nmore'",
      ["syntheticKeyBody", "more"],
      "printf '[secret omitted]",
    ],
    [
      "credentials in a URL",
      "Open https://sample-user:sample-value@files.example/report?X-Amz-Signature=fake-signature&view=read",
      ["sample-user", "sample-value", "fake-signature"],
      "Open https://[secret omitted]@files.example/report?[secret omitted]&view=read",
    ],
  ])("removes %s and keeps the rest", (_label, value, secrets, kept) => {
    const redacted = redactResearchSecrets(value);
    for (const secret of secrets) expect(redacted).not.toContain(secret);
    expect(redacted).toBe(kept);
    expect(containsUnredactedResearchSecret(redacted)).toBe(false);
  });

  // Before the shared option policy, these values passed both redaction and
  // the prompt guard, so they reached the abuse-review model verbatim.
  it.each([
    [
      "a whitespace-separated token option",
      "gh auth login --with-token synthetic-canary",
      "gh auth login --with-token [secret omitted]",
    ],
    [
      "an equals-separated token option",
      "tool --token=synthetic-canary --verbose",
      "tool --token=[secret omitted] --verbose",
    ],
    [
      "a double-quoted password option",
      'mysql --password "synthetic canary" -h db',
      "mysql --password [secret omitted] -h db",
    ],
    [
      "a single-quoted API key option",
      "tool --api-key 'synthetic-canary' scan",
      "tool --api-key [secret omitted] scan",
    ],
    [
      "a client secret option",
      "oauth-cli --client-secret synthetic-canary --client-id public-id",
      "oauth-cli --client-secret [secret omitted] --client-id public-id",
    ],
    [
      "a private key option",
      "signer --private-key synthetic-canary payload",
      "signer --private-key [secret omitted] payload",
    ],
    [
      "an OAuth bearer option",
      "curl --oauth2-bearer synthetic-canary https://api.example/v1",
      "curl --oauth2-bearer [secret omitted] https://api.example/v1",
    ],
    [
      "a quoted argument list",
      'args: "--token", "synthetic-canary"',
      'args: "--token", [secret omitted]',
    ],
    [
      "curl's -u form",
      "curl -u admin:synthetic-canary https://api.example/v1",
      "curl -u [secret omitted] https://api.example/v1",
    ],
    [
      "curl's attached -u form",
      "curl -uadmin:synthetic-canary https://api.example/v1",
      "curl -u[secret omitted] https://api.example/v1",
    ],
    [
      "curl's --user= form",
      "curl --user=admin:synthetic-canary https://api.example/v1",
      "curl --user=[secret omitted] https://api.example/v1",
    ],
    [
      "curl's quoted --proxy-user form",
      "curl --proxy-user 'admin:synthetic canary' https://api.example/v1",
      "curl --proxy-user [secret omitted] https://api.example/v1",
    ],
  ])(
    "the guard rejects %s and redaction removes exactly that value",
    (_label, value, kept) => {
      expect(containsUnredactedResearchSecret(value)).toBe(true);
      const redacted = redactResearchSecrets(value);
      expect(redacted).toBe(kept);
      expect(redacted).not.toMatch(/synthetic.canary/);
      expect(containsUnredactedResearchSecret(redacted)).toBe(false);
      // Research evidence uses the same option policy.
      const sanitized = sanitizeResearchText(value);
      expect(sanitized).not.toMatch(/synthetic.canary/);
      expect(containsUnredactedResearchSecret(sanitized)).toBe(false);
    },
  );

  it.each([
    "ffuf -u https://target.example/FUZZ -w words",
    "ffuf -u target.example:8080/FUZZ -w words",
    "nuclei -u localhost:3000",
    "sudo -u root id",
    "tool --token-file ./token.txt --password-stdin",
    "tool --token --verbose",
  ])("keeps non-credential option values: %s", (value) => {
    expect(containsUnredactedResearchSecret(value)).toBe(false);
    expect(redactResearchSecrets(value)).toBe(value);
  });
});
