import {
  cleanPtyForUI,
  createPtyParserLogBudget,
  type PtyParserLogContext,
} from "../pty-output-formatter";
import { DEFAULT_PTY_COLS } from "../pty-session-manager";
import {
  SAVED_LOGIN_REDACTION,
  SavedLoginRedactor,
} from "@/lib/saved-logins/shared/redactor";

const LOG_CONTEXT: PtyParserLogContext = {
  service: "agent-long",
  environment: "test",
  request_id: "run_test",
  trigger_run_id: "run_test",
  chat_id: "chat_test",
  user_id: "user_test",
  session_id: "session_test",
};

describe("cleanPtyForUI", () => {
  it("keeps normal terminal output without emitting diagnostics", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();

    await expect(cleanPtyForUI("hello\r\nworld", LOG_CONTEXT)).resolves.toBe(
      "hello\nworld",
    );
    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("aggregates and caps repeated parser diagnostics without logging PTY content", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    const raw = `private-prefix${"\x7f".repeat(10_005)}private-suffix`;

    await expect(cleanPtyForUI(raw, LOG_CONTEXT)).resolves.toBe(
      "private-prefixprivate-suffix",
    );

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(warnSpy.mock.calls[0]?.[0] as string) as Record<
      string,
      unknown
    >;
    expect(payload).toMatchObject({
      level: "warn",
      event: "pty_xterm_diagnostics_aggregated",
      service: "agent-long",
      environment: "test",
      request_id: "run_test",
      trigger_run_id: "run_test",
      chat_id: "chat_test",
      user_id: "user_test",
      session_id: "session_test",
      reason: "xterm_parser_error",
      parser_error_count: 10_000,
      other_error_count: 0,
      diagnostic_count_capped: true,
      diagnostic_log_scope: "task_run",
      diagnostic_log_limit: null,
      input_bytes: Buffer.byteLength(raw, "utf8"),
      cleaned_output_chars: "private-prefixprivate-suffix".length,
    });
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain("private-prefix");
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain("private-suffix");

    warnSpy.mockRestore();
  });

  it("shares one diagnostic log budget across a durable task run", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    const context = {
      ...LOG_CONTEXT,
      log_budget: createPtyParserLogBudget(),
    };

    await cleanPtyForUI("\x7f", context);
    await cleanPtyForUI("\x7f\x7f", context);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warnSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      diagnostic_log_scope: "task_run",
      diagnostic_log_limit: 1,
      parser_error_count: 1,
    });
    expect(context.log_budget.remaining_logs).toBe(0);

    warnSpy.mockRestore();
  });

  it("redacts a saved value longer than DEFAULT_PTY_COLS before xterm wraps it", async () => {
    const longToken = `synthetic-jwt-${"A".repeat(DEFAULT_PTY_COLS + 30)}-tail99`;
    const redactor = new SavedLoginRedactor();
    redactor.add([longToken]);
    const redact = (text: string) => redactor.redact(text);

    // Without pre-wrap redaction, xterm splits the token across lines at DEFAULT_PTY_COLS.
    const unwrappedPlain = await cleanPtyForUI(
      `Authorization: Bearer ${longToken}\r\n`,
      LOG_CONTEXT,
    );
    expect(unwrappedPlain).toContain("\n");
    expect(redactor.redact(unwrappedPlain)).toContain("synthetic-jwt-");

    // With pre-wrap redaction, plain and ANSI-colored tokens > DEFAULT_PTY_COLS are masked cleanly.
    const cleanedPlain = await cleanPtyForUI(
      `Authorization: Bearer ${longToken}\r\n`,
      LOG_CONTEXT,
      redact,
    );
    expect(cleanedPlain).toBe(`Authorization: Bearer ${SAVED_LOGIN_REDACTION}`);
    expect(cleanedPlain).not.toContain("synthetic-jwt-");
    expect(cleanedPlain).not.toContain("-tail99");

    const splitAt = Math.floor(longToken.length / 2);
    const ansiRaw = `Bearer \x1b[32m${longToken.slice(0, splitAt)}\x1b[0m${longToken.slice(splitAt)}\r\n`;
    const cleanedAnsi = await cleanPtyForUI(ansiRaw, LOG_CONTEXT, redact);
    expect(cleanedAnsi).toBe(`Bearer ${SAVED_LOGIN_REDACTION}`);
    expect(cleanedAnsi).not.toContain("synthetic-jwt-");
    expect(cleanedAnsi).not.toContain("-tail99");
  });

  it("only calls untrimmed translateToString(false) on wrapped prefix lines during redaction", async () => {
    const { Terminal } = require("@xterm/headless") as {
      Terminal: new (opts: {
        cols: number;
        rows: number;
        allowProposedApi: boolean;
      }) => {
        buffer: {
          active: {
            getLine: (i: number) => {
              translateToString: (trimRight?: boolean) => string;
            };
          };
        };
        dispose: () => void;
      };
    };
    const probe = new Terminal({ cols: 80, rows: 5, allowProposedApi: true });
    const lineProto = Object.getPrototypeOf(probe.buffer.active.getLine(0)) as {
      translateToString: (trimRight?: boolean) => string;
    };
    probe.dispose();

    const spy = jest.spyOn(lineProto, "translateToString");
    try {
      // Plain output without redaction must never translate untrimmed lines.
      const plain = await cleanPtyForUI("alpha\r\nbeta\r\n日本語テスト\r\n");
      expect(plain).toBe("alpha\nbeta\n日本語テスト");
      const untrimmedPlainCalls = spy.mock.calls.filter(
        ([trimRight]) => trimRight === false,
      );
      expect(untrimmedPlainCalls).toHaveLength(0);

      // Unwrapped output with redaction also needs zero untrimmed translations.
      spy.mockClear();
      const redactor = new SavedLoginRedactor();
      const longToken = `synthetic-jwt-${"B".repeat(DEFAULT_PTY_COLS + 20)}-end99`;
      redactor.add([longToken]);
      const redact = (value: string) => redactor.redact(value);

      const unwrapped = await cleanPtyForUI(
        "short line 1\r\nshort line 2\r\n",
        LOG_CONTEXT,
        redact,
      );
      expect(unwrapped).toBe("short line 1\nshort line 2");
      expect(
        spy.mock.calls.filter(([trimRight]) => trimRight === false),
      ).toHaveLength(0);

      // Soft-wrapped output with redaction translates untrimmed only for wrapped prefix rows.
      spy.mockClear();
      const splitAt = Math.floor(longToken.length / 2);
      const wrapped = await cleanPtyForUI(
        `prefix\r\nToken: \x1b[32m${longToken.slice(0, splitAt)}\x1b[0m${longToken.slice(splitAt)}\r\nsuffix\r\n`,
        LOG_CONTEXT,
        redact,
      );
      expect(wrapped).toBe(`prefix\nToken: ${SAVED_LOGIN_REDACTION}\nsuffix`);
      const untrimmedWrappedCalls = spy.mock.calls.filter(
        ([trimRight]) => trimRight === false,
      );
      expect(untrimmedWrappedCalls.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
