import { describe, expect, it } from "@jest/globals";
import {
  SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
  skipTriggerRunDataDownload,
} from "../trigger-run-retrieve";

describe("SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS", () => {
  it("returns the exact run response reference without resolving presigned payload/output URLs", () => {
    const rawRun = {
      id: "run_123",
      status: "EXECUTING",
      metadata: { chatId: "chat-1", userId: "user-1" },
      payloadPresignedUrl: "https://s3.example.test/offloaded-payload-4mb",
      outputPresignedUrl: "https://s3.example.test/offloaded-output-2mb",
    };

    expect(skipTriggerRunDataDownload(rawRun)).toBe(rawRun);
    expect(SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS.prepareData(rawRun)).toBe(
      rawRun,
    );
  });
});
