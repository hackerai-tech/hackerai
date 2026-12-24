interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

// Only an escaped host directly after the scheme, never brackets in user info,
// a path or a query.
const ESCAPED_IPV6_HOST =
  /^(https?:\/\/)%5B([\da-f:.]+)%5D(?=(?::\d+)?(?:[/?#]|$))/i;

function restoreIpv6Host(href: string): string {
  const restored = href.replace(ESCAPED_IPV6_HOST, "$1[$2]");
  return restored !== href && URL.canParse(restored) ? restored : href;
}

/**
 * Rehype plugin: give IPv6 links back the host brackets that Markdown
 * conversion percent-escapes. Without them the URL does not parse, and the
 * link check that runs next shows "[blocked]" instead of the link.
 */
export function rehypeIpv6LinkHosts() {
  return function visit(node: HastNode): void {
    const href = node.properties?.href;
    if (node.tagName === "a" && typeof href === "string") {
      node.properties!.href = restoreIpv6Host(href);
    }
    node.children?.forEach(visit);
  };
}
