import { isConvexOutcomeUnknownError } from "./convex-client";

// The SDK throws the whole JSON response body as a plain Error. Never
// treat application error data or a lost response as a rejected write.
export function isConvexWriteRateRejection(error: unknown): boolean {
  try {
    if (
      !(error instanceof Error) ||
      ("data" in error && error.data !== undefined) ||
      isConvexOutcomeUnknownError(error)
    )
      return false;
    const body: unknown = JSON.parse(error.message);
    return (
      typeof body === "object" &&
      body !== null &&
      "code" in body &&
      body.code === "TooManyWrites"
    );
  } catch {
    return false;
  }
}
