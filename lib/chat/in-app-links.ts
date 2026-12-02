/**
 * App routes that server-written messages (scheduled reports) link to. Other
 * paths starting with "/" stay sandbox file paths, so these patterns carry a
 * query or hash a file path would not have.
 */
const IN_APP_HREF = [
  /^\/findings\?finding=[^/?#\s]+$/,
  /^\/c\/[^/?#\s]+#message=[^/?#\s]+$/,
  /^\/schedules$/,
];

export function isInAppHref(href: string | undefined): href is string {
  return (
    href !== undefined && IN_APP_HREF.some((pattern) => pattern.test(href))
  );
}
