"use client";

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react";
import { isDraftGoalModeById } from "@/lib/utils/client-storage";

type ComposerActions = {
  clearInput: () => void;
  getInput: () => string;
  setInput: (value: string) => void;
};

const ComposerInputContext = createContext<string | undefined>(undefined);
const ComposerActionsContext = createContext<ComposerActions | undefined>(
  undefined,
);

const ComposerGoalContext = createContext<
  | {
      draftId: string | null;
      getDraftId: () => string | null;
      setDraftId: (update: SetStateAction<string | null>) => void;
    }
  | undefined
>(undefined);

export function ComposerStateProvider({ children }: { children: ReactNode }) {
  const [input, setInputState] = useState("");
  const inputRef = useRef(input);
  const [goalDraftId, setGoalDraftIdState] = useState<string | null>(null);
  // Draft persistence reads Goal mode with the text and files, before React
  // publishes a restore or reset made in a layout effect or async handler.
  const goalDraftIdRef = useRef(goalDraftId);
  const setGoalDraftId = useCallback(
    (update: SetStateAction<string | null>) => {
      const next =
        typeof update === "function" ? update(goalDraftIdRef.current) : update;
      goalDraftIdRef.current = next;
      setGoalDraftIdState(next);
    },
    [],
  );
  const getGoalDraftId = useCallback(() => goalDraftIdRef.current, []);
  const goal = useMemo(
    () => ({
      draftId: goalDraftId,
      getDraftId: getGoalDraftId,
      setDraftId: setGoalDraftId,
    }),
    [goalDraftId, getGoalDraftId, setGoalDraftId],
  );

  const setInput = useCallback((value: string) => {
    inputRef.current = value;
    setInputState(value);
  }, []);

  const clearInput = useCallback(() => {
    inputRef.current = "";
    setInputState("");
  }, []);

  const getInput = useCallback(() => inputRef.current, []);
  const actions = useMemo(
    () => ({ clearInput, getInput, setInput }),
    [clearInput, getInput, setInput],
  );

  return (
    <ComposerActionsContext.Provider value={actions}>
      <ComposerInputContext.Provider value={input}>
        <ComposerGoalContext.Provider value={goal}>
          {children}
        </ComposerGoalContext.Provider>
      </ComposerInputContext.Provider>
    </ComposerActionsContext.Provider>
  );
}

export function useComposerInput(): string {
  const input = useContext(ComposerInputContext);
  if (input === undefined) {
    throw new Error(
      "useComposerInput must be used within a ComposerStateProvider",
    );
  }
  return input;
}

export function useComposerActions(): ComposerActions {
  const actions = useContext(ComposerActionsContext);
  if (actions === undefined) {
    throw new Error(
      "useComposerActions must be used within a ComposerStateProvider",
    );
  }
  return actions;
}

// New-chat composers move between centered and bottom placement at mobile
// breakpoints. Keep goal intent with the draft across those component remounts.
// The composer saves it with the rest of its draft (see useComposerDraft), so
// a reset here can never rewrite a draft another tab saved.
export function useComposerGoalMode(draftId: string) {
  const goal = useContext(ComposerGoalContext);
  if (goal === undefined) {
    throw new Error(
      "useComposerGoalMode must be used within a ComposerStateProvider",
    );
  }
  const { getDraftId, setDraftId } = goal;
  useLayoutEffect(() => {
    if (isDraftGoalModeById(draftId)) setDraftId(draftId);
  }, [draftId, setDraftId]);
  const setGoalMode = useCallback(
    (enabled: boolean) => {
      setDraftId((current) =>
        enabled ? draftId : current === draftId ? null : current,
      );
    },
    [draftId, setDraftId],
  );
  const getGoalMode = useCallback(
    () => getDraftId() === draftId,
    [draftId, getDraftId],
  );
  return [goal.draftId === draftId, setGoalMode, getGoalMode] as const;
}
