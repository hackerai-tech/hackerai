export const QUESTION_ANSWER_CHANGE_EVENT = "hackerai-question-draft";
/** Answers kept in memory when browser storage refuses them. */
export const questionAnswerMemory = new Map<string, string>();

const PREFIX = "hackerai-question:";

export const getQuestionAnswerKey = (
  userId: string,
  chatId: string | undefined,
  questionId: string,
): string => `${PREFIX}${userId}:${chatId}:${questionId}`;

/** Removes unsent answers to Agent questions, for one task or for all tasks. */
export const clearQuestionAnswers = (chatId?: string): void => {
  if (typeof window === "undefined") return;
  const matches = (key: string) =>
    key.startsWith(PREFIX) &&
    (chatId === undefined || key.split(":")[2] === chatId);

  for (const key of [...questionAnswerMemory.keys()]) {
    if (matches(key)) questionAnswerMemory.delete(key);
  }
  for (const area of ["localStorage", "sessionStorage"] as const) {
    try {
      const storage = window[area];
      Object.keys(storage)
        .filter(matches)
        .forEach((key) => storage.removeItem(key));
    } catch {
      // Browser storage can be disabled or unavailable.
    }
  }
  window.dispatchEvent(new Event(QUESTION_ANSWER_CHANGE_EVENT));
};
