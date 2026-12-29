import { OverlappingPublishes } from "./acknowledged-command-output";
import {
  CentrifugoPublishQueue,
  fragmentCentrifugoMessage,
  isCentrifugoPublishTimeout,
  RelayOutputOverflowError,
} from "./centrifugo-transport";

const TEXT_ENCODER = new TextEncoder();

function snapshotJsonValue(
  value: unknown,
  seen?: Set<object>,
  propertyKey = "",
): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    throw new TypeError("Do not know how to serialize a BigInt");
  }
  if (typeof value !== "object") {
    return undefined;
  }
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    if (propertyKey === "") {
      const serialized = JSON.stringify(value);
      return serialized === undefined ? undefined : JSON.parse(serialized);
    }
    const wrapper: Record<string, unknown> = {};
    Object.defineProperty(wrapper, propertyKey, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const parsed = JSON.parse(JSON.stringify(wrapper)) as Record<
      string,
      unknown
    >;
    return Object.prototype.hasOwnProperty.call(parsed, propertyKey)
      ? parsed[propertyKey]
      : undefined;
  }
  const activeSeen = seen ?? new Set<object>();
  if (activeSeen.has(value)) {
    throw new TypeError("Converting circular structure to JSON");
  }
  if (Array.isArray(value)) {
    activeSeen.add(value);
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      const cloned = snapshotJsonValue(value[i], activeSeen, String(i));
      out[i] = cloned === undefined ? null : cloned;
    }
    activeSeen.delete(value);
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : JSON.parse(serialized);
  }
  activeSeen.add(value);
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const cloned = snapshotJsonValue(
      (value as Record<string, unknown>)[key],
      activeSeen,
      key,
    );
    if (cloned === undefined) continue;
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[key] = cloned;
    }
  }
  activeSeen.delete(value);
  return out;
}
// Step up slowly inside the 35s default file_stat/remove/list deadline (polls at
// ~1s, 6s, 11s, 21s, 31s) before backing off to 20s and 30s for longer reads/writes.
const FILE_RESPONSE_ABSENT_BACKOFF_MS = [
  5_000, 5_000, 10_000, 10_000, 20_000, 30_000,
] as const;

type Message = Record<string, unknown>;
export type Operation = { kind: "command" | "file" | "pty"; id: string };
/** Client-side readiness step that rejected; never broker delivery or execution. */
export type OperationReadinessPhase =
  "subscription_ready" | "readiness_publish";
/**
 * Category of the rejection's own numeric `code` data property. Names follow the
 * relay client's public codes; they do not establish the physical cause, the
 * rejecting layer, delivery, non-execution or recovery.
 */
export type OperationReadinessRejectionCode =
  | "timeout"
  | "transport_closed"
  | "client_disconnected"
  | "client_closed"
  | "subscription_unsubscribed"
  | "transport_write_error"
  | "connection_closed"
  | "other_code"
  | "unavailable";
export type OperationReadinessFailure = Operation & {
  phase: OperationReadinessPhase;
  rejectionCode: OperationReadinessRejectionCode;
};

const REJECTION_CODES = new Map<number, OperationReadinessRejectionCode>([
  [1, "timeout"],
  [2, "transport_closed"],
  [3, "client_disconnected"],
  [4, "client_closed"],
  [7, "subscription_unsubscribed"],
  [10, "transport_write_error"],
  [11, "connection_closed"],
]);

/** Never invokes accessors or reads any other part of the rejection. */
function readinessRejectionCode(
  error: unknown,
): OperationReadinessRejectionCode {
  try {
    if (typeof error !== "object" || error === null) return "unavailable";
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    const code = descriptor && "value" in descriptor ? descriptor.value : null;
    if (
      typeof code !== "number" ||
      !Number.isInteger(code) ||
      code < 0 ||
      code > 65535
    )
      return "unavailable";
    return REJECTION_CODES.get(code) ?? "other_code";
  } catch {
    // A proxy trap may throw; the original rejection is still rethrown.
    return "unavailable";
  }
}

export function sandboxOperationChannel(
  userId: string,
  connectionId: string,
  kind: Operation["kind"],
  id: string,
): string {
  // Never accept a caller-supplied destination or Centrifugo channel syntax.
  for (const part of [userId, connectionId, id]) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(part))
      throw new Error("Invalid relay operation identity");
  }
  const channel = `sandbox:operation:${connectionId}:${kind}:${id}#${userId}`;
  if (channel.length > 255)
    throw new Error("Relay operation channel is too long");
  return channel;
}

