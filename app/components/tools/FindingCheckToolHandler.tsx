"use client";

import Link from "next/link";
import { memo } from "react";
import { ArrowUpRight, ShieldCheck } from "lucide-react";
import type { ChatStatus } from "@/types/chat";
import ToolBlock from "@/components/ui/tool-block";
import {
  FINDING_CHECK_NOT_STARTED,
  FINDING_CHECK_REFUSALS,
} from "@/lib/findings/independent-check";
import { ToolErrorHandler } from "./ToolErrorHandler";

const icon = <ShieldCheck aria-hidden="true" />;

/** A check the user asked for. Only fixed copy is shown for a refusal. */
export const FindingCheckToolHandler = memo(function FindingCheckToolHandler({
  part,
  status,
}: {
  part: any;
  status: ChatStatus;
}) {
  const { toolCallId = "", state, input, output } = part;
  const result = output?.result ?? output;

  if (state === "input-streaming" || state === "input-available")
    return status === "streaming" ? (
      <ToolBlock icon={icon} action="Starting independent check" isShimmer />
    ) : null;
  if (state !== "output-available" && state !== "output-error") return null;
  if (state === "output-error" || result?.success !== true) {
    const refusal =
      state === "output-available" &&
      typeof result?.error === "string" &&
      Object.hasOwn(FINDING_CHECK_REFUSALS, result.error)
        ? FINDING_CHECK_REFUSALS[result.error]
        : undefined;
    return (
      <ToolErrorHandler
        content={{
          kind: "tool-error",
          errorKind: refusal ? "validation" : "execution",
          isExecuting: false,
          toolName: "Independent check",
          toolCallId,
          action: "Independent check wasn't started",
          title: "The independent check wasn't started",
          summary: refusal ?? FINDING_CHECK_NOT_STARTED,
          nextStep: "The finding is unchanged.",
        }}
      />
    );
  }
  return (
    <div className="space-y-2">
      <ToolBlock
        icon={icon}
        action="Independent check started"
        target="Result pending"
      />
      {typeof input?.finding_id === "string" ? (
        <Link
          href={`/findings?finding=${encodeURIComponent(input.finding_id)}`}
          className="inline-flex items-center gap-1 rounded text-sm font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          View finding
          <ArrowUpRight
            className="size-3.5 text-muted-foreground"
            aria-hidden="true"
          />
        </Link>
      ) : null}
    </div>
  );
});
