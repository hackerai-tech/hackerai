/**
 * Resume claims at or above this version participate in the deletion barrier.
 * Older in-flight claims fail closed during rolling deployments.
 */
export const DELETION_COORDINATED_RESUME_CLAIM_VERSION = 2;

/** Automatic (saved-card) resume charges before the pause is marked as failed. */
export const PAUSE_RESUME_MAX_ATTEMPTS = 3;
