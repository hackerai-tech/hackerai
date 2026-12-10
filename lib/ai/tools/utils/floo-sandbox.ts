/**
 * Floo cloud sandbox provider: an alternative to the E2B cloud sandbox,
 * behind the same {@link CommonSandboxInterface} the E2B and Centrifugo
 * transports satisfy (see sandbox-types.ts).
 *
 * Floo sandboxes are reached over the Floo sandbox API, the HTTPS wire the
 * official `floo-sandbox` Python SDK speaks: one POST per call to
 * `<apiUrl>/v1/sandbox/<call>`, authorized with `Authorization: Bearer <key>`
 * and a `Floo-Sandbox-Wire: 1` header. A message body is one line of JSON
 * (the call's arguments) followed by the raw bytes the call carries; the
 * answer comes back in the same shape. This module implements that wire
 * directly, so no Python sidecar is needed. Call names, argument fields and
 * answer fields mirror the Python SDK (floo_sandbox 0.2.0): `app`, `image`,
 * `create`, `run`, `output`, `stdin`, `kill`, `forget`, `read`, `write`,
 * `children`, `remove`, `tunnels`, `terminate`.
 *
 * Configuration follows the SDK's environment pattern, with FLOO_KEY as the
 * primary name in this repo: FLOO_KEY (or FLOO_API_KEY, the name the Python
 * SDK reads), optional FLOO_API_URL (default https://api.getfloo.com) and
 * optional FLOO_ORG_ID (sent as the X-Floo-Org-Id header).
 *
 * Deliberate simplifications versus the Python SDK, to verify with a live
 * key before this provider carries production workspaces: each call is made
 * once (the SDK retries calls through host restarts and room waits), and
 * `commands.run` supports streaming callbacks, stdin and abort via the
 * `kill` call, but not PTY sessions.
 */

export interface FlooSandboxConfig {
  apiKey: string;
  apiUrl: string;
  orgId?: string;
}

/** Read the Floo sandbox configuration, or null when no key is configured. */
export function getFlooSandboxConfig(
  env: NodeJS.ProcessEnv = process.env,
): FlooSandboxConfig | null {
  const apiKey = env.FLOO_KEY?.trim() || env.FLOO_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    apiUrl: (env.FLOO_API_URL?.trim() || "https://api.getfloo.com").replace(
      /\/+$/,
      "",
    ),
    orgId: env.FLOO_ORG_ID?.trim() || undefined,
  };
}

export function requireFlooSandboxConfig(
  env: NodeJS.ProcessEnv = process.env,
): FlooSandboxConfig {
  const config = getFlooSandboxConfig(env);
  if (!config)
    throw new Error(
      "Floo sandbox is not configured: set FLOO_KEY (or FLOO_API_KEY)",
    );
  return config;
}

export class FlooSandboxError extends Error {
  /** The error kind the service raised, when it named one. */
  readonly raised?: string;

  constructor(message: string, raised?: string) {
    super(message);
    this.name = "FlooSandboxError";
    this.raised = raised;
  }
}

type FlooAnswer = Record<string, unknown>;

/** How long one output call waits for a command to print or end (seconds). */
const OUTPUT_WAIT_SECONDS = 20;
/** Bound for one HTTP request; longer than any single call's wait. */
const REQUEST_TIMEOUT_MS = 65_000;

/**
 * Client for the Floo sandbox API. One instance per configuration; calls are
 * independent HTTPS requests, as in the Python SDK's public path.
 */
export class FlooSandboxClient {
  constructor(private readonly config: FlooSandboxConfig) {}

