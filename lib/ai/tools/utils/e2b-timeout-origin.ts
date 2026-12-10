import { TimeoutError } from "@e2b/code-interpreter";
import { unwrapE2BUnreachableError } from "@/lib/ai/tools/utils/e2b-errors";
import {
  classifyE2BTimeoutOwnMessage,
  type E2BTimeoutOrigin,
} from "@/lib/ai/tools/utils/e2b-timeout-message";

export {
  E2B_TIMEOUT_ORIGINS,
  type E2BTimeoutOrigin,
} from "@/lib/ai/tools/utils/e2b-timeout-message";

/**
 * Which pinned-SDK TimeoutError text ends this rejection's own message data: a
 * hint about the SDK's mapping, not a cause, and no proof the command did or
 * did not run. Any other TimeoutError (modified, compacted, accessor or
 * non-string message) is unclassified; any other value is unmeasured.
 */
export function e2bTimeoutOrigin(error: unknown): E2BTimeoutOrigin | undefined {
  error = unwrapE2BUnreachableError(error);
  if (!(error instanceof TimeoutError)) return undefined;
  return classifyE2BTimeoutOwnMessage(error);
}
