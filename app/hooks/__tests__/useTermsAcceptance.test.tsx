import { act, renderHook, waitFor } from "@testing-library/react";
import {
  INTRODUCTORY_TERMS_VERSION,
  type TermsRelease,
} from "@/lib/legal/terms-acceptance";
import { useTermsAcceptance } from "../useTermsAcceptance";

let mockRelease: TermsRelease | undefined;
jest.mock("@/lib/legal/terms-acceptance", () => {
  const actual = jest.requireActual("@/lib/legal/terms-acceptance");
  return {
    ...actual,
    get TERMS_RELEASE() {
      return mockRelease ?? actual.TERMS_RELEASE;
    },
  };
});

let mockUser: { id: string; createdAt: string } | null;
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: mockUser }),
}));

const MATERIAL: TermsRelease = {
  version: "2027-02-01",
  summary: ["Example change for tests"],
};
const OLDER_ACCOUNT = { id: "user_1", createdAt: "2026-01-01T00:00:00.000Z" };

const fetchMock = jest.fn();
const reply = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
// Lets the status request and its response handling finish.
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));

beforeEach(() => {
  mockRelease = MATERIAL;
  mockUser = OLDER_ACCOUNT;
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("useTermsAcceptance after a release that requires every account", () => {
  it("prompts an older account that has no receipt for this version", async () => {
    window.localStorage.setItem(
      `hackerai:terms-cleared:${OLDER_ACCOUNT.id}:${MATERIAL.version}`,
      "1",
    );
    fetchMock.mockResolvedValue(
      reply({
        requirement: "updated_terms",
        accepted: false,
        termsVersion: MATERIAL.version,
      }),
    );
    const { result } = renderHook(() => useTermsAcceptance());
    await waitFor(() =>
      expect(result.current.state).toEqual({
        status: "required",
        kind: "updated_terms",
      }),
    );
  });

  it.each([
    [
      "is unavailable",
      () => fetchMock.mockResolvedValue(reply({ requirement: null }, 503)),
    ],
    ["fails", () => fetchMock.mockRejectedValue(new TypeError("offline"))],
  ])("keeps the loading shell when the status check %s", async (_, fail) => {
    fail();
    const { result } = renderHook(() => useTermsAcceptance());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.state).toEqual({ status: "checking" });
  });

  it("reloads once instead of prompting or clearing for another server version", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    fetchMock.mockResolvedValue(
      reply({
        requirement: "none",
        accepted: true,
        termsVersion: "2027-03-01",
      }),
    );
    const first = renderHook(() => useTermsAcceptance());
    await settle();
    expect(first.result.current.state).toEqual({ status: "checking" });
    first.unmount();

    // Same tab after the reload still sees a mismatch: no second reload.
    const second = renderHook(() => useTermsAcceptance());
    await settle();
    expect(second.result.current.state).toEqual({ status: "checking" });
    expect(
      Object.keys(window.sessionStorage).filter((key) =>
        key.startsWith("hackerai:terms-reloaded:"),
      ),
    ).toHaveLength(1);
    expect(Object.keys(window.localStorage)).toEqual([]);
    consoleError.mockRestore();
  });

  it("opens without a request once the server verified the receipt", async () => {
    fetchMock.mockResolvedValue(
      reply({
        requirement: "none",
        accepted: true,
        termsVersion: MATERIAL.version,
      }),
    );
    const first = renderHook(() => useTermsAcceptance());
    await waitFor(() =>
      expect(first.result.current.state).toEqual({ status: "clear" }),
    );
    first.unmount();

    const second = renderHook(() => useTermsAcceptance());
    expect(second.result.current.state).toEqual({ status: "clear" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("requires an affirmative receipt response to open the app", async () => {
    fetchMock.mockResolvedValue(
      reply({
        requirement: "none",
        accepted: false,
        termsVersion: MATERIAL.version,
      }),
    );
    const { result } = renderHook(() => useTermsAcceptance());
    await settle();
    expect(result.current.state).toEqual({ status: "checking" });
  });

  it("keeps the gate open when the submission produced no receipt", async () => {
    fetchMock
      .mockResolvedValueOnce(
        reply({
          requirement: "updated_terms",
          accepted: false,
          termsVersion: MATERIAL.version,
        }),
      )
      .mockResolvedValueOnce(reply({ requirement: "none", accepted: false }));
    const { result } = renderHook(() => useTermsAcceptance());
    await waitFor(() =>
      expect(result.current.state).toEqual({
        status: "required",
        kind: "updated_terms",
      }),
    );

    await act(async () => {
      await expect(result.current.accept(false)).rejects.toThrow(
        "Terms acceptance was not saved",
      );
    });
    expect(result.current.state).toEqual({
      status: "required",
      kind: "updated_terms",
    });
    expect(Object.keys(window.localStorage)).toEqual([]);
  });

  it("ignores a status that arrives after sign-out", async () => {
    let respond!: (value: unknown) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (respond = resolve)));
    const { rerender } = renderHook(() => useTermsAcceptance());
    mockUser = null;
    rerender();
    respond(
      reply({
        requirement: "none",
        accepted: true,
        termsVersion: MATERIAL.version,
      }),
    );
    await settle();

    expect(Object.keys(window.localStorage)).toEqual([]);
  });
});

describe("useTermsAcceptance for the introductory version", () => {
  beforeEach(() => {
    mockRelease = { version: INTRODUCTORY_TERMS_VERSION, summary: [] };
    mockUser = { id: "user_new", createdAt: "2026-12-09T10:00:00.000Z" };
  });

  it("leaves the app open when the status check fails", async () => {
    fetchMock.mockResolvedValue(reply({ requirement: null }, 503));
    const { result } = renderHook(() => useTermsAcceptance());
    await waitFor(() =>
      expect(result.current.state).toEqual({ status: "clear" }),
    );
  });

  it("checks again next time when the gate was off rather than accepted", async () => {
    fetchMock.mockResolvedValue(
      reply({
        requirement: "none",
        accepted: false,
        termsVersion: INTRODUCTORY_TERMS_VERSION,
      }),
    );
    const first = renderHook(() => useTermsAcceptance());
    await waitFor(() =>
      expect(first.result.current.state).toEqual({ status: "clear" }),
    );
    first.unmount();

    renderHook(() => useTermsAcceptance());
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not check accounts created before the signup gate", () => {
    mockUser = OLDER_ACCOUNT;
    const { result } = renderHook(() => useTermsAcceptance());
    expect(result.current.state).toEqual({ status: "clear" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
