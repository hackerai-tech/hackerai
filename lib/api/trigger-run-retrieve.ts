import type { runs } from "@trigger.dev/sdk";

export type TriggerRunRetrieveOptions = NonNullable<
  Parameters<typeof runs.retrieve>[1]
>;

export type TriggerRunMetadataOnlyOptions = TriggerRunRetrieveOptions & {
  prepareData: <T>(data: T) => T;
};

/**
 * Identity `prepareData` callback for Trigger.dev `runs.retrieve()`.
 *
 * SDK `runs.retrieve()` defaults `prepareData` to downloading offloaded S3
 * presigned payload/output packets (up to several MB per run). Status and
 * metadata-only callers pass this override to skip those downloads.
 *
 * NEVER use on callers that read `run.payload` or `run.output`.
 */
export const skipTriggerRunDataDownload = <T>(data: T): T => data;

export const SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS: TriggerRunMetadataOnlyOptions =
  {
    prepareData: skipTriggerRunDataDownload,
  };
