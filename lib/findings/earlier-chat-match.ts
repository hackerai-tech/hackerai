/**
 * Whether a user already has a finding on the same site in another chat.
 * Content-free on purpose: it measures how often repeats happen outside
 * projects without recording the site.
 */
export type EarlierChatMatch =
  "none" | "same_site" | "same_weakness" | "unknown";

type FindingPlace = { target: string; cwe?: string };

const LOCAL_SITE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/;

/**
 * Comparable site of a free-form target: its host without scheme, port or a
 * leading "www.", or the text itself when it names no host, such as a
 * repository. Null for a local address, which is a different app in each chat.
 */
export function findingSite(target: string): string | null {
  const text = target
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const authority = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const host = authority
    .split(/[/?#\s]/, 1)[0]
    .replace(/^.*@/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
  if (LOCAL_SITE.test(host)) return null;
  const namesHost = /^(?:[a-z0-9_-]+\.)+[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/;
  return namesHost.test(host) ? host.replace(/^www\./, "") : text || null;
}

/** `complete` is false when older findings were left unread. */
export function classifyEarlierChatMatch(
  finding: FindingPlace,
  otherChatFindings: FindingPlace[],
  complete: boolean,
): EarlierChatMatch {
  const site = findingSite(finding.target);
  if (!site) return "unknown";
  const sameSite = otherChatFindings.filter(
    (other) => findingSite(other.target) === site,
  );
  if (finding.cwe && sameSite.some((other) => other.cwe === finding.cwe))
    return "same_weakness";
  if (sameSite.length) return "same_site";
  return complete ? "none" : "unknown";
}
