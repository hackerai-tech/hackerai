/** @jest-environment node */
import { createHash } from "node:crypto";
import { generateS3UploadUrl } from "../s3Utils";
import { imageUploadChecksum } from "../../lib/utils/browser-file-upload";

// jest.config maps the SDK to stubs. Exercise the installed signer offline.
jest.mock("@aws-sdk/client-s3", () =>
  jest.requireActual("../../node_modules/@aws-sdk/client-s3"),
);
jest.mock("@aws-sdk/s3-request-presigner", () =>
  jest.requireActual("../../node_modules/@aws-sdk/s3-request-presigner"),
);

it("signs the browser digest into the PUT URL and reserves the trusted prefix only for bound uploads", async () => {
  process.env.AWS_S3_ACCESS_KEY_ID = "test-access-key";
  process.env.AWS_S3_SECRET_ACCESS_KEY = "test-secret-key";
  process.env.AWS_S3_REGION = "us-east-1";
  process.env.AWS_S3_BUCKET_NAME = "test-bucket";
  const file = new File(["fixture"], "sample.png", { type: "image/png" });
  const digest = await imageUploadChecksum(file);
  expect(digest).toBe(createHash("sha256").update("fixture").digest("base64"));
  const signed = await generateS3UploadUrl(
    file.name,
    file.type,
    "owner",
    file.size,
    undefined,
    digest,
  );
  expect(
    new URL(signed.uploadUrl).searchParams.get("x-amz-checksum-sha256"),
  ).toBe(digest);
  expect(signed.s3Key).toMatch(/^users\/owner\/sha256-/);
  const legacy = await generateS3UploadUrl(
    "sha256-sample.png",
    file.type,
    "owner",
    file.size,
  );
  expect(legacy.s3Key).not.toMatch(/^users\/owner\/sha256-/);
});
