import type { LanguageModelMiddleware } from "ai";

type StreamParams = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["params"];

// A health threshold for routing future requests. A slow start does not
// establish that the provider incurred no cost. Do not replace an in-flight
// generation below the SDK's usage settlement boundary.
export const FLASH_SLOW_START_MS = 15_000;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const matchesProviderFamily = (family: string) => (entry: string) =>
  entry === family || entry.startsWith(`${family}/`);

/**
 * Rewrite OpenRouter `provider.order` and `provider.ignore` on a single call so
 * the given provider family is excluded and the next non-ignored provider in
 * `order` takes over. Returns `undefined` when pinned via `only`, when no
 * alternate provider remains, or when `requireHeadMatch` is set and the head of
 * `order` is a different provider.
 */
export function skipOpenRouterProviderFamily(
  params: StreamParams,
  family: string,
  options?: { requireHeadMatch?: boolean },
):
  | { skippedProvider: string; nextProvider: string; nextParams: StreamParams }
  | undefined {
  const router = params.providerOptions?.openrouter;
  const prefs = router?.provider;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs) || prefs.only)
    return undefined;
  const { order, ignore = [] } = prefs;
  if (
    !isStringArray(order) ||
    !isStringArray(ignore) ||
    !order.length ||
    !family
  )
    return undefined;
  const isFamily = matchesProviderFamily(family);
  if (options?.requireHeadMatch && !isFamily(order[0])) return undefined;
  if (ignore.some(isFamily)) return undefined;
  const rest = order.filter((slug) => !isFamily(slug));
  if (!rest.length) return undefined;
  return {
    skippedProvider: family,
    nextProvider: rest[0],
    nextParams: {
      ...params,
      providerOptions: {
        ...params.providerOptions,
        openrouter: {
          ...router,
          provider: { ...prefs, order: rest, ignore: [...ignore, family] },
        },
      },
    },
  };
}
