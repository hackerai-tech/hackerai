import "@testing-library/jest-dom";
import { act, screen } from "@testing-library/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import HomePageClient from "@/app/(chat)/HomePageClient";
import RootLayout from "../layout";

function mockPassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

jest.mock("next/font/google", () => ({
  Geist: () => ({ variable: "" }),
  Geist_Mono: () => ({ variable: "" }),
}));
const mockRouter = {
  replace: jest.fn((href: string) =>
    window.history.replaceState(null, "", href),
  ),
};
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => mockRouter,
}));
jest.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));
jest.mock("@/components/ConvexClientProvider", () => ({
  ConvexClientProvider: mockPassThrough,
}));
jest.mock("../contexts/GlobalState", () => ({
  GlobalStateProvider: mockPassThrough,
  useGlobalState: () => ({
    teamWelcomeDialogOpen: false,
    migrateFromPentestgptDialogOpen: false,
  }),
}));
jest.mock("../contexts/AgentAutoReviewAvailabilityContext", () => ({
  AgentAutoReviewAvailabilityProvider: mockPassThrough,
}));
jest.mock("../contexts/AgentApprovalContext", () => ({
  AgentApprovalProvider: mockPassThrough,
}));
jest.mock("../contexts/PersistentChatHostContext", () => ({
  useHasPersistentChatHost: () => true,
}));
jest.mock("../components/AnalyticsConsentManager", () => ({
  AnalyticsConsentManager: mockPassThrough,
}));
jest.mock("../components/DataStreamProvider", () => ({
  DataStreamProvider: mockPassThrough,
}));
jest.mock("../components/BillingRecoveryReturnNotice", () => ({
  BillingRecoveryReturnNotice: () => null,
}));
jest.mock("../components/DesktopUpdateRequired", () => ({
  DesktopUpdateRequired: () => null,
}));
jest.mock("../components/IntercomSessionCleanup", () => ({
  IntercomSessionCleanup: () => null,
}));
jest.mock("../components/VisualActivityController", () => ({
  VisualActivityController: () => null,
}));
jest.mock("../hooks/usePentestgptMigration", () => ({
  usePentestgptMigration: () => ({ isMigrating: false, migrate: jest.fn() }),
}));

const setSignedIn = (signedIn: boolean) =>
  jest.mocked(useAuth).mockReturnValue({
    user: signedIn ? { id: "user-1" } : null,
  } as ReturnType<typeof useAuth>);

describe("returning from an extra usage checkout", () => {
  let root: Root;

  beforeEach(() => setSignedIn(true));

  const openPage = async (
    path: string,
    page: ReactNode = <main>Page</main>,
  ) => {
    window.history.replaceState(null, "", path);
    const layout = await RootLayout({ children: page });
    // The layout renders <html>, so it needs the document as its container.
    await act(async () => {
      root = createRoot(document);
      root.render(layout);
    });
  };

  afterEach(async () => {
    toast.dismiss();
    await act(async () => root.unmount());
  });

  it.each([
    ["/c/stopped-chat", "", ""],
    ["/findings", "project=project-1&", "?project=project-1"],
    ["/schedules", "", ""],
    ["/share/share-1", "", ""],
  ])(
    "confirms the purchase and cleans the address on %s",
    async (pathname, query, remainingSearch) => {
      await openPage(
        `${pathname}?${query}extra-usage-purchased=true&amount=15#top`,
      );

      expect(await screen.findByText("Payment successful")).toBeInTheDocument();
      expect(
        screen.getByText("Added $15 in extra usage credits."),
      ).toBeInTheDocument();
      expect(window.location.pathname).toBe(pathname);
      expect(window.location.search).toBe(remainingSearch);
      expect(window.location.hash).toBe("#top");
      // The router would put back parameters removed without telling it.
      expect(mockRouter.replace).toHaveBeenCalledWith(
        `${pathname}${remainingSearch}#top`,
        { scroll: false },
      );
    },
  );

  it("says the credits are still on their way for a pending payment", async () => {
    await openPage(
      "/c/stopped-chat?extra-usage-purchased=true&amount=15&extra-usage-pending=true",
    );

    expect(await screen.findByText("Payment received")).toBeInTheDocument();
    expect(screen.queryByText("Payment successful")).not.toBeInTheDocument();
    expect(window.location.search).toBe("");
  });

  it("confirms the purchase once on the home page", async () => {
    await openPage(
      "/?extra-usage-purchased=true&amount=15",
      <HomePageClient />,
    );

    expect(await screen.findAllByText("Payment successful")).toHaveLength(1);
    expect(window.location.search).toBe("");
  });

  it.each(["/", "/findings"])(
    "keeps the address and stays silent on %s until the visitor is signed in",
    async (pathname) => {
      const address = `${pathname}?extra-usage-purchased=true&amount=15`;
      setSignedIn(false);
      await openPage(address);

      expect(screen.queryByText(/^Payment /)).not.toBeInTheDocument();
      expect(window.location.pathname + window.location.search).toBe(address);

      setSignedIn(true);
      const layout = await RootLayout({ children: <main>Page</main> });
      await act(async () => root.render(layout));

      expect(await screen.findAllByText("Payment successful")).toHaveLength(1);
      expect(window.location.search).toBe("");
    },
  );

  it("stays silent on a visit that is not a checkout return", async () => {
    await openPage("/c/stopped-chat?amount=15");

    expect(screen.getByText("Page")).toBeInTheDocument();
    expect(screen.queryByText(/^Payment /)).not.toBeInTheDocument();
    expect(window.location.search).toBe("?amount=15");
  });
});
