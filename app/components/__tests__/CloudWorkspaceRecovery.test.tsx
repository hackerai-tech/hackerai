import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CloudWorkspaceRecovery } from "../CloudWorkspaceRecovery";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { shutdownIntercomSession } from "@/lib/intercom/client";
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
}));
const token = "7ad19af5-4d14-4d4b-aab7-90734610a6da";
const fetchMock = jest.fn();
beforeEach(() => {
  jest.resetAllMocks();
  global.fetch = fetchMock;
});
const respond = (body: unknown) => ({ ok: true, json: async () => body });
it.each(["workspace_status", "cloud_connection_error"] as const)(
  "does not announce a historical recovery on a fresh %s mount",
  async (surface) => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(respond({ status: "recovered" }));
      const { container } = render(
        <CloudWorkspaceRecovery surface={surface} />,
      );
      await act(async () => {});
      expect(container).toBeEmptyDOMElement();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(180000);
      });
      const settledReads = fetchMock.mock.calls.length;
      if (surface === "workspace_status") expect(settledReads).toBe(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(300000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(settledReads);
      expect(container).toBeEmptyDOMElement();
      expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(
        true,
      );
    } finally {
      jest.useRealTimers();
    }
  },
);

it("reads the recovery status in Safari before 17.4", async () => {
  // Those versions have no AbortSignal.any.
  const native = AbortSignal.any;
  Object.assign(AbortSignal, { any: undefined });
  try {
    fetchMock.mockResolvedValue(respond({ status: "support" }));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Your cloud workspace needs support/,
    );
  } finally {
    Object.assign(AbortSignal, { any: native });
  }
});

it("finds a new failure recorded after the initial historical recovery response", async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(respond({ status: "recovered" }))
      .mockResolvedValueOnce(respond({ status: "recovered" }))
      .mockResolvedValue(respond({ status: "support" }));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Your cloud workspace needs support/,
    );
    expect(screen.queryByText(/Workspace ready/)).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps background read errors visible while historical success is hidden", async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(respond({ status: "recovered" }))
      .mockRejectedValue(new Error("offline"));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(180000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Workspace status couldn’t be checked/,
    );
    expect(screen.getByRole("button", { name: "Check status" })).toBeEnabled();
    expect(screen.queryByText(/Workspace ready/)).not.toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it("shows live completion but does not repeat it after reload or a chat change", async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(
        respond({ status: "recovering", step: "backup_created" }),
      )
      .mockResolvedValue(respond({ status: "recovered" }));
    const { rerender, container } = render(
      <CloudWorkspaceRecovery key="chat-a:0" surface="workspace_status" />,
    );
    expect(
      await screen.findByText(/Saving the recovered environment/),
    ).toBeVisible();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText(/Workspace ready/)).toBeVisible();
    for (const key of ["chat-a:reload", "chat-b:0"]) {
      const previousReads = fetchMock.mock.calls.length;
      await act(async () => {
        rerender(
          <CloudWorkspaceRecovery key={key} surface="workspace_status" />,
        );
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(previousReads + 1);
      expect(container).toBeEmptyDOMElement();
    }
  } finally {
    jest.useRealTimers();
  }
});

it("dismisses Workspace ready across a chatId switch without remounting or refetching", async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(
        respond({ status: "recovering", step: "backup_created" }),
      )
      .mockResolvedValue(respond({ status: "recovered" }));
    const { rerender, container } = render(
      <CloudWorkspaceRecovery chatId="chat-a" surface="workspace_status" />,
    );
    expect(
      await screen.findByText(/Saving the recovered environment/),
    ).toBeVisible();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByText(/Workspace ready/)).toBeVisible();

    const readsBeforeSwitch = fetchMock.mock.calls.length;
    await act(async () => {
      rerender(
        <CloudWorkspaceRecovery chatId="chat-b" surface="workspace_status" />,
      );
    });
    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).toHaveBeenCalledTimes(readsBeforeSwitch);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps a failed status check visible until historical success is reconciled", async () => {
  fetchMock
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(respond({ status: "recovered" }));
  const { container } = render(
    <CloudWorkspaceRecovery surface="cloud_connection_error" />,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /Workspace status couldn’t be checked/,
  );
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

