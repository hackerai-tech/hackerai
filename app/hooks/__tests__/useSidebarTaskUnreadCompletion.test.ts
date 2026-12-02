import { renderHook } from "@testing-library/react";
import { useSidebarTaskUnreadCompletion } from "../useSidebarTaskUnreadCompletion";
import { markSidebarTaskVisited } from "@/lib/utils/client-storage";

const unread = (taskId: string, lastRunFinishedAt?: number) =>
  renderHook(() =>
    useSidebarTaskUnreadCompletion({
      taskId,
      lastRunFinishedAt,
      isActive: false,
    }),
  ).result.current;

describe("useSidebarTaskUnreadCompletion", () => {
  beforeEach(() => localStorage.clear());

  it("shows a never-opened report chat as unread, but not other chats", () => {
    // Other chats may have been opened on another device or before storage was cleared.
    expect(unread("report-1", 100)).toBe(true);
    expect(unread("1b4e28ba-2fa1-11d2-883f-0016d3cca427", 100)).toBe(false);
    expect(unread("report-2")).toBe(false);
  });

  it("clears a report chat once it is opened after the report", () => {
    markSidebarTaskVisited("report-1", 200);
    expect(unread("report-1", 100)).toBe(false);
    expect(unread("report-1", 300)).toBe(true);
  });
});
