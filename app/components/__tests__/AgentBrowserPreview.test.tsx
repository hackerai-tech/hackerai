import "@testing-library/jest-dom";
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AgentBrowserPreview } from "../AgentBrowserPreview";
import { normalizeBrowserInputBatch } from "@/lib/ai/browser-handoff/input";
import {
  clearSavedLoginReauth,
  getSavedLoginReauth,
  startSavedLoginReauth,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
} from "@/lib/utils/visual-activity";

let mockSession: Record<string, unknown> | null;
jest.mock("convex/react", () => ({ useQuery: () => mockSession }));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    browserHandoffs: { getForUser: "getForUser" },
    chats: { getChatByIdFromClient: "getChatByIdFromClient" },
  },
}));
let mockSavedLoginsEnabled = false;
let mockBrowserIsolation = false;
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockBrowserIsolation,
}));
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLoginsEnabled: () => mockSavedLoginsEnabled,
  useSavedLoginsList: () => undefined,
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
}));

const frame = {
  image: "data:image/png;base64,test",
  width: 800,
  height: 600,
  capturedAt: 1,
  browserSessionName: "default",
};
const response = (data: unknown, ok = true, status = ok ? 200 : 503) =>
  ({ ok, status, json: async () => data }) as Response;
const originalFetch = global.fetch;
const captureUrl = (url: unknown) => new URL(String(url), "https://app.test");
// Optional diagnostic keys may follow fresh=1; classify by its parsed value.
const isFreshCapture = (url: unknown) =>
  captureUrl(url).searchParams.get("fresh") === "1";
let actions: Array<Record<string, unknown>>;
let handleAction: (body: Record<string, unknown>) => Promise<Response>;

async function mount() {
  const view = render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
    />,
  );
  await act(async () => {});
  return view;
}

async function takeControl() {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Take control of Agent browser" }),
    );
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockSavedLoginsEnabled = false;
  sessionStorage.clear();
  mockSession = { sessionId: "session-a", state: "agent" };
  actions = [];
  handleAction = async (body) =>
    response(body.action === "take" ? { grant: "grant-a", frame } : { frame });
  global.fetch = jest.fn(async (_url, options) => {
    if (!options?.body) return response({ frame });
    const body = JSON.parse(String(options.body));
    actions.push(body);
    return handleAction(body);
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
});

it("releases control without resuming when the sidebar closes", async () => {
  const view = await mount();
  await takeControl();
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeEnabled();
  view.unmount();
  expect(actions.map((body) => body.action)).toEqual(["take", "release"]);
});

it("allows takeover while the Agent is waiting for the user", async () => {
  mockSession = { sessionId: "session-a", state: "waiting" };
  await mount();
  expect(screen.getByText("Waiting for you")).toBeInTheDocument();
  await takeControl();
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeEnabled();
});

it("lets the user watch but not take control of a limited task's browser", async () => {
  global.fetch = jest.fn(async () => response({ frame, controlBlocked: true }));
  await mount();
  expect(screen.getByText("Live preview")).toBeInTheDocument();
  expect(
    screen.getByText(/watch but not take control while this task’s internet/),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Take control of Agent browser" }),
  ).not.toBeInTheDocument();
});

it("explains a lost control lease and offers recovery only after it expires", async () => {
  mockSession = {
    sessionId: "session-a",
    state: "human",
    grantExpiresAt: Date.now() + 30_000,
  };
  await mount();
  expect(screen.getByText("Waiting for browser control…")).toBeInTheDocument();
  expect(screen.getByText(/If you just reloaded/)).toHaveTextContent(
    "The Agent stays paused.",
  );
  await takeControl();
  expect(actions).toEqual([]);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(30_001);
  });
  expect(screen.getByText("Paused for handoff")).toBeInTheDocument();
  expect(screen.queryByText(/If you just reloaded/)).not.toBeInTheDocument();
  await takeControl();
  expect(actions.at(-1)).toMatchObject({ action: "take" });
});

it("releases a takeover that completes after the sidebar closes", async () => {
  let finish!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "take"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(response({}));
  const view = await mount();
  await takeControl();
  view.unmount();
  await act(async () => {
    finish(response({ grant: "late-grant", frame }));
  });
  expect(actions.at(-1)).toEqual({ action: "release", grant: "late-grant" });
});

it("stops input and resume when the preview disconnects", async () => {
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  (global.fetch as jest.Mock).mockImplementationOnce(async () =>
    response({ state: "disconnected" }, false),
  );
  await act(async () => {
    jest.advanceTimersByTime(1600);
  });
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "x",
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(
    screen.getByRole("button", { name: "Send and continue" }),
  ).toBeDisabled();
  expect(actions.some((body) => body.action === "input")).toBe(false);
});

it.each([false, true])(
  "returns to chat with a disconnected preview without resuming (expired control: %s)",
  async (expired) => {
    await mount();
    await takeControl();
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    const defaultFetch = global.fetch;
    global.fetch = jest.fn((url, options) =>
      !options?.body
        ? Promise.resolve(response({ state: "disconnected" }, false))
        : defaultFetch(url, options),
    );
    handleAction = async (body) => {
      if (body.action === "release") throw new Error("offline");
      return body.action === "heartbeat" && expired
        ? response({ state: "expired" }, false, 403)
        : response({ frame });
    };
    await act(async () => {
      jest.advanceTimersByTime(1600);
    });
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Keep my unfinished work." },
    });
    expect(
      screen.getByRole("button", { name: "Send and continue" }),
    ).toBeDisabled();
    expect(screen.getByText(/Agent stays paused/)).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Return to chat" }));
    });
    await act(async () => {
      jest.advanceTimersByTime(0);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Agent browser")).toBeVisible();
    expect(screen.getByRole("button", { name: "Exit takeover" })).toHaveFocus();
    expect(actions.some((body) => body.action === "resume")).toBe(false);
    if (!expired)
      expect(actions.at(-1)).toMatchObject({
        action: "release",
        grant: "grant-a",
      });
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    expect(screen.getByRole("textbox")).toHaveValue("Keep my unfinished work.");
  },
);

it("keeps a healthy preview connected when the window gains focus", async () => {
  await mount();
  await takeControl();
  const requests = (global.fetch as jest.Mock).mock.calls.length;
  await act(async () => {
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
  });
  // Heartbeat renewal is independent of the preview transport.
  const newRequests = (global.fetch as jest.Mock).mock.calls.slice(requests);
  expect(newRequests.every(([, options]) => options?.body)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(
    screen.getByRole("button", { name: "Send and continue" }),
  ).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Return to chat" })).toBeNull();
});

it.each(["reconnect", "focus", "visibilitychange"])(
  "restarts a stalled preview after control expires on %s",
  async (trigger) => {
    await mount();
    await takeControl();
    mockSession!.state = "recovery";
    handleAction = async () => response({ state: "expired" }, false, 403);
    const defaultFetch = global.fetch;
    let stalledSignal: AbortSignal | undefined;
    let hang = true;
    global.fetch = jest.fn((url, options) => {
      if (options?.body) return defaultFetch(url, options);
      if (!hang) return Promise.resolve(response({ frame }));
      stalledSignal = options?.signal as AbortSignal;
      return new Promise(() => {});
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(stalledSignal).toBeDefined();
    hang = false;
    await act(async () => {
      if (trigger === "reconnect")
        fireEvent.click(
          screen.getByRole("button", { name: "Reconnect preview" }),
        );
      else if (trigger === "focus") fireEvent.focus(window);
      else fireEvent(document, new Event("visibilitychange"));
    });
    expect(stalledSignal!.aborted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    expect(
      screen.getByRole("button", { name: "Send and continue" }),
    ).toBeEnabled();
    handleAction = async () => response({ frame });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    expect(actions.at(-1)).toMatchObject({ action: "resume", grant: null });
  },
);

it("times out a stalled preview request and retries", async () => {
  let signal: AbortSignal | undefined;
  (global.fetch as jest.Mock).mockImplementationOnce((_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });
  await mount();
  await act(async () => {
    jest.advanceTimersByTime(8000);
  });
  expect(signal!.aborted).toBe(true);
  await act(async () => {
    jest.advanceTimersByTime(1600);
  });
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
});

it("waits for queued keystrokes before resuming and stops accepting new input", async () => {
  let finishInput!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "input"
      ? new Promise((resolve) => {
          finishInput = resolve;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  await mount();
  await takeControl();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "4",
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.map((body) => body.action)).toEqual(["take", "input"]);
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "2",
  });
  await act(async () => {
    finishInput(response({ ok: true }));
  });
  expect(actions.map((body) => body.action)).toEqual([
    "take",
    "input",
    "resume",
  ]);
});

it("keeps recovery paused if the final queued input fails", async () => {
  let finishInput!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "input"
      ? new Promise((resolve) => {
          finishInput = resolve;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  await mount();
  await takeControl();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "4",
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  await act(async () => {
    finishInput(response({ state: "expired" }, false));
  });
  expect(actions.some((body) => body.action === "resume")).toBe(false);
  expect(
    screen
      .getAllByRole("alert")
      .some((alert) =>
        alert.textContent?.includes("Browser input disconnected"),
      ),
  ).toBe(true);
});

it("allows recovery to continue with an empty optional note", async () => {
  mockSession!.state = "recovery";
  await mount();
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.at(-1)).toMatchObject({
    action: "resume",
    grant: null,
    note: "",
    requestId: expect.any(String),
  });
});

it("explains an ended browser run instead of removing all handoff controls", async () => {
  mockSession = null;
  render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Session ended");
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeDisabled();
  expect(screen.getByText(/Ask the Agent to reopen the page/)).toBeVisible();
});

it.each([null, "agent", "closed"])(
  "hides browser controls for a terminal command with session state %s",
  async (state) => {
    mockSession = state ? { sessionId: "session-a", state } : null;
    render(
      <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
    );
    await act(async () => {});
    expect(
      screen.queryByRole("region", { name: "Agent browser preview" }),
    ).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  },
);

it.each(["waiting", "claiming", "human", "recovery", "resuming"])(
  "keeps an active %s handoff accessible from terminal history",
  async (state) => {
    mockSession = {
      sessionId: "session-a",
      state,
      grantExpiresAt: Date.now() + 30_000,
      updatedAt: Date.now(),
    };
    render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection={false}
      />,
    );
    await act(async () => {});
    expect(
      screen.getByRole("region", { name: "Agent browser preview" }),
    ).toBeVisible();
  },
);

it("stops preview polling on terminal selection and restores it for a browser command", async () => {
  const view = await mount();
  expect(
    screen.getByRole("region", { name: "Agent browser preview" }),
  ).toBeVisible();
  view.rerender(
    <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
  );
  (global.fetch as jest.Mock).mockClear();
  await act(async () => {
    jest.advanceTimersByTime(5000);
  });
  expect(
    screen.queryByRole("region", { name: "Agent browser preview" }),
  ).not.toBeInTheDocument();
  expect(global.fetch).not.toHaveBeenCalled();
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
    />,
  );
  await act(async () => {});
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
});

it("preserves takeover and its exit note when selection changes to a terminal command", async () => {
  const view = await mount();
  await takeControl();
  view.rerender(
    <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
  );
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Finished typing." },
  });
  mockSession = null;
  view.rerender(
    <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
  );
  expect(screen.getByRole("textbox")).toHaveValue("Finished typing.");
  expect(
    screen.getByRole("button", { name: "Send and continue" }),
  ).toBeEnabled();
});

it("takes the current browser directly from earlier tool history", async () => {
  const jump = jest.fn();
  render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection={false}
      browserRequested
      onJumpToLive={jump}
    />,
  );
  await act(async () => {});
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
  await takeControl();
  expect(jump).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("application")).toBeVisible();
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.at(-1)?.action).toBe("resume");
});