it("ignores an older status read after this tab submits consent", async () => {
  jest.useFakeTimers();
  try {
    let finishRead!: (response: ReturnType<typeof respond>) => void;
    fetchMock
      .mockResolvedValueOnce(respond({ status: "offered", token }))
      .mockImplementationOnce(
        () => new Promise((resolve) => (finishRead = resolve)),
      )
      .mockResolvedValueOnce(
        respond({ status: "recovering", step: "backup_created" }),
      );
    render(<CloudWorkspaceRecovery />);
    const confirm = await screen.findByRole("button", {
      name: "Recover workspace",
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    fireEvent.click(confirm);
    await screen.findByText(/Saving the recovered environment/);
    await act(async () => {
      finishRead(respond({ status: "offered", token }));
    });
    expect(screen.getByText(/Saving the recovered environment/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Recover workspace" }),
    ).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
    ).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  ["poll", "success"],
  ["decision", "success"],
  ["poll", "failure"],
  ["decision", "failure"],
])("ignores an older manual status %s/%s", async (source, outcome) => {
  jest.useFakeTimers();
  try {
    let finishManual!: (response: ReturnType<typeof respond>) => void;
    let failManual!: (error: Error) => void;
    fetchMock
      .mockResolvedValueOnce(respond({ status: "offered", token }))
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishManual = resolve;
            failManual = reject;
          }),
      )
      .mockResolvedValueOnce(
        respond(
          source === "poll"
            ? { status: "recovered" }
            : { status: "recovering", step: "backup_created" },
        ),
      );
    render(<CloudWorkspaceRecovery />);
    await screen.findByRole("button", { name: "Recover workspace" });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Check status" }),
    );
    if (source === "poll") {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000);
      });
    } else {
      fireEvent.click(
        screen.getByRole("button", { name: "Recover workspace" }),
      );
    }
    const expected =
      source === "poll"
        ? /Workspace ready/
        : /Saving the recovered environment/;
    await screen.findByText(expected);
    await act(async () => {
      if (outcome === "success")
        finishManual(respond({ status: "offered", token }));
      else failManual(new Error("late network failure"));
    });
    expect(screen.getByText(expected)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Check status" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Recover workspace" }),
    ).not.toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it.each(["offered", "declined"])(
  "reconciles a %s tab when another tab confirms recovery, without submitting consent",
  async (status) => {
    jest.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(respond({ status, token }))
        .mockResolvedValueOnce(
          respond({ status: "recovering", step: "backup_created" }),
        )
        .mockResolvedValue(respond({ status: "recovered" }));
      render(<CloudWorkspaceRecovery surface="workspace_status" />);
      await screen.findByRole("button", {
        name: status === "offered" ? "Recover workspace" : "Review recovery",
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000);
      });
      expect(
        screen.getByText(/Saving the recovered environment/),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Recover workspace" }),
      ).not.toBeInTheDocument();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000);
      });
      expect(screen.getByText(/Workspace ready/)).toBeVisible();
      const settledReads = fetchMock.mock.calls.length;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(settledReads);
      expect(
        fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
      ).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  },
);

