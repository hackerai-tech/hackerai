/**
 * The host side of the run observer's session challenge.
 *
 * A relay reconnect only shows that some client holding this connection's
 * token is subscribed again. The observer therefore asks the host to name the
 * process that owns the commands it published. This client answers with an ID
 * minted once per process, so a restarted client can never vouch for commands
 * an earlier process ran.
 *
 * The wire names say "desktop" because the Desktop app spoke this protocol
 * first; they are shared with it and must not change.
 */

export const SESSION_CHALLENGE = "desktop_session_challenge";
export const SESSION_PROOF = "desktop_session_proof";
/** Published by a host that is stopping on purpose; it can only end a run. */
export const SESSION_ENDED = "desktop_session_ended";

/** Bounds one challenge's command list; a run never has this many in flight. */
export const MAX_RECONCILED_COMMANDS = 64;

const NONCE = /^[0-9a-f]{32}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SessionProof = {
  type: typeof SESSION_PROOF;
  nonce: string;
  connectionId: string;
  launchId: string;
  /** A CLI process has no page to reload; the launch alone is its identity. */
  pageGeneration: 0;
  retainedCommandIds: string[];
};

/**
 * Answers only a well-formed challenge addressed to this connection. It names
 * which of the challenge's commands this process can still replay output for;
 * it never starts or repeats an execution.
 */
export function answerSessionChallenge(
  message: unknown,
  host: {
    connectionId: string;
    /** Minted once per process: 32 lowercase hex characters. */
    launchId: string;
    retainsOutput: (commandId: string) => boolean;
  },
): SessionProof | undefined {
  if (typeof message !== "object" || message === null) return;
  const { type, nonce, targetConnectionId, commandIds } = message as Record<
    string,
    unknown
  >;
  if (
    type !== SESSION_CHALLENGE ||
    typeof nonce !== "string" ||
    !NONCE.test(nonce) ||
    targetConnectionId !== host.connectionId ||
    !Array.isArray(commandIds) ||
    commandIds.length > MAX_RECONCILED_COMMANDS ||
    !commandIds.every((id) => typeof id === "string" && ID.test(id))
  )
    return;
  return {
    type: SESSION_PROOF,
    nonce,
    connectionId: host.connectionId,
    launchId: host.launchId,
    pageGeneration: 0,
    retainedCommandIds: (commandIds as string[]).filter((id) =>
      host.retainsOutput(id),
    ),
  };
}