  /**
   * Make one sandbox call. `payload` is the raw bytes the call carries
   * (a file's content for `write`, stdin bytes for `stdin`).
   */
  async call(
    name: string,
    args: FlooAnswer = {},
    payload: Uint8Array = new Uint8Array(),
  ): Promise<{ answer: FlooAnswer; data: Uint8Array }> {
    const body = Buffer.concat([
      Buffer.from(`${JSON.stringify(args)}\n`, "utf8"),
      Buffer.from(payload),
    ]);
    let response: Response;
    try {
      response = await fetch(`${this.config.apiUrl}/v1/sandbox/${name}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/octet-stream",
          "Floo-Sandbox-Wire": "1",
          ...(this.config.orgId
            ? { "X-Floo-Org-Id": this.config.orgId }
            : {}),
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new FlooSandboxError(
        `Floo sandbox call "${name}" did not reach the service: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const raw = Buffer.from(await response.arrayBuffer());
    const newline = raw.indexOf(0x0a);
    let answer: FlooAnswer = {};
    let data: Uint8Array = raw;
    if (newline >= 0) {
      try {
        const parsed: unknown = JSON.parse(
          raw.subarray(0, newline).toString("utf8"),
        );
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          answer = parsed as FlooAnswer;
          data = raw.subarray(newline + 1);
        }
      } catch {
        // A body that is not a wire message is reported below by status.
      }
    }
    if (typeof answer.error === "object" && answer.error !== null) {
      const error = answer.error as FlooAnswer;
      const message =
        typeof error.message === "string"
          ? error.message
          : `Floo sandbox call "${name}" failed`;
      throw new FlooSandboxError(
        message,
        typeof error.raised === "string" ? error.raised : undefined,
      );
    }
    if (!response.ok) {
      throw new FlooSandboxError(
        response.status === 401 || response.status === 403
          ? "Floo sandbox refused the configured API key"
          : `Floo sandbox call "${name}" failed with HTTP ${response.status}`,
      );
    }
    return { answer, data };
  }

  /** Return the id of the named Floo app, creating it when asked to. */
  async appId(name: string, createIfMissing = true): Promise<string> {
    const { answer } = await this.call("app", {
      name,
      create_if_missing: createIfMissing,
    });
    if (typeof answer.app_id !== "string")
      throw new FlooSandboxError("Floo app lookup answer made no sense");
    return answer.app_id;
  }

  /**
   * Build the image a Dockerfile describes, waiting until it is built.
   * The first build takes minutes; no single call waits that long, so this
   * polls the `image` call exactly as the Python SDK does.
   */
  async buildImage(dockerfile: string): Promise<void> {
    for (;;) {
      const { answer } = await this.call("image", {
        dockerfile,
        seconds: OUTPUT_WAIT_SECONDS,
      });
      if (answer.built === true) return;
      if (typeof answer.built !== "boolean")
        throw new FlooSandboxError("Floo image answer made no sense");
    }
  }
}

export interface FlooSandboxCreateOptions {
  /** Dockerfile text for the sandbox image (see floo/template.ts). */
  dockerfile: string;
  /** Floo app that owns the sandbox. Defaults to "terminal-agent-sandbox". */
  appName?: string;
  /** Sandbox lifetime in seconds. Defaults to 300, as in the Python SDK. */
  timeoutSeconds?: number;
  /** Environment variables every command in the sandbox runs with. */
  env?: Record<string, string>;
  /** Ports Floo gives a public tunnel to; read them back with getHost. */
  ports?: number[];
}

/**
 * One Floo sandbox: its files, the commands run in it, and its end.
 * Satisfies CommonSandboxInterface (sandbox-types.ts), like the E2B and
 * Centrifugo transports.
 */
export class FlooSandbox {
  readonly sandboxKind = "floo" as const;

  constructor(
    private readonly client: FlooSandboxClient,
    readonly sandboxId: string,
  ) {}

  /** Start a sandbox on the template image and return it. */
  static async create(
    config: FlooSandboxConfig,
    options: FlooSandboxCreateOptions,
  ): Promise<FlooSandbox> {
    const client = new FlooSandboxClient(config);
    const appId = await client.appId(
      options.appName ?? "terminal-agent-sandbox",
    );
    await client.buildImage(options.dockerfile);
    const { answer } = await client.call("create", {
      app_id: appId,
      timeout: options.timeoutSeconds ?? 300,
      dockerfile: options.dockerfile,
      ...(options.env ? { env: options.env } : {}),
      ...(options.ports?.length ? { ports: options.ports } : {}),
    });
    if (typeof answer.sandbox_id !== "string")
      throw new FlooSandboxError("Floo create answer made no sense");
    return new FlooSandbox(client, answer.sandbox_id);
  }

  /** Stand in for the sandbox with this id, running or finished. */
  static connect(
    config: FlooSandboxConfig,
    sandboxId: string,
  ): FlooSandbox {
    return new FlooSandbox(new FlooSandboxClient(config), sandboxId);
  }

  private sessionCall(
    name: string,
    args: FlooAnswer = {},
    payload: Uint8Array = new Uint8Array(),
  ) {
    return this.client.call(
      name,
      { sandbox_id: this.sandboxId, ...args },
      payload,
    );
  }