it("renders informed consent without submitting or replaying a task", async () => {
  fetchMock.mockResolvedValue(respond({ status: "offered", token }));
  render(<CloudWorkspaceRecovery />);
  expect(
    await screen.findByText(
      /A restart stops running processes and discards writes not yet flushed to disk/,
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Recover workspace" }),
  ).toBeEnabled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it.each([
  [{ failureReason: "guest_agent_unresponsive" }, "guest_agent_unresponsive"],
  [{}, undefined],
])(
  "records one exposure for a displayed offer, attributed to its rollout: %j",
  async (offer, failureReason) => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValue(
        respond({ status: "offered", token, ...offer }),
      );
      render(<CloudWorkspaceRecovery />);
      await act(async () => {});
      expect(
        screen.getByRole("button", { name: "Recover workspace" }),
      ).toBeEnabled();
      // Later status polls of the same offer are not new exposures.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(11000);
      });
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
      expect(captureAuthenticatedEvent).toHaveBeenCalledTimes(1);
      const [event, properties] = jest.mocked(captureAuthenticatedEvent).mock
        .calls[0];
      expect(event).toBe("cloud_workspace_customer_recovery_exposed");
      expect(properties).toEqual({
        surface: "cloud_connection_error",
        ...(failureReason && { failure_reason: failureReason }),
      });
    } finally {
      jest.useRealTimers();
    }
  },
);
it("submits explicit consent once, then renders progress and verified completion", async () => {
  jest.useFakeTimers();
  fetchMock
    .mockResolvedValueOnce(respond({ status: "offered", token }))
    .mockResolvedValueOnce(
      respond({ status: "recovering", step: "backup_created" }),
    )
    .mockResolvedValueOnce(respond({ status: "recovered" }));
  render(<CloudWorkspaceRecovery />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Recover workspace" }),
  );
  await waitFor(() =>
    expect(
      screen.getByText(/Saving the recovered environment/),
    ).toBeInTheDocument(),
  );
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    token,
    confirmed: true,
  });
  await act(async () => {
    jest.advanceTimersByTime(5000);
  });
  expect(
    await screen.findByText(/Previous tasks will not restart automatically/),
  ).toBeInTheDocument();
  expect(
    fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
  ).toHaveLength(1);
  jest.useRealTimers();
});
it("declines explicitly and does not show a second confirmation", async () => {
  fetchMock
    .mockResolvedValueOnce(respond({ status: "offered", token }))
    .mockResolvedValue(respond({ status: "declined", token }));
  render(<CloudWorkspaceRecovery />);
  fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Recover workspace" }),
    ).not.toBeInTheDocument(),
  );
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    token,
    confirmed: false,
  });
});
it("uses status reads after a lost confirmation response", async () => {
  fetchMock
    .mockResolvedValueOnce(respond({ status: "offered", token }))
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValue(respond({ status: "support" }));
  render(<CloudWorkspaceRecovery />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Recover workspace" }),
  );
  expect(
    await screen.findByText("Your cloud workspace needs support"),
  ).toBeInTheDocument();
  expect(
    fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
  ).toHaveLength(1);
});
it("refreshing during recovery displays progress without offering another reboot", async () => {
  fetchMock.mockResolvedValue(
    respond({ status: "recovering", step: "normal_resume_verified" }),
  );
  render(<CloudWorkspaceRecovery />);
  expect(await screen.findByText(/Finishing verification/)).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Recover workspace" }),
  ).not.toBeInTheDocument();
});

it("reopens a deferred recovery after reload without confirming it", async () => {
  fetchMock
    .mockResolvedValueOnce(respond({ status: "declined", token }))
    .mockResolvedValueOnce(respond({ status: "offered", token }));
  render(<CloudWorkspaceRecovery surface="workspace_status" />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Review recovery" }),
  );
  expect(
    await screen.findByRole("button", { name: "Recover workspace" }),
  ).toBeEnabled();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    token,
    reopen: true,
  });
});
it("offers actionable support and a reference without transmitting customer content", async () => {
  const intercom = jest.fn();
  Object.defineProperty(window, "Intercom", {
    configurable: true,
    value: intercom,
  });
  fetchMock.mockImplementation((url: string) =>
    Promise.resolve(
      respond(
        url === "/api/intercom/identity"
          ? {
              identity: {
                appId: "wjc8uwt3",
                apiBase: "https://api-iam.intercom.io",
                userId: "user-1",
                userJwt: "signed.jwt",
              },
            }
          : { status: "support", reference: "CR-example" },
      ),
    ),
  );
  render(<CloudWorkspaceRecovery />);
  expect(await screen.findByText("CR-example")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Help center" })).toHaveAttribute(
    "href",
    "https://help.hackerai.co/",
  );
  // Intercom identity is never fetched until the user clicks Contact support.
  expect(
    fetchMock.mock.calls.filter(([url]) => url === "/api/intercom/identity"),
  ).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Contact support" }));
  await waitFor(() =>
    expect(intercom).toHaveBeenCalledWith(
      "showNewMessage",
      expect.stringContaining("CR-example"),
    ),
  );
  expect(
    fetchMock.mock.calls.filter(([url]) => url === "/api/intercom/identity"),
  ).toHaveLength(1);
  expect(
    fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
  ).toHaveLength(0);
  delete (window as Window & { Intercom?: unknown }).Intercom;
});