it("opens fullscreen immediately while withholding input until takeover is confirmed", async () => {
  let finish!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "take"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(response({}));
  await mount();
  await takeControl();
  expect(screen.getByRole("dialog", { name: "Browser control" })).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Requesting control");
  expect(screen.queryByRole("application")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeDisabled();
  await act(async () => {
    finish(response({ grant: "grant-a", frame }));
  });
  expect(screen.getByRole("application")).toBeVisible();
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeEnabled();
});

it("returns to the preview with a retryable error when initial takeover fails", async () => {
  handleAction = async () => response({ error: "Connection failed" }, false);
  await mount();
  await takeControl();
  expect(
    screen.queryByRole("dialog", { name: "Browser control" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Connection failed");
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
});

it("keeps a new session usable when an older resume fails late", async () => {
  let failResume!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "resume"
      ? new Promise((resolve) => {
          failResume = resolve;
        })
      : Promise.resolve(response({ grant: mockSession?.sessionId, frame }));
  const view = await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  mockSession = { sessionId: "session-b", state: "agent" };
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
    />,
  );
  await act(async () => {});
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
  await takeControl();
  await act(async () => {
    failResume(response({ state: "expired" }, false));
  });
  expect(screen.getByRole("application", { hidden: true })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("ignores old resume failures before the new session's passive effects run", async () => {
  let failResume!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "resume"
      ? new Promise((resolve) => {
          failResume = resolve;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  const view = await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  // Model a commit whose passive effects have not yet been scheduled by React.
  const effects: React.EffectCallback[] = [];
  const useEffect = React.useEffect;
  const delayed = jest
    .spyOn(React, "useEffect")
    .mockImplementation((effect, deps) => {
      useEffect(() => {
        effects.push(effect);
      }, deps);
    });
  try {
    mockSession = { sessionId: "session-b", state: "agent" };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
      />,
    );
    await act(async () => {
      failResume(response({ state: "expired" }, false));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    delayed.mockRestore();
    // Deferred effects were intentionally never started; unmount cleans up the
    // effects that were installed before the session changed.
    view.unmount();
  }
});

it("opens full-screen control with only an Exit takeover overlay and restores focus on cancel", async () => {
  await mount();
  await takeControl();
  expect(screen.getByRole("dialog", { name: "Browser control" })).toBeVisible();
  expect(screen.getByRole("application", { hidden: true })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "Escape",
  });
  expect(screen.getByRole("button", { name: "Exit takeover" })).toHaveFocus();
  expect(
    screen.queryByRole("button", { name: "Back to chat" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await act(async () => {
    jest.advanceTimersByTime(0);
  });
  expect(screen.getByRole("application", { hidden: true })).toHaveFocus();
  expect(screen.getByRole("dialog", { name: "Browser control" })).toBeVisible();
  expect(actions.map((body) => body.action)).toEqual(["take"]);
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "A",
    });
  });
  expect(actions.at(-1)).toMatchObject({
    action: "input",
    grant: "grant-a",
    inputs: [{ kind: "text", text: "A" }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(actions.map((body) => body.action)).toEqual([
    "take",
    "input",
    "resume",
  ]);
});

it("keeps the user in chat when takeover fails", async () => {
  handleAction = async () => response({ state: "unavailable" }, false);
  await mount();
  await takeControl();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("unavailable");
});

it("maps full-screen clicks and scrolling to the displayed browser pixels", async () => {
  await mount();
  await takeControl();
  const image = screen.getByRole("img", {
    name: "Current Agent browser viewport",
  });
  image.getBoundingClientRect = () =>
    ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect;
  Object.defineProperty(image, "naturalWidth", { value: 800 });
  Object.defineProperty(image, "naturalHeight", { value: 600 });
  image.setPointerCapture = jest.fn();
  image.releasePointerCapture = jest.fn();
  // jsdom does not implement PointerEvent; provide mouse coordinates directly.
  const down = new MouseEvent("pointerdown", {
    bubbles: true,
    clientX: 300,
    clientY: 200,
  });
  const up = new MouseEvent("pointerup", {
    bubbles: true,
    clientX: 300,
    clientY: 200,
  });
  const wheel = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    clientX: 300,
    clientY: 200,
    deltaY: 3,
    deltaMode: 1,
  });
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  screen.getByRole("button", { name: "Exit takeover" }).focus();
  await act(async () => {
    fireEvent(image, down);
    fireEvent(image, up);
    fireEvent(image, wheel);
  });
  expect(
    screen.getByRole("textbox", {
      name: "Type in remote browser",
      hidden: true,
    }),
  ).toHaveFocus();
  expect(wheel.defaultPrevented).toBe(true);
  expect(
    actions
      .filter((body) => body.action === "input")
      .flatMap((body) => body.inputs),
  ).toEqual([
    { kind: "down", x: 400, y: 300 },
    { kind: "up", x: 400, y: 300 },
    { kind: "wheel", x: 400, y: 300, deltaX: 0, deltaY: 48 },
  ]);
});

function pointer(
  image: HTMLElement,
  type: string,
  x: number,
  buttons: number,
  button = 0,
  pointerType = "mouse",
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: 150,
    buttons,
    button,
  });
  Object.defineProperties(event, {
    pointerId: { value: 7 },
    pointerType: { value: pointerType },
  });
  fireEvent(image, event);
}

async function dragImage() {
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  const image = screen.getByAltText("Current Agent browser viewport");
  image.getBoundingClientRect = () =>
    ({ left: 100, top: 50, width: 400, height: 300 }) as DOMRect;
  image.setPointerCapture = jest.fn();
  image.releasePointerCapture = jest.fn();
  return image;
}

async function touchDragImage() {
  const image = await dragImage();
  // A first touch also exposes the controls on hybrid pointer devices.
  await act(async () => {
    pointer(image, "pointerdown", 200, 1, 0, "touch");
    pointer(image, "pointercancel", 200, 0, 0, "touch");
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Drag", exact: true }));
  });
  return image;
}

it.each([0, 1])(
  "drags with touch buttons=%s while preserving swipe scrolling when switched back",
  async (buttons) => {
    const image = await touchDragImage();
    expect(
      screen.getByRole("button", { name: "Drag", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await act(async () => {
      pointer(image, "pointerdown", 200, 1, 0, "touch");
      pointer(image, "pointermove", 300, buttons, 0, "touch");
      pointer(image, "pointerup", 400, 0, 0, "touch");
    });
    expect(
      actions
        .filter((body) => body.action === "input")
        .flatMap((body) => body.inputs),
    ).toEqual([
      { kind: "down", x: 200, y: 200 },
      { kind: "move", x: 400, y: 200, buttons: 1 },
      { kind: "move", x: 600, y: 200, buttons: 1 },
      { kind: "move", x: 600, y: 200, buttons: 1 },
      { kind: "up", x: 600, y: 200 },
    ]);
    actions.length = 0;
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Scroll", exact: true }),
      );
    });
    await act(async () => {
      pointer(image, "pointerdown", 200, 1, 0, "touch");
    });
    await act(async () => {
      pointer(image, "pointermove", 300, 1, 0, "touch");
      pointer(image, "pointerup", 300, 0, 0, "touch");
    });
    expect(
      actions
        .filter((body) => body.action === "input")
        .flatMap((body) => body.inputs),
    ).toEqual([{ kind: "wheel", x: 400, y: 200, deltaX: -100, deltaY: 0 }]);
  },
);

it.each(["pointercancel", "lostpointercapture", "blur", "mode change"])(
  "releases a touch drag exactly once after %s",
  async (reason) => {
    const image = await touchDragImage();
    await act(async () => {
      pointer(image, "pointerdown", 200, 1, 0, "touch");
    });
    await act(async () => {
      if (reason === "blur") fireEvent(window, new Event("blur"));
      else if (reason === "mode change")
        fireEvent.click(
          screen.getByRole("button", { name: "Scroll", exact: true }),
        );
      else pointer(image, reason, 200, 0, 0, "touch");
      pointer(image, "pointerup", 200, 0, 0, "touch");
    });
    expect(
      actions
        .filter((body) => body.action === "input")
        .flatMap((body) => body.inputs),
    ).toEqual([
      { kind: "down", x: 200, y: 200 },
      { kind: "up", x: 200, y: 200 },
    ]);
  },
);

it("preserves drag initiation and the final movement before release during slow input", async () => {
  let finish!: (value: Response) => void;
  let pending = true;
  handleAction = (body) =>
    body.action === "input" && pending
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  const image = await dragImage();
  await act(async () => {
    pointer(image, "pointerdown", 200, 1);
  });
  await act(async () => {
    pointer(image, "pointermove", 300, 1);
    pointer(image, "pointermove", 350, 1);
    pointer(image, "pointerup", 400, 0);
    // A second gesture may start inside the previous move's throttle window.
    pointer(image, "pointerdown", 200, 1);
    pointer(image, "pointermove", 300, 1);
    pointer(image, "pointerup", 400, 0);
  });
  expect(actions.filter((body) => body.action === "input")).toHaveLength(1);
  pending = false;
  await act(async () => {
    finish(response({ ok: true }));
  });
  const inputs = actions
    .filter((body) => body.action === "input")
    .flatMap((body) => body.inputs);
  expect(inputs).toEqual([
    { kind: "down", x: 200, y: 200 },
    { kind: "move", x: 400, y: 200, buttons: 1 },
    { kind: "move", x: 600, y: 200, buttons: 1 },
    { kind: "move", x: 600, y: 200, buttons: 1 },
    { kind: "up", x: 600, y: 200 },
    { kind: "down", x: 200, y: 200 },
    { kind: "move", x: 400, y: 200, buttons: 1 },
    { kind: "move", x: 600, y: 200, buttons: 1 },
    { kind: "move", x: 600, y: 200, buttons: 1 },
    { kind: "up", x: 600, y: 200 },
  ]);
  expect(normalizeBrowserInputBatch(inputs)).toMatchObject([
    { eventType: "mousePressed", button: "left" },
    { eventType: "mouseMoved", button: "left", x: 400 },
    { eventType: "mouseMoved", button: "left", x: 600 },
    { eventType: "mouseMoved", button: "left", x: 600 },
    { eventType: "mouseReleased", button: "left", x: 600 },
    { eventType: "mousePressed", button: "left" },
    { eventType: "mouseMoved", button: "left", x: 400 },
    { eventType: "mouseMoved", button: "left", x: 600 },
    { eventType: "mouseMoved", button: "left", x: 600 },
    { eventType: "mouseReleased", button: "left", x: 600 },
  ]);
});

it.each(["pointercancel", "lostpointercapture", "blur"])(
  "releases a held pointer exactly once after %s",
  async (reason) => {
    const image = await dragImage();
    await act(async () => {
      pointer(image, "pointerdown", 200, 1);
    });
    await act(async () => {
      if (reason === "blur") fireEvent(window, new Event("blur"));
      else pointer(image, reason, 200, 0);
      pointer(image, "pointerup", 200, 0);
    });
    expect(
      actions
        .filter((body) => body.action === "input")
        .flatMap((body) => body.inputs),
    ).toEqual([
      { kind: "down", x: 200, y: 200 },
      { kind: "up", x: 200, y: 200 },
    ]);
  },
);

it("does not translate a secondary pointer press into a left-button drag", async () => {
  const image = await dragImage();
  await act(async () => {
    pointer(image, "pointerdown", 200, 2, 2);
    pointer(image, "pointerup", 200, 0, 2);
  });
  expect(actions.some((body) => body.action === "input")).toBe(false);
});

it("batches rapid typing in order and drains the entire burst before resuming", async () => {
  const finish: Array<(value: Response) => void> = [];
  handleAction = (body) =>
    body.action === "input"
      ? new Promise((resolve) => finish.push(resolve))
      : Promise.resolve(response({ grant: "grant-a", frame }));
  await mount();
  await takeControl();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "a",
    });
  });
  await act(async () => {
    for (const key of ".b@c-d!AZ")
      fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
        key,
      });
  });
  expect(actions.filter((body) => body.action === "input")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  await act(async () => {
    finish[0](response({ ok: true }));
  });
  expect(actions.map((body) => body.action)).toEqual([
    "take",
    "input",
    "input",
  ]);
  expect(actions[2].inputs).toEqual(
    [...".b@c-d!AZ"].map((text) => ({ kind: "text", text })),
  );
  await act(async () => {
    finish[1](response({ ok: true }));
  });
  expect(actions.at(-1)?.action).toBe("resume");
});

it.each([
  ["chunk boundary", "a".repeat(31) + "😀Z", "a".repeat(31) + "😀Z"],
  ["size limit", "a".repeat(2046) + "😀", "a".repeat(2046) + "😀"],
])(
  "preserves complete Unicode characters at the %s",
  async (_label, text, expected) => {
    await mount();
    await takeControl();
    await act(async () => {
      fireEvent.paste(screen.getByRole("application", { hidden: true }), {
        clipboardData: { getData: () => text },
      });
    });
    const chunks = actions
      .filter((body) => body.action === "input")
      .flatMap((body) => body.inputs as Array<{ text: string }>);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(expected);
    for (const chunk of chunks) {
      expect([...chunk.text].length).toBeLessThanOrEqual(32);
      expect(chunk.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
  },
);

it("keeps an optional note when the run ends and starts a continuation with the saved message", async () => {
  const onContinue = jest.fn(async () => undefined);
  const view = render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  await act(async () => {});
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Signed in as my test user." },
  });
  mockSession = null;
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  await act(async () => {
    jest.advanceTimersByTime(15_000);
  });
  expect(
    actions.filter((action) => action.action === "heartbeat"),
  ).toHaveLength(0);
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
  expect(screen.getByRole("textbox")).toHaveValue("Signed in as my test user.");
  handleAction = async () =>
    response({
      restart: true,
      continuation: { id: "saved-note", text: "Saved context" },
    });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.at(-1)).toMatchObject({
    action: "resume",
    note: "Signed in as my test user.",
  });
  expect(onContinue).toHaveBeenCalledWith({
    id: "saved-note",
    text: "Saved context",
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("retains a failed continuation and reuses its request id without duplicate sends", async () => {
  const onContinue = jest
    .fn<Promise<void>, [{ id: string; text: string }]>()
    .mockRejectedValueOnce(new Error("Start unavailable"))
    .mockResolvedValueOnce(undefined);
  const view = render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  await act(async () => {});
  await takeControl();
  mockSession = null;
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Completed the form" },
  });
  handleAction = async () =>
    response({
      restart: true,
      continuation: { id: "saved-note", text: "Saved context" },
    });
  await act(async () => {
    const send = screen.getByRole("button", { name: "Send and continue" });
    fireEvent.click(send);
    fireEvent.click(send);
  });
  expect(onContinue).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("textbox")).toHaveValue("Completed the form");
  const firstId = actions.at(-1)?.requestId;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.at(-1)?.requestId).toBe(firstId);
  expect(onContinue).toHaveBeenCalledTimes(2);
});

it("keeps a new takeover and its draft when an old continuation finishes late", async () => {
  let finish!: () => void;
  const onContinue = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const props = {
    chatId: "chat",
    agentId: "parent",
    liveSelection: true,
    browserRequested: true,
    onContinue,
  };
  const view = render(<AgentBrowserPreview {...props} />);
  await act(async () => {});
  await takeControl();
  mockSession = null;
  view.rerender(<AgentBrowserPreview {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  handleAction = async (body) =>
    response(
      body.action === "resume"
        ? { restart: true, continuation: { id: "old-note", text: "Old note" } }
        : { grant: "grant-b", frame },
    );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(onContinue).toHaveBeenCalledTimes(1);
  mockSession = { sessionId: "session-b", state: "agent" };
  view.rerender(<AgentBrowserPreview {...props} />);
  await act(async () => {});
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "New session draft!" },
  });
  await act(async () => {
    finish();
  });
  expect(screen.getByRole("textbox")).toHaveValue("New session draft!");
  expect(
    screen.getByRole("button", { name: "Send and continue" }),
  ).toBeEnabled();
});

it("sends ordered takeover input directly to the relay instead of the command API", async () => {
  handleAction = async (body) =>
    response(
      body.action === "take"
        ? { grant: "grant-a", frame, relayUrl: "https://relay.example" }
        : {},
    );
  const originalMock = global.fetch as jest.Mock;
  const defaultFetch = originalMock.getMockImplementation()!;
  const relayInputs: Array<{ sequence: number; inputs: unknown[] }> = [];
  originalMock.mockImplementation(async (url, options) => {
    if (url === "https://relay.example/frames") return new Promise(() => {});
    if (url === "https://relay.example/input") {
      relayInputs.push(JSON.parse(options.body));
      return response({ ok: true });
    }
    return defaultFetch(url, options);
  });
  await mount();
  await takeControl();
  for (const key of ["A", "@", "!"]) {
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
        key,
      });
    });
  }
  expect(relayInputs).toEqual([
    { sequence: 1, inputs: [{ kind: "text", text: "A" }] },
    { sequence: 2, inputs: [{ kind: "text", text: "@" }] },
    { sequence: 3, inputs: [{ kind: "text", text: "!" }] },
  ]);
  expect(actions.some((body) => body.action === "input")).toBe(false);
});

