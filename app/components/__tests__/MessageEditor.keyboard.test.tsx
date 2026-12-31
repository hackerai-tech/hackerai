import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MessageEditor } from "../MessageEditor";

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: "pro" }),
}));

jest.mock("@/lib/utils/client-token-validation", () => ({
  getInputTokenLimitStatus: jest.fn(async () => ({
    exceedsLimit: false,
    tokenCount: 5,
  })),
}));

it.each([{ isComposing: true }, { keyCode: 229 }])(
  "keeps the edit open when Escape dismisses an IME candidate (%o)",
  (composition) => {
    const onCancel = jest.fn();
    render(
      <MessageEditor
        initialContent="ポートスキャン"
        onSave={jest.fn()}
        onCancel={onCancel}
      />,
    );
    const textarea = screen.getByRole("textbox");

    fireEvent.keyDown(textarea, { key: "Escape", ...composition });
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  },
);

it("locks Save and ignores duplicate submissions while an edit save is in flight", async () => {
  let resolveSave!: () => void;
  const onSave = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      }),
  );
  const onCancel = jest.fn();

  render(
    <MessageEditor
      initialContent="Original prompt"
      onSave={onSave}
      onCancel={onCancel}
    />,
  );

  const saveButton = screen.getByRole("button", { name: "Save" });
  const textarea = screen.getByRole("textbox");

  await act(async () => {
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await Promise.resolve();
  });

  expect(onSave).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
  // Escape is also ignored while save is in flight.
  fireEvent.keyDown(textarea, { key: "Escape" });
  expect(onCancel).not.toHaveBeenCalled();

  await act(async () => {
    resolveSave();
    await Promise.resolve();
  });

  expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled();
});

it("lets the user leave a stalled save without allowing a second one", async () => {
  jest.useFakeTimers();
  try {
    // A save waiting on a lost connection never settles.
    const onSave = jest.fn(() => new Promise<void>(() => {}));
    const onCancel = jest.fn();
    render(
      <MessageEditor
        initialContent="Original prompt"
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBeDisabled();

    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      ctrlKey: true,
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
