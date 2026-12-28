import type { AuthkitOptions } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";
import type { SubscriptionTier } from "@/types";
import {
  createFreeQuotaSubject,
  createFreeUsageQuotaSubject,
} from "@/lib/auth/free-quota-subject";
import {
  parseEntitlements,
  resolveSubscriptionTier,
} from "@/lib/auth/entitlements";
import { isEndedSessionRefreshError } from "@/lib/auth/expected-auth-errors";
import { resolveAuthorizedSubscription } from "@/lib/auth/entitlement-recovery";
import {
  analyticsAccountCohort,
  type AnalyticsAccountCohort,
} from "@/lib/analytics/account-cohort";
import { authSessionBinding } from "@/lib/auth/session-binding";

const getSessionUserEmail = (session: unknown): string | undefined => {
  if (!session || typeof session !== "object") return undefined;
  const user = (session as { user?: unknown }).user;
  if (!user || typeof user !== "object") return undefined;
  const email = (user as { email?: unknown }).email;
  return typeof email === "string" ? email : undefined;
};

/**
 * Get the current user ID from the authenticated session
 * Throws ChatSDKError if user is not authenticated
 *
 * @param req - NextRequest object (server-side only)
 * @returns Promise<string> - User ID
 * @throws ChatSDKError - When user is not authenticated
 */
export const getUserID = async (req: NextRequest): Promise<string> => {
  try {
    const { authkit } = await import("@workos-inc/authkit-nextjs");
    const { session } = await authkit(req);

    if (!session?.user?.id) {
      throw new ChatSDKError("unauthorized:auth");
    }

    return session.user.id;
  } catch (error) {
    if (error instanceof ChatSDKError) {
      throw error;
    }
    if (isEndedSessionRefreshError(error)) {
      throw new ChatSDKError("unauthorized:auth");
    }

    console.error("Failed to get user session:", error);
    throw new ChatSDKError("unauthorized:auth");
  }
};

export type AuthSessionPhase = "load_sdk" | "session" | "entitlements";
type AuthKitSessionObserver = NonNullable<AuthkitOptions["onSessionPhase"]>;
export type AuthKitSessionPhase = Parameters<AuthKitSessionObserver>[0];

type BaseUserSessionIdentity = {
  userId: string;
  emailVerified: boolean;
  analyticsAccountCohort?: AnalyticsAccountCohort;
  organizationId?: string;
  /** Verified WorkOS account creation time from the sealed session. */
  accountCreatedAt?: string;
  /**
   * With `options.sessionBinding` only: this request's validated sign-in
   * session, one-way bound. Absent when the session has no ID.
   */
  authSessionBinding?: string;
};

type FullUserSessionIdentity = BaseUserSessionIdentity & {
  subscription: SubscriptionTier;
  freeQuotaSubject?: string;
  freeUsageQuotaSubject?: string;
};

/**
 * Get the current user ID and (unless `skipEntitlements: true`) subscription
 * status from the authenticated session.
 * Throws ChatSDKError if user is not authenticated.
 *
 * @param req - NextRequest object (server-side only)
 * @param onPhase - Optional finite progress observer.
 * @param onAuthKitSessionPhase - Optional AuthKit subphase observer.
 * @param options.sessionBinding - Also return the one-way binding of the
 *   validated WorkOS sign-in session (lib/auth/session-binding.ts). Only for
 *   server-side same-session checks; the raw session ID is never returned.
 * @param options.skipEntitlements - Skip subscription entitlement recovery
 *   (Redis/WorkOS/Stripe) and free-quota HMAC derivation when the caller only
 *   needs the authenticated user identity.
 * @returns Authenticated identity (plus subscription/quota metadata unless skipped).
 * @throws ChatSDKError - When user is not authenticated
 */
