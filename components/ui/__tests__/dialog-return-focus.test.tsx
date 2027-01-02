import "@testing-library/jest-dom";
import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "../dialog";

type ContentProps = React.ComponentProps<typeof DialogContent>;

function Search({
  showOpener = true,
  autoFocus,
  ...content
}: { showOpener?: boolean; autoFocus?: boolean } & ContentProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {(showOpener || !open) && (
        <button onClick={() => setOpen(true)}>Search tasks</button>
      )}
      <input aria-label="Message" />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} {...content}>
          <DialogTitle>Search</DialogTitle>
          <input aria-label="Query" autoFocus={autoFocus} />
        </DialogContent>
      </Dialog>
    </>
  );
}

const opener = () => screen.getByRole("button", { name: "Search tasks" });
const openAndClose = async (close = "{Escape}") => {
  const user = userEvent.setup();
  opener().focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("textbox", { name: "Query" })).toHaveFocus();
  if (close === "button")
    await user.click(screen.getByRole("button", { name: "Close" }));
  else await user.keyboard(close);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  // Radix hands focus back on the next task.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};

it.each([
  ["{Escape}", false],
  ["{Escape}", true],
  ["button", true],
])(
  "returns focus to the control that opened a dialog without a trigger (%s, autoFocus %s)",
  async (close, autoFocus) => {
    render(<Search autoFocus={autoFocus} />);
    await openAndClose(close);
    expect(opener()).toHaveFocus();
  },
);

it("does not focus a control that was clicked, which would show its tooltip", async () => {
  render(<Search />);
  const user = userEvent.setup();
  // jsdom reports a clicked button as focused from the keyboard.
  const button = opener();
  const matches = button.matches.bind(button);
  button.matches = (selector: string) =>
    selector !== ":focus-visible" && matches(selector);
  await user.click(button);
  await user.keyboard("{Escape}");
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.body).toHaveFocus();
});

it("leaves focus where the caller or the page already put it", async () => {
  const message = () => screen.getByRole("textbox", { name: "Message" });
  const view = render(
    <Search
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        message().focus();
      }}
    />,
  );
  await openAndClose();
  expect(message()).toHaveFocus();
  view.unmount();

  // For example, opening a task focuses its message box.
  render(<Search />);
  const user = userEvent.setup();
  opener().focus();
  await user.keyboard("{Enter}{Escape}");
  act(() => message().focus());
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(message()).toHaveFocus();
});

it("closes cleanly when the opener is gone, and still uses a trigger", async () => {
  const view = render(<Search showOpener={false} />);
  const user = userEvent.setup();
  const gone = opener();
  gone.focus();
  await user.keyboard("{Enter}");
  expect(gone).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(document.body).toHaveFocus();
  view.unmount();

  render(
    <Dialog>
      <DialogTrigger>Open</DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Details</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  await user.click(screen.getByRole("button", { name: "Open" }));
  await user.keyboard("{Escape}");
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(screen.getByRole("button", { name: "Open" })).toHaveFocus();
});
