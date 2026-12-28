/**
 * Lets a task switch commit from the hover prefetch instead of waiting for the
 * server. ChatLayout already renders the chat from the URL, so this must stay
 * empty. Keep it out of app/(chat)/, where Findings and Schedules would use it.
 */
export default function Loading() {
  return null;
}
