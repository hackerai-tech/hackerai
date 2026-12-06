import {
  formatReportMessage,
  isReportChatId,
  newReportChatId,
  shouldPostReport,
} from "../report-chat";

describe("schedule report chats", () => {
  it("keeps Finding titles from breaking the report's links", () => {
    const text = formatReportMessage({
      name: "Weekly [digest]",
      clipped: false,
      entries: [
        {
          title: "XSS](https://evil.example) in <search>",
          findingId: "f 1",
          chatId: "task",
          messageId: "m",
          repeated: false,
        },
      ],
    });
    expect(text).toContain("**Weekly \\[digest\\]**");
    expect(text).toContain(
      "- [XSS\\]\\(https://evil.example\\) in \\<search\\>](/findings?finding=f%201) · [source](/c/task#message=m)",
    );
  });

  it("posts the first report and later only news", () => {
    expect(shouldPostReport({ hasChat: false, newCount: 0 })).toBe(true);
    expect(shouldPostReport({ hasChat: true, newCount: 0 })).toBe(false);
    expect(shouldPostReport({ hasChat: true, newCount: 2 })).toBe(true);
  });

  it("recognizes only report chat ids", () => {
    expect(isReportChatId(newReportChatId("abc"))).toBe(true);
    expect(isReportChatId("1b4e28ba-2fa1-11d2-883f-0016d3cca427")).toBe(false);
  });
});
