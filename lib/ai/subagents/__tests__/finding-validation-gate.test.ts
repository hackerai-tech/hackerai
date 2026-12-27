import { describe, expect, it } from "@jest/globals";

import { SUBAGENT_MAX_COST_DOLLARS } from "../contracts";
import {
  decideAutomaticFindingCheck,
  FINDING_INDEPENDENT_CHECK_FLAG,
  FINDING_VALIDATION_MAX_AUTO_PER_RUN,
  FINDING_VALIDATION_MAX_COST_DOLLARS,
  findingCheckKey,
} from "../finding-validation-gate";

const finding = {
  title: "Orders API returns another customer's order",
  target: "https://shop.example.com",
  endpoint: "/api/orders",
  cwe: "CWE-639",
};
type Input = Parameters<typeof decideAutomaticFindingCheck>[0];
const eligible: Input = {
  toolName: "create_vulnerability_report",
  finding,
  severity: "high",
  subscription: "pro",
  permissionMode: "auto_review",
  autoCheckEnabled: true,
  repeatedOccurrence: false,
  startedCheckKeys: [],
};
const decide = (override: Partial<Input> = {}) =>
  decideAutomaticFindingCheck({ ...eligible, ...override });

describe("automatic finding check gate", () => {
  it("exposes the approved limits and flag", () => {
    expect(FINDING_VALIDATION_MAX_COST_DOLLARS).toBe(0.5);
    expect(FINDING_VALIDATION_MAX_COST_DOLLARS).toBeLessThan(
      SUBAGENT_MAX_COST_DOLLARS,
    );
    expect(FINDING_VALIDATION_MAX_AUTO_PER_RUN).toBe(2);
    expect(FINDING_INDEPENDENT_CHECK_FLAG).toBe("finding_independent_check_v1");
  });

  it.each([
    { severity: "high" },
    { severity: "critical" },
    { permissionMode: "full_access" },
    { subscription: "pro-plus" },
    { subscription: "ultra" },
    { subscription: "team" },
  ] satisfies Partial<Input>[])("allows %j", (override) => {
    expect(decide(override)).toEqual({
      eligible: true,
      key: findingCheckKey(finding),
    });
  });

  it.each([
    [{ toolName: "create_dependency_report" }, "unsupported_report"],
    [{ toolName: "update_vulnerability_report" }, "unsupported_report"],
    [{ severity: "medium" }, "severity"],
    [{ severity: "low" }, "severity"],
    [{ severity: "info" }, "severity"],
    [{ subscription: "free" }, "free_plan"],
    [{ permissionMode: "ask_approval" }, "ask_approval"],
    [{ autoCheckEnabled: false }, "disabled_by_user"],
    [{ repeatedOccurrence: true }, "repeated_occurrence"],
    [{ startedCheckKeys: [findingCheckKey(finding)] }, "same_weakness_on_host"],
    [{ startedCheckKeys: ["a", "b"] }, "run_limit"],
  ] satisfies [Partial<Input>, string][])(
    "skips %j as %s",
    (override, reason) => {
      expect(decide(override)).toEqual({ eligible: false, reason });
    },
  );

  it("starts one check for the same weakness across a host's endpoints", () => {
    expect(
      findingCheckKey({
        ...finding,
        title: "Invoices API returns another customer's invoice",
        endpoint: "https://SHOP.example.com./api/invoices?id=1",
      }),
    ).toBe(findingCheckKey(finding));
  });

  it.each([
    { target: "https://admin.example.com" },
    { target: "https://shop.example.com:8443" },
    { endpoint: "https://api.example.com/orders" },
    { cwe: "CWE-89" },
  ])("keeps a separate check for %j", (override) => {
    expect(findingCheckKey({ ...finding, ...override })).not.toBe(
      findingCheckKey(finding),
    );
  });

  it.each([
    "shop.example.com",
    "Shop.Example.com/store",
    "shop.example.com:443",
    "shop.example.com:00443",
    "shop.example.com:80",
    "https://shop.example.com/store?a=1",
    "https://shop.example.com:443",
  ])("reads the host from target %s", (target) => {
    expect(findingCheckKey({ ...finding, target })).toBe(
      findingCheckKey(finding),
    );
  });

  it("canonicalizes bare-host ports the same way as URL ports", () => {
    const urlKey = findingCheckKey({
      ...finding,
      target: "https://shop.example.com:8443",
    });
    expect(
      findingCheckKey({ ...finding, target: "shop.example.com:08443" }),
    ).toBe(urlKey);
    expect(
      findingCheckKey({ ...finding, target: "shop.example.com:8443" }),
    ).toBe(urlKey);
    expect(
      findingCheckKey({ ...finding, target: "shop.example.com:8080" }),
    ).not.toBe(urlKey);
    expect(
      decide({
        finding: { ...finding, target: "shop.example.com:08443" },
        startedCheckKeys: [urlKey],
      }),
    ).toEqual({ eligible: false, reason: "same_weakness_on_host" });
  });

  it("ignores CWE case, leading zeros, and surrounding spaces", () => {
    const key = (cwe: string) => findingCheckKey({ ...finding, cwe });
    expect(key(" cwe-89 ")).toBe(key("CWE-89"));
    expect(key("CWE-089")).toBe(key("CWE-89"));
    expect(key("CWE-089")).not.toBe(key("CWE-890"));
    expect(
      decide({
        finding: { ...finding, cwe: "CWE-089" },
        startedCheckKeys: [key("CWE-89")],
      }),
    ).toEqual({ eligible: false, reason: "same_weakness_on_host" });
    expect(key(" ")).toBe(findingCheckKey({ ...finding, cwe: undefined }));
  });

  it("ignores embedded URL query values across URL forms when classifying titles without a CWE", () => {
    const xssKey = findingCheckKey({
      ...finding,
      cwe: undefined,
      title: "Reflected XSS in search",
    });
    for (const title of [
      "SSRF at https://shop.example.com/fetch?url=xss",
      "SSRF at https://shop.example.com/fetch?url=(ok)xss",
      "SSRF at https://shop.example.com/fetch?url='xss'",
      'SSRF at https://shop.example.com/fetch?url="xss"',
      "SSRF at https://shop.example.com/fetch?url='first xss'",
      'SSRF at https://shop.example.com/fetch?url="first xss"',
      "SSRF at wss://shop.example.com/ws?url=xss",
      "SSRF at shop.example.com/fetch?url='first xss'",
      "SSRF at api/fetch?url='first xss'",
      "Check 'https://shop.example.com/?q=' for SSRF in user's profile",
    ]) {
      const ssrfWithQueryValue = { ...finding, cwe: undefined, title };
      const key = findingCheckKey(ssrfWithQueryValue);
      expect(JSON.parse(key)[1]).toBe("request_forgery");
      expect(key).not.toBe(xssKey);
      expect(
        decide({
          finding: ssrfWithQueryValue,
          startedCheckKeys: [xssKey],
        }),
      ).toEqual({
        eligible: true,
        key,
      });
    }
  });

  it("deduplicates CWE-tagged and untagged findings in the same category while keeping distinct CWEs separate", () => {
    const sqliTagged = {
      ...finding,
      cwe: "CWE-89",
      title: "SQL injection in search",
    };
    const sqliUntagged = {
      ...finding,
      cwe: undefined,
      title: "SQL injection in filters",
    };
    const cmdInjection = {
      ...finding,
      cwe: "CWE-78",
      title: "OS command injection in export",
    };
    const ssrf = {
      ...finding,
      cwe: "CWE-918",
      title: "SSRF in webhook tester",
    };
    const csrf = {
      ...finding,
      cwe: "CWE-352",
      title: "CSRF in profile update",
    };
    const xssUntagged = {
      ...finding,
      cwe: undefined,
      title: "Reflected XSS in search",
    };

    // Mixed CWE-tagged and untagged in the same category deduplicate in either order.
    expect(
      decide({
        finding: sqliUntagged,
        startedCheckKeys: [findingCheckKey(sqliTagged)],
      }),
    ).toEqual({ eligible: false, reason: "same_weakness_on_host" });
    expect(
      decide({
        finding: sqliTagged,
        startedCheckKeys: [findingCheckKey(sqliUntagged)],
      }),
    ).toEqual({ eligible: false, reason: "same_weakness_on_host" });

    // Distinct explicit CWEs in the same broad category stay separate.
    expect(
      decide({
        finding: cmdInjection,
        startedCheckKeys: [findingCheckKey(sqliTagged)],
      }),
    ).toEqual({ eligible: true, key: findingCheckKey(cmdInjection) });
    expect(
      decide({
        finding: csrf,
        startedCheckKeys: [findingCheckKey(ssrf)],
      }),
    ).toEqual({ eligible: true, key: findingCheckKey(csrf) });

    // Different categories never deduplicate.
    expect(
      decide({
        finding: xssUntagged,
        startedCheckKeys: [findingCheckKey(sqliTagged)],
      }),
    ).toEqual({ eligible: true, key: findingCheckKey(xssUntagged) });
  });

  it("groups by category without a CWE, but never groups uncategorized findings", () => {
    const key = (title: string) =>
      findingCheckKey({ ...finding, cwe: undefined, title });
    expect(key("SQL injection in search")).toBe(
      key("SQL injection in filters"),
    );
    expect(key("Odd behavior A")).not.toBe(key("Odd behavior B"));
  });

  it("extracts authorities for network URL schemes and excludes local file URIs", () => {
    const key = (target: string) =>
      findingCheckKey({ ...finding, endpoint: undefined, target });
    // Same non-HTTP host across different paths deduplicates.
    expect(key("ftp://files.example.test/a")).toBe(
      key("ftp://files.example.test/b"),
    );
    expect(key("ftp://files.example.test:21/a")).toBe(
      key("ftp://files.example.test/b"),
    );
    expect(key("ssh://bastion.example.test:22/a")).toBe(
      key("ssh://bastion.example.test/b"),
    );
    expect(key("wss://shop.example.com:443/ws")).toBe(
      key("https://shop.example.com/api"),
    );
    // Distinct hosts and non-default ports remain separate.
    expect(key("ftp://files-a.example.test")).not.toBe(
      key("ftp://files-b.example.test"),
    );
    expect(key("ftp://files.example.test:2121/a")).not.toBe(
      key("ftp://files.example.test/a"),
    );
    expect(key("ssh://bastion-a.example.test")).not.toBe(
      key("ssh://bastion-b.example.test"),
    );
    // Local file URIs have no network host and remain distinct by full path.
    expect(key("file:///work/app-one")).not.toBe(key("file:///work/app-two"));

    // Protocol-relative network URLs normalize to their host, while
    // triple-slash paths and single-label UNC paths stay distinct.
    const protoRelA = key("//shop.example.com/a");
    expect(protoRelA).toBe(key("//shop.example.com/b"));
    expect(protoRelA).toBe(key("//shop.example.com./a"));
    expect(protoRelA).toBe(key("//user:pass@shop.example.com:443/a"));
    expect(protoRelA).toBe(key("https://shop.example.com/a"));
    expect(
      decide({
        finding: {
          ...finding,
          endpoint: undefined,
          target: "//shop.example.com/b",
        },
        startedCheckKeys: [protoRelA],
      }),
    ).toEqual({ eligible: false, reason: "same_weakness_on_host" });
    expect(key("///work/app-one")).not.toBe(key("///work/app-two"));
    expect(key("//work/app-one")).not.toBe(key("//work/app-two"));
  });

  it("handles single-label hosts explicitly while keeping ambiguous label/path targets whole", () => {
    const key = (target: string, endpoint?: string) =>
      findingCheckKey({ ...finding, endpoint, target });
    // Unambiguous single-label hosts normalize to the same host.
    expect(key("localhost/api/orders")).toBe(
      key("http://localhost/api/orders"),
    );
    expect(key("localhost/api/orders")).toBe(key("localhost/api/invoices"));
    expect(key("intranet", "/api")).toBe(key("http://intranet/api"));
    expect(key("intranet:80/api")).toBe(key("http://intranet/api"));
    expect(key("intranet:8080/api")).toBe(key("http://intranet:8080/orders"));
    expect(key("intranet:8080/api")).not.toBe(key("http://intranet/api"));
    // Bare `label/path` without scheme or port is ambiguous with relative local
    // paths (e.g. `services/auth` vs `services/billing`) and compares whole.
    expect(key("intranet/api")).not.toBe(key("http://intranet/api"));
    expect(key("services/auth")).not.toBe(key("services/billing"));
  });

  it("keeps targets without a host apart, including Windows drive paths", () => {
    const key = (target: string) =>
      findingCheckKey({ ...finding, endpoint: undefined, target });
    expect(key("/work/app-one")).not.toBe(key("/work/app-two"));
    expect(key("C://work/app-one")).not.toBe(key("C://work/app-two"));
    expect(key("C:\\work\\app-one")).not.toBe(key("C:\\work\\app-two"));
    expect(
      decide({
        finding: {
          ...finding,
          endpoint: undefined,
          target: "C://work/app-two",
        },
        startedCheckKeys: [key("C://work/app-one")],
      }),
    ).toEqual({ eligible: true, key: key("C://work/app-two") });
    expect(key("Billing service (staging)")).not.toBe(
      key("Orders service (staging)"),
    );
  });
});
