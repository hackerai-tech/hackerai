import useSWR from "swr";

const route = "/api/agent/follow-ups";

// Start the lookup while the Agent is working, before a short-lived steer
// appears. Scope the cache to the account, including on a shared device.
export function useEditableFollowUps(
  userId: string | undefined,
  needed: boolean,
) {
  const { data, error } = useSWR(
    userId && needed ? [route, userId] : null,
    async () => {
      const response = await fetch(route, { cache: "no-store" });
      return response.ok && (await response.json()).enabled === true;
    },
    { shouldRetryOnError: false, revalidateOnFocus: false },
  );
  return !error && data === true;
}