  readonly commands = {
    run: async (
      command: string,
      opts?: {
        envVars?: Record<string, string>;
        cwd?: string;
        timeoutMs?: number;
        background?: boolean;
        onStdout?: (data: string) => void;
        onStderr?: (data: string) => void;
        displayName?: string;
        stdin?: string | Buffer;
        signal?: AbortSignal;
      },
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
      // Floo runs an argv list; bash -lc gives the shell-string semantics
      // E2B's commands.run (and this repo's callers) expect.
      const started = await this.sessionCall("run", {
        args: ["bash", "-lc", command],
        workdir: opts?.cwd ?? null,
        env: opts?.envVars ?? {},
        timeout:
          opts?.timeoutMs === undefined ? null : opts.timeoutMs / 1000,
      });
      const processId = started.answer.process_id;
      if (typeof processId !== "string")
        throw new FlooSandboxError("Floo run answer made no sense");

      let stdout = "";
      let stderr = "";
      const takeChunks = (
        answer: FlooAnswer,
        data: Uint8Array,
        taken: number,
      ): number => {
        const chunks = answer.chunks;
        if (!Array.isArray(chunks))
          throw new FlooSandboxError("Floo output answer made no sense");
        let offset = 0;
        for (const chunk of chunks) {
          if (
            !Array.isArray(chunk) ||
            (chunk[0] !== 1 && chunk[0] !== 2) ||
            typeof chunk[1] !== "number"
          )
            throw new FlooSandboxError("Floo output answer made no sense");
          const text = Buffer.from(
            data.subarray(offset, offset + chunk[1]),
          ).toString("utf8");
          offset += chunk[1];
          if (chunk[0] === 1) {
            stdout += text;
            opts?.onStdout?.(text);
          } else {
            stderr += text;
            opts?.onStderr?.(text);
          }
        }
        const after = answer.after;
        return (typeof after === "number" && after >= taken ? after : taken) +
          chunks.length;
      };

      let taken = takeChunks(started.answer, started.data, 0);
      let ended = started.answer.ended === true;
      let last = started.answer;

      if (!ended && opts?.stdin !== undefined) {
        const bytes =
          typeof opts.stdin === "string"
            ? Buffer.from(opts.stdin, "utf8")
            : opts.stdin;
        await this.sessionCall("stdin", { process_id: processId }, bytes);
        await this.sessionCall("stdin", { process_id: processId, end: true });
      }

      if (!ended && opts?.background) {
        // Detach: drain the output so the service can drop it, as the
        // Python SDK's reader thread does, but hand nothing more back.
        void (async () => {
          try {
            let answer = last;
            while (answer.ended !== true) {
              const next = await this.sessionCall("output", {
                process_id: processId,
                after: taken,
                seconds: OUTPUT_WAIT_SECONDS,
              });
              taken = takeChunks(next.answer, next.data, taken);
              answer = next.answer;
            }
          } catch {
            // A detached command's lost output has no reader to report to.
          } finally {
            await this.sessionCall("forget", {
              process_id: processId,
            }).catch(() => undefined);
          }
        })();
        return { stdout: "", stderr: "", exitCode: 0 };
      }

      const onAbort = () => {
        void this.sessionCall("kill", { process_id: processId }).catch(
          () => undefined,
        );
      };
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (!ended) {
          if (opts?.signal?.aborted)
            throw new FlooSandboxError("Floo command run was aborted");
          const next = await this.sessionCall("output", {
            process_id: processId,
            after: taken,
            seconds: OUTPUT_WAIT_SECONDS,
          });
          taken = takeChunks(next.answer, next.data, taken);
          last = next.answer;
          ended = next.answer.ended === true;
        }
      } finally {
        opts?.signal?.removeEventListener("abort", onAbort);
        await this.sessionCall("forget", { process_id: processId }).catch(
          () => undefined,
        );
      }
      if (typeof last.returncode !== "number")
        throw new FlooSandboxError(
          "Floo command ended without an exit code (its output was lost)",
        );
      return { stdout, stderr, exitCode: last.returncode };
    },
  };

  readonly files = {
    write: async (path: string, content: string | Buffer): Promise<void> => {
      const bytes =
        typeof content === "string" ? Buffer.from(content, "utf8") : content;
      await this.sessionCall("write", { path, mode: null }, bytes);
    },
    read: async (path: string): Promise<string> => {
      const { data } = await this.sessionCall("read", { path });
      return Buffer.from(data).toString("utf8");
    },
    remove: async (path: string): Promise<void> => {
      await this.sessionCall("remove", { path, recursive: true });
    },
    list: async (path: string): Promise<{ name: string }[]> => {
      const { answer } = await this.sessionCall("children", { path });
      if (
        typeof answer.children !== "object" ||
        answer.children === null ||
        Array.isArray(answer.children)
      )
        throw new FlooSandboxError("Floo children answer made no sense");
      return Object.keys(answer.children).map((name) => ({ name }));
    },
  };

  /** Public host of the tunnel Floo gave `port` at creation time. */
  async getHost(port: number): Promise<string> {
    const { answer } = await this.sessionCall("tunnels");
    const tunnels = answer.tunnels;
    if (typeof tunnels !== "object" || tunnels === null)
      throw new FlooSandboxError("Floo tunnels answer made no sense");
    const tunnel = (tunnels as FlooAnswer)[String(port)];
    if (
      typeof tunnel !== "object" ||
      tunnel === null ||
      typeof (tunnel as FlooAnswer).host !== "string"
    )
      throw new FlooSandboxError(
        `Floo sandbox ${this.sandboxId} has no tunnel for port ${port}; ` +
          "declare the port in the create options to get one",
      );
    return (tunnel as FlooAnswer).host as string;
  }

  /** End the sandbox now. */
  async close(): Promise<void> {
    await this.sessionCall("terminate");
  }
}
