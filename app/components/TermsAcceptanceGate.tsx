"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HackerAISVG } from "@/components/icons/hackerai-svg";
import type { TermsAcceptanceOutcome } from "@/app/hooks/useTermsAcceptance";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import {
  CURRENT_TERMS_VERSION,
  TERMS_UPDATE,
  type TermsAcceptanceKind,
} from "@/lib/legal/terms-acceptance";
import { formatPublicPageDate } from "@/lib/seo/site";

const linkClassName =
  "underline underline-offset-4 hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function PolicyLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={linkClassName}
    >
      {children}
    </a>
  );
}

function ConfirmationRow({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="border-border has-[:checked]:border-ring has-[:checked]:bg-muted/40 flex cursor-pointer items-start gap-3.5 rounded-xl border p-4 transition-colors">
      <input
        type="checkbox"
        className="peer sr-only"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        aria-hidden="true"
        className="border-ring peer-checked:border-foreground peer-checked:bg-foreground peer-focus-visible:ring-ring/50 text-background mt-px flex size-5 shrink-0 items-center justify-center rounded-md border-[1.5px] peer-focus-visible:ring-[3px] [&>svg]:opacity-0 peer-checked:[&>svg]:opacity-100"
      >
        <Check className="size-3.5" strokeWidth={3} />
      </span>
      <span className="text-[15px] leading-[22px]">{children}</span>
    </label>
  );
}

/**
 * Blocks the app until the account accepts the current Terms: two required
 * confirmations for a new account, one click after a Terms update.
 */
export function TermsAcceptanceGate({
  kind,
  onAccept,
}: {
  kind: TermsAcceptanceKind;
  onAccept: (
    authorizedTestingConfirmed: boolean,
  ) => Promise<TermsAcceptanceOutcome>;
}) {
  const { user } = useAuth();
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [authorizedTesting, setAuthorizedTesting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const shownAtRef = useRef(0);
  const isNewAccount = kind === "new_account";
  const canContinue = isNewAccount ? agreedToTerms && authorizedTesting : true;
  useEffect(() => {
    shownAtRef.current = Date.now();
    // Analytics may still be initializing right after sign-in.
    let tries = 0;
    const capture = () => {
      tries += 1;
      return (
        captureAuthenticatedEvent("terms_gate_shown", {
          terms_acceptance_kind: kind,
          terms_version: CURRENT_TERMS_VERSION,
        }) || tries >= 10
      );
    };
    if (capture()) return;
    const timer = setInterval(() => {
      if (capture()) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [kind]);

  const handleContinue = async () => {
    if (!canContinue || submitting) return;
    setSubmitting(true);
    setFailed(false);
    try {
      const outcome = await onAccept(isNewAccount && authorizedTesting);
      if (outcome !== "accepted") return;
      captureAuthenticatedEvent("terms_gate_accepted", {
        terms_acceptance_kind: kind,
        terms_version: CURRENT_TERMS_VERSION,
        time_to_accept_ms: Date.now() - shownAtRef.current,
      });
    } catch {
      setFailed(true);
      setSubmitting(false);
    }
  };

  return (
    <main
      className="bg-background text-foreground flex min-h-dvh justify-center overflow-y-auto px-5 pt-16 pb-10 sm:items-center sm:pt-10"
      data-testid="terms-acceptance-gate"
    >
      <div className="flex w-full max-w-[440px] flex-col gap-8">
        <div className="flex flex-col gap-5">
          <HackerAISVG
            theme="dark"
            scale={0.19}
            className="hidden dark:block"
          />
          <HackerAISVG theme="light" scale={0.19} className="dark:hidden" />
          <div className="flex flex-col gap-2.5">
            <h1 className="text-[32px] leading-[38px] font-semibold tracking-[-0.02em]">
              {isNewAccount ? "Before you start" : "We've updated our Terms"}
            </h1>
            <p className="text-muted-foreground text-base">
              {isNewAccount
                ? "HackerAI is for authorized security testing only."
                : TERMS_UPDATE.changes.length > 0
                  ? `Effective ${formatPublicPageDate(TERMS_UPDATE.effectiveDate)}. What changed:`
                  : `Effective ${formatPublicPageDate(TERMS_UPDATE.effectiveDate)}.`}
            </p>
          </div>
        </div>

        {isNewAccount ? (
          <div className="flex flex-col gap-2.5">
            <ConfirmationRow
              checked={agreedToTerms}
              onChange={setAgreedToTerms}
            >
              I agree to the{" "}
              <PolicyLink href="/terms-of-service">Terms of Service</PolicyLink>{" "}
              and <PolicyLink href="/privacy-policy">Privacy Policy</PolicyLink>
              .
            </ConfirmationRow>
            <ConfirmationRow
              checked={authorizedTesting}
              onChange={setAuthorizedTesting}
            >
              I&apos;ll only test systems I own or have written permission to
              test.
            </ConfirmationRow>
          </div>
        ) : (
          <div className="border-border flex flex-col gap-3.5 rounded-xl border p-5 text-[15px] leading-[22px]">
            {TERMS_UPDATE.changes.length > 0 && (
              <ul className="flex flex-col gap-3.5">
                {TERMS_UPDATE.changes.map((change) => (
                  <li key={change} className="flex items-start gap-3">
                    <span className="flex h-[22px] w-5 shrink-0 items-center justify-center">
                      <span className="bg-muted-foreground size-[5px] rounded-full" />
                    </span>
                    {change}
                  </li>
                ))}
              </ul>
            )}
            <div className={TERMS_UPDATE.changes.length > 0 ? "pl-8" : ""}>
              <PolicyLink href="/terms-of-service">
                Read the full Terms of Service
              </PolicyLink>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-4">
          <Button
            size="lg"
            className="h-12 w-full rounded-[10px] text-base"
            disabled={!canContinue || submitting}
            onClick={handleContinue}
          >
            {isNewAccount ? "Continue" : "Agree and continue"}
          </Button>
          {failed && (
            <p role="alert" className="text-destructive text-center text-sm">
              Your agreement wasn&apos;t saved. Try again.
            </p>
          )}
          {!isNewAccount && (
            <p className="text-muted-foreground text-center text-sm">
              By agreeing, you accept the updated{" "}
              <PolicyLink href="/terms-of-service">Terms</PolicyLink> and{" "}
              <PolicyLink href="/privacy-policy">Privacy Policy</PolicyLink>.
            </p>
          )}
          <p className="text-muted-foreground flex flex-wrap justify-center gap-x-1.5 text-center text-sm">
            {user?.email && (
              <>
                <span className="break-all">Signed in as {user.email}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <a href="/logout" className={`text-foreground ${linkClassName}`}>
              Sign out
            </a>
          </p>
        </div>
      </div>
    </main>
  );
}
