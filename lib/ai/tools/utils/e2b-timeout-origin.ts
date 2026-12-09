import { TimeoutError } from "@e2b/code-interpreter";
import { unwrapE2BUnreachableError } from "@/lib/ai/tools/utils/e2b-errors";

/**
 * The pinned E2B SDK's own static texts, each appended after ": " to a private
 * transport message when it constructs a TimeoutError. Only these exact
 * endings are compared; the prefix is never parsed or emitted.
 */
const SDK_TIMEOUT_SUFFIXES = {
  // ConnectRPC DeadlineExceeded: the request's own command execution deadline.
  rpc_deadline: [
    ": This error is likely due to exceeding 'timeoutMs' — the total time a long running request (like command execution or directory watch) can be active. It can be modified by passing 'timeoutMs' when making the request. Use '0' to disable the timeout.",
  ],
  // ConnectRPC Canceled: the SDK's requestTimeoutMs hint.
  rpc_canceled: [
    ": This error is likely due to exceeding 'requestTimeoutMs'. You can pass the request timeout value as an option when making the request.",
  ],
  // ConnectRPC Unavailable or HTTP 502 from the proxy in front of the sandbox:
  // not found, agent port closed, or another proxy message.
  sandbox_unavailable: [
    ": The sandbox was killed or reached its timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout.",
    ": The sandbox is running but envd inside it could not be reached (e.g. its network is down). Check the sandbox state with 'Sandbox.getInfo()'.",
    ": The sandbox could not be reached and its state is unknown — it may have been killed or reached its timeout, or the connection to it was lost. Check the sandbox state with 'Sandbox.getInfo()'.",
  ],
  // A dropped stream whose SDK health check then reported the sandbox gone.
  sandbox_gone: [
    ": The sandbox was killed or reached its end of life while the request was in flight.",
  ],
} as const satisfies Record<string, readonly string[]>;

export type E2BTimeoutOrigin =
  keyof typeof SDK_TIMEOUT_SUFFIXES | "unclassified";

/** The closed origin vocabulary, for callers that validate a stored label. */
export const E2B_TIMEOUT_ORIGINS: readonly E2BTimeoutOrigin[] = [
  ...(Object.keys(
    SDK_TIMEOUT_SUFFIXES,
  ) as (keyof typeof SDK_TIMEOUT_SUFFIXES)[]),
  "unclassified",
];

/**
 * Which pinned-SDK TimeoutError text ends this rejection's own message data: a
 * hint about the SDK's mapping, not a cause, and no proof the command did or
 * did not run. Any other TimeoutError (modified, compacted, accessor or
 * non-string message) is unclassified; any other value is unmeasured.
 */
export function e2bTimeoutOrigin(error: unknown): E2BTimeoutOrigin | undefined {
  error = unwrapE2BUnreachableError(error);
  if (!(error instanceof TimeoutError)) return undefined;
  let message: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    if (descriptor && "value" in descriptor) message = descriptor.value;
  } catch {
    return "unclassified";
  }
  if (typeof message !== "string") return "unclassified";
  for (const [origin, suffixes] of Object.entries(SDK_TIMEOUT_SUFFIXES))
    if (suffixes.some((suffix) => message.endsWith(suffix)))
      return origin as E2BTimeoutOrigin;
  return "unclassified";
}