it.each(["changed", "unchanged", "failed", "transient"])(
  "refreshes a quiet takeover image despite relay heartbeats (capture: %s)",
  async (capture) => {
    const captureFails = capture === "failed";
    handleAction = async (body) =>
      response(
        body.action === "take"
          ? { grant: "grant-a", frame, relayUrl: "https://relay.example" }
          : { frame },
      );
    const defaultFetch = (global.fetch as jest.Mock).getMockImplementation()!;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const refreshed =
      capture === "unchanged"
        ? frame
        : { ...frame, image: "data:image/png;base64,updated" };
    let transientAttempts = 0;
    global.fetch = jest.fn(async (url, options) => {
      if (url === "https://relay.example/frames")
        return {
          ok: true,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              options.signal.addEventListener("abort", () =>
                controller.close(),
              );
            },
          }),
        };
      if (url === "https://relay.example/input") return response({ ok: true });
      if (isFreshCapture(url)) {
        if (capture === "transient" && transientAttempts++ === 0)
          return response({ state: "disconnected" }, false);
        if (capture === "transient" && transientAttempts === 2)
          return new Promise<Response>((resolve) => {
            setTimeout(() => resolve(response({ frame: refreshed })), 2000);
          });
        return captureFails
          ? response({ state: "disconnected" }, false)
          : response({ frame: refreshed });
      }
      return defaultFetch(url, options);
    });
    await mount();
    await takeControl();
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
        key: "x",
      });
    });
    // The stream stays connected but never produces an image after the action
    // (e.g. a quiet page or stalled CDP screencast). Watchdog ?fresh=1 probes
    // must still verify freshness instead of trusting heartbeats alone.
    for (let second = 0; second < 30; second++) {
      await act(async () => {
        stream.enqueue(new TextEncoder().encode('data: {"type":"ready"}\n\n'));
        await jest.advanceTimersByTimeAsync(1000);
      });
      if (capture === "transient")
        expect(
          screen.queryByText(/Browser preview disconnected/),
        ).not.toBeInTheDocument();
    }
    if (captureFails) {
      // Fast persistent failures must not hammer the sandbox every second.
      expect(
        (global.fetch as jest.Mock).mock.calls.filter(([url]) =>
          isFreshCapture(url),
        ).length,
      ).toBeLessThan(10);
      expect(
        screen.getByText(/Browser preview disconnected/),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      expect(
        screen.getByRole("button", { name: "Send and continue" }),
      ).toBeDisabled();
      const sent = (global.fetch as jest.Mock).mock.calls.filter(
        ([url]) => url === "https://relay.example/input",
      ).length;
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
          key: "y",
        });
      });
      expect(
        (global.fetch as jest.Mock).mock.calls.filter(
          ([url]) => url === "https://relay.example/input",
        ),
      ).toHaveLength(sent);
    } else {
      expect(
        screen.getByAltText("Current Agent browser viewport"),
      ).toHaveAttribute("src", refreshed.image);
      expect(
        screen.queryByText(/Browser preview disconnected/),
      ).not.toBeInTheDocument();
      const sent = (global.fetch as jest.Mock).mock.calls.filter(
        ([url]) => url === "https://relay.example/input",
      ).length;
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
          key: "y",
        });
      });
      expect(
        (global.fetch as jest.Mock).mock.calls.filter(
          ([url]) => url === "https://relay.example/input",
        ),
      ).toHaveLength(sent + 1);
    }
  },
);

it("uses conditional If-None-Match/ifFrameHash 304 probes on a quiet heartbeat-only relay", async () => {
  const hash = "b".repeat(64);
  const etag = '"aaaa1111bbbb2222cccc3333dddd4444"';
  handleAction = async (body) =>
    response(
      body.action === "take"
        ? { grant: "grant-a", frame, relayUrl: "https://relay.example" }
        : { frame },
    );
  const defaultFetch = (global.fetch as jest.Mock).getMockImplementation()!;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const freshProbes: Array<{
    ifFrameHash: string | null;
    ifNoneMatch: string | null;
  }> = [];
  global.fetch = jest.fn(async (url, options) => {
    if (url === "https://relay.example/frames")
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            options.signal.addEventListener("abort", () => controller.close());
          },
        }),
      };
    if (url === "https://relay.example/input") return response({ ok: true });
    if (isFreshCapture(url)) {
      const parsed = captureUrl(url);
      const headers = new Headers(options?.headers as HeadersInit | undefined);
      freshProbes.push({
        ifFrameHash: parsed.searchParams.get("ifFrameHash"),
        ifNoneMatch: headers.get("if-none-match"),
      });
      if (freshProbes.length === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: etag }),
          json: async () => ({
            state: "human",
            frame,
            frameHash: hash,
            now: Date.now(),
          }),
        } as Response;
      }
      return {
        ok: false,
        status: 304,
        headers: new Headers({ ETag: etag }),
        json: async () => {
          throw new Error("304 has no body");
        },
      } as Response;
    }
    return defaultFetch(url, options);
  });
  await mount();
  await takeControl();
  for (let second = 0; second < 15; second++) {
    await act(async () => {
      stream.enqueue(new TextEncoder().encode('data: {"type":"ready"}\n\n'));
      await jest.advanceTimersByTimeAsync(1000);
    });
  }
  expect(freshProbes.length).toBeGreaterThanOrEqual(3);
  expect(freshProbes[1]).toEqual({ ifFrameHash: hash, ifNoneMatch: etag });
  expect(freshProbes[2]).toEqual({ ifFrameHash: hash, ifNoneMatch: etag });
  expect(
    screen.queryByText(/Browser preview disconnected/),
  ).not.toBeInTheDocument();
  expect(screen.getByAltText("Current Agent browser viewport")).toHaveAttribute(
    "src",
    frame.image,
  );
});

it("does not overwrite a newer streamed image with a delayed refresh", async () => {
  handleAction = async (body) =>
    response(
      body.action === "take"
        ? { grant: "grant-a", frame, relayUrl: "https://relay.example" }
        : { frame },
    );
  const defaultFetch = (global.fetch as jest.Mock).getMockImplementation()!;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let finish!: (result: Response) => void;
  global.fetch = jest.fn(async (url, options) => {
    if (url === "https://relay.example/frames")
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            options.signal.addEventListener("abort", () => controller.close());
          },
        }),
      };
    if (isFreshCapture(url))
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return defaultFetch(url, options);
  });
  await mount();
  await takeControl();
  for (let second = 0; second < 6; second++) {
    await act(async () => {
      stream.enqueue(new TextEncoder().encode('data: {"type":"ready"}\n\n'));
      await jest.advanceTimersByTimeAsync(1000);
    });
  }
  expect(finish).toBeDefined();
  const newest = { ...frame, image: "data:image/png;base64,newest" };
  await act(async () => {
    stream.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ type: "frame", frame: newest })}\n\n`,
      ),
    );
  });
  await act(async () => {
    finish(response({ frame }));
  });
  expect(screen.getByAltText("Current Agent browser viewport")).toHaveAttribute(
    "src",
    newest.image,
  );
  // Normal streaming stays live without paying for fallback screenshots.
  const refreshes = () =>
    (global.fetch as jest.Mock).mock.calls.filter(([url]) =>
      isFreshCapture(url),
    ).length;
  const before = refreshes();
  for (let second = 0; second < 12; second++) {
    await act(async () => {
      stream.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ type: "frame", frame: { ...newest, image: `${newest.image}${second}` } })}\n\n`,
        ),
      );
      await jest.advanceTimersByTimeAsync(1000);
    });
  }
  expect(refreshes()).toBe(before);
  expect(screen.getByAltText("Current Agent browser viewport")).toHaveAttribute(
    "src",
    `${newest.image}11`,
  );
});

it.each(["503", "transport", "no-frame"])(
  "backs off %s failures before the first frame and resumes after recovery",
  async (failure) => {
    let available = false;
    const requestedAt: number[] = [];
    global.fetch = jest.fn(async () => {
      requestedAt.push(Date.now());
      if (available) return response({ frame });
      if (failure === "transport") throw new TypeError("Network unavailable");
      return response({ state: "waiting" }, failure === "no-frame");
    });
    const view = await mount();
    const startedAt = requestedAt[0];
    await act(async () => {
      await jest.advanceTimersByTimeAsync(23_000);
    });
    // Persistent unavailable previews must slow to one request per eight
    // seconds, even when no initial image has ever arrived.
    expect(requestedAt.map((time) => time - startedAt)).toEqual([
      0, 1000, 3000, 7000, 15_000, 23_000,
    ]);
    expect(
      screen.queryByAltText("Current Agent browser viewport"),
    ).not.toBeInTheDocument();

    available = true;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(8000);
    });
    expect(
      screen.getByAltText("Current Agent browser viewport"),
    ).toHaveAttribute("src", frame.image);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
    });
    expect(requestedAt.at(-1)! - requestedAt.at(-2)!).toBe(1600);

    // A later failure starts a new short recovery sequence, rather than
    // inheriting the eight-second delay from the initial outage.
    available = false;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(requestedAt.at(-1)! - requestedAt.at(-2)!).toBe(1000);
    const beforeUnmount = requestedAt.length;
    view.unmount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(requestedAt).toHaveLength(beforeUnmount);
  },
);

it("keeps a frameless 202 loading setup response connecting with bounded backoff until a frame arrives", async () => {
  let settingUp = true;
  const requestedAt: number[] = [];
  global.fetch = jest.fn(async () => {
    requestedAt.push(Date.now());
    return settingUp
      ? response({ state: "loading" }, true, 202)
      : response({ frame });
  });
  await mount();
  const startedAt = requestedAt[0];
  await act(async () => {
    await jest.advanceTimersByTimeAsync(23_000);
  });
  // Setup is not a disconnect: the existing loading words stay visible.
  expect(screen.getByRole("status")).toHaveTextContent("Connecting browser…");
  expect(screen.getByText("Waiting for Agent browser…")).toBeInTheDocument();
  expect(
    screen.queryByText(/Browser preview disconnected/),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("Preview unavailable")).not.toBeInTheDocument();
  expect(
    screen.queryByAltText("Current Agent browser viewport"),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeDisabled();
  // A long setup slows to one request per eight seconds instead of a loop.
  expect(requestedAt.map((time) => time - startedAt)).toEqual([
    0, 1000, 3000, 7000, 15_000, 23_000,
  ]);

  settingUp = false;
  await act(async () => {
    await jest.advanceTimersByTimeAsync(8000);
  });
  expect(screen.getByAltText("Current Agent browser viewport")).toHaveAttribute(
    "src",
    frame.image,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Live preview");
  expect(
    screen.queryByText("Waiting for Agent browser…"),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeEnabled();
});

it("discards the old session's pending preview retry when the session changes", async () => {
  global.fetch = jest.fn(async () => response({ state: "waiting" }, false));
  const view = await mount();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(3000);
  });
  mockSession = { sessionId: "session-b", state: "agent" };
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
    />,
  );
  await act(async () => {});
  (global.fetch as jest.Mock).mockClear();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(30_000);
  });
  expect(global.fetch).toHaveBeenCalledTimes(5);
  for (const [url] of (global.fetch as jest.Mock).mock.calls)
    expect(captureUrl(url).pathname).toBe("/api/agent/browser/session-b");
});

it("refreshes repeatedly cached passive frames with an authoritative screenshot", async () => {
  const updated = { ...frame, image: "data:image/png;base64,updated" };
  const defaultFetch = (global.fetch as jest.Mock).getMockImplementation()!;
  global.fetch = jest.fn(async (url, options) =>
    isFreshCapture(url)
      ? response({ frame: updated })
      : defaultFetch(url, options),
  );
  await mount();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(8000);
  });
  expect(screen.getByAltText("Current Agent browser viewport")).toHaveAttribute(
    "src",
    updated.image,
  );
});

describe("refresh deferral during an Agent browser WAIT", () => {
  const deferral = { state: "agent", refreshDeferred: true };
  const deferWaitRequested = (url: unknown) =>
    captureUrl(url).searchParams.getAll("deferWait").join(",") === "1";
  const freshGets = () =>
    (global.fetch as jest.Mock).mock.calls.filter(
      ([url, options]) => !options?.body && isFreshCapture(url),
    );
  const takeButton = () =>
    screen.getByRole("button", { name: "Take control of Agent browser" });
  const viewport = () => screen.getByAltText("Current Agent browser viewport");

  it("keeps the verified frame and its age while deferred, then resumes strict screenshots", async () => {
    let waiting = true;
    const updated = { ...frame, image: "data:image/png;base64,updated" };
    global.fetch = jest.fn(async (url) =>
      !isFreshCapture(url)
        ? response({ frame })
        : waiting && deferWaitRequested(url)
          ? response(deferral, true, 202)
          : response({ frame: updated }),
    );
    await mount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    // The first refresh opts in beside the unchanged fresh=1 and is deferred.
    expect(freshGets()).toHaveLength(1);
    expect(captureUrl(freshGets()[0][0]).searchParams.getAll("fresh")).toEqual([
      "1",
    ]);
    expect(deferWaitRequested(freshGets()[0][0])).toBe(true);
    expect(screen.getByText("Live preview")).toBeInTheDocument();
    expect(takeButton()).toBeEnabled();

    // Deferrals never renew the frame: it still goes stale on its original clock.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(7000);
    });
    expect(freshGets().length).toBeGreaterThan(3);
    expect(viewport()).toHaveAttribute("src", frame.image);
    expect(screen.getByText("Agent is waiting…")).toBeInTheDocument();
    expect(
      screen.getByText(/The Agent is waiting on this page/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Browser preview disconnected/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Preview unavailable")).not.toBeInTheDocument();
    // Existing input rules: a stale frame cannot be taken over.
    expect(takeButton()).toBeDisabled();
    expect(actions).toEqual([]);

    // The WAIT ends: the next strict screenshot restores the live view.
    waiting = false;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
    });
    expect(viewport()).toHaveAttribute("src", updated.image);
    expect(screen.getByText("Live preview")).toBeInTheDocument();
    expect(
      screen.queryByText(/The Agent is waiting on this page/),
    ).not.toBeInTheDocument();
    expect(takeButton()).toBeEnabled();
  });

  it("keeps the verified frame behind a still-running OPEN without describing it as a WAIT", async () => {
    let opening = true;
    const updated = { ...frame, image: "data:image/png;base64,updated" };
    const deferOpenRequested = (url: unknown) =>
      captureUrl(url).searchParams.getAll("deferOpen").join(",") === "1";
    global.fetch = jest.fn(async (url) =>
      !isFreshCapture(url)
        ? response({ frame })
        : opening && deferOpenRequested(url)
          ? response({ ...deferral, refreshDeferredReason: "open" }, true, 202)
          : response({ frame: updated }),
    );
    await mount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    // Both opt-ins are sent, each once, beside the unchanged fresh=1.
    expect(freshGets()).toHaveLength(1);
    const first = captureUrl(freshGets()[0][0]).searchParams;
    expect(first.getAll("fresh")).toEqual(["1"]);
    expect(first.getAll("deferWait")).toEqual(["1"]);
    expect(first.getAll("deferOpen")).toEqual(["1"]);
    expect(screen.getByText("Live preview")).toBeInTheDocument();
    expect(takeButton()).toBeEnabled();

    // The OPEN deferral never renews the frame; it goes stale on its own clock
    // with the existing waiting-for-browser words, never the WAIT wording.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(7000);
    });
    expect(freshGets().length).toBeGreaterThan(3);
    expect(viewport()).toHaveAttribute("src", frame.image);
    expect(screen.getByText("Connecting browser…")).toBeInTheDocument();
    expect(screen.getByText("Waiting for Agent browser…")).toBeInTheDocument();
    expect(screen.queryByText("Agent is waiting…")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/The Agent is waiting on this page/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Browser preview disconnected/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Preview unavailable")).not.toBeInTheDocument();
    expect(takeButton()).toBeDisabled();
    expect(actions).toEqual([]);

    // The OPEN returns: the next strict screenshot at the normal cadence wins.
    opening = false;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
    });
    expect(viewport()).toHaveAttribute("src", updated.image);
    expect(screen.getByText("Live preview")).toBeInTheDocument();
    expect(
      screen.queryByText("Waiting for Agent browser…"),
    ).not.toBeInTheDocument();
    expect(takeButton()).toBeEnabled();
  });

  it.each<[string, Response]>([
    ["a 200 deferral", response(deferral)],
    [
      "a non-boolean flag",
      response({ ...deferral, refreshDeferred: "true" }, true, 202),
    ],
    ["another state", response({ ...deferral, state: "waiting" }, true, 202)],
    ["a frame field", response({ ...deferral, frame }, true, 202)],
    ["an error status", response(deferral, false, 503)],
    [
      "an unknown deferral reason",
      response({ ...deferral, refreshDeferredReason: "close" }, true, 202),
    ],
    [
      "an explicit wait reason",
      response({ ...deferral, refreshDeferredReason: "wait" }, true, 202),
    ],
    [
      "a 200 open deferral",
      response({ ...deferral, refreshDeferredReason: "open" }),
    ],
  ])("keeps %s a real refresh failure", async (_case, reply) => {
    global.fetch = jest.fn(async (url) =>
      isFreshCapture(url) ? reply : response({ frame }),
    );
    await mount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    expect(freshGets()).toHaveLength(1);
    expect(
      screen.getByText(/Browser preview disconnected/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/The Agent is waiting on this page/),
    ).not.toBeInTheDocument();
    expect(takeButton()).toBeDisabled();
    // Real failures keep their backoff instead of the normal cadence.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(999);
    });
    expect(freshGets()).toHaveLength(1);
  });

  it("does not opt in outside a passive Agent-state refresh or honor an unrequested deferral", async () => {
    mockSession = { sessionId: "session-a", state: "waiting" };
    global.fetch = jest.fn(async (url) =>
      isFreshCapture(url) ? response(deferral, true, 202) : response({ frame }),
    );
    await mount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    const gets = (global.fetch as jest.Mock).mock.calls;
    expect(gets.length).toBeGreaterThan(1);
    expect(
      gets.some(([url]) => captureUrl(url).searchParams.has("deferWait")),
    ).toBe(false);
    expect(
      gets.some(([url]) => captureUrl(url).searchParams.has("deferOpen")),
    ).toBe(false);
    expect(
      screen.getByText(/Browser preview disconnected/),
    ).toBeInTheDocument();
  });

  it("never honors an unrequested OPEN deferral outside a passive Agent-state refresh", async () => {
    mockSession = { sessionId: "session-a", state: "waiting" };
    global.fetch = jest.fn(async (url) =>
      isFreshCapture(url)
        ? response({ ...deferral, refreshDeferredReason: "open" }, true, 202)
        : response({ frame }),
    );
    await mount();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(4000);
    });
    expect(
      screen.getByText(/Browser preview disconnected/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Waiting for Agent browser…"),
    ).not.toBeInTheDocument();
  });

  it("does not opt in while this viewer holds a control grant", async () => {
    await mount();
    await takeControl();
    const before = freshGets().length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(8000);
    });
    const after = freshGets().slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(
      after.some(
        ([url]) =>
          captureUrl(url).searchParams.has("deferWait") ||
          captureUrl(url).searchParams.has("deferOpen"),
      ),
    ).toBe(false);
  });
});

