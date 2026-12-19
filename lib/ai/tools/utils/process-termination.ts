import { CommandExitError } from "@e2b/code-interpreter";
import type { AnySandbox } from "@/types";
import { isE2BSandbox } from "./sandbox-types";

const PROCESS_TERMINATION_COMMAND_TIMEOUT_MS = 5_000;
const ZOMBIE_STAT_PATTERN = /^Z[+<LNslEW]*$/;

function isPidStillActive(stdout: string, pid: number): boolean {
  const pidStr = pid.toString();
  const lines = stdout.split(/\r?\n/);
  let sawPidLine = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts[0] === pidStr) {
      sawPidLine = true;
      const secondToken = parts[1];
      // A zombie (`Z`) process has already exited and cannot execute code or be
      // killed further; treat it as terminated.
      if (secondToken && ZOMBIE_STAT_PATTERN.test(secondToken)) {
        return false;
      }
      return true;
    }
  }
  return !sawPidLine && stdout.includes(pidStr);
}

/**
 * Verifies that a process has been terminated by checking if it still exists.
 * Uses `ps -p ${pid} -o pid=,stat=` so zombie processes (`Z`) count as exited.
 *
 * @param sandbox - The sandbox instance (E2B or CentrifugoSandbox)
 * @param pid - Process ID to check
 * @param maxAttempts - Number of verification attempts (default: 3)
 * @param delayMs - Delay between attempts in milliseconds (default: 100)
 * @returns Promise<boolean> - true if exit is confirmed, false if still running or unconfirmed
 */
export async function verifyProcessTerminated(
  sandbox: AnySandbox,
  pid: number,
  maxAttempts: number = 3,
  delayMs: number = 100,
): Promise<boolean> {
  const runOptions = {
    timeoutMs: PROCESS_TERMINATION_COMMAND_TIMEOUT_MS,
    displayName: "",
    ...(isE2BSandbox(sandbox)
      ? { requestTimeoutMs: PROCESS_TERMINATION_COMMAND_TIMEOUT_MS }
      : {}),
  } as { timeoutMs: number; requestTimeoutMs?: number; displayName?: string };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await sandbox.commands.run(
        `ps -p ${pid} -o pid=,stat=`,
        runOptions,
      );

      // Process is still running if PID appears in output in a non-zombie state
      const isRunning = isPidStillActive(result.stdout, pid);

      if (
        !isRunning &&
        (result.exitCode === 0 || result.exitCode === 1) &&
        result.stderr.trim() === ""
      ) {
        return true; // Process successfully terminated
      }
    } catch (error) {
      // ps exits with 1 when the requested PID is absent. Transport failures
      // and command diagnostics do not prove exit; retain recovery and retry.
      if (
        error instanceof CommandExitError &&
        error.exitCode === 1 &&
        error.stderr.trim() === "" &&
        !isPidStillActive(error.stdout, pid)
      ) {
        return true;
      }
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  console.warn(
    `[Process Termination] PID ${pid}: Could not confirm exit after ${maxAttempts} verification attempts`,
  );
  return false; // Exit remains unconfirmed
}

/**
 * Force kills a process using SIGKILL.
 * Uses E2B's native kill command for E2B Sandbox, or kill -9 for CentrifugoSandbox.
 *
 * @param sandbox - The sandbox instance (E2B or CentrifugoSandbox)
 * @param pid - Process ID to force kill
 * @returns Promise<boolean> - true if kill command succeeded, false otherwise
 */
export async function forceKillProcess(
  sandbox: AnySandbox,
  pid: number,
): Promise<boolean> {
  try {
    if (isE2BSandbox(sandbox)) {
      // Use E2B's native kill method which uses SIGKILL
      const killed = await sandbox.commands.kill(pid, {
        requestTimeoutMs: PROCESS_TERMINATION_COMMAND_TIMEOUT_MS,
      });

      if (!killed) {
        console.warn(
          `[Process Termination] PID ${pid}: Force kill returned false (process may not exist)`,
        );
      }

      return killed;
    } else {
      // For CentrifugoSandbox, use kill -9 command
      const result = await sandbox.commands.run(`kill -9 ${pid}`, {
        timeoutMs: PROCESS_TERMINATION_COMMAND_TIMEOUT_MS,
        displayName: "",
      } as { timeoutMs: number; displayName?: string });
      return result.exitCode === 0;
    }
  } catch (error) {
    console.error(
      `[Process Termination] PID ${pid}: Force kill failed:`,
      error,
    );
    return false;
  }
}

/**
 * Attempts to terminate a process with verification and fallback.
 * First tries graceful kill, then verifies, then force kills if needed.
 *
 * @param sandbox - The sandbox instance (E2B or CentrifugoSandbox)
 * @param execution - The execution object with kill() method (optional for foreground commands)
 * @param pid - Process ID (if available)
 * @returns Promise<boolean> - true if termination succeeded or the process is gone
 */
export async function terminateProcessReliably(
  sandbox: AnySandbox,
  execution: { kill?: () => Promise<void> } | null,
  pid: number | null | undefined,
): Promise<boolean> {
  // If we have PID but no execution object (foreground commands during abort), use direct kill
  if (pid && (!execution || !execution.kill)) {
    await forceKillProcess(sandbox, pid);
    const finalCheck = await verifyProcessTerminated(sandbox, pid, 2, 150);
    if (!finalCheck) {
      console.error(
        `[Process Termination] PID ${pid}: Process still running after direct kill!`,
      );
    }
    return finalCheck;
  }

  // If no way to kill, nothing to do
  if (!execution || !execution.kill) {
    return false;
  }

  try {
    // Step 1: Try graceful kill via execution.kill()
    await execution.kill();

    // Step 2: If we have a PID, verify termination
    if (pid) {
      const isTerminated = await verifyProcessTerminated(sandbox, pid);
      if (isTerminated) {
        return true;
      }

      // Step 3: If still running, force kill
      console.warn(
        `[Process Termination] PID ${pid}: Graceful kill failed, using force kill`,
      );
      await forceKillProcess(sandbox, pid);

      // Final verification after force kill
      const finalCheck = await verifyProcessTerminated(sandbox, pid, 2, 150);
      if (!finalCheck) {
        console.error(
          `[Process Termination] PID ${pid}: Process still running after force kill!`,
        );
      }
      return finalCheck;
    }

    return true;
  } catch (error) {
    console.error(
      `[Process Termination] ${pid ? `PID ${pid}` : "Unknown PID"}: Error during termination:`,
      error,
    );

    // Last resort: try force kill if we have a PID
    if (pid) {
      try {
        await forceKillProcess(sandbox, pid);
        return await verifyProcessTerminated(sandbox, pid, 2, 150);
      } catch (forceError) {
        console.error(
          `[Process Termination] PID ${pid}: Force kill also failed:`,
          forceError,
        );
      }
    }
  }

  return false;
}
