"use client";

import * as GlobalState from "./GlobalState";
import type {
  GlobalStateCoreType,
  SidebarToolMatchSnapshot,
  SidebarVisibilityContextType,
} from "./GlobalState";
import type { SidebarContent } from "@/types/chat";

type SidebarActionsSlice = Pick<
  ReturnType<typeof GlobalState.useSidebarContent>,
  | "openSidebar"
  | "restoreSidebar"
  | "closeSidebar"
  | "setSidebarContent"
  | "updateSidebarContent"
>;

// Resolved once at module load time so React hook call graphs stay static.
// In production and real-provider tests, callers subscribe directly to the
// isolated contexts (avoiding SidebarContentContext streaming updates). In
// unit tests that partially mock `@/app/contexts/GlobalState` (including mocks
// that stub only a subset of `useGlobalStateActions`), callers fall back
// transparently whenever the new split hooks are not all present.
const hasSplitSidebarSelectors =
  typeof GlobalState.useGlobalStateCore === "function" &&
  typeof GlobalState.useSidebarVisibility === "function" &&
  typeof GlobalState.useIsSidebarToolActive === "function" &&
  typeof GlobalState.useGlobalStateActions === "function";

export const useGlobalStateCoreCompat: () => GlobalStateCoreType =
  hasSplitSidebarSelectors
    ? GlobalState.useGlobalStateCore
    : () => GlobalState.useGlobalState();

export const useSidebarVisibilityCompat: () => SidebarVisibilityContextType =
  hasSplitSidebarSelectors
    ? GlobalState.useSidebarVisibility
    : () => {
        const state =
          typeof GlobalState.useSidebarContent === "function"
            ? GlobalState.useSidebarContent()
            : GlobalState.useGlobalState();
        return {
          sidebarOpen: Boolean(state?.sidebarOpen),
          sidebarExplicitCloseCount: state?.sidebarExplicitCloseCount ?? 0,
          isGoalSidebar: Boolean(
            state?.sidebarContent &&
            "kind" in state.sidebarContent &&
            state.sidebarContent.kind === "goal",
          ),
        };
      };

export const useSidebarActionsCompat: () => SidebarActionsSlice =
  hasSplitSidebarSelectors
    ? GlobalState.useGlobalStateActions
    : () =>
        typeof GlobalState.useSidebarContent === "function"
          ? GlobalState.useSidebarContent()
          : GlobalState.useGlobalState();

export const useSidebarSnapshotGetterCompat: () => () => SidebarToolMatchSnapshot =
  hasSplitSidebarSelectors
    ? () => GlobalState.useGlobalStateActions().getSidebarSnapshot
    : () => {
        const state =
          typeof GlobalState.useSidebarContent === "function"
            ? GlobalState.useSidebarContent()
            : GlobalState.useGlobalState();
        return () => ({
          sidebarOpen: Boolean(state?.sidebarOpen),
          sidebarContent: state?.sidebarContent ?? null,
        });
      };

export const useIsSidebarToolActiveCompat: (
  toolCallId: string,
  typeGuard: (content: SidebarContent) => boolean,
  disabled?: boolean,
) => boolean = hasSplitSidebarSelectors
  ? GlobalState.useIsSidebarToolActive
  : (toolCallId, typeGuard, disabled = false) => {
      const { sidebarOpen, sidebarContent } =
        typeof GlobalState.useSidebarContent === "function"
          ? GlobalState.useSidebarContent()
          : GlobalState.useGlobalState();
      return (
        !disabled &&
        sidebarOpen &&
        sidebarContent != null &&
        typeGuard(sidebarContent) &&
        "toolCallId" in sidebarContent &&
        (sidebarContent as { toolCallId?: string }).toolCallId === toolCallId
      );
    };