describe("ordinary preview polling during a takeover", () => {
  const gets = () =>
    (global.fetch as jest.Mock).mock.calls.filter(
      ([, options]) => !options?.body,
    );
  const viewport = () => screen.getByAltText("Current Agent browser viewport");
  const rerenderPreview = (view: ReturnType<typeof render>) =>
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
      />,
    );

  it.each<[string, Response]>([
    ["rejected", response({ state: "closed" }, false)],
    [
      "completed",
      response({ frame: { ...frame, image: "data:image/png;base64,late" } }),
    ],
  ])(
    "stops GETs while this renderer takes control and resumes once the take is %s",
    async (outcome, lateReply) => {
      const pendingGets: Array<{
        signal: AbortSignal;
        resolve: (value: Response) => void;
      }> = [];
      let finishTake!: (value: Response) => void;
      let getCount = 0;
      global.fetch = jest.fn((_url, options) => {
        if (options?.body) {
          const body = JSON.parse(String(options.body));
          actions.push(body);
          return body.action === "take"
            ? new Promise<Response>((resolve) => {
                finishTake = resolve;
              })
            : Promise.resolve(response({ frame }));
        }
        // The first GET verifies a frame; later ones settle only when told to,
        // like a suspended fetch that ignores its abort signal.
        if (getCount++ === 0) return Promise.resolve(response({ frame }));
        return new Promise<Response>((resolve) => {
          pendingGets.push({ signal: options!.signal as AbortSignal, resolve });
        });
      });
      await mount();
      expect(viewport()).toHaveAttribute("src", frame.image);
      // The next ordinary refresh is in flight when the user takes control.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1600);
      });
      expect(pendingGets).toHaveLength(1);
      await takeControl();
      expect(actions.map((body) => body.action)).toEqual(["take"]);
      expect(pendingGets[0].signal.aborted).toBe(true);

      // A late reply to the cancelled GET changes neither the frame nor its
      // health, and schedules nothing while the take is still pending.
      await act(async () => {
        pendingGets[0].resolve(lateReply);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6000);
      });
      expect(gets()).toHaveLength(2);
      expect(viewport()).toHaveAttribute("src", frame.image);

      if (outcome === "rejected") {
        await act(async () => {
          finishTake(response({ error: "Connection failed" }, false));
        });
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Connection failed",
        );
        // Polling resumes at once. Suspension never renewed the frame's age,
        // so this is a strict screenshot, and the ignored failure left the
        // still-recent frame usable.
        expect(gets()).toHaveLength(3);
        expect(isFreshCapture(gets()[2][0])).toBe(true);
        expect(screen.getByText("Live preview")).toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: "Take control of Agent browser" }),
        ).toBeEnabled();
        const updated = { ...frame, image: "data:image/png;base64,updated" };
        await act(async () => {
          pendingGets[1].resolve(response({ frame: updated }));
        });
        expect(viewport()).toHaveAttribute("src", updated.image);
      } else {
        const taken = { ...frame, image: "data:image/png;base64,taken" };
        await act(async () => {
          finishTake(response({ grant: "grant-a", frame: taken }));
        });
        expect(screen.getByRole("application", { hidden: true })).toBeVisible();
        expect(viewport()).toHaveAttribute("src", taken.image);
        // The granted watchdog starts at once, as after any new grant.
        expect(gets()).toHaveLength(3);
      }
    },
  );

  it.each(["expires", "ends"])(
    "pauses GETs while another window's claim is live and resumes when it %s",
    async (end) => {
      const view = await mount();
      mockSession = {
        sessionId: "session-a",
        state: "claiming",
        grantExpiresAt: Date.now() + 5000,
      };
      rerenderPreview(view);
      await act(async () => {});
      const before = gets().length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4000);
      });
      expect(gets()).toHaveLength(before);
      expect(screen.getByText("Pausing Agent…")).toBeInTheDocument();
      expect(viewport()).toHaveAttribute("src", frame.image);
      expect(actions).toEqual([]);

      if (end === "ends") {
        mockSession = { sessionId: "session-a", state: "agent" };
        rerenderPreview(view);
        await act(async () => {});
        expect(gets()).toHaveLength(before + 1);
        expect(screen.getByText("Live preview")).toBeInTheDocument();
      } else {
        // The committed expiry hands the session to the existing recovery
        // polling without a Convex update.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1000);
        });
        expect(gets()).toHaveLength(before + 1);
        expect(screen.getByText("Paused for handoff")).toBeInTheDocument();
      }
    },
  );

  it("keeps a granted watchdog refreshing while the committed claim lags", async () => {
    const view = await mount();
    await takeControl();
    mockSession = {
      sessionId: "session-a",
      state: "claiming",
      grantExpiresAt: Date.now() + 30_000,
    };
    rerenderPreview(view);
    await act(async () => {});
    const before = gets().length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(gets().length).toBeGreaterThan(before);
    expect(screen.getByRole("application", { hidden: true })).toBeVisible();
  });
});

it("reconnects lost control in full screen and preserves the unsent exit note", async () => {
  await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Filled the form." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  mockSession!.state = "human";
  mockSession!.grantExpiresAt = Date.now() + 30_000;
  handleAction = async (body) =>
    body.action === "input"
      ? response({ state: "expired" }, false)
      : response({ grant: "grant-b", frame });
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "x",
    });
  });
  expect(
    screen.getByRole("button", { name: "Reconnect control" }),
  ).toBeDisabled();
  await act(async () => {
    jest.advanceTimersByTime(31_000);
  });
  await act(async () => {
    jest.advanceTimersByTime(1600);
  });
  expect(
    screen.getByRole("button", { name: "Reconnect control" }),
  ).toBeEnabled();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reconnect control" }));
  });
  expect(screen.getByRole("application", { hidden: true })).toHaveFocus();
  expect(
    screen.queryByRole("button", { name: "Reconnect control" }),
  ).not.toBeInTheDocument();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "A",
    });
  });
  expect(actions.at(-1)).toMatchObject({ action: "input", grant: "grant-b" });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(screen.getByRole("textbox")).toHaveValue("Filled the form.");
});

it.each(["x".repeat(2049), "a".repeat(2047) + "😀"])(
  "rejects an oversized paste without partially entering it",
  async (text) => {
    await mount();
    await takeControl();
    await act(async () => {
      fireEvent.paste(screen.getByRole("application", { hidden: true }), {
        clipboardData: { getData: () => text },
      });
    });
    expect(actions.some((body) => body.action === "input")).toBe(false);
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was pasted");
    await act(async () => {
      fireEvent.paste(screen.getByRole("application", { hidden: true }), {
        clipboardData: { getData: () => "A.b@C-d!\r\n日本語 😀" },
      });
    });
    expect(actions.at(-1)).toMatchObject({
      inputs: [{ kind: "text", text: "A.b@C-d!\n日本語 😀" }],
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it("restores an unsent exit note after remount and clears it after successful resume", async () => {
  const first = await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Draft after reconnect." },
  });
  first.unmount();
  mockSession!.state = "recovery";
  const recovered = await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(screen.getByRole("textbox")).toHaveValue("Draft after reconnect.");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(actions.at(-1)).toMatchObject({
    action: "resume",
    note: "Draft after reconnect.",
  });
  recovered.unmount();
  await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(screen.getByRole("textbox")).toHaveValue("");
});

it.each([32, 63])(
  "pastes %i newlines without exceeding the server wire-size limit",
  async (count) => {
    handleAction = async (body) =>
      body.action === "input"
        ? response({}, !!normalizeBrowserInputBatch(body.inputs))
        : response({ grant: "grant-a", frame });
    await mount();
    await takeControl();
    await act(async () => {
      fireEvent.paste(screen.getByRole("application", { hidden: true }), {
        clipboardData: { getData: () => "\n".repeat(count) },
      });
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const sent = actions.filter((body) => body.action === "input");
    expect(
      sent.every((body) => normalizeBrowserInputBatch(body.inputs) !== null),
    ).toBe(true);
    expect(
      sent
        .flatMap((body) => body.inputs as Array<{ text: string }>)
        .map((input) => input.text)
        .join(""),
    ).toBe("\n".repeat(count));
  },
);

it("can submit the note when browser storage is blocked", async () => {
  const get = jest
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(() => {
      throw new Error("blocked");
    });
  const set = jest
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("blocked");
    });
  const remove = jest
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(() => {
      throw new Error("blocked");
    });
  try {
    await mount();
    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Storage unavailable, context still submitted." },
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    expect(actions.at(-1)).toMatchObject({
      action: "resume",
      note: "Storage unavailable, context still submitted.",
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  } finally {
    get.mockRestore();
    set.mockRestore();
    remove.mockRestore();
  }
});

it("ignores a heartbeat failure while ownership is being returned", async () => {
  await mount();
  await takeControl();
  let rejectHeartbeat!: (error: Error) => void;
  let finishResume!: (response: Response) => void;
  handleAction = async (body) => {
    if (body.action === "heartbeat")
      return new Promise((_resolve, reject) => {
        rejectHeartbeat = reject;
      });
    if (body.action === "resume")
      return new Promise((resolve) => {
        finishResume = resolve;
      });
    return response({ frame });
  };
  await act(async () => {
    jest.advanceTimersByTime(2_000);
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  await act(async () => {
    rejectHeartbeat(new Error("Grant revoked by resume"));
  });
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
  await act(async () => {
    finishResume(response({ frame }));
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
});

it("keeps only one renewal in flight when a heartbeat is slow", async () => {
  let finish!: (value: Response) => void;
  handleAction = (body) =>
    body.action === "heartbeat"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(2_000);
  });
  await act(async () => {
    jest.advanceTimersByTime(2_000);
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
  });
  expect(actions.filter((body) => body.action === "heartbeat")).toHaveLength(1);
  await act(async () => {
    finish(response({ state: "human" }));
  });
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
});

it("recovers a temporary renewal failure without acquiring a new grant", async () => {
  let heartbeats = 0;
  handleAction = async (body) => {
    if (body.action === "heartbeat") {
      heartbeats++;
      return heartbeats === 1
        ? response({ state: "recovery" }, false)
        : response({ state: "human" });
    }
    return response({ grant: "grant-a", frame });
  };
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(10_000);
  });
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "x",
  });
  expect(actions.some((body) => body.action === "input")).toBe(false);
  await act(async () => {
    jest.advanceTimersByTime(1_000);
  });
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "A",
  });
  await act(async () => {});
  expect(heartbeats).toBe(2);
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
  expect(actions.at(-1)).toMatchObject({ action: "input", grant: "grant-a" });
});

it.each([401, 403, 404, 409, 410])(
  "stops input immediately after renewal is rejected with %s",
  async (status) => {
    handleAction = async (body) =>
      body.action === "heartbeat"
        ? response({ state: "recovery" }, false, status)
        : response({ grant: "grant-a", frame });
    await mount();
    await takeControl();
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    expect(screen.getByText(/Control expired/)).toBeInTheDocument();
    expect(
      screen.queryByRole("application", { hidden: true }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("img"), { key: "x" });
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    expect(actions.filter((body) => body.action === "heartbeat")).toHaveLength(
      1,
    );
    expect(
      actions.some(
        (body) => body.action === "input" || body.action === "resume",
      ),
    ).toBe(false);
  },
);

it("bounds failed renewals and releases only the lost grant without resuming", async () => {
  handleAction = async (body) =>
    body.action === "heartbeat"
      ? response({ state: "recovery" }, false)
      : response({ grant: "grant-a", frame });
  await mount();
  await takeControl();
  for (let i = 0; i < 3; i++)
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
  expect(screen.getByText(/Browser connection lost/)).toBeInTheDocument();
  expect(actions.filter((body) => body.action === "heartbeat")).toHaveLength(3);
  expect(actions.at(-1)).toEqual({ action: "release", grant: "grant-a" });
  expect(actions.some((body) => body.action === "resume")).toBe(false);
});

it.each(["input", "viewport"])(
  "allows reconnect when %s fails during a renewal retry",
  async (kind) => {
    let failInput!: (cause: Error) => void;
    handleAction = (body) =>
      body.action === kind
        ? new Promise((_resolve, reject) => {
            failInput = reject;
          })
        : Promise.resolve(
            body.action === "heartbeat"
              ? response({ state: "recovery" }, false)
              : response({ grant: "grant-a", frame }),
          );
    await mount();
    await takeControl();
    if (kind === "input")
      fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
        key: "x",
      });
    await act(async () => {});
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    await act(async () => {
      failInput(new Error("Input disconnected"));
    });
    expect(
      screen.getByRole("button", { name: "Reconnect control" }),
    ).toBeEnabled();
  },
);

