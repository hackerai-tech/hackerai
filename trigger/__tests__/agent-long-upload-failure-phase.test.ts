import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ChatSDKError } from "@/lib/errors";
import { extractErrorDetails } from "@/lib/utils/error-utils";
import { parseCloudAcquisitionStage } from "@/lib/ai/tools/utils/cloud-acquisition-budget";

// Execute the real classifier and terminal recorder without registering a task
// or loading the Agent's model, billing, and sandbox dependencies.
const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const names = new Set([
  "MAX_TRIGGER_ERROR_MESSAGE_LENGTH",
  "TRIGGER_TAG_MAX_LENGTH",
  "truncateForTriggerMetadata",
  "sanitizeTriggerTagValue",
  "buildTriggerTag",
  "getStringMetadata",
  "getNumberMetadata",
  "getBooleanMetadata",
  "getPrimitiveMetadata",
  "EMPTY_AFTER_PROCESSING_TRIGGER_METADATA_KEYS",
  "getEmptyAfterProcessingTriggerMetadata",
  "isChatNotFoundError",
  "USER_CORRECTABLE_AGENT_LONG_ERROR_CATEGORIES",
  "isUserCorrectableAgentLongErrorCategory",
  "getAgentLongErrorRunStatus",
  "classifyAgentLongError",
  "GROUPED_PROVIDER_ALERT_CATEGORIES",
  "getLookupStreamErrorIdentity",
  "recordAgentLongFailureForDashboard",
]);
const declarations = source.statements.filter(
  (node) =>
    ts.isVariableStatement(node) &&
    node.declarationList.declarations.some((declaration) =>
      names.has(declaration.name.getText(source)),
    ),
);
if (declarations.length !== names.size) {
  throw new Error("Agent terminal diagnostic declarations not found");
}
const code = ts.transpileModule(
  `${declarations.map((node) => node.getText(source)).join("\n")}
   return { recordAgentLongFailureForDashboard, getLookupStreamErrorIdentity };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

async function recordFailure(
  error: ChatSDKError,
  phase = "setup",
  reconnectRequired = false,
  streamError?: unknown,
) {
  const metadata = {
    set: jest.fn().mockReturnThis(),
    flush: jest.fn(async () => {}),
  };
  const triggerLogger = { error: jest.fn(), warn: jest.fn() };
  const addAgentLongTags = jest.fn(async () => {});
  const recordGroupedSpikeAlert = jest.fn(async () => {});
  const dependencies = {
    ChatSDKError,
    extractErrorDetails,
    parseCloudAcquisitionStage,
    metadata,
    triggerLogger,
    addAgentLongTags,
    recordGroupedSpikeAlert,
  };
  const actual = new Function(...Object.keys(dependencies), code)(
    ...Object.values(dependencies),
  );
  const result = await actual.recordAgentLongFailureForDashboard(error, {
    userId: "user-opaque",
    chatId: "chat-opaque",
    runId: "run-opaque",
    phase,
    streamErrorIdentity: actual.getLookupStreamErrorIdentity(
      error,
      streamError,
      phase,
    ),
  });
  expect(result).toEqual({ userCorrectable: reconnectRequired });
  expect(metadata.set).toHaveBeenCalledWith(
    "status",
    reconnectRequired ? "reconnect_required" : "failed",
  );
  expect(metadata.set).toHaveBeenCalledWith("terminalPhase", phase);
  expect(metadata.flush).toHaveBeenCalledTimes(1);
  expect(triggerLogger.error).toHaveBeenCalledTimes(reconnectRequired ? 0 : 1);
  expect(triggerLogger.warn).toHaveBeenCalledTimes(reconnectRequired ? 1 : 0);
  expect(recordGroupedSpikeAlert).not.toHaveBeenCalled();
  return { metadata, triggerLogger };
}

it.each([
  ["acquisition", "setup"],
  ["readiness", "setup"],
  ["transfer", "setup"],
  ["acquisition", "streaming"],
  ["readiness", "streaming"],
  ["transfer", "streaming"],
])(
  "preserves %s attachment phase during %s failure",
  async (phase, terminalPhase) => {
    const error = new ChatSDKError(
      "bad_request:sandbox",
      "Failed to upload 2 attachments to the computer. Please try again.",
      {
        upload_failure_kind: "url",
        upload_failure_phase: phase,
        upload_failure_reason: "unknown",
        upload_retried_after_reconnect: true,
      },
    );
    const { metadata, triggerLogger } = await recordFailure(
      error,
      terminalPhase,
    );
    expect(metadata.set).toHaveBeenCalledWith("uploadFailurePhase", phase);
    expect(metadata.set).toHaveBeenCalledWith(
      "uploadRetriedAfterReconnect",
      true,
    );
    expect(triggerLogger.error).toHaveBeenCalledWith(
      "[agent-long] run failed",
      expect.objectContaining({
        category: "sandbox_upload_failure",
        message: error.message,
        phase: terminalPhase,
        uploadFailurePhase: phase,
        uploadFailureReason: "unknown",
        uploadRetriedAfterReconnect: true,
      }),
    );
  },
);

it.each([undefined, null, "untrusted-private-value", 1, {}, ["transfer"]])(
  "omits unsupported or absent attachment phase %p",
  async (phase) => {
    const error = new ChatSDKError("bad_request:sandbox", "Upload failed", {
      upload_failure_kind: "url",
      upload_failure_phase: phase,
    });
    const { metadata, triggerLogger } = await recordFailure(error);
    expect(metadata.set.mock.calls.map(([key]) => key)).not.toContain(
      "uploadFailurePhase",
    );
    expect(
      triggerLogger.error.mock.calls[0][1].uploadFailurePhase,
    ).toBeUndefined();
    expect(JSON.stringify(triggerLogger.error.mock.calls)).not.toContain(
      "untrusted-private-value",
    );
  },
);

it("keeps metadata-free errors compatible with the terminal recorder", async () => {
  const { metadata } = await recordFailure(
    new ChatSDKError("offline:database", "Database unavailable"),
  );
  expect(metadata.set.mock.calls.map(([key]) => key)).not.toContain(
    "uploadFailurePhase",
  );
});

it.each(["connect", "workspace_lookup", "unknown"])(
  "preserves bounded cloud acquisition stage %s in terminal diagnostics",
  async (stage) => {
    const { metadata, triggerLogger } = await recordFailure(
      new ChatSDKError("bad_request:sandbox", "Cloud connection timed out", {
        upload_failure_kind: "url",
        upload_failure_phase: "acquisition",
        upload_failure_acquisition_stage: stage,
      }),
    );
    expect(metadata.set).toHaveBeenCalledWith(
      "uploadFailureAcquisitionStage",
      stage,
    );
    expect(triggerLogger.error).toHaveBeenCalledWith(
      "[agent-long] run failed",
      expect.objectContaining({ uploadFailureAcquisitionStage: stage }),
    );
  },
);

it.each([
  ["acquisition", "PRIVATE_STAGE_CANARY"],
  ["acquisition", { stage: "connect" }],
  ["transfer", "connect"],
  [undefined, "connect"],
])("omits unsupported or unrelated cloud stage %p/%p", async (phase, stage) => {
  const { metadata, triggerLogger } = await recordFailure(
    new ChatSDKError("bad_request:sandbox", "Upload failed", {
      upload_failure_kind: "url",
      upload_failure_phase: phase,
      upload_failure_acquisition_stage: stage,
    }),
  );
  expect(metadata.set.mock.calls.map(([key]) => key)).not.toContain(
    "uploadFailureAcquisitionStage",
  );
  expect(
    triggerLogger.error.mock.calls[0][1].uploadFailureAcquisitionStage,
  ).toBeUndefined();
  expect(JSON.stringify(triggerLogger.error.mock.calls)).not.toContain(
    "PRIVATE_STAGE_CANARY",
  );
});

it("records a disconnected computer as actionable reconnection rather than a platform failure", async () => {
  const { metadata } = await recordFailure(
    new ChatSDKError("offline:sandbox", "Reconnect the selected computer."),
    "setup",
    true,
  );
  expect(metadata.set).toHaveBeenCalledWith("errorCategory", "sandbox_offline");
});

it("keeps connection lookup failures actionable as platform failures", async () => {
  const { metadata } = await recordFailure(
    new ChatSDKError("bad_request:sandbox", "Connection lookup failed", {
      localConnectionLookupFailed: true,
    }),
  );
  expect(metadata.set).toHaveBeenCalledWith("errorCategory", "chat_error");
});

const lookupFailure = (
  metadata: Record<string, unknown> = {},
  code: ConstructorParameters<typeof ChatSDKError>[0] = "bad_request:sandbox",
) =>
  new ChatSDKError(code, "Connection lookup failed", {
    localConnectionLookupFailed: true,
    detail: "PRIVATE_LOOKUP_CANARY",
    ...metadata,
  });
const caughtLookup = lookupFailure();

it.each([
  ["same", caughtLookup],
  ["different", lookupFailure()], // equal contents, separate object
  ["absent", undefined],
])(
  "logs a streaming lookup failure as %s relative to the captured stream error",
  async (identity, streamError) => {
    const { triggerLogger } = await recordFailure(
      caughtLookup,
      "streaming",
      false,
      streamError,
    );
    expect(triggerLogger.error).toHaveBeenCalledWith(
      "[agent-long] run failed",
      expect.objectContaining({ stream_error_identity: identity }),
    );
    expect(JSON.stringify(triggerLogger.error.mock.calls)).not.toContain(
      "PRIVATE_LOOKUP_CANARY",
    );
  },
);

const unreadableLookup = lookupFailure();
Object.defineProperty(
  unreadableLookup.metadata,
  "localConnectionLookupFailed",
  {
    get() {
      throw new Error("PRIVATE getter");
    },
  },
);

it.each([
  ["setup failure", caughtLookup, "setup"],
  [
    "unmarked error",
    lookupFailure({ localConnectionLookupFailed: "true" }),
    "streaming",
  ],
  ["other surface", lookupFailure({}, "bad_request:api"), "streaming"],
  ["other type", lookupFailure({}, "forbidden:sandbox"), "streaming"],
  ["unreadable marker", unreadableLookup, "streaming"],
])(
  "keeps the failure record without stream identity for %s",
  async (_name, error, phase) => {
    const { triggerLogger } = await recordFailure(error, phase, false, error);
    expect(triggerLogger.error.mock.calls[0][1]).not.toHaveProperty(
      "stream_error_identity",
    );
  },
);
