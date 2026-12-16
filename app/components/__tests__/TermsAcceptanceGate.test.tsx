import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { TermsAcceptanceGate } from "../TermsAcceptanceGate";

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(() => true),
}));

describe("TermsAcceptanceGate", () => {
  it("requires one checkbox for both the policies and authorized testing", async () => {
    const onAccept = jest.fn(async () => "accepted" as const);
    render(<TermsAcceptanceGate kind="new_account" onAccept={onAccept} />);

    const confirmation = screen.getByRole("checkbox");
    expect(confirmation).toHaveAccessibleName(
      /I agree to the Terms of Service and Privacy Policy.*only test systems I own or have written permission to test/,
    );
    const agree = screen.getByRole("button", { name: "Agree and continue" });
    expect(agree).toBeDisabled();

    fireEvent.click(confirmation);
    expect(agree).toBeEnabled();
    fireEvent.click(confirmation);
    expect(agree).toBeDisabled();

    fireEvent.click(confirmation);
    fireEvent.click(agree);
    await waitFor(() => expect(onAccept).toHaveBeenCalledWith(true));
  });

  it("lets the user retry when the agreement is not saved", async () => {
    const onAccept = jest
      .fn<Promise<"accepted">, [boolean]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("accepted");
    render(<TermsAcceptanceGate kind="updated_terms" onAccept={onAccept} />);

    const agree = screen.getByRole("button", { name: "Agree and continue" });
    fireEvent.click(agree);
    expect(await screen.findByRole("alert")).toHaveTextContent("wasn't saved");

    fireEvent.click(agree);
    await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(2));
    expect(onAccept).toHaveBeenLastCalledWith(false);
  });

  it("does not count a stale agreement when the page needs to reload", async () => {
    jest.mocked(captureAuthenticatedEvent).mockClear();
    const onAccept = jest.fn(async () => "reloading" as const);
    render(<TermsAcceptanceGate kind="updated_terms" onAccept={onAccept} />);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Agree and continue" }),
      );
    });
    expect(onAccept).toHaveBeenCalledWith(false);
    expect(captureAuthenticatedEvent).not.toHaveBeenCalledWith(
      "terms_gate_accepted",
      expect.anything(),
    );
  });
});