it("renews on focus without waiting for the next scheduled heartbeat", async () => {
  await mount();
  await takeControl();
  await act(async () => {
    fireEvent.focus(window);
  });
  expect(actions.filter((body) => body.action === "heartbeat")).toHaveLength(1);
  expect(screen.queryByText(/Control expired/)).not.toBeInTheDocument();
});

it("times out a stalled renewal and recovers before sending more input", async () => {
  let firstSignal!: AbortSignal;
  let calls = 0;
  handleAction = async (body) => {
    if (body.action !== "heartbeat")
      return response({ grant: "grant-a", frame });
    if (++calls > 1)
      return response({ state: "human", leaseValidForMs: 25_000 });
    firstSignal = (global.fetch as jest.Mock).mock.lastCall[1].signal;
    return new Promise((_resolve, reject) =>
      firstSignal.addEventListener(
        "abort",
        () => reject(new Error("Timed out")),
        { once: true },
      ),
    );
  };
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(1_000);
  });
  await act(async () => {
    jest.advanceTimersByTime(8_000);
  });
  expect(firstSignal.aborted).toBe(true);
  expect(
    screen.getByText("Reconnecting browser control. Input is paused."),
  ).toBeInTheDocument();
  await act(async () => {
    jest.advanceTimersByTime(1_000);
  });
  expect(calls).toBe(2);
  expect(
    screen.queryByText("Reconnecting browser control. Input is paused."),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "x",
  });
  await act(async () => {});
  expect(actions.at(-1)).toMatchObject({ action: "input", grant: "grant-a" });
});

it("does not count slow server renewal work twice when recovering the next heartbeat", async () => {
  let calls = 0;
  handleAction = async (body) => {
    if (body.action !== "heartbeat")
      return response({ grant: "grant-a", frame });
    calls++;
    if (calls === 1)
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve(
              response({
                state: "human",
                leaseValidForMs: 18_000,
                processingDurationMs: 7_000,
              }),
            ),
          7_000,
        ),
      );
    if (calls === 2)
      return new Promise((resolve) =>
        setTimeout(
          () => resolve(response({ state: "recovery" }, false)),
          7_500,
        ),
      );
    return response({
      state: "human",
      leaseValidForMs: 25_000,
      processingDurationMs: 0,
    });
  };
  await mount();
  await takeControl();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(23_000);
  });
  expect(calls).toBe(3);
  expect(actions.some((body) => body.action === "release")).toBe(false);
  expect(
    screen.queryByText(/Browser connection lost|Control expired/),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("application", { hidden: true })).toBeInTheDocument();
});

it("keeps input paused when a renewal acknowledgement arrives after its lease", async () => {
  let calls = 0;
  handleAction = async (body) => {
    if (body.action !== "heartbeat")
      return response({ grant: "grant-a", frame });
    if (++calls > 1) return response({ state: "recovery" }, false, 409);
    return new Promise((resolve) =>
      setTimeout(
        () =>
          resolve(
            response({
              state: "human",
              leaseValidForMs: 1_000,
              processingDurationMs: 0,
            }),
          ),
        2_000,
      ),
    );
  };
  await mount();
  await takeControl();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(3_000);
  });
  expect(
    screen.getByText("Reconnecting browser control. Input is paused."),
  ).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
    key: "x",
  });
  expect(actions.some((body) => body.action === "input")).toBe(false);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1_000);
  });
  expect(screen.getByText(/Control expired/)).toBeInTheDocument();
});

it.each([false, true])(
  "reports unavailable for a non-JSON response (ok: %s)",
  async (ok) => {
    await mount();
    handleAction = async () =>
      ({
        ok,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      }) as Response;
    await takeControl();
    expect(screen.getByRole("alert")).toHaveTextContent("Browser unavailable");
    expect(
      screen.getByRole("button", { name: "Take control of Agent browser" }),
    ).toBeEnabled();
  },
);

it.each([null, [], "gateway error"])(
  "rejects malformed successful response %p",
  async (body) => {
    await mount();
    handleAction = async () => response(body);
    await takeControl();
    expect(screen.getByRole("alert")).toHaveTextContent("Browser unavailable");
  },
);

it("resizes to the visible phone viewport and coalesces rotation before accepting clicks", async () => {
  const viewport = new EventTarget() as VisualViewport;
  Object.assign(viewport, {
    width: 390,
    height: 844,
    offsetTop: 0,
    offsetLeft: 0,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
  try {
    await mount();
    await takeControl();
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(actions.at(-1)).toMatchObject({
      action: "viewport",
      width: 390,
      height: 844,
      grant: "grant-a",
    });
    expect(
      screen.getByRole("button", { name: "Show browser keyboard" }),
    ).toBeEnabled();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Show browser keyboard" }),
      );
    });
    expect(
      screen.getByRole("textbox", {
        name: "Type in remote browser",
        hidden: true,
      }),
    ).toHaveFocus();
    await act(async () => {
      Object.assign(viewport, { width: 844, height: 390 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await act(async () => {
      Object.assign(viewport, { width: 844, height: 350 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(actions.filter((a) => a.action === "viewport")).toEqual([
      { action: "viewport", width: 390, height: 844, grant: "grant-a" },
      { action: "viewport", width: 844, height: 350, grant: "grant-a" },
    ]);
    expect(screen.getByRole("dialog", { name: "Browser control" })).toHaveStyle(
      { width: "844px", height: "350px" },
    );
  } finally {
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: undefined,
    });
  }
});

it("commits IME text once without sending intermediate composition or Process keys", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  });
  await act(async () => {
    fireEvent.compositionStart(keyboard);
    fireEvent.keyDown(keyboard, {
      key: "Process",
      code: "KeyA",
      isComposing: true,
    });
    fireEvent.input(keyboard, {
      target: { value: "に" },
      inputType: "insertCompositionText",
      isComposing: true,
    });
  });
  expect(actions.filter((a) => a.action === "input")).toEqual([]);
  await act(async () => {
    fireEvent.input(keyboard, {
      target: { value: "日本語🙂" },
      inputType: "insertCompositionText",
      isComposing: true,
    });
    fireEvent.compositionEnd(keyboard, { data: "日本語🙂" });
    fireEvent.input(keyboard, {
      inputType: "insertFromComposition",
      data: "日本語🙂",
    });
  });
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "text", text: "日本語🙂" }]);
});

it("forwards soft-keyboard input, deletion and return without requiring keydown", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  });
  for (const [value, inputType] of [
    ["AZ!?", "insertText"],
    ["", "deleteContentBackward"],
    ["\n", "insertLineBreak"],
  ]) {
    await act(async () => {
      fireEvent.input(keyboard, { target: { value }, inputType });
    });
  }
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([
    { kind: "text", text: "AZ!?" },
    { kind: "key", key: "Backspace", code: "Backspace", modifiers: 0 },
    { kind: "key", key: "Enter", code: "Enter", modifiers: 0 },
  ]);
});

it("scrolls touch swipes without clicking and sends a tap only on release", async () => {
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  const image = screen.getByAltText(
    "Current Agent browser viewport",
  ) as HTMLImageElement;
  image.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600 }) as DOMRect;
  image.setPointerCapture = jest.fn();
  image.releasePointerCapture = jest.fn();
  const touch = async (type: string, y: number) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: 100,
      clientY: y,
    });
    Object.defineProperties(event, {
      pointerType: { value: "touch" },
      pointerId: { value: 1 },
    });
    await act(async () => {
      fireEvent(image, event);
    });
  };
  await touch("pointerdown", 300);
  await touch("pointermove", 200);
  await touch("pointerup", 200);
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "wheel", x: 100, y: 200, deltaX: 0, deltaY: 100 }]);
  actions.length = 0;
  await touch("pointerdown", 200);
  expect(actions).toEqual([]);
  await touch("pointerup", 200);
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([
    { kind: "down", x: 100, y: 200 },
    { kind: "up", x: 100, y: 200 },
  ]);
});

it("lets Android unidentified key events reach native input instead of cancelling them", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  });
  const key = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Unidentified",
    keyCode: 229,
  });
  await act(async () => {
    fireEvent(keyboard, key);
  });
  expect(key.defaultPrevented).toBe(false);
  expect(actions.filter((a) => a.action === "input")).toEqual([]);
  await act(async () => {
    fireEvent.input(keyboard, {
      target: { value: "Android" },
      inputType: "insertText",
    });
  });
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "text", text: "Android" }]);
});

it("leaves paste to the browser on a non-Latin layout", async () => {
  await mount();
  await takeControl();
  const surface = screen.getByRole("application", { hidden: true });
  await act(async () => {
    // Ctrl+V on a Russian layout, where canceling the key stops the paste.
    expect(
      fireEvent.keyDown(surface, { key: "м", code: "KeyV", ctrlKey: true }),
    ).toBe(true);
    // A remapped Latin layout types a different letter on the same key.
    expect(
      fireEvent.keyDown(surface, { key: "k", code: "KeyV", ctrlKey: true }),
    ).toBe(false);
  });
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "key", key: "k", code: "KeyV", modifiers: 2 }]);
});

it("never leaks a keyboard placeholder into the remote input", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  }) as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.input(keyboard, {
      target: { value: `P${keyboard.value}` },
      inputType: "insertText",
    });
  });
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "text", text: "P" }]);
});

it("handles soft-keyboard backspace on an empty bridge before the browser drops the input event", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  });
  const deletion = new InputEvent("beforeinput", {
    bubbles: true,
    cancelable: true,
    inputType: "deleteContentBackward",
  });
  await act(async () => {
    fireEvent(keyboard, deletion);
  });
  expect(deletion.defaultPrevented).toBe(true);
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([
    { kind: "key", key: "Backspace", code: "Backspace", modifiers: 0 },
  ]);
});
it("preserves user-provided zero-width characters", async () => {
  await mount();
  await takeControl();
  const keyboard = screen.getByRole("textbox", {
    name: "Type in remote browser",
    hidden: true,
  });
  await act(async () => {
    fireEvent.input(keyboard, {
      target: { value: "A\u200bB" },
      inputType: "insertText",
    });
  });
  expect(
    actions.filter((a) => a.action === "input").flatMap((a) => a.inputs),
  ).toEqual([{ kind: "text", text: "A\u200bB" }]);
});

it("honors a waiting-session takeover click once, after the preview frame arrives", async () => {
  mockSession = { sessionId: "session-a", state: "waiting" };
  let resolveFrame!: (value: Response) => void;
  const pendingFrame = new Promise<Response>((resolve) => {
    resolveFrame = resolve;
  });
  (global.fetch as jest.Mock).mockImplementationOnce(() => pendingFrame);
  const request = { requestId: "click-1", sessionId: "session-a" };
  const view = render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      takeoverRequest={request}
    />,
  );
  expect(actions).toEqual([]);
  await act(async () => resolveFrame(response({ frame })));
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeEnabled();
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      takeoverRequest={{ ...request }}
    />,
  );
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
});

it.each(["session-b", "session-a"])(
  "does not apply stale takeover intent to an unrelated session or an Agent that resumed (%s)",
  async (sessionId) => {
    mockSession = {
      sessionId,
      state: sessionId === "session-a" ? "agent" : "waiting",
    };
    const view = render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        takeoverRequest={{ requestId: "old-click", sessionId: "session-a" }}
      />,
    );
    await act(async () => {});
    mockSession = { sessionId: "session-a", state: "waiting" };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        takeoverRequest={{ requestId: "old-click", sessionId: "session-a" }}
      />,
    );
    await act(async () => {});
    expect(actions).toEqual([]);
    expect(screen.queryByRole("button", { name: "Exit takeover" })).toBeNull();
  },
);

it("does not retry a failed requested takeover until another user action", async () => {
  mockSession = { sessionId: "session-a", state: "waiting" };
  handleAction = async () =>
    response({ error: "Connection interrupted" }, false);
  render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      takeoverRequest={{ requestId: "click-1", sessionId: "session-a" }}
    />,
  );
  await act(async () => {});
  expect(screen.getByText("Connection interrupted")).toBeInTheDocument();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(4000);
  });
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
  await takeControl();
  expect(actions.filter((body) => body.action === "take")).toHaveLength(2);
});

it("discards consumed click intent before a failed viewer is remounted", async () => {
  mockSession = { sessionId: "session-a", state: "waiting" };
  handleAction = async () =>
    response({ error: "Connection interrupted" }, false);
  function Host({ show }: { show: boolean }) {
    const [request, setRequest] = React.useState<
      { requestId: string; sessionId: string } | undefined
    >({ requestId: "click-1", sessionId: "session-a" });
    return show ? (
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        takeoverRequest={request}
        onTakeoverRequestConsumed={() => setRequest(undefined)}
      />
    ) : null;
  }
  const view = render(<Host show />);
  await act(async () => {});
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
  view.rerender(<Host show={false} />);
  view.rerender(<Host show />);
  await act(async () => {});
  expect(actions.filter((body) => body.action === "take")).toHaveLength(1);
});

it("recovers from a stalled take request without trapping the user", async () => {
  handleAction = () => new Promise(() => {});
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(60_000);
  });
  expect(
    screen.queryByRole("dialog", { name: "Browser control" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(/timed out/i);
});

it("preserves the note and unlocks exit when resume never responds", async () => {
  await mount();
  await takeControl();
  handleAction = (body) =>
    body.action === "resume"
      ? new Promise(() => {})
      : Promise.resolve(response({ frame }));
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Keep my note" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  await act(async () => {
    jest.advanceTimersByTime(60_000);
  });
  expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
  expect(screen.getByRole("alert")).toHaveTextContent(/timed out/i);
  expect(screen.getByRole("textbox")).toHaveValue("Keep my note");
  fireEvent.click(screen.getByRole("button", { name: "Return to chat" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("does not let a stalled old input block a replacement session", async () => {
  let finishInput!: (r: Response) => void;
  handleAction = (body) =>
    body.action === "input"
      ? new Promise((resolve) => {
          finishInput = resolve;
        })
      : Promise.resolve(
          response({
            grant:
              mockSession?.sessionId === "session-a" ? "grant-a" : "grant-b",
            frame,
          }),
        );
  const view = await mount();
  await takeControl();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
      key: "4",
    });
  });
  expect(actions.some((a) => a.action === "input")).toBe(true);
  mockSession = { sessionId: "session-b", state: "agent" };
  await act(async () => {
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
      />,
    );
  });
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  expect(
    actions.some((a) => a.action === "viewport" && a.grant === "grant-b"),
  ).toBe(true);
  await act(async () => {
    finishInput(response({ ok: true }));
  });
});

