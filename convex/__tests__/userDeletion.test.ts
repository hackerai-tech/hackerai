import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config) => config),
}));

jest.mock("convex/values", () => ({
  ...jest.requireActual<typeof import("convex/values")>("convex/values"),
  v: new Proxy(
    {},
    {
      get: () => jest.fn(() => "validator"),
    },
  ),
}));

jest.mock("../_generated/api", () => ({
  internal: {
    s3Cleanup: {
      deleteTrackedS3Object: "deleteTrackedS3Object",
    },
  },
}));

const mockFileCountAggregate = {
  deleteIfExists: jest.fn().mockResolvedValue(undefined),
};

jest.mock("../fileAggregate", () => ({
  fileCountAggregate: mockFileCountAggregate,
}));

type Row = { _id: string; [key: string]: any };
type Tables = Record<string, Row[]>;
type ReadCounter = { value: number; bytes: number };
const { getDocumentSize } =
  jest.requireActual<typeof import("convex/values")>("convex/values");

function countBytes(counter: ReadCounter, row: Row | null | undefined) {
  if (row) counter.bytes += getDocumentSize(row);
  if (counter.bytes > 16 * 1024 * 1024)
    throw new Error("transaction read limit exceeded");
}

function createQueryResult(rows: Row[], readCounter: ReadCounter) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const row of rows) {
        readCounter.value += 1;
        countBytes(readCounter, row);
        yield row;
      }
    },
    collect: jest.fn(async () => rows),
    first: jest.fn(async () => {
      const result = rows[0] ?? null;
      if (result) readCounter.value += 1;
      countBytes(readCounter, result);
      return result;
    }),
    unique: jest.fn(async () => rows[0] ?? null),
    take: jest.fn(async (limit: number) => {
      const result = rows.slice(0, limit);
      readCounter.value += result.length;
      result.forEach((row) => countBytes(readCounter, row));
      return result;
    }),
    order: jest.fn(() => createQueryResult(rows, readCounter)),
  };
}

function createQueryBuilder(
  tables: Tables,
  table: string,
  readCounter: ReadCounter,
) {
  const tableRows = () => tables[table] ?? [];

  const filterRows = (filters: Array<(row: Row) => boolean>) =>
    tableRows().filter((row) => filters.every((matches) => matches(row)));

  return {
    withIndex: jest.fn((_indexName: string, build: (q: any) => any) => {
      const filters: Array<(row: Row) => boolean> = [];
      const q = {
        eq: (field: string, value: any) => {
          filters.push((row) => row[field] === value);
          return q;
        },
        // Like Convex, a missing field sorts before every number.
        gt: (field: string, value: number) => {
          filters.push((row) => row[field] !== undefined && row[field] > value);
          return q;
        },
        gte: (field: string, value: any) => {
          filters.push(
            (row) => row[field] !== undefined && row[field] >= value,
          );
          return q;
        },
        lte: (field: string, value: any) => {
          filters.push(
            (row) => row[field] === undefined || row[field] <= value,
          );
          return q;
        },
      };
      build(q);
      return createQueryResult(filterRows(filters), readCounter);
    }),
    collect: jest.fn(async () => tableRows()),
    take: jest.fn(async (limit: number) => tableRows().slice(0, limit)),
    paginate: jest.fn(
      async ({
        cursor,
        numItems,
      }: {
        cursor: string | null;
        numItems: number;
      }) => {
        const start = cursor ? Number(cursor) : 0;
        const page = tableRows().slice(start, start + numItems);
        readCounter.value += page.length;
        page.forEach((row) => countBytes(readCounter, row));
        const next = start + page.length;
        return {
          page,
          isDone: next >= tableRows().length,
          continueCursor: next >= tableRows().length ? null : String(next),
        };
      },
    ),
  };
}

function createMockCtx(tables: Tables, subject = "user_123") {
  const deletedIds: string[] = [];
  const patches: Array<{ id: string; patch: Record<string, any> }> = [];
  const readCounter: ReadCounter = { value: 0, bytes: 0 };
  const scheduler = {
    runAfter: jest.fn().mockResolvedValue(undefined),
  };
  let insertedDocuments = 0;

  const db = {
    query: jest.fn((table: string) =>
      createQueryBuilder(tables, table, readCounter),
    ),
    get: jest.fn(async (id: string) => {
      readCounter.value += 1;
      for (const rows of Object.values(tables)) {
        const row = rows.find((candidate) => candidate._id === id);
        if (row) {
          countBytes(readCounter, row);
          return row;
        }
      }
      return null;
    }),
    delete: jest.fn(async (id: string) => {
      deletedIds.push(id);
      for (const rows of Object.values(tables))
        countBytes(
          readCounter,
          rows.find((row) => row._id === id),
        );
      for (const [table, rows] of Object.entries(tables)) {
        const next = rows.filter((row) => row._id !== id);
        if (next.length !== rows.length) {
          tables[table] = next;
        }
      }
    }),
    patch: jest.fn(async (id: string, patch: Record<string, any>) => {
      patches.push({ id, patch });
      for (const rows of Object.values(tables)) {
        const row = rows.find((candidate) => candidate._id === id);
        if (!row) continue;
        countBytes(readCounter, row);
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) {
            delete row[key];
          } else {
            row[key] = value;
          }
        }
      }
    }),
    insert: jest.fn(async (table: string, value: Record<string, any>) => {
      insertedDocuments += 1;
      const id = `inserted-${table}-${insertedDocuments}`;
      (tables[table] ??= []).push({ _id: id, ...value });
      return id;
    }),
  };

  return {
    ctx: {
      auth: {
        getUserIdentity: jest.fn().mockResolvedValue({ subject }),
      },
      db,
      scheduler,
    },
    db,
    scheduler,
    deletedIds,
    patches,
    readCounter,
  };
}