it("falls back to the help center and shows a clickable link when popup opening is blocked", async () => {
  const openSpy = jest.spyOn(window, "open").mockImplementation(() => null);
  try {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        respond(
          url === "/api/intercom/identity"
            ? { identity: null }
            : { status: "support", reference: "CR-fallback" },
        ),
      ),
    );
    render(<CloudWorkspaceRecovery />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Contact support" }),
    );
    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledWith(
        "https://help.hackerai.co/",
        "_blank",
        "noopener,noreferrer",
      ),
    );
    const fallbackLink = await screen.findByRole("link", {
      name: "Open help center",
    });
    expect(fallbackLink).toHaveAttribute("href", "https://help.hackerai.co/");
  } finally {
    openSpy.mockRestore();
  }
});

it("ignores cancelled support opens without triggering the help-center fallback", async () => {
  const openSpy = jest.spyOn(window, "open").mockImplementation(() => null);
  try {
    let identityPending = false;
    fetchMock.mockImplementation((url: string) => {
      if (url === "/api/intercom/identity") {
        identityPending = true;
        return new Promise(() => {});
      }
      return Promise.resolve(
        respond({ status: "support", reference: "CR-cancelled" }),
      );
    });
    render(<CloudWorkspaceRecovery />);
    const supportButton = await screen.findByRole("button", {
      name: "Contact support",
    });
    fireEvent.click(supportButton);
    await waitFor(() => expect(identityPending).toBe(true));

    shutdownIntercomSession();

    await waitFor(() => expect(supportButton).toBeEnabled());
    expect(openSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("link", { name: "Open help center" }),
    ).not.toBeInTheDocument();
  } finally {
    openSpy.mockRestore();
  }
});

it("makes a support-state status check a visible read, never a retry", async () => {
  jest.useFakeTimers();
  try {
    const announced = "Status checked. Your workspace still needs support.";
    const supportView = respond({ status: "support", reference: "CR-example" });
    fetchMock
      .mockResolvedValueOnce(supportView) // mount
      .mockResolvedValueOnce(supportView) // manual check
      .mockRejectedValueOnce(new Error("offline")) // background poll
      .mockRejectedValueOnce(new Error("offline")) // manual check
      .mockResolvedValueOnce(supportView); // manual check
    render(<CloudWorkspaceRecovery />);
    await act(async () => {});
    expect(screen.getByText(/Still needs support · checked/)).toBeVisible();
    const check = screen.getByRole("button", { name: "Check status" });
    await act(async () => {
      fireEvent.click(check);
    });
    expect(screen.getByText(announced)).toBeInTheDocument();
    // Each failed read, background or manual, must report the failure without
    // a stale receipt, announcement, consent claim or second action.
    const expectTruthfulReadError = () => {
      expect(
        screen.getByText("Couldn’t check status. Try again."),
      ).toHaveAttribute("role", "alert");
      expect(screen.queryByText(announced)).not.toBeInTheDocument();
      expect(screen.queryByText(/Still needs support/)).not.toBeInTheDocument();
      expect(screen.queryByText(/confirmation/i)).not.toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: "Check status" })).toEqual([
        check,
      ]);
      expect(check).toBeEnabled();
      expect(screen.getByText("CR-example")).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Contact support" }),
      ).toBeEnabled();
    };
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expectTruthfulReadError();
    await act(async () => {
      fireEvent.click(check);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expectTruthfulReadError();
    // The next successful read restores the receipt footer.
    await act(async () => {
      fireEvent.click(check);
    });
    expect(screen.getByText(/Still needs support · checked/)).toBeVisible();
    expect(screen.getByText(announced)).toBeInTheDocument();
    expect(
      screen.queryByText("Couldn’t check status. Try again."),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Check status" })).toEqual([
      check,
    ]);
    expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it("announces a manual support check answered by a newer background poll", async () => {
  jest.useFakeTimers();
  try {
    const announced = "Status checked. Your workspace still needs support.";
    let finishManual!: (response: ReturnType<typeof respond>) => void;
    fetchMock
      .mockResolvedValueOnce(respond({ status: "support", reference: "CR-1" }))
      .mockImplementationOnce(
        () => new Promise((resolve) => (finishManual = resolve)),
      )
      .mockResolvedValueOnce(respond({ status: "support", reference: "CR-1" }));
    render(<CloudWorkspaceRecovery />);
    await act(async () => {});
    const check = screen.getByRole("button", { name: "Check status" });
    fireEvent.click(check);
    expect(screen.getByText("Checking status…")).toBeVisible();
    // The 5s poll supersedes the delayed manual read and settles the check.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("status")).toHaveTextContent(announced);
    expect(screen.getByText(/Still needs support · checked/)).toBeVisible();
    expect(check).toBeEnabled();
    // The stale manual response must not overwrite the newer support view.
    await act(async () => {
      finishManual(respond({ status: "offered", token }));
    });
    expect(screen.getByRole("status")).toHaveTextContent(announced);
    expect(screen.getByText("CR-1")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Recover workspace" }),
    ).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps one Check status in the support state after automatic checks stop", async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValue(respond({ status: "support" }));
    render(<CloudWorkspaceRecovery surface="workspace_dialog" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30 * 60000);
    });
    const stoppedReads = fetchMock.mock.calls.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(stoppedReads);
    expect(
      screen.queryByText(/Automatic checks have stopped/),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Check status" }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Contact support" }),
    ).toBeEnabled();
  } finally {
    jest.useRealTimers();
  }
});