it("does not resize the hidden browser when the exit-note keyboard opens", async () => {
  const viewport = new EventTarget() as VisualViewport;
  Object.assign(viewport, {
    width: 390,
    height: 844,
    offsetTop: 0,
    offsetLeft: 0,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: viewport,
  });
  try {
    await mount();
    await takeControl();
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    expect(
      screen.getByRole("button", { name: "Send and continue" }),
    ).toBeEnabled();
    handleAction = (body) =>
      Promise.resolve(
        body.action === "viewport"
          ? response({ error: "failed" }, false)
          : response({ frame }),
      );
    await act(async () => {
      Object.assign(viewport, { height: 450 });
      viewport.dispatchEvent(new Event("resize"));
    });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(actions.filter((a) => a.action === "viewport")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Send and continue" }),
    ).toBeEnabled();
  } finally {
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: undefined,
    });
  }
});

it.each(["input", "viewport"])(
  "recovers a stalled %s request without resuming the Agent",
  async (stalledAction) => {
    handleAction = (body) =>
      body.action === stalledAction
        ? new Promise(() => {})
        : Promise.resolve(response({ grant: "grant-a", frame }));
    await mount();
    await takeControl();
    if (stalledAction === "input") {
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
          key: "a",
        });
      });
    } else {
      await act(async () => {
        jest.advanceTimersByTime(250);
      });
    }
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    await act(async () => {
      jest.advanceTimersByTime(10_001);
    });
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(actions.some((body) => body.action === "resume")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Return to chat" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

it("bounds a stalled response body as well as the request", async () => {
  handleAction = async () =>
    ({ ok: true, status: 200, json: () => new Promise(() => {}) }) as Response;
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(35_001);
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(/timed out/i);
});

it("retries a timed-out continuation without starting another Agent turn", async () => {
  let finish!: () => void;
  const onContinue = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  await act(async () => {});
  await takeControl();
  mockSession = null;
  view.rerender(
    <AgentBrowserPreview
      chatId="chat"
      agentId="parent"
      liveSelection
      browserRequested
      onContinue={onContinue}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Signed in" },
  });
  handleAction = async () =>
    response({
      restart: true,
      continuation: { id: "saved-note", text: "Saved context" },
    });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  const firstId = actions.at(-1)?.requestId;
  await act(async () => {
    jest.advanceTimersByTime(30_001);
  });
  expect(screen.getByRole("button", { name: "Return to chat" })).toBeEnabled();
  expect(screen.getByRole("textbox")).toHaveValue("Signed in");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  expect(onContinue).toHaveBeenCalledTimes(1);
  expect(actions.at(-1)?.requestId).toBe(firstId);
  await act(async () => {
    finish();
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(sessionStorage.length).toBe(0);
});

it("restores the resume request id and note after returning to chat and reopening", async () => {
  const view = await mount();
  await takeControl();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Keep my context" },
  });
  handleAction = (body) =>
    body.action === "resume"
      ? new Promise(() => {})
      : Promise.resolve(response({ frame }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  const firstId = actions.find((a) => a.action === "resume")?.requestId;
  await act(async () => {
    jest.advanceTimersByTime(35_001);
  });
  fireEvent.click(screen.getByRole("button", { name: "Return to chat" }));
  view.unmount();
  await mount();
  expect(
    screen.getByRole("button", { name: "Take control of Agent browser" }),
  ).toBeDisabled();
  await takeControl();
  expect(actions.filter((a) => a.action === "take")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Exit takeover" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  expect(screen.getByRole("textbox")).toHaveValue("Keep my context");
  handleAction = async () => response({ frame });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  const resumes = actions.filter((a) => a.action === "resume");
  expect(resumes).toHaveLength(2);
  expect(resumes[1]).toMatchObject({
    requestId: firstId,
    note: "Keep my context",
  });
});

it("does not resume after an already-sent resize fails while the exit note is open", async () => {
  let failResize!: (reason: Error) => void;
  handleAction = (body) =>
    body.action === "viewport"
      ? new Promise((_resolve, reject) => {
          failResize = reject;
        })
      : Promise.resolve(response({ grant: "grant-a", frame }));
  await mount();
  await takeControl();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
    failResize(new Error("Resize lost the connection"));
  });
  expect(actions.some((body) => body.action === "resume")).toBe(false);
  expect(screen.getByRole("button", { name: "Return to chat" })).toBeEnabled();
});

it("isolates a reconnected grant from an old timed-out input and its cleanup", async () => {
  let takeCount = 0;
  let finishOld!: (value: Response) => void;
  let finishNew!: (value: Response) => void;
  let newInputs = 0;
  handleAction = (body) => {
    if (body.action === "take")
      return Promise.resolve(
        response({ grant: ++takeCount === 1 ? "grant-a" : "grant-b", frame }),
      );
    if (body.action === "input" && body.grant === "grant-a")
      return new Promise((resolve) => {
        finishOld = resolve;
      });
    if (
      body.action === "input" &&
      body.grant === "grant-b" &&
      ++newInputs === 1
    )
      return new Promise((resolve) => {
        finishNew = resolve;
      });
    return Promise.resolve(response({ frame }));
  };
  await mount();
  await takeControl();
  const key = async (value: string) =>
    act(async () => {
      fireEvent.keyDown(screen.getByRole("application", { hidden: true }), {
        key: value,
      });
    });
  await key("a");
  fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send and continue" }));
  });
  await act(async () => {
    jest.advanceTimersByTime(10_001);
  });
  expect(screen.getByRole("alert")).toHaveTextContent(/may not have been sent/);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reconnect control" }));
  });
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  await key("b");
  expect(
    actions.some((a) => a.action === "input" && a.grant === "grant-b"),
  ).toBe(true);
  await key("c");
  await act(async () => {
    finishOld(response({ ok: true }));
  });
  await key("d");
  await act(async () => {
    finishNew(response({ ok: true }));
  });
  const inputs = actions.filter(
    (a) => a.action === "input" && a.grant === "grant-b",
  );
  expect(inputs).toHaveLength(2);
  expect(inputs[1].inputs).toEqual([
    expect.objectContaining({ kind: "text", text: "c" }),
    expect.objectContaining({ kind: "text", text: "d" }),
  ]);
});

describe("capture GET activation diagnostics", () => {
  const BUILD = "ABCDEF0123".repeat(4);
  const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = BUILD;
  });
  afterEach(() => {
    if (originalBuild === undefined)
      delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = originalBuild;
  });

  const captureGets = () =>
    (global.fetch as jest.Mock).mock.calls.filter(
      ([url, options]) =>
        captureUrl(url).pathname.startsWith("/api/agent/browser/") &&
        !options?.body,
    );
  const reported = (url: unknown) => {
    const params = captureUrl(url).searchParams;
    return {
      version: params.getAll("preview_diag_v"),
      activation: params.getAll("preview_activation"),
      reader: params.getAll("preview_reader"),
    };
  };
  const activation = (url: unknown) => reported(url).activation.join(",");
  const renderPreview = (props: { browserRequested?: boolean } = {}) =>
    render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        {...props}
      />,
    );

  it.each([
    ["waiting", "8"],
    ["claiming", "16"],
    ["human", "32"],
    ["recovery", "64"],
    ["resuming", "128"],
  ])(
    "reports the %s handoff state that keeps terminal history polling",
    async (state, mask) => {
      mockSession = {
        sessionId: "session-a",
        state,
        // A live claim pauses ordinary polling; an expired one still polls
        // and reports its committed state.
        grantExpiresAt: Date.now() + (state === "claiming" ? 0 : 30_000),
        updatedAt: Date.now(),
        controlledSessionName: "PRIVATE_SESSION_NAME",
      };
      renderPreview();
      await act(async () => {});
      const [[url]] = captureGets();
      expect(reported(url)).toEqual({
        version: ["1"],
        activation: [mask],
        reader: [BUILD.toLowerCase()],
      });
      expect(String(url)).not.toMatch(/PRIVATE|default/);
    },
  );

  it("reports a takeover restored from a saved exit request", async () => {
    sessionStorage.setItem(
      "hackerai:browser-handoff-note:chat:parent:session-a",
      "PRIVATE_NOTE",
    );
    sessionStorage.setItem(
      "hackerai:browser-handoff-note:chat:parent:session-a:request",
      "11111111-1111-4111-8111-111111111111",
    );
    renderPreview();
    await act(async () => {});
    const gets = captureGets();
    expect(gets.length).toBeGreaterThan(0);
    expect(gets.map(([url]) => activation(url))).toEqual(gets.map(() => "4"));
    expect(JSON.stringify(gets)).not.toMatch(/PRIVATE|1111-4111/);
  });

  it("reports full screen, taken control and the live handoff state together", async () => {
    const view = await mount();
    expect(captureGets().map(([url]) => activation(url))).toEqual(["1"]);
    await takeControl();
    mockSession = { sessionId: "session-a", state: "human" };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
      />,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    // Browser tool (1), full screen (2), taken control (4) and human (32).
    expect(activation(captureGets().at(-1)![0])).toBe("39");
  });

  it.each([
    ["the loaded commit, normalized", BUILD, BUILD.toLowerCase()],
    ["unknown for an invalid build value", "not-a-commit", "unknown"],
    ["unknown for a missing build value", undefined, "unknown"],
  ])(
    "keeps normal and fresh request options while reporting %s",
    async (_name, build, reader) => {
      if (build === undefined)
        delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = build;
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        controlledSessionName: "PRIVATE_SESSION_NAME",
      };
      await mount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(8000);
      });
      const gets = captureGets();
      const normal = gets.find(([url]) => !isFreshCapture(url))!;
      const fresh = gets.find(([url]) => isFreshCapture(url))!;
      for (const [url, options] of [normal, fresh]) {
        expect(captureUrl(url).pathname).toBe("/api/agent/browser/session-a");
        expect(options).toEqual({
          cache: "no-store",
          credentials: "same-origin",
          signal: expect.any(AbortSignal),
        });
        expect(reported(url)).toEqual({
          version: ["1"],
          activation: ["1"],
          reader: [reader],
        });
        expect(String(url)).not.toMatch(/PRIVATE|default/);
      }
      expect(captureUrl(normal[0]).searchParams.has("fresh")).toBe(false);
      expect(captureUrl(fresh[0]).searchParams.getAll("fresh")).toEqual(["1"]);
    },
  );

  it("sends the latest committed flags on the scheduled retry without resetting backoff", async () => {
    const requestedAt: number[] = [];
    const masks: string[] = [];
    global.fetch = jest.fn(async (url) => {
      requestedAt.push(Date.now());
      masks.push(activation(url));
      return response({ state: "waiting" }, false);
    });
    const view = await mount();
    const startedAt = requestedAt[0];
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    // The handoff now waits for the user while the browser tool stays selected.
    mockSession = { sessionId: "session-a", state: "waiting" };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
      />,
    );
    await act(async () => {});
    expect(requestedAt).toHaveLength(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(21_000);
    });
    // The selection moves to a terminal command; the waiting state keeps it open.
    view.rerender(
      <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
    );
    await act(async () => {});
    expect(requestedAt).toHaveLength(6);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(8000);
    });
    expect(requestedAt.map((time) => time - startedAt)).toEqual([
      0, 1000, 3000, 7000, 15_000, 23_000, 31_000,
    ]);
    expect(masks).toEqual(["1", "1", "9", "9", "9", "9", "8"]);
  });

  it("keeps an in-flight capture and its result when flags change", async () => {
    const signals: AbortSignal[] = [];
    const pending: Array<(value: Response) => void> = [];
    const urls: unknown[] = [];
    global.fetch = jest.fn((url, options) => {
      urls.push(url);
      signals.push(options?.signal as AbortSignal);
      return new Promise<Response>((resolve) => {
        pending.push(resolve);
      });
    });
    const view = await mount();
    expect(urls).toHaveLength(1);
    mockSession = { sessionId: "session-a", state: "recovery" };
    view.rerender(
      <AgentBrowserPreview chatId="chat" agentId="parent" liveSelection />,
    );
    await act(async () => {});
    expect(signals[0].aborted).toBe(false);
    expect(urls).toHaveLength(1);
    await act(async () => {
      pending[0](response({ frame }));
    });
    expect(
      screen.getByAltText("Current Agent browser viewport"),
    ).toHaveAttribute("src", frame.image);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1600);
    });
    expect(urls.map(activation)).toEqual(["1", "64"]);
  });
});

