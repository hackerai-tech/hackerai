import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ScheduleEditor } from "../ScheduleEditor";

// A retest reminder is saved for exactly one week after the click.
const at = Date.UTC(2027, 2, 14, 15, 9, 26, 535);
const reminder = { name: "Retest", timing: { type: "once" as const, at } };

const open = () => {
  const onSave = jest.fn().mockResolvedValue(undefined);
  render(
    <ScheduleEditor initial={reminder} onClose={jest.fn()} onSave={onSave} />,
  );
  return onSave;
};
const save = () =>
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));

it("keeps the exact time of a one-time schedule when only its name changes", async () => {
  const onSave = open();
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Retest login" },
  });
  save();
  await waitFor(() =>
    expect(onSave).toHaveBeenCalledWith({
      name: "Retest login",
      timing: { type: "once", at },
    }),
  );
});

it("saves a newly chosen date", async () => {
  const onSave = open();
  fireEvent.change(screen.getByLabelText("Local date and time"), {
    target: { value: "2027-03-20T08:30" },
  });
  save();
  await waitFor(() =>
    expect(onSave).toHaveBeenCalledWith({
      name: "Retest",
      timing: { type: "once", at: new Date("2027-03-20T08:30").getTime() },
    }),
  );
});
