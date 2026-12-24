import { rehypeIpv6LinkHosts } from "../markdown-ipv6-links";

function linkHref(href: string): unknown {
  const link = { type: "element", tagName: "a", properties: { href } };
  rehypeIpv6LinkHosts()({
    type: "root",
    children: [{ type: "element", tagName: "p", children: [link] }],
  });
  return link.properties.href;
}

describe("rehypeIpv6LinkHosts", () => {
  it.each([
    ["http://%5B::1%5D:8080/admin", "http://[::1]:8080/admin"],
    ["https://%5b2001:db8::1%5d", "https://[2001:db8::1]"],
    // Brackets after the host are data and stay escaped.
    [
      "https://%5B2001:db8::1%5D/a%5Bb%5D?q=%5Bx%5D#c",
      "https://[2001:db8::1]/a%5Bb%5D?q=%5Bx%5D#c",
    ],
  ])("restores the host brackets of %s", (href, expected) => {
    expect(linkHref(href)).toBe(expected);
  });

  it.each([
    ["an invalid address", "http://%5Bdead:beef%5D/"],
    ["user info that looks like an address", "https://%5B::1%5D@example.com/"],
    ["an address inside a query", "https://example.com/?u=http://%5B::1%5D/"],
    ["another scheme", "javascript://%5B::1%5D/"],
  ])("leaves %s alone", (_label, href) => {
    expect(linkHref(href)).toBe(href);
  });
});