it("finds a delayed failure record after the timed-out stream has already closed", async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(respond({ status: "hidden" }))
      .mockResolvedValueOnce(respond({ status: "hidden" }))
      .mockResolvedValue(respond({ status: "offered", token }));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(15000);
    });
    expect(
      screen.getByRole("button", { name: "Recover workspace" }),
    ).toBeEnabled();
    expect(
      fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
    ).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});

it("bounds status retries when the event never produces a recoverable record", async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValue(respond({ status: "hidden" }));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(180000);
    });
    const settledReads = fetchMock.mock.calls.length;
    expect(settledReads).toBeGreaterThan(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(300000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(settledReads);
    expect(
      fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
    ).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});
it("does not poll a healthy hidden workspace banner without a cloud failure event", async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValue(respond({ status: "hidden" }));
    render(<CloudWorkspaceRecovery surface="workspace_status" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(180000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it("keeps a manual status check after failed background reads exhaust their window", async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockRejectedValue(new Error("offline"));
    render(<CloudWorkspaceRecovery surface="cloud_connection_error" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(180000);
    });
    const check = screen.getByRole("button", { name: "Check status" });
    expect(check).toBeEnabled();
    fetchMock.mockResolvedValue(respond({ status: "offered", token }));
    fireEvent.click(check);
    expect(
      await screen.findByRole("button", { name: "Recover workspace" }),
    ).toBeEnabled();
    expect(
      fetchMock.mock.calls.filter(([, opts]) => opts?.method === "POST"),
    ).toHaveLength(0);
  } finally {
    jest.useRealTimers();
  }
});

it("bounds automatic status checks and resumes safe reads after a manual check", async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValue(respond({ status: "waiting" }));
    render(<CloudWorkspaceRecovery surface="workspace_dialog" />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(30 * 60000);
    });
    expect(
      screen.getByText(/Automatic checks have stopped/),
    ).toBeInTheDocument();
    const count = fetchMock.mock.calls.length;
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10 * 60000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(count);
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await act(async () => {});
    expect(fetchMock.mock.calls.length).toBeGreaterThan(count);
    expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});
it.each(["hidden", "recovered"])(
  "keeps %s recovery actionable in workspace management without a historical success announcement",
  async (status) => {
    fetchMock.mockResolvedValue(respond({ status }));
    render(<CloudWorkspaceRecovery surface="workspace_dialog" />);
    expect(
      await screen.findByText(/No recovery action is available yet/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
    expect(fetchMock.mock.calls.every(([, opts]) => !opts?.method)).toBe(true);
  },
);

it("does not claim no recovery is available when the management status read fails", async () => {
  fetchMock.mockRejectedValue(new Error("offline"));
  render(<CloudWorkspaceRecovery surface="workspace_dialog" />);
  await screen.findByText(/Workspace status couldn’t be checked/);
  expect(
    screen.queryByText(/No recovery action is available yet/),
  ).not.toBeInTheDocument();
});