describe("saving the login on exit", () => {
  async function exitWithSave(fields: Record<string, string>) {
    mockSavedLoginsEnabled = true;
    const view = render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />,
    );
    await act(async () => {});
    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Save this login/ }));
    for (const [label, value] of Object.entries(fields))
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    return view;
  }

  it("sends the login details with the resume", async () => {
    await exitWithSave({
      Name: "Staging admin",
      "Account role": "admin",
      Sites: "https://staging.example.test/dashboard",
    });
    expect(actions.at(-1)).toMatchObject({
      action: "resume",
      grant: "grant-a",
      saveLogin: {
        name: "Staging admin",
        accountRole: "admin",
        origins: ["https://staging.example.test"],
        scope: "personal",
      },
    });
  });

  it("asks for missing details before leaving the browser", async () => {
    await exitWithSave({ "Account role": "admin", Sites: "staging.test" });
    expect(actions.some((body) => body.action === "resume")).toBe(false);
    expect(screen.getByRole("alert")).toHaveTextContent("Name the login");
    expect(
      screen.getByRole("button", { name: "Send and continue" }),
    ).toBeEnabled();
  });

  it("keeps control when the server refuses only the save", async () => {
    handleAction = async (body) =>
      body.action === "resume"
        ? response(
            {
              error: "Saved logins are not available",
              saveLoginRejected: true,
            },
            false,
            403,
          )
        : response(
            body.action === "take" ? { grant: "grant-a", frame } : { frame },
          );
    await exitWithSave({
      Name: "Staging admin",
      "Account role": "admin",
      Sites: "https://staging.example.test",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Saved logins are not available",
    );
    expect(screen.getByLabelText("Name")).toBeEnabled();
    handleAction = async () => response({ state: "agent", frame });
    fireEvent.click(screen.getByRole("checkbox", { name: /Save this login/ }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    expect(actions.at(-1)).toMatchObject({
      action: "resume",
      grant: "grant-a",
    });
    expect(actions.at(-1)).not.toHaveProperty("saveLogin");
  });

  it("shows the outcome of the last save", async () => {
    mockSession = {
      sessionId: "session-a",
      state: "agent",
      loginSave: { status: "failed", code: "duplicate_name" },
    };
    await mount();
    expect(screen.getByText(/already uses that name/)).toBeVisible();
  });

  it("sends replaceSavedLoginId and clears reauth only on save success, keeping it retryable after failed saves", async () => {
    mockSavedLoginsEnabled = true;
    startSavedLoginReauth(
      {
        _id: "saved_logins:1" as SavedLoginSummary["_id"],
        scope: "personal",
        name: "Staging admin",
        account_role: "admin",
        origins: ["https://staging.example.test"],
        check_path: "/secure",
        identity_marker: "Welcome",
        status: "logged_out",
        cookie_count: 1,
        storage_origin_count: 0,
        state_bytes: 100,
        created_at: 1,
        updated_at: 1,
      },
      "chat",
    );
    try {
      const view = render(
        <AgentBrowserPreview
          chatId="chat"
          agentId="parent"
          liveSelection
          browserRequested
          runActive
        />,
      );
      await act(async () => {});
      await takeControl();
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      await act(async () => {});
      expect(
        screen.getByRole("checkbox", { name: /Save this login/ }),
      ).toBeChecked();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Send and continue" }),
        );
      });
      expect(actions.at(-1)).toMatchObject({
        action: "resume",
        grant: "grant-a",
        saveLogin: {
          name: "Staging admin",
          accountRole: "admin",
          origins: ["https://staging.example.test"],
          checkPath: "/secure",
          identityMarker: "Welcome",
          scope: "personal",
          replaceSavedLoginId: "saved_logins:1",
        },
      });
      // Resume only enqueued the save; reauth stays set until the worker saves.
      expect(getSavedLoginReauth()?.savedLoginId).toBe("saved_logins:1");

      // A transient save failure keeps reauth alive so the user can retry.
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        loginSave: { status: "failed", code: "unavailable" },
      };
      view.rerender(
        <AgentBrowserPreview
          chatId="chat"
          agentId="parent"
          liveSelection
          browserRequested
          runActive
        />,
      );
      await act(async () => {});
      expect(getSavedLoginReauth()?.savedLoginId).toBe("saved_logins:1");

      // Once the worker reports saved, reauth clears.
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        loginSave: { status: "saved" },
      };
      view.rerender(
        <AgentBrowserPreview
          chatId="chat"
          agentId="parent"
          liveSelection
          browserRequested
          runActive
        />,
      );
      await act(async () => {});
      expect(getSavedLoginReauth()).toBeNull();
    } finally {
      act(() => {
        clearSavedLoginReauth();
      });
    }
  });

  it("clears reauth and explains when the target login was deleted before the worker wrote", async () => {
    startSavedLoginReauth(
      {
        _id: "saved_logins:1" as SavedLoginSummary["_id"],
        scope: "personal",
        name: "Staging admin",
        account_role: "admin",
        origins: ["https://staging.example.test"],
        status: "logged_out",
        cookie_count: 1,
        storage_origin_count: 0,
        state_bytes: 100,
        created_at: 1,
        updated_at: 1,
      },
      "chat",
    );
    try {
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        loginSave: { status: "failed", code: "not_found" },
      };
      await mount();
      expect(screen.getByText(/that saved login was deleted/)).toBeVisible();
      expect(screen.queryByText(/Please try again/)).toBeNull();
      expect(getSavedLoginReauth()).toBeNull();
    } finally {
      act(() => {
        clearSavedLoginReauth();
      });
    }
  });

  it("does not clear a pending or other-chat Sign in again target from an unrelated chat preview", async () => {
    const target: SavedLoginSummary = {
      _id: "saved_logins:1" as SavedLoginSummary["_id"],
      scope: "personal",
      name: "Staging admin",
      account_role: "admin",
      origins: ["https://staging.example.test"],
      status: "logged_out",
      cookie_count: 1,
      storage_origin_count: 0,
      state_bytes: 100,
      created_at: 1,
      updated_at: 1,
    };
    try {
      // Unbound pending target must survive another chat's old saved and not_found previews.
      startSavedLoginReauth(target);
      mockSession = {
        sessionId: "session-other",
        state: "agent",
        loginSave: { status: "saved" },
      };
      const view = render(
        <AgentBrowserPreview
          chatId="chat-other"
          agentId="parent"
          liveSelection
        />,
      );
      await act(async () => {});
      expect(getSavedLoginReauth()?.savedLoginId).toBe("saved_logins:1");

      mockSession = {
        sessionId: "session-other",
        state: "agent",
        loginSave: { status: "failed", code: "not_found" },
      };
      view.rerender(
        <AgentBrowserPreview
          chatId="chat-other"
          agentId="parent"
          liveSelection
        />,
      );
      await act(async () => {});
      expect(getSavedLoginReauth()?.savedLoginId).toBe("saved_logins:1");
      view.unmount();

      // Bound target must also survive another chat's saved preview.
      startSavedLoginReauth(target, "chat-reauth");
      mockSession = {
        sessionId: "session-other",
        state: "agent",
        loginSave: { status: "saved" },
      };
      render(
        <AgentBrowserPreview
          chatId="chat-other"
          agentId="parent"
          liveSelection
        />,
      );
      await act(async () => {});
      expect(getSavedLoginReauth()?.chatId).toBe("chat-reauth");
    } finally {
      act(() => {
        clearSavedLoginReauth();
      });
    }
  });

  it("keeps control on mid-run flag flip 409 not_taken and lets the user continue without saving", async () => {
    handleAction = async (body) =>
      body.action === "resume"
        ? response(
            {
              error:
                "This Agent run cannot save logins. Save it during a new run.",
              saveLoginRejected: true,
            },
            false,
            409,
          )
        : response(
            body.action === "take" ? { grant: "grant-a", frame } : { frame },
          );
    await exitWithSave({
      Name: "Staging admin",
      "Account role": "admin",
      Sites: "https://staging.example.test",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This Agent run cannot save logins. Save it during a new run.",
    );
    expect(screen.getByLabelText("Name")).toBeEnabled();
    // Explicit save rejection clears the persisted :request retry key while
    // keeping the user's note, so reopening the sidebar does not restore retry
    // and the subsequent resume uses a fresh requestId.
    const rejectedRequestId = actions.at(-1)?.requestId;
    expect(rejectedRequestId).toEqual(expect.any(String));
    expect(
      sessionStorage.getItem(
        "hackerai:browser-handoff-note:chat:parent:session-a:request",
      ),
    ).toBeNull();
    handleAction = async () => response({ state: "agent", frame });
    fireEvent.click(screen.getByRole("checkbox", { name: /Save this login/ }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    expect(actions.at(-1)).not.toHaveProperty("saveLogin");
    expect(actions.at(-1)?.requestId).not.toBe(rejectedRequestId);
  });

  const fields = {
    Name: "Staging admin",
    "Account role": "admin",
    Sites: "https://staging.example.test",
  };

  async function replaceSession(
    view: ReturnType<typeof render>,
    runId = "run-a",
    isolatedBrowser = true,
  ) {
    handleAction = async (body) =>
      response(
        body.action === "take"
          ? { grant: "grant-b", frame }
          : { state: "agent", frame },
      );
    mockSession = {
      sessionId: "session-b",
      runId,
      isolatedBrowser,
      state: "waiting",
    };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />,
    );
    await act(async () => {});
  }

  afterEach(() => {
    mockBrowserIsolation = false;
  });

  it("preserves an ordinary unsent draft when the viewer changes with isolation disabled", async () => {
    mockSession = { sessionId: "session-a", runId: "run-a", state: "agent" };
    mockSavedLoginsEnabled = true;
    const view = render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />,
    );
    await act(async () => {});
    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Save this login/ }));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Unsent draft" },
    });
    await replaceSession(view, "run-a", false);
    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Unsent draft");
  });

  it.each([true, false])(
    "does not invite sign-in on an ordinary replacement during an in-flight save (isolation %s)",
    async (enabled) => {
      mockBrowserIsolation = enabled;
      mockSession = { sessionId: "session-a", runId: "run-a", state: "agent" };
      const resume = Promise.withResolvers<Response>();
      handleAction = async (body) =>
        body.action === "resume"
          ? resume.promise
          : response({ grant: "grant-a", frame });
      const view = await exitWithSave(fields);
      await replaceSession(view, "run-a", false);
      expect(
        screen.queryByText(/Sign in once on this page/),
      ).not.toBeInTheDocument();
      await act(async () =>
        resume.resolve(response({ state: "agent", frame })),
      );
    },
  );

  it.each(["HTTP first", "replacement first"])(
    "preserves save fields across a protected sign-in transition (%s)",
    async (order) => {
      mockBrowserIsolation = true;
      mockSession = { sessionId: "session-a", runId: "run-a", state: "agent" };
      let finishResume!: (response: Response) => void;
      handleAction = async (body) =>
        body.action === "resume"
          ? new Promise<Response>((resolve) => {
              finishResume = resolve;
            })
          : response({ grant: "grant-a", frame });

      const view = await exitWithSave(fields);
      const finish = () =>
        act(async () => {
          finishResume(
            response({
              state: "agent",
              frame,
              protectedSignInTransition: true,
            }),
          );
        });
      if (order === "HTTP first") {
        await finish();
        expect(
          screen.queryByText(/Sign in once on this page/),
        ).not.toBeInTheDocument();
      }
      await replaceSession(view);

      expect(
        screen.getByText("Sign in once on this page to save this login."),
      ).toBeVisible();
      expect(document.body.textContent ?? "").not.toMatch(
        /\b(sandbox|virtual machine|container|isolated)\b/i,
      );

      await takeControl();
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      expect(
        screen.getByRole("checkbox", { name: /Save this login/ }),
      ).toBeChecked();
      for (const [label, value] of Object.entries(fields))
        expect(screen.getByLabelText(label)).toHaveValue(value);

      // A late completion cannot replace edits in the new takeover.
      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "Edited login" },
      });
      if (order === "replacement first") await finish();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Send and continue" }),
        );
      });
      expect(actions.at(-1)).toMatchObject({
        action: "resume",
        grant: "grant-b",
        saveLogin: {
          name: "Edited login",
          accountRole: "admin",
          origins: ["https://staging.example.test"],
          scope: "personal",
        },
      });
    },
  );

  it("transfers and clears a Sign in again reauth claim across a protected sign-in transition", async () => {
    mockBrowserIsolation = true;
    mockSavedLoginsEnabled = true;
    mockSession = { sessionId: "session-a", runId: "run-a", state: "agent" };
    startSavedLoginReauth(
      {
        _id: "saved_logins:1" as SavedLoginSummary["_id"],
        scope: "personal",
        name: "Staging admin",
        account_role: "admin",
        origins: ["https://staging.example.test"],
        check_path: "/secure",
      },
      "chat",
    );
    handleAction = async (body) =>
      body.action === "resume"
        ? response({
            state: "agent",
            frame,
            protectedSignInTransition: true,
          })
        : response({ grant: "grant-a", frame });

    const view = render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />,
    );
    await act(async () => {});
    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    expect(
      screen.getByRole("checkbox", { name: /Save this login/ }),
    ).toBeChecked();
    expect(getSavedLoginReauth()?.browserSessionId).toBe("session-a");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    await replaceSession(view);
    expect(getSavedLoginReauth()?.browserSessionId).toBe("session-b");

    await takeControl();
    fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
    handleAction = async () => response({ state: "agent", frame });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Send and continue" }),
      );
    });
    expect(actions.at(-1)).toMatchObject({
      action: "resume",
      grant: "grant-b",
      saveLogin: expect.objectContaining({
        replaceSavedLoginId: "saved_logins:1",
      }),
    });
    expect(getSavedLoginReauth()?.browserSessionId).toBe("session-b");

    mockSession = {
      sessionId: "session-b",
      runId: "run-a",
      state: "agent",
      isolatedBrowser: true,
      loginSave: { status: "saved", savedLoginId: "saved_logins:1" },
    };
    view.rerender(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />,
    );
    await act(async () => {});
    expect(getSavedLoginReauth()).toBeNull();
  });

  it.each(["save refused", "ordinary completion", "different run"])(
    "does not transfer a pending draft on %s",
    async (outcome) => {
      mockBrowserIsolation = true;
      mockSession = { sessionId: "session-a", runId: "run-a", state: "agent" };
      handleAction = async (body) => {
        if (body.action !== "resume")
          return response({ grant: "grant-a", frame });
        if (outcome === "save refused")
          return response({ saveLoginRejected: true }, false, 409);
        return response({
          state: "agent",
          frame,
          protectedSignInTransition: outcome === "different run",
        });
      };
      const view = await exitWithSave(fields);
      await replaceSession(
        view,
        outcome === "different run" ? "run-b" : "run-a",
      );
      await takeControl();
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      expect(
        screen.getByRole("checkbox", { name: /Save this login/ }),
      ).not.toBeChecked();
    },
  );

  it("keeps a Sign in again prefill with the browser session that first used it, across retries and remounts", async () => {
    mockSavedLoginsEnabled = true;
    startSavedLoginReauth(
      {
        _id: "saved_logins:1" as SavedLoginSummary["_id"],
        scope: "personal",
        name: "Staging admin",
        account_role: "admin",
        origins: ["https://staging.example.test"],
        check_path: "/secure",
        identity_marker: "Welcome",
        status: "logged_out",
        cookie_count: 1,
        storage_origin_count: 0,
        state_bytes: 100,
        created_at: 1,
        updated_at: 1,
      },
      "chat",
    );
    const viewer = () => (
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested
        runActive
      />
    );
    const openExit = async () => {
      await takeControl();
      fireEvent.click(screen.getByRole("button", { name: "Exit takeover" }));
      await act(async () => {});
    };
    const saveBox = () =>
      screen.getByRole("checkbox", { name: /Save this login/ });
    try {
      const first = render(viewer());
      await act(async () => {});
      await openExit();
      expect(saveBox()).toBeChecked();
      expect(screen.getByLabelText("Name")).toHaveValue("Staging admin");
      expect(getSavedLoginReauth()?.browserSessionId).toBe("session-a");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Send and continue" }),
        );
      });
      expect(actions.at(-1)?.saveLogin).toMatchObject({
        replaceSavedLoginId: "saved_logins:1",
      });

      // Same-session retry after a failed save, from a remounted viewer.
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        loginSave: { status: "failed", code: "unavailable" },
      };
      first.unmount();
      const retry = render(viewer());
      await act(async () => {});
      await openExit();
      expect(saveBox()).toBeChecked();
      expect(screen.getByLabelText("Name")).toHaveValue("Staging admin");

      // A later browser session in the same chat starts fresh without anyone
      // clearing the shared Sign in again target first.
      mockSession = { sessionId: "session-b", state: "agent" };
      retry.rerender(viewer());
      await act(async () => {});
      await openExit();
      expect(saveBox()).not.toBeChecked();

      // Remounting the viewer in session B must not bring the old target back.
      retry.unmount();
      const later = render(viewer());
      await act(async () => {});
      await openExit();
      expect(saveBox()).not.toBeChecked();

      fireEvent.click(saveBox());
      expect(screen.getByLabelText("Name")).toHaveValue("");
      expect(screen.getByLabelText("Account role")).toHaveValue("");
      expect(screen.getByLabelText("Sites")).toHaveValue("");

      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "Fresh login" },
      });
      fireEvent.change(screen.getByLabelText("Account role"), {
        target: { value: "member" },
      });
      fireEvent.change(screen.getByLabelText("Sites"), {
        target: { value: "https://fresh.example.test" },
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Send and continue" }),
        );
      });

      expect(actions.at(-1)).toMatchObject({
        action: "resume",
        grant: "grant-a",
        saveLogin: {
          name: "Fresh login",
          accountRole: "member",
          origins: ["https://fresh.example.test"],
          scope: "personal",
        },
      });
      expect(actions.at(-1)?.saveLogin).not.toHaveProperty(
        "replaceSavedLoginId",
      );

      // Session B's own save outcomes cannot clear session A's target.
      for (const loginSave of [
        { status: "saved" },
        { status: "failed", code: "not_found" },
      ]) {
        mockSession = { sessionId: "session-b", state: "agent", loginSave };
        later.rerender(viewer());
        await act(async () => {});
        expect(getSavedLoginReauth()?.browserSessionId).toBe("session-a");
      }
      later.unmount();

      // Session A's completed save still clears it.
      mockSession = {
        sessionId: "session-a",
        state: "agent",
        loginSave: { status: "saved" },
      };
      render(viewer());
      await act(async () => {});
      expect(getSavedLoginReauth()).toBeNull();
    } finally {
      act(() => {
        clearSavedLoginReauth();
      });
    }
  });
});