function operation(message: Message): Operation | undefined {
  if (
    [message.commandId, message.requestId, message.sessionId].filter(
      (value) => typeof value === "string",
    ).length !== 1
  )
    return;
  if (typeof message.commandId === "string")
    return { kind: "command", id: message.commandId };
  if (typeof message.requestId === "string")
    return { kind: "file", id: message.requestId };
  if (typeof message.sessionId === "string")
    return { kind: "pty", id: message.sessionId };
}

const START_TYPES = new Set([
  "command",
  "file_stat",
  "file_read",
  "file_write",
  "file_append",
  "file_remove",
  "file_list",
  "pty_create",
]);
const CONTROL_TYPES = new Set([
  "command_cancel",
  "command_output_ack",
  "command_output_resume",
  "pty_input",
  "pty_resize",
  "pty_kill",
]);
const END_TYPES = new Set([
  "exit",
  "error",
  "file_ok",
  "file_error",
  "file_stat_result",
  "file_read_result",
  "file_list_result",
  "pty_exit",
  "pty_error",
]);

interface ChannelSubscription {
  subscribe(): unknown;
  unsubscribe(): unknown;
  removeAllListeners(): unknown;
  ready(timeout: number): Promise<void>;
  publish(data: unknown): Promise<unknown>;
  presence(): Promise<{
    clients: Record<string, { user: string; connInfo?: unknown }>;
  }>;
  on(event: "publication", handler: (ctx: { data: unknown }) => void): unknown;
  on(event: "error", handler: () => void): unknown;
}

type Route<S extends ChannelSubscription> = {
  subscription: S;
  publishFragment: (fragment: unknown) => Promise<void>;
  queue: CentrifugoPublishQueue;
  timer: ReturnType<typeof setTimeout>;
  retainCommandOutput?: boolean;
  retainFileResponse?: boolean;
  fileResponse?: {
    message: Message;
    bytes: number;
    attempts: number;
    absentPolls: number;
    timer?: ReturnType<typeof setTimeout>;
  };

  failed?: boolean;
};

type LegacyRoute = {
  timer: ReturnType<typeof setTimeout>;
  queue?: CentrifugoPublishQueue;
  publish?: (message: Message) => Promise<unknown>;
  failed?: boolean;
};

/** Owns client subscriptions for opted-in operations. Legacy requests stay on the connection channel. */
export class OperationChannelRouter<S extends ChannelSubscription> {
  private routes = new Map<string, Route<S>>();
  private closed = new Set<string>();
  private legacy = new Map<string, LegacyRoute>();
  private stopped = false;
  private retainedFileBytes = 0;
  /** Shared by the acknowledged output of every command on this connection. */
  readonly overlappingOutput = new OverlappingPublishes();

  constructor(
    private client: {
      newSubscription(channel: string): S;
      removeSubscription(subscription: S): unknown;
    },
    private userId: string,
    private connectionId: string,
    private readonly stopOutput?: (operation: Operation) => void,
    // Observation only: receives a code category, never the error, message or payload.
    private readonly onReadinessFailure?: (
      failure: OperationReadinessFailure,
    ) => void,
  ) {}

  private key(op: Operation): string {
    return `${op.kind}:${op.id}`;
  }

  private deadline(message: Message, op: Operation): number {
    // Allow the server's full one-hour PTY lifetime and a cleanup grace period.
    return op.kind === "pty"
      ? 65 * 60_000
      : (typeof message.timeout === "number" && Number.isFinite(message.timeout)
          ? Math.max(30_000, Math.min(message.timeout, 24 * 60 * 60_000))
          : 120_000) + 60_000;
  }

