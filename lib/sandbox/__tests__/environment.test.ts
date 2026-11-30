import {
  canBrowseSelectedLocalWorkspace,
  connectionMatchesPreference,
  environmentPreference,
  localEnvironmentIdentity,
  resolveEnvironmentConnection,
} from "../environment";

const oldSession = {
  connectionId: "old",
  environmentId: "machine-a",
  createdAt: 1,
  isDesktop: false,
};
const newSession = { ...oldSession, connectionId: "new", createdAt: 2 };
const unrelated = {
  ...newSession,
  connectionId: "other",
  environmentId: "machine-b",
  createdAt: 3,
};

it("does not let a CLI runner claim a saved environment", () => {
  expect(
    resolveEnvironmentConnection(
      [oldSession, unrelated, newSession],
      "environment:machine-a",
    ),
  ).toBeUndefined();
  expect(
    resolveEnvironmentConnection([oldSession, newSession], "old", "old"),
  ).toBe(oldSession);
  expect(
    resolveEnvironmentConnection([unrelated], "environment:machine-a"),
  ).toBeUndefined();
});

it("keeps desktop identity distinct from a CLI using the same UUID", () => {
  const desktop = { ...newSession, isDesktop: true };
  expect(environmentPreference(desktop)).toBe("desktop-environment:machine-a");
  expect(connectionMatchesPreference(desktop, "environment:machine-a")).toBe(
    false,
  );
  expect(
    connectionMatchesPreference(newSession, "desktop-environment:machine-a"),
  ).toBe(false);
});

it("uses a session for CLI work identity and stable identity only for Desktop", () => {
  expect(environmentPreference(newSession)).toBe("new");
  expect(localEnvironmentIdentity(newSession)).toBe("new");
  expect(localEnvironmentIdentity({ ...newSession, isDesktop: true })).toBe(
    "desktop-environment:machine-a",
  );
  expect(localEnvironmentIdentity({ connectionId: "legacy" })).toBe("legacy");
});

it("continues resolving legacy selections without matching different sessions", () => {
  expect(connectionMatchesPreference(oldSession, "old")).toBe(true);
  expect(connectionMatchesPreference(newSession, "old")).toBe(false);
  expect(environmentPreference({ connectionId: "legacy" })).toBe("legacy");
  expect(
    environmentPreference({ connectionId: "legacy", isDesktop: true }),
  ).toBe("desktop");
});

it("browses only a live, unambiguous, non-Windows selected environment", () => {
  const mac = { ...newSession, osInfo: { platform: "darwin" } };
  const desktop = {
    ...mac,
    connectionId: "desk",
    environmentId: "desk-env",
    isDesktop: true,
  };
  // The live session the backend reader would pin to.
  expect(canBrowseSelectedLocalWorkspace([mac], "new")).toBe(true);
  expect(
    canBrowseSelectedLocalWorkspace([desktop], "desktop-environment:desk-env"),
  ).toBe(true);
  expect(canBrowseSelectedLocalWorkspace([desktop], "desktop")).toBe(true);
  // A disconnected selection is not rescued by an unrelated live connection.
  expect(canBrowseSelectedLocalWorkspace([unrelated], "new")).toBe(false);
  expect(canBrowseSelectedLocalWorkspace(undefined, "new")).toBe(false);
  expect(canBrowseSelectedLocalWorkspace([mac], "e2b")).toBe(false);
  // The backend asks the user to choose rather than guessing an installation.
  expect(
    canBrowseSelectedLocalWorkspace(
      [desktop, { ...desktop, connectionId: "desk-2", environmentId: "x" }],
      "desktop",
    ),
  ).toBe(false);
  // The backend reports Windows as unsupported.
  expect(
    canBrowseSelectedLocalWorkspace(
      [{ ...mac, osInfo: { platform: "win32" } }],
      "new",
    ),
  ).toBe(false);
});
