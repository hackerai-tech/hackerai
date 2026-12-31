import type { GenericDatabaseReader } from "convex/server";

import type { DataModel } from "../_generated/dataModel";

export async function hasActiveBillingSuspension(
  db: GenericDatabaseReader<DataModel>,
  userId: string,
): Promise<boolean> {
  const suspension = await db
    .query("user_suspensions")
    .withIndex("by_user_status_source_created", (q) =>
      q.eq("user_id", userId).eq("status", "active"),
    )
    .first();
  return suspension !== null;
}