  /** Subscribe before executing. Repeated start publications never replay an operation. */
  async dispatch(
    value: unknown,
    handle: (message: Message) => void,
    canBufferControl: (message: Message) => boolean = () => true,
  ): Promise<void> {
    if (!value || typeof value !== "object") return;
    const message = value as Message;
    if (this.stopped || message.targetConnectionId !== this.connectionId)
      return;
    const op = operation(message);
    if (
      op &&
      START_TYPES.has(String(message.type)) &&
      (this.routes.has(this.key(op)) ||
        this.closed.has(this.key(op)) ||
        this.legacy.has(this.key(op)))
    )
      return;
    if (message.operationChannel !== true) {
      if (
        op &&
        (START_TYPES.has(String(message.type)) ||
          CONTROL_TYPES.has(String(message.type)))
      ) {
        const key = this.key(op);
        if (
          !this.legacy.has(key) &&
          !this.routes.has(key) &&
          !this.closed.has(key)
        ) {
          if (this.routes.size + this.legacy.size >= 100)
            throw new Error("Too many active relay operations");
          this.legacy.set(key, {
            timer: setTimeout(
              () => this.closeLegacy(key),
              this.deadline(message, op),
            ),
          });
        }
      }
      handle(message);
      return;
    }
    if (!op || !START_TYPES.has(String(message.type))) return;
    if (
      op.kind !==
      (message.type === "command"
        ? "command"
        : message.type === "pty_create"
          ? "pty"
          : "file")
    )
      return;
    const key = this.key(op);
    if (this.routes.size + this.legacy.size >= 100)
      throw new Error("Too many active relay operations");
    const subscription = this.client.newSubscription(
      sandboxOperationChannel(this.userId, this.connectionId, op.kind, op.id),
    );
    // The queue replaces a non-Error rejection, dropping its code, so the
    // category of the last rejected readiness publish is recorded beforehand.
    let publishRejection: OperationReadinessRejectionCode = "unavailable";
    const publishFragment = async (fragment: unknown) => {
      // An exit can close this route while a cancellation ACK is queued
      // behind it. Treat queued late replies like publish() treats replies
      // arriving after close: discard them, never fall back to a shared
      // channel. Actual subscription.publish failures still propagate.
      if (this.stopped || this.routes.get(key) !== route) return;
      try {
        await subscription.publish(fragment);
      } catch (error) {
        const type = (fragment as Message).type;
        if (type === "operation_ready" && this.onReadinessFailure)
          publishRejection = readinessRejectionCode(error);
        // Readiness and terminal controls are idempotent by operation ID. Never replay output
        // chunks, fragments, or execution requests after uncertain delivery.
        if (
          !isCentrifugoPublishTimeout(error) ||
          (type !== "exit" &&
            type !== "command_cancel_result" &&
            type !== "operation_ready")
        )
          throw error;
        if (this.stopped || this.routes.get(key) !== route) return;
        try {
          await subscription.publish(fragment);
        } catch (retryError) {
          if (type === "operation_ready" && this.onReadinessFailure)
            publishRejection = readinessRejectionCode(retryError);
          throw retryError;
        }
      }
    };
    const route: Route<S> = {
      subscription,
      publishFragment,
      queue: new CentrifugoPublishQueue(publishFragment),
      timer: setTimeout(() => this.close(key), this.deadline(message, op)),
      retainFileResponse:
        op.kind === "file" && message.fileResponseAck === true,
    };
    this.routes.set(key, route);
    let started = false;
    const pendingControls: Message[] = [];
    subscription.on("publication", ({ data }) => {
      // Ongoing controls are small direct messages. Do not reassemble our own
      // large response fragments echoed to the publishing subscriber.
      const control =
        data && typeof data === "object" ? (data as Message) : null;
      if (
        control?.type === "file_response_ack" &&
        control.targetConnectionId === this.connectionId &&
        control.requestId === op.id &&
        op.kind === "file" &&
        this.routes.get(key) === route &&
        route.fileResponse
      ) {
        this.close(key);
        return;
      }
      if (
        !control ||
        control.targetConnectionId !== this.connectionId ||
        !CONTROL_TYPES.has(String(control.type))
      )
        return;
      const target = operation(control);
      if (
        target &&
        this.key(target) === key &&
        this.routes.get(key) === route &&
        (op.kind === "command"
          ? [
              "command_cancel",
              "command_output_ack",
              "command_output_resume",
            ].includes(String(control.type))
          : op.kind === "pty" && String(control.type).startsWith("pty_"))
      ) {
        if (started) handle(control);
        else if (pendingControls.length < 32 && canBufferControl(control))
          pendingControls.push(control);
      }
    });
    subscription.on("error", () => {
      /* readiness/publish failures propagate to the operation */
    });
    subscription.subscribe();
    let phase: OperationReadinessPhase | undefined = "subscription_ready";
    try {
      await subscription.ready(5000);
      if (this.stopped || this.routes.get(key) !== route) return;
      phase = "readiness_publish";
      await route.queue.publish({
        type: "operation_ready",
        [`${op.kind === "file" ? "request" : op.kind === "pty" ? "session" : "command"}Id`]:
          op.id,
      });
      phase = undefined;
      if (!this.stopped && this.routes.get(key) === route) {
        handle(message);
        started = true;
        for (const control of pendingControls) {
          if (this.routes.get(key) !== route) break;
          handle(control);
        }
        pendingControls.length = 0;
      }
    } catch (error) {
      // A rejection caused by stop() or route teardown is not a readiness failure.
      if (phase && !this.stopped && this.routes.get(key) === route) {
        try {
          this.onReadinessFailure?.({
            kind: op.kind,
            id: op.id,
            phase,
            rejectionCode:
              phase === "readiness_publish"
                ? publishRejection
                : readinessRejectionCode(error),
          });
        } catch {
          // Diagnostics must not change cleanup or the rejected error.
        }
      }
      this.close(key);
      throw error;
    }
  }

