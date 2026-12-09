import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TermsAcceptanceGate } from "../TermsAcceptanceGate";

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(() => true),
}));

describe("TermsAcceptanceGate", () => {
  it("keeps Continue disabled until both confirmations are checked", async () => {
    const onAccept = jest.fn(async () => undefined);
    render(<TermsAcceptanceGate kind="new_account" onAccept={onAccept} />);

    const continueButton = screen.getByRole("button", { name: "Continue" });
    expect(continueButton).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/I agree to the/));
    expect(continueButton).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/only test systems I own/));
    expect(continueButton).toBeEnabled();

    fireEvent.click(continueButton);
    await waitFor(() => expect(onAccept).toHaveBeenCalledWith(true));
  });

  it("lets the user retry when the agreement is not saved", async () => {
    const onAccept = jest
      .fn<Promise<void>, [boolean]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    render(<TermsAcceptanceGate kind="updated_terms" onAccept={onAccept} />);

    const agree = screen.getByRole("button", { name: "Agree and continue" });
    fireEvent.click(agree);
    expect(await screen.findByRole("alert")).toHaveTextContent("wasn't saved");

    fireEvent.click(agree);
    await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(2));
    expect(onAccept).toHaveBeenLastCalledWith(false);
  });
});
