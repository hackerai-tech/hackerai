import { useEffect, useState } from "react";

/**
 * Whether `deadline` (epoch ms) has not passed yet. Re-renders when it does,
 * for promises that end with time alone, which never re-runs a query.
 */
export function useBeforeDeadline(deadline: number | undefined): boolean {
  const [passed, setPassed] = useState<number>();
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(
      () => setPassed(deadline),
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deadline]);
  return deadline !== undefined && passed !== deadline;
}
