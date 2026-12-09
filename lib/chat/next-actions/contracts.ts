import { z } from "zod";
export {
  buildPredictionSources,
  hasExplicitPredictionStop,
  type PredictionSource,
} from "./sources";

export const NEXT_ACTIONS_FLAG = "contextual-next-actions";
export const NEXT_ACTIONS_VERSION = 1;
// Legacy field name: this versions the saved prediction format/behavior, not truth or authorization.
// 7: saved drafts from before wait replies counted as the latest stop/resume are not restored.
export const NEXT_ACTIONS_VALIDATION_VERSION = 7;
export const nextActionsRequestSchema = z
  .object({
    chatId: z.string().uuid(),
    restoreOnly: z.boolean().optional(),
    messageId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[\w-]+$/),
  })
  .strict();
/** Models sometimes return the abstention as the string "null" instead of JSON null. */
export const isNullAbstention = (text: string) =>
  text.trim().toLowerCase() === "null";
export const nextActionsResponseSchema = z.object({
  batchId: z.string(),
  messageId: z.string(),
  mode: z.enum(["ask", "agent"]),
  validationVersion: z.number().int().optional(),
  // Batches saved before this normalization can still contain "null".
  suggestions: z
    .array(z.string().trim().min(1).max(240))
    .max(3)
    .transform((suggestions) =>
      suggestions.filter((text) => !isNullAbstention(text)),
    ),
});
export type NextActionsBatch = z.infer<typeof nextActionsResponseSchema>;
export const emptyNextActionsResponseSchema = z.object({
  suggestions: z.array(z.never()).max(0),
});
export type CompletedPredictionTurn = { chatId: string; messageId: string };

export const predictedNextActionSchema = z
  .object({
    suggestion: z.string().max(240).nullable(),
  })
  .strict();

/** A prediction is editable user text; it never establishes facts or grants access. */
export function parsePredictedNextAction(output: unknown): string[] {
  const parsed = predictedNextActionSchema.safeParse(output);
  if (!parsed.success || parsed.data.suggestion === null) return [];
  const text = parsed.data.suggestion.trim();
  if (
    !text ||
    isNullAbstention(text) ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text)
  )
    return [];
  // Composer commands have their own explicit entry flow; a prediction cannot select one.
  if (/^\/|(?:^|\s)\/goal(?=\s|$)/i.test(text)) return [];
  // Utility models can emit schema-valid filler. Abstain rather than put a
  // sustained word/phrase loop in the user's composer (at most 240 chars).
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  for (let width = 1; width <= 4; width++) {
    let repeated = width;
    for (let index = width; index < tokens.length; index++) {
      repeated = tokens[index] === tokens[index - width] ? repeated + 1 : width;
      if (repeated >= Math.max(12, width * 4)) return [];
    }
  }
  return [text];
}