function seedTables(userId = "user_123", otherUserId = "user_other"): Tables {
  return {
    chat_history_access: [
      { _id: "access-user", chat_id: "chat-1", user_id: userId },
      { _id: "access-other", chat_id: "chat-other-id", user_id: otherUserId },
    ],
    chats: [
      {
        _id: "chat-doc",
        id: "chat-1",
        user_id: userId,
        title: "User chat",
        latest_summary_id: "summary-latest",
        update_time: 1,
      },
      {
        _id: "chat-other",
        id: "chat-other-id",
        user_id: otherUserId,
        title: "Other chat",
        update_time: 1,
      },
    ],
    chat_summaries: [
      {
        _id: "summary-by-chat",
        chat_id: "chat-1",
        summary_text: "delete",
        summary_up_to_message_id: "msg-1",
      },
      {
        _id: "summary-latest",
        chat_id: "legacy-chat-id",
        summary_text: "delete by latest ref",
        summary_up_to_message_id: "msg-1",
      },
      {
        _id: "summary-other",
        chat_id: "chat-other-id",
        summary_text: "keep",
        summary_up_to_message_id: "msg-other",
      },
    ],
    model_history: [
      {
        _id: "model-history-user",
        chat_id: "chat-1",
        revision: 1,
        started_at: 1,
        payload: "[]",
      },
      {
        _id: "model-history-other",
        chat_id: "chat-other-id",
        revision: 1,
        started_at: 1,
        payload: "[]",
      },
    ],
    agent_goals: [
      {
        _id: "goal-user-chat",
        chatId: "chat-1",
        userId,
        state: "running",
      },
      {
        _id: "goal-user-orphan",
        chatId: "deleted-chat-1",
        userId,
        state: "paused",
      },
      {
        _id: "goal-other",
        chatId: "chat-other-id",
        userId: otherUserId,
        state: "running",
      },
    ],
    agent_steers: [
      {
        _id: "steer-user",
        id: "steer-1",
        chat_id: "chat-1",
        user_id: userId,
        run_id: "run-1",
        text: "private steer",
        created_at: 1,
      },
      {
        _id: "steer-other",
        id: "steer-2",
        chat_id: "chat-other-id",
        user_id: otherUserId,
        run_id: "run-other",
        text: "other steer",
        created_at: 1,
      },
    ],
    queued_messages: [
      {
        _id: "queued-user",
        id: "queued-1",
        chat_id: "chat-1",
        user_id: userId,
        text: "private queued prompt",
        sent_at: 1,
        created_at: 1,
      },
      {
        _id: "queued-other",
        id: "queued-2",
        chat_id: "chat-other-id",
        user_id: otherUserId,
        text: "other queued prompt",
        sent_at: 1,
        created_at: 1,
      },
    ],
    agent_queue_settings: [
      {
        _id: "queue-settings-user",
        user_id: userId,
        settings: {},
        updated_at: 1,
      },
      {
        _id: "queue-settings-other",
        user_id: otherUserId,
        settings: {},
        updated_at: 1,
      },
    ],
    file_upload_reservations: [
      { _id: "upload-res-user", user_id: userId },
      { _id: "upload-res-other", user_id: otherUserId },
    ],
    messages: [
      {
        _id: "message-user",
        id: "msg-1",
        chat_id: "chat-1",
        user_id: userId,
        role: "user",
        parts: [],
        feedback_id: "feedback-user",
        update_time: 1,
      },
      {
        _id: "message-other",
        id: "msg-other",
        chat_id: "chat-other-id",
        user_id: otherUserId,
        role: "user",
        parts: [],
        feedback_id: "feedback-other",
        update_time: 1,
      },
    ],
    feedback: [
      { _id: "feedback-user", feedback_type: "positive" },
      { _id: "feedback-other", feedback_type: "negative" },
    ],
    files: [
      {
        _id: "file-user",
        user_id: userId,
        s3_key: "users/user_123/file.pdf",
        name: "file.pdf",
        media_type: "application/pdf",
        size: 1,
        file_token_size: 1,
        is_attached: true,
      },
      {
        _id: "file-other",
        user_id: otherUserId,
        name: "other.txt",
        media_type: "text/plain",
        size: 1,
        file_token_size: 1,
        is_attached: false,
      },
    ],
    message_file_refs: [
      {
        _id: "file-ref-user",
        user_id: userId,
        file_id: "file-user",
        message_id: "msg-1",
        chat_id: "chat-1",
      },
      {
        _id: "file-ref-other",
        user_id: otherUserId,
        file_id: "file-other",
        message_id: "msg-other",
        chat_id: "chat-other-id",
      },
    ],
    notes: [
      { _id: "note-user", user_id: userId, note_id: "note-1" },
      { _id: "note-other", user_id: otherUserId, note_id: "note-2" },
    ],
    findings: [
      {
        _id: "finding-user",
        finding_id: "finding-1",
        user_id: userId,
        chat_id: "chat-1",
        created_at: 1,
      },
      {
        _id: "finding-other",
        finding_id: "finding-2",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        created_at: 1,
      },
    ],
    finding_sources: [
      {
        _id: "finding-source-user",
        user_id: userId,
        chat_id: "chat-1",
        chat_title: "User chat",
        finding_count: 1,
        latest_finding_at: 1,
      },
      {
        _id: "finding-source-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        chat_title: "Other chat",
        finding_count: 1,
        latest_finding_at: 1,
      },
    ],
    finding_occurrences: [
      {
        _id: "occurrence-user",
        user_id: userId,
        finding_id: "finding-1",
        chat_id: "chat-1",
        chat_title: "User chat",
        seen_at: 1,
      },
      {
        _id: "occurrence-other",
        user_id: otherUserId,
        finding_id: "finding-other",
        chat_id: "chat-other-id",
        chat_title: "Other chat",
        seen_at: 1,
      },
    ],
    finding_dedupe_aliases: [
      {
        _id: "alias-user",
        user_id: userId,
        finding_id: "finding-1",
        dedupe_key: "old-key",
        created_at: 1,
      },
      {
        _id: "alias-other",
        user_id: otherUserId,
        finding_id: "finding-other",
        dedupe_key: "old-key",
        created_at: 1,
      },
    ],
    finding_agent_retest_runs: [
      {
        _id: "agent-retest-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        assistant_message_id: "message-user",
        started_at: 1,
      },
      {
        _id: "agent-retest-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        assistant_message_id: "message-other",
        started_at: 1,
      },
    ],
    finding_independent_checks: [
      {
        _id: "independent-check-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        subagent_id: "sa_user",
        status: "checking",
        started_at: 1,
      },
      {
        _id: "independent-check-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        subagent_id: "sa_other",
        status: "checking",
        started_at: 1,
      },
    ],
    finding_variant_hunts: [
      {
        _id: "variant-hunt-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        assistant_message_id: "message-user",
        started_at: 1,
        candidates: [],
      },
      {
        _id: "variant-hunt-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        assistant_message_id: "message-other",
        started_at: 1,
        candidates: [],
      },
    ],
    finding_bounty_reports: [
      {
        _id: "bounty-report-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        version: 1,
        created_at: 1,
      },
      {
        _id: "bounty-report-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        version: 1,
        created_at: 1,
      },
    ],
    finding_retest_recipes: [
      {
        _id: "retest-recipe-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        version: 1,
      },
      {
        _id: "retest-recipe-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        version: 1,
      },
    ],
    finding_retest_runs: [
      {
        _id: "retest-run-user",
        user_id: userId,
        chat_id: "chat-1",
        finding_id: "finding-1",
        request_id: "request-user",
        started_at: 1,
      },
      {
        _id: "retest-run-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        request_id: "request-other",
        started_at: 1,
      },
    ],
    user_customization: [
      { _id: "custom-user", user_id: userId, updated_at: 1 },
      { _id: "custom-other", user_id: otherUserId, updated_at: 1 },
    ],
    extra_usage: [
      {
        _id: "extra-user",
        user_id: userId,
        balance_points: 100,
        updated_at: 1,
      },
      {
        _id: "extra-other",
        user_id: otherUserId,
        balance_points: 100,
        updated_at: 1,
      },
    ],
    team_member_usage: [
      {
        _id: "team-member-user",
        organization_id: "org_team",
        user_id: userId,
        updated_at: 1,
      },
      {
        _id: "team-member-other",
        organization_id: "org_team",
        user_id: otherUserId,
        updated_at: 1,
      },
    ],
    subscription_pauses: [
      {
        _id: "pause-user",
        user_id: userId,
        organization_id: "org_personal",
        stripe_customer_id: "cus_user",
        stripe_subscription_id: "sub_user",
        stripe_price_id: "price_user",
        quantity: 1,
        pause_months: 1,
        requested_at: 1,
        pause_effective_at: 2,
        resume_at: 3,
        status: "paused",
        resume_attempt_count: 0,
        updated_at: 1,
      },
      {
        _id: "pause-other",
        user_id: otherUserId,
        organization_id: "org_other",
        stripe_customer_id: "cus_other",
        stripe_subscription_id: "sub_other",
        stripe_price_id: "price_other",
        quantity: 1,
        pause_months: 1,
        requested_at: 1,
        pause_effective_at: 2,
        resume_at: 3,
        status: "paused",
        resume_attempt_count: 0,
        updated_at: 1,
      },
    ],
    local_sandbox_tokens: [
      { _id: "token-user", user_id: userId, token: "secret" },
      { _id: "token-other", user_id: otherUserId, token: "keep" },
    ],
    local_sandbox_heartbeats: [
      {
        _id: "heartbeat-user",
        user_id: userId,
        connection_id: "conn-1",
        last_heartbeat: 1,
      },
      {
        _id: "heartbeat-other",
        user_id: otherUserId,
        connection_id: "conn-2",
        last_heartbeat: 2,
      },
    ],
    agent_local_auto_continues: [
      {
        _id: "auto-continue-user",
        user_id: userId,
        chat_id: "chat-user",
        stopped_run_id: "run_user",
        state: "awaiting_return",
        stopped_at: 1,
      },
      {
        _id: "auto-continue-other",
        user_id: otherUserId,
        chat_id: "chat-other",
        stopped_run_id: "run_other",
        state: "awaiting_return",
        stopped_at: 1,
      },
    ],
    agent_local_auto_continue_blocks: [
      {
        _id: "auto-continue-block-user",
        user_id: userId,
        chat_id: "chat-user",
        reason: "user_stop",
        blocked_at: 1,
      },
      {
        _id: "auto-continue-block-other",
        user_id: otherUserId,
        chat_id: "chat-other",
        reason: "user_stop",
        blocked_at: 1,
      },
    ],
    local_sandbox_connections: [
      { _id: "connection-user", user_id: userId, connection_id: "conn-1" },
      {
        _id: "connection-other",
        user_id: otherUserId,
        connection_id: "conn-2",
      },
    ],
    current_cancellation_reasons: [
      {
        _id: "current-cancel-user",
        user_id: userId,
        reason_details: "private feedback",
      },
      {
        _id: "current-cancel-other",
        user_id: otherUserId,
        reason_details: "keep",
      },
    ],
    cancellation_reason_details: [
      {
        _id: "cancel-detail-user",
        cancellation_reason_id: "cancel-user",
        user_id: userId,
        reason_details: "personal freeform text",
        created_at: 1,
      },
      {
        _id: "cancel-detail-other",
        cancellation_reason_id: "cancel-other",
        user_id: otherUserId,
        reason_details: "keep",
        created_at: 1,
      },
    ],
    cancellation_reasons: [
      {
        _id: "cancel-user",
        user_id: userId,
        reason_details_id: "cancel-detail-user",
        updated_at: 1,
      },
      {
        _id: "cancel-other",
        user_id: otherUserId,
        reason_details_id: "cancel-detail-other",
        updated_at: 1,
      },
    ],
    involuntary_churn_events: [
      {
        _id: "churn-user",
        user_id: userId,
        idempotency_key: `evt-user:${userId}`,
        stripe_event_id: "evt-user",
        stripe_invoice_id: "in-user",
        recovery_result: "churned",
        occurred_at: 1,
      },
      {
        _id: "churn-other",
        user_id: otherUserId,
        idempotency_key: `evt-other:${otherUserId}`,
        stripe_event_id: "evt-other",
        stripe_invoice_id: "in-other",
        recovery_result: "pending",
        occurred_at: 1,
      },
    ],
    usage_settlement_operations: [
      {
        _id: "settlement-operation-user",
        user_id: userId,
        operation_id: "op-1",
        status: "pending",
        amount_points: 20,
      },
    ],
    usage_settlement_debits: [
      {
        _id: "settlement-debit-user",
        user_id: userId,
        operation_id: "op-1",
        outcome: "applied",
        sequence: 0,
        amount_points: 20,
      },
    ],
    usage_logs: [
      {
        _id: "usage-user",
        user_id: userId,
        chat_id: "chat-1",
        assistant_message_id: "assistant-message-1",
        model: "model",
        total_tokens: 10,
      },
      {
        _id: "usage-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        model: "model",
        total_tokens: 10,
      },
    ],
    referral_codes: [
      {
        _id: "ref-code-user",
        user_id: userId,
        code: "ABC1234",
        status: "active",
        updated_at: 1,
      },
      {
        _id: "ref-code-other",
        user_id: otherUserId,
        code: "XYZ1234",
        status: "active",
        updated_at: 1,
      },
    ],
    referral_attributions: [
      {
        _id: "ref-attr-referred",
        referred_user_id: userId,
        referrer_user_id: otherUserId,
        referral_code: "XYZ1234",
        status: "attributed",
        updated_at: 1,
      },
      {
        _id: "ref-attr-referrer",
        referred_user_id: otherUserId,
        referrer_user_id: userId,
        referral_code: "ABC1234",
        status: "converted",
        updated_at: 1,
      },
    ],
    referral_rewards: [
      {
        _id: "ref-reward-user",
        idempotency_key: "reward:user",
        reward_type: "referred_signup",
        status: "awarded",
        user_id: userId,
        amount_dollars: 1,
        created_at: 1,
      },
      {
        _id: "ref-reward-referrer",
        idempotency_key: "reward:referrer",
        reward_type: "referrer_conversion",
        status: "awarded",
        referrer_user_id: userId,
        referred_user_id: otherUserId,
        amount_dollars: 1,
        created_at: 1,
      },
      {
        _id: "ref-reward-referred",
        idempotency_key: "reward:referred",
        reward_type: "referred_signup",
        status: "awarded",
        referrer_user_id: otherUserId,
        referred_user_id: userId,
        amount_dollars: 1,
        created_at: 1,
      },
    ],
    user_suspensions: [
      { _id: "suspension-user", user_id: userId, updated_at: 1 },
      { _id: "suspension-other", user_id: otherUserId, updated_at: 1 },
    ],
    new_payer_enforcements: [
      { _id: "enforcement-user", user_id: userId },
      { _id: "enforcement-other", user_id: otherUserId },
    ],
    new_payer_reviews: [
      { _id: "review-receipt-user", user_id: userId },
      { _id: "review-receipt-other", user_id: otherUserId },
    ],
    payment_risk_shadow_payments: [
      { _id: "shadow-payment-user", user_id: userId },
      { _id: "shadow-payment-other", user_id: otherUserId },
    ],
    payment_risk_shadow_reviews: [
      { _id: "shadow-review-user", user_id: userId },
      { _id: "shadow-review-other", user_id: otherUserId },
    ],
    saved_logins: [
      { _id: "saved-login-user", user_id: userId, scope: "personal" },
      { _id: "saved-login-other", user_id: otherUserId, scope: "personal" },
    ],
    saved_login_envelopes: [
      {
        _id: "saved-login-envelope-user",
        user_id: userId,
        saved_login_id: "saved-login-user",
      },
      {
        _id: "saved-login-envelope-other",
        user_id: otherUserId,
        saved_login_id: "saved-login-other",
      },
    ],
    browser_handoffs: [
      { _id: "handoff-user", user_id: userId, chat_id: "chat-1" },
      { _id: "handoff-other", user_id: otherUserId, chat_id: "chat-other-id" },
    ],
    checkout_recovery_emails: [
      { _id: "recovery-user", user_id: userId, created_at: 1 },
      { _id: "recovery-other", user_id: otherUserId, created_at: 1 },
    ],
    renewal_switch_emails: [
      { _id: "renewal-switch-user", user_id: userId, created_at: 1 },
      { _id: "renewal-switch-other", user_id: otherUserId, created_at: 1 },
    ],
    top_customer_emails: [
      { _id: "top-customer-user", user_id: userId, created_at: 1 },
      { _id: "top-customer-other", user_id: otherUserId, created_at: 1 },
    ],
    email_opt_outs: [
      { _id: "opt-out-user", user_id: userId, kind: "lifecycle" },
      { _id: "opt-out-other", user_id: otherUserId, kind: "lifecycle" },
    ],
    revenue_events: [
      {
        _id: "revenue-user-entity",
        entity_type: "user",
        entity_id: userId,
        user_id: userId,
        source: "subscription",
      },
      {
        _id: "revenue-org-with-user",
        entity_type: "organization",
        entity_id: "org_team",
        user_id: userId,
        organization_id: "org_team",
        source: "team_extra_usage",
      },
      {
        _id: "revenue-other",
        entity_type: "user",
        entity_id: otherUserId,
        user_id: otherUserId,
        source: "subscription",
      },
    ],
    extra_usage_bundle_reservations: [
      {
        _id: "bundle-reservation-user",
        user_id: userId,
        credit_dollars: 1000,
        paid_dollars: 700,
        stripe_checkout_session_id: "cs_bundle_user",
        return_path: "/c/private-chat",
        status: "consumed",
      },
      {
        _id: "bundle-reservation-other",
        user_id: otherUserId,
        return_path: "/c/other-chat",
        status: "reserved",
      },
    ],
    extra_usage_bundle_attempts: [
      {
        _id: "bundle-attempt-user",
        user_id: userId,
        checkout_attempt_id: "attempt-user",
        bundle_id: "usage-1000-v1",
        reservation_id: "bundle-reservation-user",
      },
      {
        _id: "bundle-attempt-other",
        user_id: otherUserId,
        checkout_attempt_id: "attempt-other",
        bundle_id: "usage-1000-v1",
        reservation_id: "bundle-reservation-other",
      },
    ],
    extra_usage_purchases: [
      {
        _id: "purchase-user",
        user_id: userId,
        amount_dollars: 50,
        stripe_checkout_session_id: "cs_user",
        status: "credited",
        created_at: 1,
        updated_at: 1,
      },
      {
        _id: "purchase-other",
        user_id: otherUserId,
        amount_dollars: 50,
        stripe_checkout_session_id: "cs_other",
        status: "credited",
        created_at: 1,
        updated_at: 1,
      },
    ],
    paid_start_events: [
      {
        _id: "paid-user-entity",
        entity_type: "user",
        entity_id: userId,
        user_id: userId,
        day: "2026-06-21",
      },
      {
        _id: "paid-org-with-user",
        entity_type: "organization",
        entity_id: "org_team",
        user_id: userId,
        organization_id: "org_team",
        day: "2026-06-21",
      },
    ],
    unit_economics_daily: [
      {
        _id: "unit-user-entity",
        entity_type: "user",
        entity_id: userId,
        user_id: userId,
        day: "2026-06-21",
        updated_at: 1,
      },
      {
        _id: "unit-org-with-user",
        entity_type: "organization",
        entity_id: "org_team",
        user_id: userId,
        organization_id: "org_team",
        day: "2026-06-21",
        updated_at: 1,
      },
    ],
    team_extra_usage: [
      { _id: "team-extra", organization_id: "org_team", balance_points: 1 },
    ],
    paid_start_mix_daily: [
      { _id: "paid-mix", day: "2026-06-21", tier: "pro", plan: "pro" },
    ],
    team_extra_usage_revenue_daily: [
      {
        _id: "team-revenue-day",
        day: "2026-06-21",
        net_revenue_dollars: 50,
        revenue_event_count: 1,
      },
    ],
    billing_operations: [
      {
        _id: "billing-owner",
        stripe_customer_id: "cus_user",
        token: "in-flight-owner",
        writing: true,
      },
    ],
    processed_webhooks: [{ _id: "webhook", event_id: "evt_1" }],
    processed_checkout_sessions: [{ _id: "checkout", session_key: "cs_1" }],
    finding_report_schedules: [
      { _id: "schedule-user", user_id: userId, runs: [] },
      { _id: "schedule-other", user_id: otherUserId, runs: [] },
    ],
    user_deletion_fences: [
      { _id: "fence-user", user_id: userId, started_at: 1 },
      { _id: "fence-other", user_id: otherUserId, started_at: 1 },
    ],
    subagent_runs: [
      {
        _id: "subagent-run-user",
        subagent_id: "sa-user",
        user_id: userId,
        chat_id: "chat-1",
        status: "completed",
      },
      {
        _id: "subagent-run-other",
        subagent_id: "sa-other",
        user_id: otherUserId,
        chat_id: "chat-other-id",
        status: "completed",
      },
    ],
    subagent_messages: [
      {
        _id: "subagent-message-user",
        subagent_id: "sa-user",
        user_id: userId,
      },
      {
        _id: "subagent-message-other",
        subagent_id: "sa-other",
        user_id: otherUserId,
      },
    ],
    subagent_events: [
      {
        _id: "subagent-event-user",
        subagent_id: "sa-user",
        user_id: userId,
      },
      {
        _id: "subagent-event-other",
        subagent_id: "sa-other",
        user_id: otherUserId,
      },
    ],
    subagent_work_items: [
      {
        _id: "subagent-work-user",
        subagent_id: "sa-user",
        user_id: userId,
      },
      {
        _id: "subagent-work-other",
        subagent_id: "sa-other",
        user_id: otherUserId,
      },
    ],
    research_runs: [
      {
        _id: "research-run",
        analysis_id: "analysis-1",
        cohort_size: 3,
        status: "completed",
      },
    ],
    research_reports: [
      {
        _id: "research-report",
        analysis_id: "analysis-1",
        report: { answerToQuestion: "Cohort-level answer" },
      },
    ],
    terms_acceptances: [
      {
        _id: "terms-acceptance-user",
        user_id: userId,
        terms_version: "2026-11-10",
        kind: "new_account",
        authorized_testing_confirmed: true,
        surface: "web",
        accepted_at: 1,
      },
    ],
    research_user_profiles: [
      {
        _id: "research-profile-user",
        analysis_id: "analysis-1",
        user_id: userId,
        pseudonym: "U01",
      },
      {
        _id: "research-profile-other",
        analysis_id: "analysis-1",
        user_id: otherUserId,
        pseudonym: "U02",
      },
    ],
    research_run_members: [
      {
        _id: "research-member-user",
        analysis_id: "analysis-1",
        user_id: userId,
        pseudonym: "U01",
      },
      {
        _id: "research-member-other",
        analysis_id: "analysis-1",
        user_id: otherUserId,
        pseudonym: "U02",
      },
    ],
  };
}