export async function getUserIDAndPro(
  req: NextRequest,
  onPhase: ((phase: AuthSessionPhase) => void) | undefined,
  onAuthKitSessionPhase: AuthKitSessionObserver | undefined,
  options: { sessionBinding?: boolean; skipEntitlements: true },
): Promise<BaseUserSessionIdentity>;
export async function getUserIDAndPro(
  req: NextRequest,
  onPhase?: (phase: AuthSessionPhase) => void,
  onAuthKitSessionPhase?: AuthKitSessionObserver,
  options?: { sessionBinding?: boolean; skipEntitlements?: false },
): Promise<FullUserSessionIdentity>;
export async function getUserIDAndPro(
  req: NextRequest,
  onPhase?: (phase: AuthSessionPhase) => void,
  onAuthKitSessionPhase?: AuthKitSessionObserver,
  options: { sessionBinding?: boolean; skipEntitlements?: boolean } = {},
): Promise<BaseUserSessionIdentity | FullUserSessionIdentity> {
  /** Observe progress without allowing diagnostics to alter authentication. */
  const reportPhase = (phase: AuthSessionPhase) => {
    try {
      onPhase?.(phase);
    } catch {
      // Optional timing context cannot change authentication or its errors.
    }
  };
  try {
    reportPhase("load_sdk");
    const { authkit } = await import("@workos-inc/authkit-nextjs");
    reportPhase("session");
    const { session } = await (onAuthKitSessionPhase
      ? authkit(req, { onSessionPhase: onAuthKitSessionPhase })
      : authkit(req));

    if (!session?.user?.id) {
      throw new ChatSDKError("unauthorized:auth");
    }

    const organizationId = (session as any).organizationId as
      string | undefined;
    // AuthKit's `sessionId` is the `sid` of the access token it validated.
    const sessionBinding = options.sessionBinding
      ? await authSessionBinding(session.sessionId)
      : undefined;
    const baseIdentity: BaseUserSessionIdentity = {
      userId: session.user.id,
      emailVerified: session.user.emailVerified === true,
      analyticsAccountCohort: analyticsAccountCohort(
        getSessionUserEmail(session),
      ),
      organizationId,
      accountCreatedAt:
        typeof session.user.createdAt === "string"
          ? session.user.createdAt
          : undefined,
      ...(sessionBinding !== undefined && {
        authSessionBinding: sessionBinding,
      }),
    };

    if (options.skipEntitlements) {
      return baseIdentity;
    }

    reportPhase("entitlements");
    const entitlements = parseEntitlements(session.entitlements);
    const tokenSubscription = resolveSubscriptionTier(entitlements);
    // Match the tier /api/entitlements shows when the token's Stripe sync is
    // stale. Only Free organization members can reach the shared record.
    const subscription = await resolveAuthorizedSubscription({
      userId: session.user.id,
      organizationId,
      tokenSubscription,
    });

    return {
      ...baseIdentity,
      subscription,
      freeQuotaSubject: createFreeQuotaSubject(getSessionUserEmail(session)),
      freeUsageQuotaSubject:
        subscription === "free"
          ? createFreeUsageQuotaSubject(
              getSessionUserEmail(session),
              session.user.createdAt,
            )
          : undefined,
    };
  } catch (error) {
    if (error instanceof ChatSDKError) {
      throw error;
    }
    if (isEndedSessionRefreshError(error)) {
      throw new ChatSDKError("unauthorized:auth");
    }

    console.error("Failed to get user session:", error);
    throw new ChatSDKError("unauthorized:auth");
  }
}

export const getUserIDWithFreshLoginContext = async (
  req: NextRequest,
  windowMs: number = 10 * 60 * 1000,
): Promise<{ userId: string; freeQuotaSubject?: string }> => {
  try {
    const { authkit } = await import("@workos-inc/authkit-nextjs");
    const { session } = await authkit(req);

    if (!session?.user?.id) {
      throw new ChatSDKError("unauthorized:auth", "missing_session_user");
    }

    const lastSignInAt: unknown = (session as any)?.user?.lastSignInAt;
    const lastSignInMs =
      typeof lastSignInAt === "string" ? Date.parse(lastSignInAt) : NaN;

    if (!Number.isFinite(lastSignInMs)) {
      throw new ChatSDKError("unauthorized:auth", "missing_last_sign_in");
    }

    const now = Date.now();
    const isFresh = now - lastSignInMs <= windowMs;
    if (!isFresh) {
      throw new ChatSDKError("unauthorized:auth", "recent_login_required");
    }

    return {
      userId: session.user.id,
      freeQuotaSubject: createFreeQuotaSubject(getSessionUserEmail(session)),
    };
  } catch (error) {
    if (error instanceof ChatSDKError) {
      throw error;
    }
    if (isEndedSessionRefreshError(error)) {
      throw new ChatSDKError("unauthorized:auth", "recent_login_required");
    }

    console.error("Failed to verify fresh login:", error);
    throw new ChatSDKError("unauthorized:auth", "recent_login_required");
  }
};