describe("wire-byte polling optimizations", () => {
  let hiddenValue = false;
  const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");

  beforeEach(() => {
    hiddenValue = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    });
  });

  afterEach(() => {
    if (originalHidden) {
      Object.defineProperty(document, "hidden", originalHidden);
    } else {
      delete (document as unknown as Record<string, unknown>).hidden;
    }
  });

  it("pauses polling while document.hidden is true and immediately refreshes once when visible again", async () => {
    const updated = { ...frame, image: "data:image/png;base64,after-return" };
    let pollCount = 0;
    global.fetch = jest.fn(async (_url, options) => {
      if (options?.body) return response({ ok: true });
      pollCount++;
      return response({ frame: pollCount === 1 ? frame : updated });
    });

    await mount();
    expect(pollCount).toBe(1);

    // Hide the tab: polling must completely stop across 30 seconds.
    hiddenValue = true;
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30_000);
    });
    expect(pollCount).toBe(1);

    // Return to the tab: immediately triggers one refresh without waiting for the interval.
    hiddenValue = false;
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(pollCount).toBe(2);
    expect(
      screen.getByAltText("Current Agent browser viewport"),
    ).toHaveAttribute("src", updated.image);
  });

  it("passes ifFrameHash and If-None-Match on polls and retains the frame across 304 and frameUnchanged responses", async () => {
    const hash = "a".repeat(64);
    const etag = '"11112222333344445555666677778888"';
    const nextEtag = '"88887777666655554444333322221111"';
    const seenRequests: Array<{ url: URL; ifNoneMatch: string | null }> = [];
    let call = 0;

    global.fetch = jest.fn(async (url, options) => {
      if (options?.body) return response({ ok: true });
      const parsed = captureUrl(url);
      const headers = new Headers(options?.headers as HeadersInit | undefined);
      seenRequests.push({
        url: parsed,
        ifNoneMatch: headers.get("if-none-match"),
      });
      call++;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: etag }),
          json: async () => ({
            state: "agent",
            frame,
            frameHash: hash,
            now: Date.now(),
          }),
        } as Response;
      }
      if (call === 2) {
        // Non-fresh poll: 304 Not Modified (empty body, never calls json()).
        return {
          ok: false,
          status: 304,
          headers: new Headers({ ETag: etag }),
          json: async () => {
            throw new Error("304 has no body");
          },
        } as Response;
      }
      if (call === 3) {
        // Non-fresh poll: frameUnchanged: true without image (e.g. metadata/state changed).
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: nextEtag }),
          json: async () => ({
            state: "waiting",
            frame: {
              width: frame.width,
              height: frame.height,
              capturedAt: Date.now(),
              browserSessionName: frame.browserSessionName,
            },
            frameHash: hash,
            frameUnchanged: true,
            now: Date.now(),
          }),
        } as Response;
      }
      // Fresh authoritative polls return 304 Not Modified and must renew image freshness past 10s.
      return {
        ok: false,
        status: 304,
        headers: new Headers({ ETag: nextEtag }),
        json: async () => {
          throw new Error("304 has no body");
        },
      } as Response;
    });

    await mount();
    expect(seenRequests[0].url.searchParams.get("ifFrameHash")).toBeNull();
    expect(seenRequests[0].ifNoneMatch).toBeNull();
    expect(
      screen.getByAltText("Current Agent browser viewport"),
    ).toHaveAttribute("src", frame.image);

    // Advance past FRAME_STALE_MS (10s) with 304 + frameUnchanged responses:
    // the rendered image stays intact and authoritative fresh=1 304s keep the preview live.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(12_000);
    });

    expect(seenRequests.length).toBeGreaterThanOrEqual(4);
    expect(seenRequests[1].url.searchParams.get("ifFrameHash")).toBe(hash);
    expect(seenRequests[1].ifNoneMatch).toBe(etag);
    expect(seenRequests[2].url.searchParams.get("ifFrameHash")).toBe(hash);
    expect(seenRequests[2].ifNoneMatch).toBe(etag);
    expect(seenRequests[3].url.searchParams.get("ifFrameHash")).toBe(hash);
    expect(seenRequests[3].ifNoneMatch).toBe(nextEtag);
    expect(
      screen.getByAltText("Current Agent browser viewport"),
    ).toHaveAttribute("src", frame.image);
    expect(
      screen.queryByText(/Browser preview disconnected/),
    ).not.toBeInTheDocument();
  });

  it("keeps separate validators for cached ordinary GETs and authoritative fresh GETs across sessions with identical pixels", async () => {
    const blankImage = "data:image/png;base64,identical-blank";
    const sessionAFrame = {
      ...frame,
      image: blankImage,
      browserSessionName: "session-a",
    };
    const sessionBFrame = {
      ...frame,
      image: blankImage,
      browserSessionName: "session-b",
    };
    const etagA = '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
    const etagB = '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"';
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const seenOrdinaryIfNoneMatch: Array<string | null> = [];
    const seenFreshIfNoneMatch: Array<string | null> = [];

    global.fetch = jest.fn(async (url, options) => {
      if (options?.body) return response({ ok: true });
      const headers = new Headers(options?.headers as HeadersInit | undefined);
      const ifNoneMatch = headers.get("if-none-match");
      if (isFreshCapture(url)) {
        seenFreshIfNoneMatch.push(ifNoneMatch);
        // Authoritative fresh screenshot returns session-b (etagB).
        if (ifNoneMatch === etagB) {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ ETag: etagB }),
            json: async () => {
              throw new Error("304 has no body");
            },
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: etagB }),
          json: async () => ({
            state: "agent",
            frame: sessionBFrame,
            frameHash: hashB,
            now: Date.now(),
          }),
        } as Response;
      }
      seenOrdinaryIfNoneMatch.push(ifNoneMatch);
      // Ordinary cached GETs replay session-a (etagA). Once ordinary GET sends
      // etagA, the server returns 304 (0 B) instead of re-sending cached bytes.
      if (ifNoneMatch === etagA) {
        return {
          ok: false,
          status: 304,
          headers: new Headers({ ETag: etagA }),
          json: async () => {
            throw new Error("304 has no body");
          },
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ ETag: etagA }),
        json: async () => ({
          state: "agent",
          frame: sessionAFrame,
          frameHash: hashA,
          now: Date.now(),
        }),
      } as Response;
    });

    await mount();
    // Advance past two 4s fresh polls (t=4s sets session-b + etagB, t=8s revalidates
    // with etagB) with ordinary cached polls in between revalidating with etagA.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(9_500);
    });

    expect(seenFreshIfNoneMatch.length).toBeGreaterThanOrEqual(2);
    expect(seenOrdinaryIfNoneMatch.length).toBeGreaterThanOrEqual(4);
    // Subsequent authoritative fresh polls must send etagB (never clobbered by etagA).
    expect(seenFreshIfNoneMatch.at(-1)).toBe(etagB);
    // Ordinary cached polls after fresh takeover keep sending etagA so cached replays hit 304.
    expect(seenOrdinaryIfNoneMatch.slice(-2)).toEqual([etagA, etagA]);
  });

  it("does not clobber fresh validators from a metadata-only frameUnchanged replay of the previous session, and resets fresh validators when a new ordinary frame arrives", async () => {
    const blankImage = "data:image/png;base64,identical-blank";
    const updatedImage = "data:image/png;base64,new-ordinary-frame";
    const etagA = '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
    const etagB = '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"';
    const etagC = '"cccccccccccccccccccccccccccccccc"';
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const hashC = "c".repeat(64);
    const seenOrdinary: Array<{
      ifFrameHash: string | null;
      ifNoneMatch: string | null;
    }> = [];
    const seenFresh: Array<{
      ifFrameHash: string | null;
      ifNoneMatch: string | null;
    }> = [];
    let nonFreshCalls = 0;
    let switchOrdinaryToC = false;
    const ok = (etag: string, body: Record<string, unknown>) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ ETag: etag }),
        json: async () => ({ state: "agent", now: Date.now(), ...body }),
      }) as Response;

    global.fetch = jest.fn(async (url, options) => {
      if (options?.body) return response({ ok: true });
      const headers = new Headers(options?.headers as HeadersInit | undefined);
      const entry = {
        ifFrameHash: captureUrl(url).searchParams.get("ifFrameHash"),
        ifNoneMatch: headers.get("if-none-match"),
      };
      if (isFreshCapture(url)) {
        seenFresh.push(entry);
        return ok(etagB, {
          frame: {
            ...frame,
            image: blankImage,
            browserSessionName: "session-b",
          },
          frameHash: hashB,
        });
      }
      seenOrdinary.push(entry);
      nonFreshCalls++;
      if (switchOrdinaryToC) {
        return ok(etagC, {
          frame: {
            ...frame,
            image: updatedImage,
            browserSessionName: "session-b",
          },
          frameHash: hashC,
        });
      }
      // Ordinary GET A displays session-a once; later ordinary GETs replay it
      // as metadata-only frameUnchanged responses carrying A's validators.
      if (nonFreshCalls === 1)
        return ok(etagA, {
          frame: {
            ...frame,
            image: blankImage,
            browserSessionName: "session-a",
          },
          frameHash: hashA,
        });
      return ok(etagA, {
        frame: {
          width: frame.width,
          height: frame.height,
          capturedAt: Date.now(),
          browserSessionName: "session-a",
        },
        frameHash: hashA,
        frameUnchanged: true,
      });
    });

    await mount();
    // Fresh GET B at 4s displays session-b, ordinary GET A replays as frameUnchanged,
    // and the next Fresh GET at 8s must still send B's validators.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(9_000);
    });

    expect(seenFresh.length).toBeGreaterThanOrEqual(2);
    expect(seenFresh.at(-1)).toEqual({
      ifFrameHash: hashB,
      ifNoneMatch: etagB,
    });
    expect(seenOrdinary.at(-1)).toEqual({
      ifFrameHash: hashA,
      ifNoneMatch: etagA,
    });

    // Now a genuinely new ordinary frame C arrives: displayed frame updates to C
    // and fresh validators must reset (using C, never stale B).
    switchOrdinaryToC = true;
    const freshCountBeforeC = seenFresh.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(6_000);
    });
    expect(seenFresh.length).toBeGreaterThan(freshCountBeforeC);
    expect(seenFresh.at(-1)).toEqual({
      ifFrameHash: hashC,
      ifNoneMatch: etagC,
    });
  });

  it("arms zero timers when mounted without an active session", () => {
    mockSession = null;
    render(
      <AgentBrowserPreview
        chatId="chat"
        agentId="parent"
        liveSelection
        browserRequested={false}
      />,
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it("pauses passive polling when the native Desktop window is occluded and resumes when visible", async () => {
    const updated = { ...frame, image: "data:image/png;base64,after-desktop" };
    let pollCount = 0;
    global.fetch = jest.fn(async (_url, options) => {
      if (options?.body) return response({ ok: true });
      pollCount++;
      return response({ frame: pollCount === 1 ? frame : updated });
    });

    try {
      await mount();
      expect(pollCount).toBe(1);

      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(20_000);
      });
      expect(pollCount).toBe(1);

      await act(async () => {
        __setDesktopWindowVisibleForTests(true);
      });
      expect(pollCount).toBe(2);
      expect(
        screen.getByAltText("Current Agent browser viewport"),
      ).toHaveAttribute("src", updated.image);
    } finally {
      __resetVisualActivityForTests();
    }
  });

  it("pauses readBrowserRelay while hidden without losing the takeover grant and reconnects when visible", async () => {
    handleAction = async (body) =>
      response(
        body.action === "take"
          ? { grant: "grant-a", frame, relayUrl: "https://relay.example" }
          : { state: "human", leaseValidForMs: 20_000, frame },
      );
    const defaultFetch = (global.fetch as jest.Mock).getMockImplementation()!;
    const relaySignals: AbortSignal[] = [];
    global.fetch = jest.fn(async (url, options) => {
      if (url === "https://relay.example/frames") {
        relaySignals.push(options?.signal as AbortSignal);
        return {
          ok: true,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              options?.signal?.addEventListener("abort", () =>
                controller.close(),
              );
            },
          }),
        } as Response;
      }
      return defaultFetch(url, options);
    });

    try {
      await mount();
      await takeControl();
      expect(relaySignals).toHaveLength(1);
      expect(relaySignals[0].aborted).toBe(false);

      // Hide window: SSE relay stream aborts cleanly without dropping takeover control.
      act(() => {
        __setDesktopWindowVisibleForTests(false);
      });
      expect(relaySignals[0].aborted).toBe(true);
      expect(
        screen.queryByText(/Browser preview disconnected/),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Exit takeover" }),
      ).toBeEnabled();

      // Takeover lease heartbeat stays active while hidden so user control is preserved.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_000);
      });
      expect(actions.some((body) => body.action === "heartbeat")).toBe(true);
      expect(actions.some((body) => body.action === "release")).toBe(false);

      // Returning visible reconnects the relay SSE stream cleanly.
      await act(async () => {
        __setDesktopWindowVisibleForTests(true);
      });
      expect(relaySignals).toHaveLength(2);
      expect(relaySignals[1].aborted).toBe(false);
    } finally {
      __resetVisualActivityForTests();
    }
  });
});
