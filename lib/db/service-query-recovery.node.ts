import { AsyncLocalStorage } from "node:async_hooks";
import {
  serviceQueryRecoveryKey,
  serviceQueryRecoveryRuntime,
  suspensionReadCallerKey,
  type ServiceQueryRecoveryAdmission,
  type SuspensionReadCaller,
} from "./service-query-recovery";

type Scope = {
  remaining: number;
  signal?: AbortSignal;
  lifetime: AbortController;
  /** Set only by the agent-long run's middleware. */
  agentLongRun?: true;
};

/** The Agent worker's first access check, inside its run's scope. */
type StartupScope = {
  run: Scope;
  stop: AbortSignal;
  lifetime: AbortController;
  retries: AbortSignal[];
};

// Share a scope across independently bundled server entries, not across requests.
const scopeKey = Symbol.for("hackerai.serviceQueryRecoveryScope.v1");
const runtime = globalThis as typeof globalThis & {
  [scopeKey]?: AsyncLocalStorage<Scope | StartupScope>;
  [suspensionReadCallerKey]?: AsyncLocalStorage<SuspensionReadCaller>;
};
const scopes = (runtime[scopeKey] ??= new AsyncLocalStorage<
  Scope | StartupScope
>());
const suspensionReadCallers = (runtime[suspensionReadCallerKey] ??=
  new AsyncLocalStorage<SuspensionReadCaller>());

/** Label one agent-long access check for its failure receipt. Diagnostic only. */
export const runWithSuspensionReadCaller = <T>(
  caller: SuspensionReadCaller,
  operation: () => Promise<T>,
): Promise<T> => suspensionReadCallers.run(caller, operation);

serviceQueryRecoveryRuntime[serviceQueryRecoveryKey] = (admission) => {
  const store = scopes.getStore();
  if (!store) return;
  const startup = "run" in store ? store : undefined;
  const scope = "run" in store ? store.run : store;
  const admitted: Record<ServiceQueryRecoveryAdmission, boolean> = {
    unmeasured_suspension_read: !!startup,
    // The run itself, never its startup check, a subagent or a web request.
    browser_handoff_edge: !startup && scope.agentLongRun === true,
    browser_state_read: !startup && scope.agentLongRun === true,
    // The agent-long run's opted-in first check only.
    suspension_read_http_520: !!startup && scope.agentLongRun === true,
  };
  if (admission && !admitted[admission]) return;
  // A startup check's retries also end at its stop or when the check returns.
  const signals = [
    scope.lifetime.signal,
    ...(scope.signal ? [scope.signal] : []),
    ...(startup ? [startup.lifetime.signal, startup.stop] : []),
  ];
  if (scope.remaining === 0 || signals.some((signal) => signal.aborted)) return;
  // Reserve synchronously before any await, including concurrent query failures.
  scope.remaining--;
  const signal = AbortSignal.any([...signals, AbortSignal.timeout(1_500)]);
  startup?.retries.push(signal);
  return { remaining: scope.remaining, signal };
};

/**
 * Two extra read attempts for the entire request/run, never per helper or tool.
 * `agentLongRun` is only for the agent-long Trigger middleware; a nested call
 * keeps the outer scope and cannot add it.
 */
export async function runWithServiceQueryRecovery<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  options?: { agentLongRun?: true },
): Promise<T> {
  if (scopes.getStore()) return operation();
  const scope: Scope = {
    remaining: 2,
    signal,
    lifetime: new AbortController(),
    ...(options?.agentLongRun === true ? { agentLongRun: true } : {}),
  };
  return scopes.run(scope, async () => {
    try {
      return await operation();
    } finally {
      // Detached reads must not start recovery after their owner has ended.
      scope.lifetime.abort();
    }
  });
}

/**
 * Only for the Agent worker's first access check. Inside the run's scope, the
 * signed suspension read may also recover one pre-response "fetch failed" with
 * no measured cause, from the run's shared budget. Retries here also end at
 * `stop` or when the check returns; one canceled by `stop` rethrows its reason.
 * Outside a run scope, nothing new is retried.
 */
export async function runWithStartupSuspensionReadRecovery<T>(
  operation: () => Promise<T>,
  stop: AbortSignal,
): Promise<T> {
  const run = scopes.getStore();
  if (!run || "run" in run) return operation();
  const startup: StartupScope = {
    run,
    stop,
    lifetime: new AbortController(),
    retries: [],
  };
  try {
    const result = await scopes.run(startup, () =>
      runWithSuspensionReadCaller("startup", operation),
    );
    // A response can finish just as Stop fires. Do not hand startup a result
    // from that retry after the run has already stopped.
    if (startup.retries.length > 0) stop.throwIfAborted();
    return result;
  } catch (error) {
    // The service client rewraps a string reason, such as Trigger's
    // "run cancelled", in a new Error. Keep the stop's own reason.
    if (
      stop.aborted &&
      startup.retries.some(
        (signal) => signal.aborted && signal.reason === stop.reason,
      )
    )
      throw stop.reason;
    throw error;
  } finally {
    startup.lifetime.abort();
  }
}

export function withServiceQueryRecovery<
  Request extends { signal: AbortSignal },
  Context extends unknown[],
  Result,
>(handler: (request: Request, ...context: Context) => Promise<Result>) {
  return (request: Request, ...context: Context): Promise<Result> =>
    runWithServiceQueryRecovery(
      () => handler(request, ...context),
      request.signal,
    );
}