  /** Desktop opts in only after recognizing the requested output protocol. */
  retainCommandOutput(commandId: string): boolean {
    const route = this.routes.get(this.key({ kind: "command", id: commandId }));
    if (!route || this.stopped) return false;
    route.retainCommandOutput = true;
    return true;
  }

  closeCommand(commandId: string): void {
    this.close(this.key({ kind: "command", id: commandId }));
  }

  /** Broker acceptance alone cannot deliver buffered output to an absent receiver. */
  async hasCommandReceiver(commandId: string): Promise<boolean> {
    const key = this.key({ kind: "command", id: commandId });
    const route = this.routes.get(key);
    // Legacy channels are shared by multiple operations, so their presence
    // cannot establish whether this command's receiver is subscribed.
    if (!route) return this.legacy.has(key);
    const presence = await route.subscription.presence();
    if (this.stopped || this.routes.get(key) !== route) return false;
    return Object.values(presence.clients).some((client) => {
      const info = client.connInfo;
      const connectionId =
        info && typeof info === "object" && "connectionId" in info
          ? info.connectionId
          : undefined;
      return client.user === this.userId && connectionId !== this.connectionId;
    });
  }

  /** Publish only for requests accepted by this connection; late/unknown output is discarded. */
  async publish(
    message: Message,
    publishLegacy: (message: Message) => Promise<unknown> = async () => {},
  ): Promise<void> {
    if (this.stopped) return;
    const op = operation(message);
    if (!op) return;
    const key = this.key(op);
    const route = this.routes.get(key);
    const legacy = this.legacy.get(key);
    if (route?.failed || legacy?.failed) return;
    if (
      route?.retainFileResponse &&
      op.kind === "file" &&
      END_TYPES.has(String(message.type))
    ) {
      // Freeze the first completed outcome. Publication failure must never turn
      // a successful filesystem mutation into a different file_error response.
      if (route.fileResponse) return;
      const snapshot = snapshotJsonValue(message) as Message;
      const serialized = JSON.stringify(snapshot);
      const bytes = TEXT_ENCODER.encode(serialized).byteLength;
      if (bytes + this.retainedFileBytes > 4 * 1024 * 1024) {
        this.failOutput(message, publishLegacy);
        throw new RelayOutputOverflowError();
      }
      route.fileResponse = {
        message: snapshot,
        bytes,
        attempts: 0,
        absentPolls: 0,
      };
      this.retainedFileBytes += bytes;
      await this.sendFileResponse(key, route);
      return;
    }
    try {
      if (route?.retainCommandOutput && message.outputProtocol === "ack-v1") {
        // The sender bounds how many of these are in flight, and the receiver
        // checks their sequence, so they need not wait for each other here.
        await Promise.all(
          fragmentCentrifugoMessage(message).map(route.publishFragment),
        );
      } else if (route) {
        await route.queue.publish(message);
        if (END_TYPES.has(String(message.type)) && !route.retainCommandOutput)
          this.close(key);
      } else if (legacy) {
        // Legacy operations share a channel, not a backlog: one noisy producer
        // must not consume another operation's output or cancellation budget.
        legacy.publish = publishLegacy;
        legacy.queue ??= new CentrifugoPublishQueue(async (fragment) => {
          if (this.stopped || this.legacy.get(key) !== legacy || legacy.failed)
            return;
          await publishLegacy(fragment as Message);
        });
        await legacy.queue.publish(message);
        if (END_TYPES.has(String(message.type))) this.closeLegacy(key);
      }
    } catch (error) {
      if (error instanceof RelayOutputOverflowError) {
        this.failOutput(message, publishLegacy);
      }
      throw error;
    }
  }

