import { isInAppHref } from "../in-app-links";

describe("isInAppHref", () => {
  it("accepts the routes scheduled reports link to", () => {
    expect(isInAppHref("/findings?finding=abc-1")).toBe(true);
    expect(isInAppHref("/c/task-1#message=m%201")).toBe(true);
    expect(isInAppHref("/schedules")).toBe(true);
  });

  it("leaves sandbox file paths alone", () => {
    // These must keep rendering as file paths, not app navigation.
    expect(isInAppHref("/findings/report.md")).toBe(false);
    expect(isInAppHref("/c/notes.txt")).toBe(false);
    expect(isInAppHref("/schedules/cron.txt")).toBe(false);
    expect(isInAppHref("/tmp/x")).toBe(false);
    expect(isInAppHref(undefined)).toBe(false);
  });
});
