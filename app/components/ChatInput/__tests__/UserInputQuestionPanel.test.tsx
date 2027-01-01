import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { FileUrlCacheProvider } from "@/app/contexts/FileUrlCacheContext";
import { FileContentViewer } from "../../FileContentViewer";
import { UserInputQuestionPanel } from "../UserInputQuestionPanel";

const question = {
  id: "scope",
  header: "Scope",
  question: "Choose a scope",
  options: [
    { label: "Alpha", value: "a", description: "First option" },
    { label: "Beta", value: "b" },
  ],
};
const props = {
  question,
  answer: { selectedValues: [], customAnswer: "" },
  index: 0,
  total: 2,
  disabled: false,
  onSelect: jest.fn(),
};
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

it("keeps the question text visible before the lazy markdown chunk resolves and upgrades to markdown", async () => {
  render(
    <UserInputQuestionPanel
      {...props}
      question={{ ...question, question: "**Choose a scope**" }}
    />,
  );
  const fallback = screen.getByText("**Choose a scope**");
  expect(fallback).toBeVisible();
  expect(fallback.tagName).toBe("P");
  expect(fallback).toHaveAttribute("dir", "auto");
  expect(screen.queryByTestId("streamdown")).not.toBeInTheDocument();
  await act(async () => {
    await import("../../MemoizedMarkdown");
  });
  expect(await screen.findByTestId("streamdown")).toHaveTextContent(
    "**Choose a scope**",
  );
});

it("distinguishes stopping the agent from choosing a Stop answer", () => {
  const onStop = jest.fn();
  render(
    <UserInputQuestionPanel
      {...props}
      question={{ ...question, options: [{ label: "Stop", value: "stop" }] }}
      onStop={onStop}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /^Stop \d?$/ }));
  expect(props.onSelect).toHaveBeenCalledWith("stop");
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Stop agent" }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it("selects by shortcut without adding a second submit action", () => {
  render(<UserInputQuestionPanel {...props} />);
  fireEvent.keyDown(document.body, { key: "2" });
  expect(props.onSelect).toHaveBeenCalledWith("b");
  act(() => jest.advanceTimersByTime(200));
  expect(
    screen.queryByRole("button", { name: /Submit|Next/ }),
  ).not.toBeInTheDocument();
});

it("shows each option's shortcut number alongside selection indicators", () => {
  render(
    <UserInputQuestionPanel
      {...props}
      question={{ ...question, multiSelect: true }}
      answer={{ selectedValues: ["a"], customAnswer: "" }}
    />,
  );
  expect(screen.getByRole("button", { name: /Alpha/ })).toHaveTextContent(/1$/);
  expect(screen.getByRole("button", { name: /Beta/ })).toHaveTextContent(/2$/);
});

