"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "convex/react";
import { toast } from "sonner";
import { KeyRound } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useGlobalState } from "@/app/contexts/GlobalState";
import {
  setPendingSavedLoginIds,
  usePendingSavedLoginIds,
  useSavedLoginsEnabled,
  useSavedLoginsExposure,
  useSavedLoginsList,
  useSetChatSavedLogins,
} from "@/app/hooks/useSavedLogins";
import { SavedLoginStatus } from "./SavedLoginStatus";

const MAX_SELECTED = 2;
const CLOUD_ONLY = "Saved logins work in Cloud runs only";

/** Composer control: the saved logins this chat's Agent runs start with. */
export function SavedLoginPicker({ chatId }: { chatId: string }) {
  const enabled = useSavedLoginsEnabled();
  const { sandboxPreference, activeProjectId } = useGlobalState();
  const chat = useQuery(
    api.chats.getChatByIdFromClient,
    enabled === true ? { id: chatId } : "skip",
  );
  const existing = chat ?? null;
  const projectId = existing ? existing.project_id : activeProjectId;
  // Wait for saved-chat scope resolution only when chat query is still loading
  // if needed; using `projectId ?? null` scopes the Convex subscription strictly
  // to personal logins (+ this single project if any) without cross-project churn.
  const logins = useSavedLoginsList(
    enabled === true,
    (projectId as Id<"projects"> | undefined) ?? null,
  );
  const pending = usePendingSavedLoginIds(chatId);
  const setForChat = useSetChatSavedLogins();
  const [optimistic, setOptimistic] = useState<{
    chatId: string;
    ids: string[];
  } | null>(null);
  const optimisticRef = useRef<{ chatId: string; ids: string[] } | null>(null);
  const mutationSeqRef = useRef(0);
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);

  // Once the chat exists its row holds the choice; drop the first-message copy.
  useEffect(() => {
    if (existing) setPendingSavedLoginIds(chatId, []);
  }, [chatId, existing]);
  const serverIdsKey = existing
    ? (existing.saved_login_ids ?? []).join(",")
    : "";
  useEffect(() => {
    if (inFlightRef.current === 0 && optimisticRef.current?.chatId === chatId) {
      optimisticRef.current = null;
      setOptimistic(null);
    }
  }, [chatId, serverIdsKey]);
  const cloud = (existing?.sandbox_type ?? sandboxPreference) === "e2b";
  const inScope = (logins ?? []).filter(
    (login) => !login.project_id || login.project_id === projectId,
  );
  const activeOptimistic =
    existing && optimistic?.chatId === chatId ? optimistic.ids : null;
  const stored: string[] = existing
    ? (activeOptimistic ?? existing.saved_login_ids ?? [])
    : pending;
  // Only logins usable in this chat now: a deleted or out-of-scope id is
  // never shown, counted or sent back.
  const selected = stored.filter((id) =>
    inScope.some((login) => login._id === id),
  );
  // A new chat's pending choice keeps only what is still valid, so the first
  // message never carries a deleted or out-of-scope login.
  const prune =
    chat === null && logins !== undefined && selected.length < pending.length;
  useEffect(() => {
    if (prune) setPendingSavedLoginIds(chatId, selected);
  }, [chatId, prune, selected]);
  const shown = enabled === true && inScope.length > 0;
  useSavedLoginsExposure("composer", shown);
  if (!shown) return null;

  const choose = (ids: string[]) => {
    if (!existing) {
      setPendingSavedLoginIds(chatId, ids);
      return;
    }
    const nextState = { chatId, ids };
    optimisticRef.current = nextState;
    setOptimistic(nextState);
    const seq = ++mutationSeqRef.current;
    inFlightRef.current += 1;
    mutationQueueRef.current = mutationQueueRef.current.then(async () => {
      try {
        await setForChat({
          chatId,
          savedLoginIds: ids as Id<"saved_logins">[],
        });
      } catch {
        toast.error("Could not update saved logins. Please try again.");
        if (seq === mutationSeqRef.current) {
          optimisticRef.current = null;
          setOptimistic(null);
        }
      } finally {
        inFlightRef.current -= 1;
      }
    });
  };
  const toggle = (id: string) => {
    const currentBase =
      existing && optimisticRef.current?.chatId === chatId
        ? optimisticRef.current.ids.filter((value) =>
            inScope.some((login) => login._id === value),
          )
        : selected;
    const next = currentBase.includes(id)
      ? currentBase.filter((value) => value !== id)
      : currentBase.length >= MAX_SELECTED
        ? currentBase
        : [...currentBase, id];
    choose(next);
  };
  const count = selected.length;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 shrink-0 gap-1.5 px-2 text-muted-foreground"
          disabled={!cloud}
          title={cloud ? undefined : CLOUD_ONLY}
          aria-label={
            count ? `Saved logins, ${count} selected` : "Saved logins"
          }
        >
          <KeyRound className="size-4" />
          {count ? <span className="text-xs">{count}</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        <div className="mb-2 text-sm font-medium">Saved logins</div>
        <p className="mb-3 text-xs text-muted-foreground">
          The Agent starts signed in as up to {MAX_SELECTED} test accounts.
        </p>
        <ul className="space-y-2">
          {inScope.map((login) => {
            const checked = selected.includes(login._id);
            const inputId = `saved-login-${chatId}-${login._id}`;
            return (
              <li key={login._id} className="flex items-start gap-2">
                <input
                  id={inputId}
                  type="checkbox"
                  className="mt-1"
                  checked={checked}
                  disabled={!checked && count >= MAX_SELECTED}
                  onChange={() => toggle(login._id)}
                />
                <label htmlFor={inputId} className="min-w-0 flex-1 text-sm">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all">{login.name}</span>
                    <SavedLoginStatus status={login.status} />
                  </span>
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {login.account_role}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
