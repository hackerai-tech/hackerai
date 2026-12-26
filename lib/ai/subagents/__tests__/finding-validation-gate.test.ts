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

  it("ignores embedded URL query values when classifying titles without a CWE", () => {
    const xssKey = findingCheckKey({
      ...finding,
      cwe: undefined,
      title: "Reflected XSS in search",
    });
    const ssrfWithQueryValue = {
      ...finding,
      cwe: undefined,
      title: "SSRF at https://shop.example.com/fetch?url=xss",
    };
    expect(findingCheckKey(ssrfWithQueryValue)).not.toBe(xssKey);
    expect(
      decide({
        finding: ssrfWithQueryValue,
        startedCheckKeys: [xssKey],
      }),
    ).toEqual({
      eligible: true,
      key: findingCheckKey(ssrfWithQueryValue),
    });
  });

  it("groups by category without a CWE, but never groups uncategorized findings", () => {
    const key = (title: string) =>
      findingCheckKey({ ...finding, cwe: undefined, title });
    expect(key("SQL injection in search")).toBe(
      key("SQL injection in filters"),
    );
    expect(key("Odd behavior A")).not.toBe(key("Odd behavior B"));
  });

  it("keeps unsupported URL schemes apart and normalizes localhost with paths", () => {
    const key = (target: string) =>
      findingCheckKey({ ...finding, endpoint: undefined, target });
    expect(key("ftp://files-a.example.test")).not.toBe(
      key("ftp://files-b.example.test"),
    );
    expect(key("ssh://bastion-a.example.test")).not.toBe(
      key("ssh://bastion-b.example.test"),
    );
    expect(key("localhost/api/orders")).toBe(
      key("http://localhost/api/orders"),
    );
    expect(key("localhost/api/orders")).toBe(key("localhost/api/invoices"));
  });

  it("keeps targets without a host apart", () => {
    const key = (target: string) =>
      findingCheckKey({ ...finding, endpoint: undefined, target });
    expect(key("/work/app-one")).not.toBe(key("/work/app-two"));
    expect(key("Billing service (staging)")).not.toBe(
      key("Orders service (staging)"),
    );
  });
});