it("keeps claimed choices fixed", () => {
  render(
    <UserInputQuestionPanel
      {...props}
      total={1}
      answersLocked
      answer={{ selectedValues: ["a"], customAnswer: "" }}
    />,
  );
  expect(screen.getByRole("button", { name: /Alpha/ })).toBeDisabled();
  fireEvent.keyDown(document.body, { key: "2" });
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("does not intercept numbers typed into the composer or advance multi-select", () => {
  render(
    <>
      <textarea aria-label="Custom answer" />
      <UserInputQuestionPanel
        {...props}
        question={{ ...question, multiSelect: true }}
      />
    </>,
  );
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "1" });
  expect(props.onSelect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
  act(() => jest.advanceTimersByTime(250));
  expect(props.onSelect).toHaveBeenCalledWith("a");
  expect(
    screen.queryByRole("button", { name: /Submit|Next/ }),
  ).not.toBeInTheDocument();
});

it("prevents disabled selections and clears the selected appearance when custom text replaces a choice", () => {
  const { rerender } = render(<UserInputQuestionPanel {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
  rerender(<UserInputQuestionPanel {...props} disabled />);
  fireEvent.click(screen.getByRole("button", { name: /Beta/ }));
  expect(props.onSelect).toHaveBeenCalledTimes(1);
  rerender(<UserInputQuestionPanel {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
  rerender(
    <UserInputQuestionPanel
      {...props}
      answer={{ selectedValues: ["a"], customAnswer: "Gamma" }}
    />,
  );
  expect(screen.getByRole("button", { name: /Alpha/ })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

it("does not change an answer from number keys inside an open dialog", () => {
  render(
    <>
      <UserInputQuestionPanel
        {...props}
        answer={{ selectedValues: [], customAnswer: "Keep this answer" }}
      />
      <div role="dialog">
        <button>Dialog action</button>
      </div>
    </>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Dialog action" }), {
    key: "1",
  });
  expect(props.onSelect).not.toHaveBeenCalled();
});

it("does not answer behind an open file preview that leaves focus on the page", async () => {
  const page = (previewOpen: boolean) => (
    <FileUrlCacheProvider getCachedUrl={() => null} setCachedUrl={jest.fn()}>
      <UserInputQuestionPanel {...props} />
      <button>report.md</button>
      <FileContentViewer
        isOpen={previewOpen}
        onClose={jest.fn()}
        fileName="report.md"
      />
    </FileUrlCacheProvider>
  );
  const { rerender } = render(page(true));
  expect(
    await screen.findByRole("dialog", { name: "Preview of report.md" }),
  ).toBeInTheDocument();
  const file = screen.getByRole("button", { name: "report.md" });
  file.focus();
  fireEvent.keyDown(file, { key: "1" });
  expect(props.onSelect).not.toHaveBeenCalled();

  rerender(page(false));
  fireEvent.keyDown(file, { key: "1" });
  expect(props.onSelect).toHaveBeenCalledWith("a");
});

it("leaves number keys to a focused select or menu", () => {
  render(
    <>
      <UserInputQuestionPanel {...props} />
      <select aria-label="Severity">
        <option>1</option>
        <option>2</option>
      </select>
      <div role="menu">
        <div role="menuitem" tabIndex={-1}>
          Rename
        </div>
      </div>
    </>,
  );
  const select = screen.getByRole("combobox", { name: "Severity" });
  const menuItem = screen.getByRole("menuitem", { name: "Rename" });
  for (const target of [select, menuItem]) {
    expect(fireEvent.keyDown(target, { key: "2" })).toBe(true);
  }
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(document.body, { key: "2" })).toBe(false);
  expect(props.onSelect).toHaveBeenCalledWith("b");
});

it("makes an overflowing question readable without changing the selected answer", () => {
  const scrollHeight = jest
    .spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockReturnValue(200);
  const clientHeight = jest
    .spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockReturnValue(80);
  try {
    render(
      <UserInputQuestionPanel
        {...props}
        disabled
        answer={{ selectedValues: ["a"], customAnswer: "" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Read full question" }));
    const dialog = screen.getByRole("dialog", { name: "Scope" });
    expect(within(dialog).getByText("Choose a scope")).toBeVisible();
    expect(within(dialog).getByText("Scope")).toHaveAttribute("dir", "auto");
    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Close" }), {
      key: "2",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Alpha/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(props.onSelect).not.toHaveBeenCalled();
  } finally {
    scrollHeight.mockRestore();
    clientHeight.mockRestore();
  }
});

it("gives each piece of agent text its own reading direction", () => {
  render(
    <UserInputQuestionPanel
      {...props}
      question={{
        ...question,
        header: "היקף הבדיקה",
        question: "איזה יעד לבדוק?",
        options: [
          {
            label: "רק example.com",
            value: "a",
            description: "ללא תתי דומיינים",
          },
          { label: "All subdomains", value: "b" },
        ],
      }}
    />,
  );
  for (const text of [
    "היקף הבדיקה",
    "רק example.com",
    "ללא תתי דומיינים",
    "All subdomains",
  ]) {
    expect(screen.getByText(text)).toHaveAttribute("dir", "auto");
  }
  // Labels align to their own start edge instead of always to the left.
  expect(screen.getByRole("button", { name: /example\.com/ })).toHaveClass(
    "text-start",
  );
  fireEvent.click(screen.getByRole("button", { name: "Collapse question" }));
  expect(screen.getByText("איזה יעד לבדוק?")).toHaveAttribute("dir", "auto");
});

it("does not add a full-question action when the question fits", () => {
  render(<UserInputQuestionPanel {...props} />);
  expect(
    screen.queryByRole("button", { name: "Read full question" }),
  ).not.toBeInTheDocument();
});
