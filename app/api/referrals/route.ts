import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { ConvexError } from "convex/values";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import {
  getReferralRewardConfig,
  isReferralReferrerTierEligible,
  isValidReferralCode,
} from "@/lib/referrals/config";

export const runtime = "nodejs";

const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const REFERRAL_CODE_LENGTH = 7;

const generateReferralCode = () =>
  Array.from(randomBytes(REFERRAL_CODE_LENGTH), (byte) =>
    REFERRAL_CODE_ALPHABET.charAt(byte % REFERRAL_CODE_ALPHABET.length),
  ).join("");

export async function GET(req: NextRequest) {
  const config = getReferralRewardConfig();
  if (!config.enabled) {
    return NextResponse.json(
      { error: "Referral program is paused" },
      { status: 403 },
    );
  }

  const { userId, subscription, organizationId } = await getUserIDAndPro(req);
  if (!isReferralReferrerTierEligible(subscription)) {
    return NextResponse.json(
      { error: "Referral links are currently available to paid customers." },
      { status: 403 },
    );
  }

  // Shared Preview config can name an older branch. Trust only this deployment's
  // Vercel hosts, as checkout does, rather than accepting an arbitrary Host.
  const isVercelPreview =
    process.env.VERCEL_ENV === "preview" && process.env.VERCEL === "1";
  const trustedPreviewHosts = [
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_URL,
  ];
  const requestHost = req.nextUrl?.host;
  const previewHost = isVercelPreview
    ? requestHost && trustedPreviewHosts.includes(requestHost)
      ? requestHost
      : (process.env.VERCEL_BRANCH_URL ?? process.env.VERCEL_URL)
    : undefined;
  const baseUrl = previewHost
    ? `https://${previewHost}`
    : process.env.NEXT_PUBLIC_BASE_URL;
  if (!baseUrl) {
    return NextResponse.json(
      { error: "NEXT_PUBLIC_BASE_URL is not configured" },
      { status: 500 },
    );
  }

  let result: {
    code: string;
    active: boolean;
    referrerSubscriptionTier: string;
    attributedSignups: number;
    paidConversions: number;
    awardedDollars: number;
  } | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const codeCandidate = generateReferralCode();
    if (!isValidReferralCode(codeCandidate)) continue;

    try {
      result = await getConvexClient().mutation(
        api.referrals.getOrCreateReferralCode,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          userId,
          subscriptionTier: subscription,
          organizationId,
          codeCandidate,
        },
      );
      break;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Referral code collision")
      ) {
        continue;
      }
      if (
        error instanceof ConvexError &&
        error.data?.code === "REFERRAL_REFERRER_INELIGIBLE"
      ) {
        return NextResponse.json(
          { error: error.data.message },
          { status: 403 },
        );
      }
      throw error;
    }
  }

  if (!result) {
    return NextResponse.json(
      { error: "Failed to create referral code" },
      { status: 500 },
    );
  }

  const referralUrl = new URL(
    `/invite/${encodeURIComponent(result.code)}`,
    baseUrl,
  );

  return NextResponse.json({
    code: result.code,
    active: result.active,
    referralUrl: referralUrl.toString(),
    referrerSubscriptionTier: result.referrerSubscriptionTier,
    referrerRewardDollars: config.referrerRewardDollars,
    referredSignupBonusUnits: config.referredSignupBonusUnits,
    stats: {
      attributedSignups: result.attributedSignups,
      paidConversions: result.paidConversions,
      awardedDollars: result.awardedDollars,
    },
  });
}
