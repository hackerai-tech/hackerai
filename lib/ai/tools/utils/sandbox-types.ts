import type { Sandbox } from "@e2b/code-interpreter";
import type { CentrifugoSandbox } from "./centrifugo-sandbox";
import type { AnySandbox, SandboxInfo } from "@/types";
import type { CloudSandboxProvider } from "./cloud-sandbox-provider";
import path from "node:path";

/** Keep native Desktop artifacts inside its selected project file boundary. */
export function getSandboxArtifactDirectory(
  sandbox: AnySandbox,
  artifact:
    "agent-transcripts" | "terminal_full_output" | "terminal_execution_records",
): string {
  if (isCentrifugoSandbox(sandbox)) {
    const project = sandbox.getWorkingDirectory?.();
    if (project && sandbox.supportsNativeFileRelay?.()) {
      const paths = sandbox.isWindows() ? path.win32 : path.posix;
      const directory = paths.join(project, ".hackerai", artifact);
      return sandbox.isWindows() ? directory.replaceAll("\\", "/") : directory;
    }
    const namespace =
      sandbox.getConnectionInfo?.().capabilities?.privateArtifactNamespace;
    if (artifact !== "agent-transcripts" && namespace !== undefined) {
      if (
        !/^uid-(0|[1-9][0-9]{0,9})$/.test(namespace) ||
        !sandbox.supportsCommandStdin?.() ||
        sandbox.isWindows()
      ) {
        throw new Error("Invalid private terminal artifact namespace");
      }
      return `/tmp/${artifact}-${namespace}`;
    }
    return `/tmp/${artifact}`;
  }
  return `/home/user/${artifact}`;
}

export interface OsInfo {
  platform: string;
  arch: string;
  release: string;
  hostname: string;
}

export interface ConnectionInfo {
  connectionId: string;
  environmentId?: string;
  createdAt?: number;
  name: string;
  osInfo?: OsInfo;
  lastSeen?: number;
  isDesktop?: boolean;
  capabilities?: {
    commands: boolean;
    pty: boolean;
    files?: boolean;
    commandStdin?: boolean;
    privateArtifactNamespace?: string;
    operationChannels?: boolean;
    /**
     * A CLI host that answers session challenges, retains command output
     * until acknowledged, and announces an intentional shutdown. Desktop
     * hosts do all three without advertising it.
     */
    sessionRecovery?: boolean;
  };
}

/**
 * Whether a run may wait for this host to return after a relay outage. Such a
 * host proves it is still the same process, names the commands it can still
 * replay output for, and says when it leaves on purpose. Desktop always does;
 * a CLI host says so in its capabilities. Any other host's departure ends the
 * run at once.
 */
export function hostRecoversSession(
  connection: Pick<ConnectionInfo, "isDesktop" | "capabilities">,
): boolean {
  return (
    connection.isDesktop === true ||
    connection.capabilities?.sessionRecovery === true
  );
}

/**
 * Type guard to check if a sandbox is a CentrifugoSandbox
 * using the `sandboxKind` discriminant field.
 */
export function isCentrifugoSandbox(
  sandbox: AnySandbox | null,
): sandbox is CentrifugoSandbox {
  return (
    sandbox !== null &&
    "sandboxKind" in sandbox &&
    (sandbox as any).sandboxKind === "centrifugo"
  );
}

/**
 * Type guard to check if a sandbox is an E2B Sandbox.
 *
 * Any sandbox that is not Centrifugo is treated as E2B. PTY
 * availability should be checked at the call site via `sandbox.pty`, not here.
 */
export function isE2BSandbox(sandbox: AnySandbox | null): sandbox is Sandbox {
  if (sandbox === null) return false;
  if (isCentrifugoSandbox(sandbox)) return false;
  return true;
}

/** Any remotely hosted cloud sandbox, regardless of provider SDK. */
export function isCloudSandbox(sandbox: AnySandbox | null): sandbox is Sandbox {
  return isE2BSandbox(sandbox);
}

const workerFileRelaySandboxes = new WeakSet<object>();

/**
 * Mark an E2B sandbox whose outbound network policy blocks or restricts direct
 * S3 transfers (for example Offline, Restricted, or Ask-before-connecting
 * isolated tasks) so attachments and generated files relay through the worker
 * over E2B's control/filesystem API instead of running curl inside the VM.
 */
export function markE2BSandboxRequiresWorkerFileRelay(
  sandbox: AnySandbox | null | undefined,
  required = true,
): void {
  if (!sandbox || typeof sandbox !== "object") return;
  if (required) {
    workerFileRelaySandboxes.add(sandbox);
  } else {
    workerFileRelaySandboxes.delete(sandbox);
  }
}

export function shouldUseWorkerFileRelayForSandbox(
  sandbox: AnySandbox | null | undefined,
): boolean {
  if (!sandbox || typeof sandbox !== "object") return false;
  return workerFileRelaySandboxes.has(sandbox);
}

export function getCloudSandboxProviderForInstance(
  sandbox: AnySandbox | null,
): CloudSandboxProvider | null {
  if (isE2BSandbox(sandbox)) return "e2b";
  return null;
}

/** Canonical runtime identity used by sandbox logs and analytics. */
export function getSandboxInfoForInstance(sandbox: AnySandbox): SandboxInfo {
  const provider = getCloudSandboxProviderForInstance(sandbox);
  if (provider) return { type: "cloud", provider };

  if (!isCentrifugoSandbox(sandbox)) {
    return { type: "cloud", provider: "e2b" };
  }
  const connection =
    typeof sandbox.getConnectionInfo === "function"
      ? sandbox.getConnectionInfo()
      : undefined;
  const isDesktop =
    connection?.isDesktop ??
    (typeof sandbox.supportsNativeFileRelay === "function" &&
      sandbox.supportsNativeFileRelay());
  return {
    type: isDesktop ? "desktop" : "remote-connection",
    ...(connection?.name && { name: connection.name }),
  };
}

export function getSandboxLogFields(sandbox: AnySandbox): {
  sandbox_type: SandboxInfo["type"];
  sandbox_provider?: CloudSandboxProvider;
} {
  const info = getSandboxInfoForInstance(sandbox);
  return {
    sandbox_type: info.type,
    ...(info.provider && { sandbox_provider: info.provider }),
  };
}

/**
 * Common sandbox interface that both E2B and CentrifugoSandbox implement
 */
export interface CommonSandboxInterface {
  commands: {
    run: (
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
    ) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  files: {
    write: (path: string, content: string | Buffer) => Promise<void>;
    read: (path: string) => Promise<string>;
    remove: (path: string) => Promise<void>;
    list: (path: string) => Promise<{ name: string }[]>;
  };
  getHost: (port: number) => string | Promise<string>;
  close: () => Promise<void>;
}

/**
 * Get the sandbox as the common interface type.
 * The `as unknown as` cast is necessary because E2B's Sandbox is an external
 * type with a structurally incompatible interface (e.g. different method
 * signatures, extra properties). Both sandbox implementations satisfy
 * CommonSandboxInterface at runtime, but TypeScript cannot verify this
 * structurally across the external type boundary.
 */
export function asCommonSandbox(sandbox: AnySandbox): CommonSandboxInterface {
  return sandbox as unknown as CommonSandboxInterface;
}