  private async sendFileResponse(key: string, route: Route<S>): Promise<void> {
    if (this.stopped || this.routes.get(key) !== route || !route.fileResponse)
      return;
    const response = route.fileResponse;
    let receiverAbsent = false;
    try {
      if (response.attempts++ > 0) {
        const presence = await route.subscription.presence();
        if (
          !Object.values(presence.clients).some((client) => {
            const info = client.connInfo;
            return (
              client.user === this.userId &&
              !(
                info &&
                typeof info === "object" &&
                "connectionId" in info &&
                info.connectionId === this.connectionId
              )
            );
          })
        ) {
          receiverAbsent = true;
          response.absentPolls++;
          return;
        }
        response.absentPolls = 0;
      }
      if (
        this.stopped ||
        this.routes.get(key) !== route ||
        route.fileResponse !== response
      )
        return;
      await route.queue.publish(response.message);
    } catch (error) {
      if (error instanceof RelayOutputOverflowError) {
        this.failOutput(response.message);
        throw error;
      }
      // Retain the response through temporary disconnects or lost broker ACKs.
      // The receiver deduplicates by requestId; the filesystem is never replayed.
    } finally {
      if (
        !this.stopped &&
        !route.failed &&
        this.routes.get(key) === route &&
        route.fileResponse
      ) {
        // Even a successful broker publish can miss a disconnected receiver. Retry
        // until its explicit ACK or the original operation deadline releases state.
        const delay = receiverAbsent
          ? FILE_RESPONSE_ABSENT_BACKOFF_MS[
              Math.min(
                route.fileResponse.absentPolls - 1,
                FILE_RESPONSE_ABSENT_BACKOFF_MS.length - 1,
              )
            ]
          : Math.min(
              5000,
              1000 * 2 ** Math.min(route.fileResponse.attempts - 1, 3),
            );
        route.fileResponse.timer = setTimeout(() => {
          // Permanent failures are reported by failOutput; timer callers have
          // no original publisher awaiting their rejection.
          void this.sendFileResponse(key, route).catch(() => {});
        }, delay);
      }
    }
  }

  /** Discard incomplete output and send one terminal failure outside the full queue. */
  failOutput(
    message: Message,
    publishLegacy: (message: Message) => Promise<unknown> = async () => {},
  ): void {
    const op = operation(message);
    if (!op || this.stopped) return;
    const key = this.key(op);
    const route = this.routes.get(key);
    const legacy = this.legacy.get(key);
    const target = route ?? legacy;
    if (!target || target.failed) return;
    target.failed = true;
    const error = new RelayOutputOverflowError();
    target.queue?.close(error);
    // Stop producers independently of broker acknowledgement. The callback
    // never waits for the output queue, and subsequent success exits are ignored.
    try {
      this.stopOutput?.(op);
    } catch {
      // Cleanup failure must not prevent reporting incomplete output.
      console.error("Relay output overflow cleanup failed");
    }
    const failure = {
      type:
        op.kind === "pty"
          ? "pty_error"
          : op.kind === "file"
            ? "file_error"
            : "error",
      [op.kind === "pty"
        ? "sessionId"
        : op.kind === "file"
          ? "requestId"
          : "commandId"]: op.id,
      message: error.message,
    };
    const publish = route
      ? (value: Message) => route.subscription.publish(value)
      : (legacy?.publish ?? publishLegacy);
    // An unavailable relay can also lose the failure notice; the receiver's
    // existing disconnect/deadline handling remains authoritative in that case.
    void Promise.resolve()
      .then(() => publish(failure))
      .catch(() => {})
      .finally(() => {
        if (route) this.close(key);
        else this.closeLegacy(key);
      });
  }

  private closeLegacy(key: string): void {
    const route = this.legacy.get(key);
    clearTimeout(route?.timer);
    route?.queue?.close();
    this.legacy.delete(key);
    this.rememberClosed(key);
  }

  private rememberClosed(key: string): void {
    this.closed.add(key);
    // Bound duplicate-start history. Unknown responses still cannot fall back.
    if (this.closed.size > 4096)
      this.closed.delete(this.closed.values().next().value!);
  }

  private close(key: string): void {
    const route = this.routes.get(key);
    if (!route) return;
    route.queue.close();
    if (route.fileResponse) {
      clearTimeout(route.fileResponse.timer);
      this.retainedFileBytes -= route.fileResponse.bytes;
      route.fileResponse = undefined;
    }
    this.routes.delete(key);
    this.rememberClosed(key);
    clearTimeout(route.timer);
    route.subscription.unsubscribe();
    route.subscription.removeAllListeners();
    this.client.removeSubscription(route.subscription);
  }

  stop(): void {
    this.stopped = true;
    for (const key of this.routes.keys()) this.close(key);
    for (const key of this.legacy.keys()) this.closeLegacy(key);
    this.closed.clear();
  }
}
