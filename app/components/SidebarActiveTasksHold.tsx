"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { useActiveTasks } from "@/app/hooks/useChats";

/** Starts a hold and returns the function that ends it. */
type HoldActiveTasks = () => () => void;

const HoldActiveTasksContext = createContext<HoldActiveTasks | null>(null);

export const HoldActiveTasksProvider = HoldActiveTasksContext.Provider;

/**
 * The Active list, unchanged while a row is in use. A run that starts or ends
 * moves its task to another section, which would close the row's open menu or
 * dialog and lose an unsaved title.
 */
export function useHeldActiveTasks() {
  const latest = useActiveTasks();
  const [holdCount, setHoldCount] = useState(0);
  const [shown, setShown] = useState(latest);
  if (holdCount === 0 && shown !== latest) setShown(latest);

  const hold = useCallback<HoldActiveTasks>(() => {
    setHoldCount((count) => count + 1);
    return () => setHoldCount((count) => count - 1);
  }, []);

  return { activeTasks: shown, hold };
}

/** Keeps a sidebar row in its section while it is in use. */
export function useHoldActiveTasks(isInUse: boolean) {
  const hold = useContext(HoldActiveTasksContext);
  useEffect(() => {
    if (isInUse) return hold?.();
  }, [isInUse, hold]);
}
