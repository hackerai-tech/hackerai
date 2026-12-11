import type { Value } from "convex/values";

export const getErrorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

export const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const getConvexErrorData = (error: unknown): Value | undefined => {
  if (!error || typeof error !== "object") return undefined;
  const data = (error as { data?: unknown }).data;
  return data === undefined ? undefined : (data as Value);
};

export const getConvexErrorCode = (
  data: Value | undefined,
): string | undefined => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }

  const code = (data as Record<string, unknown>).code;
  return typeof code === "string" ? code : undefined;
};
