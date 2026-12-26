/** Runs an effect of the connect now, or holds it while no tool has asked. */
export type EmitConnectionEffect = (effect: () => void) => void;

/**
 * A cloud connect started before any tool needed it. Everything the run would
 * see from it (usage tracking, boot info, a connection error) is held until a
 * tool takes the connection, and never happens if no tool does.
 */
export class EarlyCloudConnection {
  private readonly startedAt = Date.now();
  private settledAt?: number;
  private toolAskedAt?: number;
  private taken = false;
  private dropped?: Promise<void>;
  private readonly held: Array<() => void> = [];
  /** Never rejects: the original failure waits here for the first tool. */
  private readonly settled: Promise<{ error: unknown } | undefined>;

  constructor(connect: (emit: EmitConnectionEffect) => Promise<unknown>) {
    this.settled = connect((effect) => {
      if (this.taken) effect();
      else this.held.push(effect);
    })
      .then(
        () => undefined,
        (error: unknown) => ({ error }),
      )
      .finally(() => {
        this.settledAt = Date.now();
      });
  }

  /** Waits for the connect on behalf of a tool; a stopped run ends the wait. */
  async outcome(signal?: AbortSignal): Promise<{ error: unknown } | undefined> {
    this.toolAskedAt ??= Date.now();
    signal?.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        this.settled,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal?.reason);
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  /** A tool now owns the connection: let the held effects happen, in order. */
  take(): void {
    this.taken = true;
    for (const effect of this.held.splice(0)) effect();
  }

  /** The run ended without a tool taking it; `end` runs once it settles. */
  drop(end: (failed: boolean) => Promise<void>): Promise<void> {
    this.dropped ??= this.settled.then((failure) =>
      this.taken ? undefined : end(failure !== undefined),
    );
    return this.dropped;
  }

  timing() {
    return {
      input_start_to_connected_ms:
        this.settledAt && this.settledAt - this.startedAt,
      input_start_to_tool_start_ms:
        this.toolAskedAt && this.toolAskedAt - this.startedAt,
      input_start_to_tool_ready_ms:
        this.toolAskedAt && Date.now() - this.startedAt,
    };
  }
}
