import { fireEvent, render, screen } from "@testing-library/react";
import { ComposerStateProvider } from "@/app/contexts/ComposerState";
import { ChatInputTextarea } from "../ChatInputTextarea";

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: "pro" }),
}));
jest.mock("@/app/hooks/useFileUpload", () => ({
  useFileUpload: () => ({
    handlePasteEvent: jest.fn(async () => false),
    handlePastedTextAttachment: jest.fn(),
  }),
}));

test("releasing Shift while Enter is held does not send the draft", () => {
  const send = jest.fn();
  render(
    <ComposerStateProvider>
      <ChatInputTextarea
        draftId="chat"
        chatMode="ask"
        autoFocus={false}
        onEnterSubmit={send}
      />
    </ComposerStateProvider>,
  );
  const textarea = screen.getByTestId("chat-input");
  fireEvent.change(textarea, { target: { value: "Half-written draft" } });

  // Shift+Enter keeps its native newline.
  expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(
    true,
  );
  // After Shift is released, the held key keeps auto-repeating without Shift.
  // Those repeats neither send nor insert more newlines.
  expect(fireEvent.keyDown(textarea, { key: "Enter", repeat: true })).toBe(
    false,
  );
  expect(send).not.toHaveBeenCalled();

  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(send).toHaveBeenCalledTimes(1);
});