const row = (tables: Tables, table: string, id: string) =>
  tables[table]?.find((candidate) => candidate._id === id);

describe("userDeletion", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "service_key";
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("deletes product data, anonymizes ledgers, and retains aggregate tables", async () => {
    const {
      deleteAllUserDataByService,
      DELETED_USER_ID,
      USER_DELETION_TABLE_POLICY,
    } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx, scheduler, deletedIds } = createMockCtx(tables);

    await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    for (const table of USER_DELETION_TABLE_POLICY.delete) {
      expect(
        (tables[table] ?? []).some((candidate) =>
          Object.values(candidate).includes("user_123"),
        ),
      ).toBe(false);
    }

    expect(
      row(tables, "finding_report_schedules", "schedule-other"),
    ).toBeTruthy();
    expect(row(tables, "saved_logins", "saved-login-user")).toBeUndefined();
    expect(row(tables, "saved_logins", "saved-login-other")).toBeTruthy();
    expect(
      row(tables, "saved_login_envelopes", "saved-login-envelope-user"),
    ).toBeUndefined();
    expect(
      row(tables, "saved_login_envelopes", "saved-login-envelope-other"),
    ).toBeTruthy();
    expect(row(tables, "browser_handoffs", "handoff-user")).toBeUndefined();
    expect(row(tables, "browser_handoffs", "handoff-other")).toBeTruthy();
    expect(
      row(tables, "checkout_recovery_emails", "recovery-user"),
    ).toBeUndefined();
    expect(
      row(tables, "checkout_recovery_emails", "recovery-other"),
    ).toBeTruthy();
    expect(
      row(tables, "renewal_switch_emails", "renewal-switch-user"),
    ).toBeUndefined();
    expect(
      row(tables, "renewal_switch_emails", "renewal-switch-other"),
    ).toBeTruthy();
    expect(
      row(tables, "top_customer_emails", "top-customer-user"),
    ).toBeUndefined();
    expect(
      row(tables, "top_customer_emails", "top-customer-other"),
    ).toBeTruthy();
    expect(row(tables, "email_opt_outs", "opt-out-user")).toBeUndefined();
    expect(row(tables, "email_opt_outs", "opt-out-other")).toBeTruthy();
    expect(row(tables, "chats", "chat-other")).toBeTruthy();
    expect(
      row(tables, "finding_independent_checks", "independent-check-user"),
    ).toBeUndefined();
    expect(
      row(tables, "finding_independent_checks", "independent-check-other"),
    ).toMatchObject({ user_id: "user_other" });
    expect(
      row(tables, "finding_variant_hunts", "variant-hunt-user"),
    ).toBeUndefined();
    expect(
      row(tables, "finding_variant_hunts", "variant-hunt-other"),
    ).toMatchObject({ user_id: "user_other" });
    expect(
      row(tables, "finding_occurrences", "occurrence-user"),
    ).toBeUndefined();
    expect(row(tables, "finding_occurrences", "occurrence-other")).toBeTruthy();
    expect(row(tables, "finding_dedupe_aliases", "alias-user")).toBeUndefined();
    expect(row(tables, "finding_dedupe_aliases", "alias-other")).toBeTruthy();
    expect(
      row(tables, "finding_bounty_reports", "bounty-report-user"),
    ).toBeUndefined();
    expect(
      row(tables, "finding_bounty_reports", "bounty-report-other"),
    ).toMatchObject({ user_id: "user_other" });
    expect(
      row(tables, "local_sandbox_heartbeats", "heartbeat-other"),
    ).toMatchObject({
      user_id: "user_other",
      connection_id: "conn-2",
      last_heartbeat: 2,
    });
    expect(
      row(tables, "agent_local_auto_continues", "auto-continue-user"),
    ).toBeUndefined();
    expect(
      row(
        tables,
        "agent_local_auto_continue_blocks",
        "auto-continue-block-user",
      ),
    ).toBeUndefined();
    expect(
      row(tables, "agent_local_auto_continues", "auto-continue-other"),
    ).toBeTruthy();
    expect(
      row(
        tables,
        "agent_local_auto_continue_blocks",
        "auto-continue-block-other",
      ),
    ).toBeTruthy();
    expect(row(tables, "feedback", "feedback-other")).toBeTruthy();
    expect(row(tables, "files", "file-other")).toBeTruthy();
    expect(row(tables, "message_file_refs", "file-ref-user")).toBeUndefined();
    expect(row(tables, "message_file_refs", "file-ref-other")).toBeTruthy();
    expect(row(tables, "subscription_pauses", "pause-user")).toBeUndefined();
    expect(row(tables, "subscription_pauses", "pause-other")).toBeTruthy();
    expect(
      row(tables, "research_user_profiles", "research-profile-user"),
    ).toBeUndefined();
    expect(
      row(tables, "research_user_profiles", "research-profile-other"),
    ).toBeTruthy();
    expect(
      row(tables, "research_run_members", "research-member-user"),
    ).toBeUndefined();
    expect(
      row(tables, "research_run_members", "research-member-other"),
    ).toBeTruthy();
    expect(row(tables, "research_runs", "research-run")).toBeTruthy();
    expect(row(tables, "research_reports", "research-report")).toBeTruthy();
    expect(row(tables, "user_deletion_fences", "fence-user")).toBeTruthy();
    expect(
      row(tables, "subagent_events", "subagent-event-user"),
    ).toBeUndefined();
    expect(row(tables, "subagent_events", "subagent-event-other")).toBeTruthy();
    expect(
      row(tables, "subagent_work_items", "subagent-work-user"),
    ).toBeUndefined();
    expect(
      row(tables, "subagent_work_items", "subagent-work-other"),
    ).toBeTruthy();

    expect(
      row(tables, "current_cancellation_reasons", "current-cancel-user"),
    ).toBeUndefined();
    expect(
      row(tables, "current_cancellation_reasons", "current-cancel-other"),
    ).toBeDefined();
    expect(row(tables, "cancellation_reasons", "cancel-user")).toMatchObject({
      user_id: DELETED_USER_ID,
    });
    expect(
      row(tables, "cancellation_reasons", "cancel-user")?.reason_details_id,
    ).toBeUndefined();
    expect(row(tables, "involuntary_churn_events", "churn-user")).toMatchObject(
      {
        user_id: DELETED_USER_ID,
        idempotency_key: "evt-user:__deleted_user__:churn-user",
        stripe_event_id: "evt-user",
        stripe_invoice_id: "in-user",
      },
    );
    expect(
      row(tables, "involuntary_churn_events", "churn-other"),
    ).toMatchObject({ user_id: "user_other" });
    expect(
      row(tables, "usage_settlement_operations", "settlement-operation-user"),
    ).toMatchObject({
      user_id: DELETED_USER_ID,
      operation_id: "op-1",
      status: "pending",
    });
    expect(
      row(tables, "usage_settlement_debits", "settlement-debit-user"),
    ).toMatchObject({
      user_id: DELETED_USER_ID,
      operation_id: "op-1",
      outcome: "applied",
    });
    expect(row(tables, "usage_logs", "usage-user")).toMatchObject({
      user_id: DELETED_USER_ID,
    });
    expect(row(tables, "usage_logs", "usage-user")?.chat_id).toBeUndefined();
    expect(
      row(tables, "usage_logs", "usage-user")?.assistant_message_id,
    ).toBeUndefined();
    expect(row(tables, "referral_codes", "ref-code-user")).toMatchObject({
      user_id: DELETED_USER_ID,
      status: "deactivated",
      deactivated_reason: "account_deleted",
    });
    expect(
      row(tables, "referral_attributions", "ref-attr-referred"),
    ).toMatchObject({
      referred_user_id: DELETED_USER_ID,
      referrer_user_id: "user_other",
    });
    expect(
      row(tables, "referral_attributions", "ref-attr-referrer"),
    ).toMatchObject({
      referred_user_id: "user_other",
      referrer_user_id: DELETED_USER_ID,
    });
    expect(
      row(tables, "referral_rewards", "ref-reward-user")?.user_id,
    ).toBeUndefined();
    expect(
      row(tables, "referral_rewards", "ref-reward-referrer")?.referrer_user_id,
    ).toBeUndefined();
    expect(
      row(tables, "referral_rewards", "ref-reward-referred")?.referred_user_id,
    ).toBeUndefined();
    expect(row(tables, "user_suspensions", "suspension-user")).toMatchObject({
      user_id: DELETED_USER_ID,
    });
    expect(
      row(tables, "new_payer_enforcements", "enforcement-user"),
    ).toBeUndefined();
    expect(
      row(tables, "new_payer_enforcements", "enforcement-other"),
    ).toBeDefined();
    expect(
      row(tables, "new_payer_reviews", "review-receipt-user"),
    ).toBeUndefined();
    expect(
      row(tables, "new_payer_reviews", "review-receipt-other"),
    ).toBeDefined();
    expect(
      row(tables, "payment_risk_shadow_reviews", "shadow-review-other"),
    ).toBeDefined();
    expect(
      row(tables, "payment_risk_shadow_payments", "shadow-payment-other"),
    ).toBeDefined();
    expect(row(tables, "revenue_events", "revenue-user-entity")).toMatchObject({
      entity_id: DELETED_USER_ID,
    });
    expect(
      row(tables, "revenue_events", "revenue-user-entity")?.user_id,
    ).toBeUndefined();
    expect(
      row(tables, "revenue_events", "revenue-org-with-user")?.user_id,
    ).toBeUndefined();
    expect(row(tables, "extra_usage_purchases", "purchase-user")).toMatchObject(
      {
        user_id: DELETED_USER_ID,
      },
    );
    expect(
      row(tables, "extra_usage_purchases", "purchase-other"),
    ).toMatchObject({
      user_id: "user_other",
    });
    expect(
      row(tables, "extra_usage_bundle_reservations", "bundle-reservation-user"),
    ).toMatchObject({
      user_id: DELETED_USER_ID,
      credit_dollars: 1000,
      paid_dollars: 700,
      stripe_checkout_session_id: "cs_bundle_user",
      status: "consumed",
    });
    expect(
      row(tables, "extra_usage_bundle_reservations", "bundle-reservation-user")
        ?.return_path,
    ).toBeUndefined();
    expect(
      row(
        tables,
        "extra_usage_bundle_reservations",
        "bundle-reservation-other",
      ),
    ).toMatchObject({ user_id: "user_other", return_path: "/c/other-chat" });
    // The attempt mapping keeps pointing at the retained hold, without the user.
    expect(
      row(tables, "extra_usage_bundle_attempts", "bundle-attempt-user"),
    ).toMatchObject({
      user_id: DELETED_USER_ID,
      reservation_id: "bundle-reservation-user",
    });
    expect(
      row(tables, "extra_usage_bundle_attempts", "bundle-attempt-other"),
    ).toMatchObject({ user_id: "user_other" });
    expect(row(tables, "paid_start_events", "paid-user-entity")).toMatchObject({
      entity_id: DELETED_USER_ID,
    });
    expect(
      row(tables, "unit_economics_daily", "unit-user-entity"),
    ).toMatchObject({
      entity_id: DELETED_USER_ID,
    });

    for (const table of USER_DELETION_TABLE_POLICY.retain) {
      expect(tables[table]).toHaveLength(
        table === "user_deletion_fences" ? 2 : 1,
      );
    }

    expect(mockFileCountAggregate.deleteIfExists).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ _id: "file-user" }),
    );
    expect(scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteTrackedS3Object",
      { deletionId: expect.any(String) },
    );

    expect(deletedIds.indexOf("feedback-user")).toBeLessThan(
      deletedIds.indexOf("message-user"),
    );
    expect(deletedIds.indexOf("summary-by-chat")).toBeLessThan(
      deletedIds.indexOf("chat-doc"),
    );
    expect(deletedIds.indexOf("subagent-event-user")).toBeLessThan(
      deletedIds.indexOf("subagent-run-user"),
    );
    expect(deletedIds.indexOf("subagent-work-user")).toBeLessThan(
      deletedIds.indexOf("subagent-run-user"),
    );
  });

  it("refuses to delete a banned account before writing anything", async () => {
    const { beginUserDataDeletionByService, deleteAllUserDataByService } =
      await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    tables.user_suspensions = [
      {
        _id: "ban-user",
        user_id: "user_123",
        status: "active",
        category: "security_abuse",
        source: "support",
        source_id: "case-1",
        created_at: 1,
      },
    ];
    const { ctx, db, deletedIds, scheduler } = createMockCtx(tables);
    const args = { serviceKey: "service_key", userId: "user_123" };

    for (const fn of [
      beginUserDataDeletionByService,
      deleteAllUserDataByService,
    ])
      await expect(fn.handler(ctx as any, args)).rejects.toMatchObject({
        data: { code: "CHAT_ACCESS_SUSPENDED" },
      });

    expect(tables.user_deletion_fences).toHaveLength(0);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
    expect(deletedIds).toEqual([]);
    expect(scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("refuses to delete a flagged account with a neutral message", async () => {
    const { beginUserDataDeletionByService, deleteAllUserDataByService } =
      await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    tables.user_suspensions = [];
    tables.new_payer_reviews = [
      {
        _id: "review-user",
        user_id: "user_123",
        verdict: "suspicious",
        reviewed_at: Date.now(),
      },
    ];
    const { ctx, db, deletedIds, scheduler } = createMockCtx(tables);
    const args = { serviceKey: "service_key", userId: "user_123" };

    for (const fn of [
      beginUserDataDeletionByService,
      deleteAllUserDataByService,
    ])
      await expect(fn.handler(ctx as any, args)).rejects.toMatchObject({
        data: { code: "EVIDENCE_HOLD" },
      });

    expect(tables.user_deletion_fences).toHaveLength(0);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
    expect(deletedIds).toEqual([]);
    expect(scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("finishes deleting an account whose ban was released, across passes", async () => {
    const { deleteAllUserDataByService, DELETED_USER_ID } =
      await import("../userDeletion");
    const tables = seedTables();
    const now = Date.now();
    tables.user_suspensions = [
      {
        _id: "lifted-ban",
        user_id: "user_123",
        status: "resolved",
        category: "security_abuse",
        created_at: now - 2 * 86_400_000,
        resolved_at: now - 86_400_000,
        updated_at: now - 86_400_000,
      },
    ];
    tables.data_hold_releases = [
      { _id: "release-user", user_id: "user_123", released_at: now - 1000 },
    ];
    // Older incidents can also resolve after release. Neither history should
    // consume the cleanup budget on each retry.
    for (let i = 0; i < 120; i++)
      tables.user_suspensions.push({
        ...tables.user_suspensions[0],
        _id: "released-" + i,
        category: i % 2 ? "early_fraud_warning" : "security_abuse",
        ...(i % 3 ? { source_created_at: now - 2000 } : {}),
        resolved_at: now - i,
      });
    // Enough usage to leave the suspension for a later pass.
    tables.usage_logs = Array.from({ length: 150 }, (_, i) => ({
      _id: `usage-${i}`,
      user_id: "user_123",
    }));
    const { ctx, readCounter } = createMockCtx(tables);
    const args = { serviceKey: "service_key", userId: "user_123" };

    let passes = 0;
    let stats: { hasMore: boolean };
    do {
      const before = readCounter.value;
      stats = await deleteAllUserDataByService.handler(ctx as any, args);
      expect(readCounter.value - before).toBeLessThanOrEqual(100);
      passes++;
    } while (stats.hasMore && passes < 10);

    expect(passes).toBeGreaterThan(1);
    expect(stats.hasMore).toBe(false);
    expect(row(tables, "user_suspensions", "lifted-ban")).toMatchObject({
      user_id: DELETED_USER_ID,
    });
    expect(tables.data_hold_releases).toEqual([]);
  });

  it("deletes kept files once a hold has ended, ten per batch", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables();
    // The hold was released before the daily job freed these files.
    tables.pendingFileDeletions = Array.from({ length: 11 }, (_, i) => ({
      _id: `kept-${i}`,
      user_id: "user_123",
      s3_key: `users/user_123/kept-${i}`,
      held_until: Date.now() + 86_400_000,
    }));
    const { ctx, scheduler } = createMockCtx(tables);
    const args = { serviceKey: "service_key", userId: "user_123" };
    const stillKept = () =>
      tables.pendingFileDeletions.filter((receipt) => receipt.held_until);

    expect(await deleteAllUserDataByService.handler(ctx as any, args)).toEqual(
      expect.objectContaining({ hasMore: true }),
    );
    expect(stillKept()).toHaveLength(1);

    await deleteAllUserDataByService.handler(ctx as any, args);
    expect(stillKept()).toHaveLength(0);
    for (let i = 0; i < 11; i++)
      expect(scheduler.runAfter).toHaveBeenCalledWith(
        0,
        "deleteTrackedS3Object",
        { deletionId: `kept-${i}` },
      );
  });

  it("deletes user data through the service-key mutation without auth", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables("service_user");
    const { ctx } = createMockCtx(tables, "ignored-auth-user");

    await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "service_user",
    });

    expect(row(tables, "chats", "chat-doc")).toBeUndefined();
  });

  it("keeps cleanup fenced while a subscription resume is in flight", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables: Tables = {
      subscription_pauses: [
        {
          _id: "pause-resuming",
          user_id: "user_123",
          status: "resuming",
          requested_at: 1,
        },
      ],
    };
    const { ctx } = createMockCtx(tables);

    const activeCleanup = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    expect(activeCleanup.hasMore).toBe(true);
    expect(row(tables, "subscription_pauses", "pause-resuming")).toBeTruthy();

    tables.subscription_pauses[0].status = "resumed";
    const settledCleanup = await deleteAllUserDataByService.handler(
      ctx as any,
      { serviceKey: "service_key", userId: "user_123" },
    );
    expect(settledCleanup.hasMore).toBe(false);
    expect(
      row(tables, "subscription_pauses", "pause-resuming"),
    ).toBeUndefined();
  });

  it("deletes every non-running subscription pause lifecycle state", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const statuses = [
      "scheduled",
      "paused",
      "resume_failed",
      "resumed",
      "canceled",
      "superseded",
    ];
    const tables: Tables = {
      subscription_pauses: statuses.map((status) => ({
        _id: `pause-${status}`,
        user_id: "user_123",
        status,
        requested_at: 1,
      })),
    };
    const { ctx } = createMockCtx(tables);

    const cleanup = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    expect(cleanup.hasMore).toBe(false);
    expect(tables.subscription_pauses).toHaveLength(0);
  });

  it("anonymizes a shared-organization pause without removing its resume schedule", async () => {
    const { deleteAllUserDataByService, DELETED_USER_ID } =
      await import("../userDeletion");
    const tables: Tables = {
      subscription_pauses: [
        {
          _id: "pause-shared",
          user_id: "user_123",
          organization_id: "org_shared",
          status: "scheduled",
          requested_at: 1,
          updated_at: 1,
        },
      ],
    };
    const { ctx } = createMockCtx(tables);

    const cleanup = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
      preservedOrganizationIds: ["org_shared"],
    });

    expect(cleanup.hasMore).toBe(false);
    expect(row(tables, "subscription_pauses", "pause-shared")).toMatchObject({
      user_id: DELETED_USER_ID,
      organization_id: "org_shared",
      status: "scheduled",
    });
  });

  it("creates an idempotent deletion fence before lifecycle cleanup", async () => {
    const { beginUserDataDeletionByService } = await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    const { ctx, db } = createMockCtx(tables);

    const first = await beginUserDataDeletionByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    const second = await beginUserDataDeletionByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(tables.user_deletion_fences).toHaveLength(1);
    expect(tables.user_deletion_fences[0]).toMatchObject({
      user_id: "user_123",
      started_at: expect.any(Number),
    });
    expect(db.insert).toHaveBeenCalledTimes(1);
  });

  it("cancels an unapproved resume claim in the deletion-fence transaction", async () => {
    const { beginUserDataDeletionByService } = await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    tables.subscription_pauses[0] = {
      ...tables.subscription_pauses[0],
      status: "resuming",
      resume_claimed_at: 5_000,
      resume_claim_version: 2,
      resume_attempt_count: 1,
    };
    const { ctx } = createMockCtx(tables);

    const started = await beginUserDataDeletionByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    expect(started).toBe(true);
    expect(tables.subscription_pauses[0]).toMatchObject({
      status: "canceled",
      canceled_at: expect.any(Number),
    });
    expect(tables.subscription_pauses[0].resume_claimed_at).toBeUndefined();
    expect(tables.subscription_pauses[0].resume_claim_version).toBeUndefined();
    expect(tables.user_deletion_fences).toHaveLength(1);
  });

  it("waits for an authorized Stripe resume before inserting the deletion fence", async () => {
    const { beginUserDataDeletionByService } = await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    tables.subscription_pauses[0] = {
      ...tables.subscription_pauses[0],
      status: "resuming",
      resume_claimed_at: 5_000,
      resume_claim_version: 2,
      resume_side_effect_authorized_at: 5_001,
      resume_attempt_count: 1,
    };
    const { ctx } = createMockCtx(tables);

    const started = await beginUserDataDeletionByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    expect(started).toBe(false);
    expect(tables.subscription_pauses[0].status).toBe("resuming");
    expect(tables.user_deletion_fences).toHaveLength(0);
  });

  it("fails closed for a rolling-deployment resume claim", async () => {
    const { beginUserDataDeletionByService } = await import("../userDeletion");
    const tables = seedTables();
    tables.user_deletion_fences = [];
    tables.subscription_pauses[0] = {
      ...tables.subscription_pauses[0],
      status: "resuming",
      resume_claimed_at: 5_000,
      resume_attempt_count: 1,
    };
    const { ctx } = createMockCtx(tables);

    const started = await beginUserDataDeletionByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });

    expect(started).toBe(false);
    expect(tables.user_deletion_fences).toHaveLength(0);
  });

  it("rejects service-key cleanup with an invalid key", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await expect(
      deleteAllUserDataByService.handler(ctx as any, {
        serviceKey: "wrong",
        userId: "user_123",
      }),
    ).rejects.toThrow("Unauthorized: Invalid service key");

    expect(row(tables, "chats", "chat-doc")).toBeTruthy();
  });

  it("dry-runs and executes orphan chat summary residue cleanup", async () => {
    const { cleanupDeletedUserResidue } = await import("../userDeletion");
    const tables = seedTables();
    tables.chat_summaries.push({
      _id: "summary-orphan",
      chat_id: "missing-chat",
      summary_text: "orphan",
      summary_up_to_message_id: "msg-missing",
    });
    const { ctx } = createMockCtx(tables);

    const pagedDryRun = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      deleteOrphanChatSummaries: true,
      orphanNumItems: 1,
    });

    expect(pagedDryRun.hasMore).toBe(true);
    expect(pagedDryRun.orphanChatSummariesIsDone).toBe(false);
    expect(pagedDryRun.orphanChatSummariesContinueCursor).toBe("1");

    const dryRun = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      deleteOrphanChatSummaries: true,
      orphanNumItems: 20,
    });

    expect(dryRun.hasMore).toBe(false);
    expect(dryRun.orphanChatSummariesDeleted).toBe(2);
    expect(row(tables, "chat_summaries", "summary-orphan")).toBeTruthy();
    expect(row(tables, "chat_summaries", "summary-latest")).toBeTruthy();

    const execute = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      deleteOrphanChatSummaries: true,
      dryRun: false,
      orphanNumItems: 20,
    });

    expect(execute.hasMore).toBe(false);
    expect(execute.orphanChatSummariesDeleted).toBe(2);
    expect(row(tables, "chat_summaries", "summary-orphan")).toBeUndefined();
    expect(row(tables, "chat_summaries", "summary-latest")).toBeUndefined();
    expect(row(tables, "chat_summaries", "summary-other")).toBeTruthy();
  });

  it("dry-runs and executes orphan subagent residue cleanup", async () => {
    const { cleanupDeletedUserResidue } = await import("../userDeletion");
    const tables = seedTables();
    tables.subagent_events.push({
      _id: "subagent-event-orphan",
      subagent_id: "sa-missing",
      user_id: "deleted-user",
    });
    tables.subagent_work_items.push({
      _id: "subagent-work-orphan",
      subagent_id: "sa-missing",
      user_id: "deleted-user",
    });
    const { ctx } = createMockCtx(tables);

    const dryRun = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      orphanSubagentTable: "subagent_events",
      orphanNumItems: 100,
    });

    expect(dryRun.hasMore).toBe(false);
    expect(dryRun.orphanSubagentRowsTable).toBe("subagent_events");
    expect(dryRun.orphanSubagentRowsScanned).toBe(3);
    expect(dryRun.orphanSubagentRowsDeleted).toBe(1);
    expect(
      row(tables, "subagent_events", "subagent-event-orphan"),
    ).toBeTruthy();

    const eventExecute = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      orphanSubagentTable: "subagent_events",
      dryRun: false,
      orphanNumItems: 100,
    });
    const workExecute = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      orphanSubagentTable: "subagent_work_items",
      dryRun: false,
      orphanNumItems: 100,
    });

    expect(eventExecute.orphanSubagentRowsDeleted).toBe(1);
    expect(workExecute.orphanSubagentRowsDeleted).toBe(1);
    expect(
      row(tables, "subagent_events", "subagent-event-orphan"),
    ).toBeUndefined();
    expect(
      row(tables, "subagent_work_items", "subagent-work-orphan"),
    ).toBeUndefined();
    expect(row(tables, "subagent_events", "subagent-event-user")).toBeTruthy();
    expect(
      row(tables, "subagent_work_items", "subagent-work-other"),
    ).toBeTruthy();
  });

  it("rejects bulk deleted-user residue cleanup in one transaction", async () => {
    const { cleanupDeletedUserResidue } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await expect(
      cleanupDeletedUserResidue.handler(ctx as any, {
        serviceKey: "service_key",
        userIds: ["user_123", "user_other"],
      }),
    ).rejects.toThrow("processes one userId per mutation");
  });

  it("rejects combined user and orphan-summary residue cleanup", async () => {
    const { cleanupDeletedUserResidue } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await expect(
      cleanupDeletedUserResidue.handler(ctx as any, {
        serviceKey: "service_key",
        userIds: ["user_123"],
        deleteOrphanChatSummaries: true,
      }),
    ).rejects.toThrow("separate mutations");
  });

  it("keeps cleanup reads bounded and preserves chats until a later message batch", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables();
    tables.feedback = Array.from({ length: 101 }, (_, index) => ({
      _id: `feedback-user-${index}`,
      feedback_type: "positive",
    }));
    tables.messages = Array.from({ length: 101 }, (_, index) => ({
      _id: `message-user-${index}`,
      id: `msg-${index}`,
      chat_id: "chat-1",
      user_id: "user_123",
      role: "user",
      parts: [{ type: "text", text: "large message payload" }],
      feedback_id: `feedback-user-${index}`,
      update_time: index,
    }));
    // A fraud warning lifted long ago: read by the hold check, holds nothing.
    tables.user_suspensions[0] = {
      _id: "suspension-user",
      user_id: "user_123",
      status: "resolved",
      category: "early_fraud_warning",
      created_at: 1,
      updated_at: 1,
      resolved_at: 1,
    };
    const { ctx, readCounter } = createMockCtx(tables);

    const firstBatch = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    const firstBatchReads = readCounter.value;
    // Each batch also reads the account's hold records (one suspension and
    // one review here), so it deletes one message fewer.

    expect(firstBatch.hasMore).toBe(true);
    expect(
      tables.messages.filter((candidate) => candidate.user_id === "user_123"),
    ).toHaveLength(53);
    expect(tables.feedback).toHaveLength(53);
    expect(firstBatchReads).toBeLessThanOrEqual(100);
    expect(row(tables, "chats", "chat-doc")).toBeTruthy();

    const secondBatch = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    const secondBatchReads = readCounter.value - firstBatchReads;

    expect(secondBatch.hasMore).toBe(true);
    expect(
      tables.messages.filter((candidate) => candidate.user_id === "user_123"),
    ).toHaveLength(5);
    expect(tables.feedback).toHaveLength(5);
    expect(secondBatchReads).toBeLessThanOrEqual(100);
    expect(row(tables, "chats", "chat-doc")).toBeTruthy();

    const thirdBatch = await deleteAllUserDataByService.handler(ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    const thirdBatchReads =
      readCounter.value - firstBatchReads - secondBatchReads;

    expect(thirdBatch.hasMore).toBe(false);
    expect(
      tables.messages.filter((candidate) => candidate.user_id === "user_123"),
    ).toHaveLength(0);
    expect(tables.feedback).toHaveLength(0);
    expect(thirdBatchReads).toBeLessThanOrEqual(100);
    expect(row(tables, "chats", "chat-doc")).toBeUndefined();
  });

  it("dry-runs and then deletes a user's variant hunts in bounded batches", async () => {
    const { cleanupDeletedUserResidue, deleteAllUserDataByService } =
      await import("../userDeletion");
    const tables = seedTables();
    tables.finding_variant_hunts = [
      ...Array.from({ length: 150 }, (_, index) => ({
        _id: `hunt-user-${index}`,
        user_id: "user_123",
        chat_id: "chat-1",
        finding_id: "finding-1",
        assistant_message_id: `message-${index}`,
        started_at: index,
        candidates: [],
      })),
      {
        _id: "hunt-other",
        user_id: "user_other",
        chat_id: "chat-other-id",
        finding_id: "finding-other",
        assistant_message_id: "message-other",
        started_at: 1,
        candidates: [],
      },
    ];
    const { ctx, readCounter } = createMockCtx(tables);
    const userHunts = () =>
      tables.finding_variant_hunts.filter(
        (candidate) => candidate.user_id === "user_123",
      );

    const dryRun = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey: "service_key",
      userIds: ["user_123"],
    });
    expect(dryRun.deleted.finding_variant_hunts).toBeGreaterThan(0);
    expect(dryRun.hasMore).toBe(true);
    expect(userHunts()).toHaveLength(150);

    let previousReads = readCounter.value;
    let batches = 0;
    for (let done = false; !done && batches < 20; batches += 1) {
      const result = await deleteAllUserDataByService.handler(ctx as any, {
        serviceKey: "service_key",
        userId: "user_123",
      });
      // Hunts share the cleanup pass's document budget.
      expect(readCounter.value - previousReads).toBeLessThanOrEqual(100);
      previousReads = readCounter.value;
      done = !result.hasMore;
    }
    expect(batches).toBeGreaterThan(1);
    expect(userHunts()).toHaveLength(0);
    expect(row(tables, "finding_variant_hunts", "hunt-other")).toMatchObject({
      user_id: "user_other",
    });
  });

  it("drains large legacy scope records before dropping the only chat pointer", async () => {
    const { deleteAllUserDataByService, cleanupDeletedUserResidue } =
      await import("../userDeletion");
    const tables: Tables = {
      chats: [{ _id: "owner", id: "chat", user_id: "user_123" }],
      engagement_scope_events: [
        ...Array.from({ length: 10 }, (_, i) => ({
          _id: `event-${i}`,
          chat_id: "chat",
          source_text: "x".repeat(900 * 1024),
        })),
        { _id: "other-event", chat_id: "other" },
      ],
      engagement_scopes: [
        { _id: "scope", chat_id: "chat", user_id: "user_123" },
        { _id: "other-scope", chat_id: "other", user_id: "other-user" },
      ],
    };
    const { ctx, readCounter, deletedIds } = createMockCtx(tables);
    const serviceKey = "service_key";
    const preview = await cleanupDeletedUserResidue.handler(ctx as any, {
      serviceKey,
      userIds: ["user_123"],
      dryRun: true,
    });
    expect(preview.deleted.engagement_scope_events).toBeGreaterThan(0);
    expect(preview.hasMore).toBe(true);
    expect(readCounter.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(deletedIds).toHaveLength(0);
    let done = false;
    for (let pass = 0; pass < 10 && !done; pass++) {
      readCounter.bytes = 0;
      const result = await deleteAllUserDataByService.handler(ctx as any, {
        serviceKey,
        userId: "user_123",
      });
      // The fake charges a second read for each delete, on top of the
      // 4 MiB scan budget checked by the dry run above.
      expect(readCounter.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      if (tables.engagement_scope_events.length > 1) {
        expect(tables.chats).toHaveLength(1);
        expect(result.hasMore).toBe(true);
      }
      done = !result.hasMore;
    }
    expect(done).toBe(true);
    expect(tables.chats).toHaveLength(0);
    expect(tables.engagement_scope_events.map((row) => row._id)).toEqual([
      "other-event",
    ]);
    expect(tables.engagement_scopes.map((row) => row._id)).toEqual([
      "other-scope",
    ]);
    expect(deletedIds.indexOf("scope")).toBeLessThan(
      deletedIds.indexOf("owner"),
    );
  });

  it("makes progress deleting near-limit chats with stable ownership records", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const { getDocumentSize } = await import("convex/values");
    const chats = [0, 1].map((i) => {
      const chat = {
        _id: `chat${i}`,
        id: `chat${i}`,
        user_id: "user_123",
        title: "",
      };
      chat.title = "x".repeat(1024 * 1024 - 16 - getDocumentSize(chat));
      return chat;
    });
    const tables: Tables = {
      chats,
      chat_history_access: chats.map((chat) => ({
        _id: `access-${chat.id}`,
        chat_id: chat.id,
        user_id: chat.user_id,
      })),
    };
    const { ctx, readCounter } = createMockCtx(tables);
    let done = false;
    for (let pass = 0; pass < 5 && !done; pass++) {
      const previous = tables.chats.length;
      readCounter.bytes = 0;
      const result = await deleteAllUserDataByService.handler(ctx as any, {
        serviceKey: "service_key",
        userId: "user_123",
      });
      expect(readCounter.bytes).toBeLessThan(16 * 1024 * 1024);
      expect(tables.chats.length < previous || !result.hasMore).toBe(true);
      done = !result.hasMore;
    }
    expect(done).toBe(true);
    expect(tables.chats).toHaveLength(0);
    expect(tables.chat_history_access).toHaveLength(0);
  });

  it.each(["service", "residue"])(
    "bounds aggregate bytes and finishes large records through %s cleanup",
    async (entry) => {
      const { deleteAllUserDataByService, cleanupDeletedUserResidue } =
        await import("../userDeletion");
      const payload = "x".repeat(900 * 1024);
      const tables: Tables = {
        messages: Array.from({ length: 24 }, (_, i) => ({
          _id: `m${i}`,
          user_id: "user_123",
          chat_id: "chat",
          parts: [{ text: payload }],
          feedback_id: `f${i}`,
        })),
        feedback: Array.from({ length: 24 }, (_, i) => ({
          _id: `f${i}`,
          feedback_details: payload,
        })),
        chats: [
          {
            _id: "chat",
            id: "chat",
            user_id: "user_123",
            latest_summary_id: "legacy",
            title: payload,
          },
        ],
        chat_summaries: [
          { _id: "summary", chat_id: "chat", summary_text: payload },
          { _id: "legacy", chat_id: "legacy", summary_text: payload },
        ],
        subagent_messages: Array.from({ length: 6 }, (_, i) => ({
          _id: `sm${i}`,
          user_id: "user_123",
          parts: [{ text: payload }],
        })),
        subagent_runs: [
          { _id: "run", user_id: "user_123", objective: payload },
        ],
        notes: Array.from({ length: 6 }, (_, i) => ({
          _id: `n${i}`,
          user_id: "user_123",
          content: payload,
        })),
        usage_logs: Array.from({ length: 6 }, (_, i) => ({
          _id: `u${i}`,
          user_id: "user_123",
          content: payload,
        })),
      };
      const { ctx, readCounter, deletedIds } = createMockCtx(tables);
      let completed = false;
      let passes = 0;
      while (!completed && passes < 50) {
        readCounter.bytes = 0;
        const before = deletedIds.length;
        const result =
          entry === "service"
            ? await deleteAllUserDataByService.handler(ctx as any, {
                serviceKey: "service_key",
                userId: "user_123",
              })
            : await cleanupDeletedUserResidue.handler(ctx as any, {
                serviceKey: "service_key",
                userIds: ["user_123"],
                dryRun: false,
              });
        expect(readCounter.bytes).toBeLessThan(16 * 1024 * 1024);
        for (const feedback of tables.feedback) {
          expect(
            tables.messages.some(
              (message) => message.feedback_id === feedback._id,
            ),
          ).toBe(true);
        }
        if (
          tables.messages.length ||
          tables.subagent_messages.length ||
          tables.subagent_runs.length
        )
          expect(tables.chats).toHaveLength(1);
        expect(
          deletedIds.length > before ||
            Object.values(result.anonymized).some((n) => Number(n) > 0) ||
            !result.hasMore,
        ).toBe(true);
        completed = !result.hasMore;
        passes += 1;
      }
      expect(completed).toBe(true);
      expect(passes).toBeGreaterThan(1);
      for (const table of [
        "messages",
        "feedback",
        "chats",
        "chat_summaries",
        "subagent_messages",
        "subagent_runs",
        "notes",
      ])
        expect(tables[table]).toHaveLength(0);
      expect(tables.usage_logs.every((row) => row.user_id !== "user_123")).toBe(
        true,
      );
    },
  );

  it.each(["chat_summaries", "subagent_events", "subagent_work_items"])(
    "bounds orphan %s parent reads and preserves pagination",
    async (table) => {
      const { cleanupDeletedUserResidue } = await import("../userDeletion");
      const payload = "x".repeat(900 * 1024);
      const tables: Tables = {
        [table]: Array.from({ length: 12 }, (_, i) => ({
          _id: `row${i}`,
          chat_id: `c${i}`,
          subagent_id: `s${i}`,
          content: payload,
        })),
        chats: Array.from({ length: 12 }, (_, i) => ({
          _id: `c${i}`,
          id: `c${i}`,
          title: payload,
        })),
        subagent_runs: Array.from({ length: 12 }, (_, i) => ({
          _id: `s${i}`,
          subagent_id: `s${i}`,
          objective: payload,
        })),
      };
      const { ctx, readCounter } = createMockCtx(tables);
      let cursor: string | undefined;
      let scanned = 0;
      for (let i = 0; i < 3; i++) {
        readCounter.bytes = 0;
        const result = await cleanupDeletedUserResidue.handler(ctx as any, {
          serviceKey: "service_key",
          ...(table === "chat_summaries"
            ? { deleteOrphanChatSummaries: true }
            : { orphanSubagentTable: table }),
          orphanNumItems: 1000,
          orphanCursor: cursor,
        });
        expect(readCounter.bytes).toBeLessThan(16 * 1024 * 1024);
        scanned +=
          table === "chat_summaries"
            ? result.orphanChatSummariesScanned
            : result.orphanSubagentRowsScanned;
        cursor =
          table === "chat_summaries"
            ? result.orphanChatSummariesContinueCursor
            : result.orphanSubagentRowsContinueCursor;
        expect(result.hasMore).toBe(i < 2);
      }
      expect(scanned).toBe(12);
      expect(tables[table]).toHaveLength(12);
    },
  );

  it("rejects combining both orphan passes in one transaction", async () => {
    const { cleanupDeletedUserResidue } = await import("../userDeletion");
    const { ctx } = createMockCtx(seedTables());
    await expect(
      cleanupDeletedUserResidue.handler(ctx as any, {
        serviceKey: "service_key",
        deleteOrphanChatSummaries: true,
        orphanSubagentTable: "subagent_events",
      }),
    ).rejects.toThrow("separate mutation");
  });

  it("fails user deletion if S3 cleanup scheduling fails", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx, scheduler } = createMockCtx(tables);
    scheduler.runAfter.mockRejectedValueOnce(new Error("Scheduler error"));

    await expect(
      deleteAllUserDataByService.handler(ctx as any, {
        serviceKey: "service_key",
        userId: "user_123",
      }),
    ).rejects.toThrow("Scheduler error");

    expect(scheduler.runAfter).toHaveBeenCalledWith(
      0,
      "deleteTrackedS3Object",
      { deletionId: expect.any(String) },
    );
  });

  it("blocks authenticated clients from bypassing lifecycle-aware account deletion", async () => {
    const { deleteAllUserData } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);

    await expect(deleteAllUserData.handler(ctx as any, {})).rejects.toThrow(
      "use the secure account deletion endpoint",
    );

    expect(row(tables, "chats", "chat-doc")).toBeTruthy();
  });

  it("throws if the public mutation has no authenticated user", async () => {
    const { deleteAllUserData } = await import("../userDeletion");
    const tables = seedTables();
    const { ctx } = createMockCtx(tables);
    ctx.auth.getUserIdentity.mockResolvedValueOnce(null);

    await expect(deleteAllUserData.handler(ctx as any, {})).rejects.toThrow(
      "Unauthorized: User not authenticated",
    );
  });

  it("dry-runs chat-scoped and user-scoped agent tables without double-counting goals and preserves chats until drained", async () => {
    const { cleanupDeletedUserResidue, deleteAllUserDataByService } =
      await import("../userDeletion");
    const tables = seedTables();

    const dryRunCtx = createMockCtx(tables);
    const dryRunStats = await cleanupDeletedUserResidue.handler(
      dryRunCtx.ctx as any,
      {
        serviceKey: "service_key",
        userIds: ["user_123"],
        dryRun: true,
      },
    );
    expect(dryRunStats.deleted.model_history).toBe(1);
    expect(dryRunStats.deleted.agent_steers).toBe(1);
    expect(dryRunStats.deleted.queued_messages).toBe(1);
    // Exactly 2 goals: 1 chat-scoped + 1 user-scoped orphan (no double-count).
    expect(dryRunStats.deleted.agent_goals).toBe(2);
    expect(dryRunStats.deleted.agent_queue_settings).toBe(1);
    expect(dryRunStats.deleted.file_upload_reservations).toBe(1);

    // Seed many queued messages on the chat while keeping the other user's row
    // so the read budget runs out before the chat's child rows are drained,
    // proving the parent chat row stays intact and other users' rows survive.
    tables.queued_messages = [
      ...tables.queued_messages.filter((r) => r.user_id !== "user_123"),
      ...Array.from({ length: 120 }, (_, i) => ({
        _id: `queued-${i}`,
        chat_id: "chat-1",
        user_id: "user_123",
      })),
    ];
    const execCtx = createMockCtx(tables);
    const firstPass = await deleteAllUserDataByService.handler(
      execCtx.ctx as any,
      {
        serviceKey: "service_key",
        userId: "user_123",
      },
    );
    expect(firstPass.hasMore).toBe(true);
    expect(row(tables, "chats", "chat-doc")).toBeTruthy();

    let passes = 1;
    let stats = firstPass;
    while (stats.hasMore && passes < 10) {
      stats = await deleteAllUserDataByService.handler(execCtx.ctx as any, {
        serviceKey: "service_key",
        userId: "user_123",
      });
      passes++;
    }
    expect(stats.hasMore).toBe(false);
    expect(tables.queued_messages.map((r) => r._id)).toEqual(["queued-other"]);
    expect(tables.agent_steers.every((r) => r.user_id !== "user_123")).toBe(
      true,
    );
    expect(tables.model_history.every((r) => r.chat_id !== "chat-1")).toBe(
      true,
    );
    expect(tables.agent_goals.every((r) => r.userId !== "user_123")).toBe(true);
    expect(
      tables.agent_queue_settings.every((r) => r.user_id !== "user_123"),
    ).toBe(true);
    expect(
      tables.file_upload_reservations.every((r) => r.user_id !== "user_123"),
    ).toBe(true);
    expect(row(tables, "chats", "chat-doc")).toBeUndefined();
  });

  it("sweeps orphan file_upload_reservations only after deleteFiles releases file-linked reservations", async () => {
    const { deleteAllUserDataByService } = await import("../userDeletion");
    const tables = seedTables();
    // Attach one reservation to the user's file and leave a second reservation orphaned.
    tables.files[0].upload_reservation_id = "reservation-linked";
    tables.file_upload_reservations.push({
      _id: "reservation-linked",
      user_id: "user_123",
    });

    const mock = createMockCtx(tables);
    const originalDelete = mock.db.delete.getMockImplementation()!;
    // Mirror contentDeletionGuard + Convex missing-doc rejection: deleting a file
    // deletes its linked reservation, and deleting any missing id throws.
    mock.db.delete.mockImplementation(async (id: string) => {
      const existingFile = tables.files.find((f) => f._id === id);
      const existsAnywhere = Object.values(tables).some((rows) =>
        rows.some((r) => r._id === id),
      );
      if (!existsAnywhere) {
        throw new Error(`Deleting nonexistent document ${id}`);
      }
      if (existingFile?.upload_reservation_id) {
        await mock.db.delete(existingFile.upload_reservation_id);
      }
      return originalDelete(id);
    });

    const stats = await deleteAllUserDataByService.handler(mock.ctx as any, {
      serviceKey: "service_key",
      userId: "user_123",
    });
    expect(stats.hasMore).toBe(false);
    expect(stats.deleted.file_upload_reservations).toBe(2);
    expect(tables.file_upload_reservations.map((r) => r._id)).toEqual([
      "upload-res-other",
    ]);
    expect(
      mock.deletedIds.filter((id) => id === "reservation-linked"),
    ).toHaveLength(1);
    expect(
      mock.deletedIds.filter((id) => id === "upload-res-user"),
    ).toHaveLength(1);
  });

  it.each(["model_history", "agent_steers", "queued_messages"] as const)(
    "dry-runs and executes bounded orphan %s cleanup when owning chats are already gone",
    async (table) => {
      const { cleanupDeletedUserResidue } = await import("../userDeletion");
      const tables: Tables = {
        chats: [{ _id: "chat-live", id: "live-chat", user_id: "other_user" }],
        [table]: [
          { _id: "orphan-1", chat_id: "deleted-chat-1" },
          { _id: "live-1", chat_id: "live-chat" },
          { _id: "orphan-2", chat_id: "deleted-chat-2" },
          { _id: "orphan-3", chat_id: "deleted-chat-3" },
          { _id: "orphan-4", chat_id: "deleted-chat-4" },
          { _id: "orphan-5", chat_id: "deleted-chat-5" },
        ],
      };

      const dryRunCtx = createMockCtx(tables);
      const dryRun1 = await cleanupDeletedUserResidue.handler(
        dryRunCtx.ctx as any,
        {
          serviceKey: "service_key",
          orphanChatChildTable: table,
          orphanNumItems: 100,
          dryRun: true,
        },
      );
      expect(dryRun1.orphanChatChildRowsTable).toBe(table);
      expect(dryRun1.orphanChatChildRowsScanned).toBe(4);
      expect(dryRun1.orphanChatChildRowsDeleted).toBe(3);
      expect(dryRun1.hasMore).toBe(true);
      const dryRun2 = await cleanupDeletedUserResidue.handler(
        dryRunCtx.ctx as any,
        {
          serviceKey: "service_key",
          orphanChatChildTable: table,
          orphanCursor: dryRun1.orphanChatChildRowsContinueCursor,
          orphanNumItems: 100,
          dryRun: true,
        },
      );
      expect(dryRun2.orphanChatChildRowsScanned).toBe(2);
      expect(dryRun2.orphanChatChildRowsDeleted).toBe(2);
      expect(dryRun2.hasMore).toBe(false);
      expect(tables[table]).toHaveLength(6);

      const execCtx = createMockCtx(tables);
      // Execute sweeps until every orphan is deleted (re-querying from the
      // start in the offset-based mock because deletions shrink the array).
      const pass1 = await cleanupDeletedUserResidue.handler(
        execCtx.ctx as any,
        {
          serviceKey: "service_key",
          orphanChatChildTable: table,
          orphanNumItems: 100,
          dryRun: false,
        },
      );
      expect(pass1.orphanChatChildRowsDeleted).toBe(3);
      const pass2 = await cleanupDeletedUserResidue.handler(
        execCtx.ctx as any,
        {
          serviceKey: "service_key",
          orphanChatChildTable: table,
          orphanNumItems: 100,
          dryRun: false,
        },
      );
      expect(pass2.orphanChatChildRowsDeleted).toBe(2);
      expect(pass2.hasMore).toBe(false);
      expect(tables[table].map((r) => r._id)).toEqual(["live-1"]);
    },
  );

  it("refuses agent_queue_settings writes once a user deletion fence is active", async () => {
    const { saveQueuedMessageSettings } =
      await import("../lib/queuedMessageSettings");
    const tables: Tables = {
      user_deletion_fences: [{ _id: "fence-1", user_id: "user_123" }],
      agent_queue_settings: [],
    };
    const { ctx, db } = createMockCtx(tables);

    await saveQueuedMessageSettings(ctx as any, "user_123", {
      agentPermissionMode: "full_access",
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.patch).not.toHaveBeenCalled();
    expect(tables.agent_queue_settings).toEqual([]);
  });
});
