import { AsyncLocalStorage } from "node:async_hooks";
import {
  providerCallTagScopeKey,
  type ProviderCallTagObserver,
} from "./provider-call-tag";

// Shared across independently bundled server entries, never across calls:
// each tracked SDK stream call runs in its own store.
const runtime = globalThis as typeof globalThis & {
  [providerCallTagScopeKey]?: AsyncLocalStorage<ProviderCallTagObserver>;
};
const scopes = (runtime[providerCallTagScopeKey] ??=
  new AsyncLocalStorage<ProviderCallTagObserver>());

/** Tag every provider request `operation` sends, reporting each to `observe`. */
export function runWithProviderCallTags<T>(
  observe: ProviderCallTagObserver,
  operation: () => PromiseLike<T>,
): Promise<T> {
  return scopes.run(observe, async () => operation());
}
