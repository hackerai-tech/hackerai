import "@testing-library/jest-dom";
import { expect, it, jest } from "@jest/globals";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let mockVariant: "control" | "test";
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user_123" } }),
}));
jest.mock("@/app/hooks/useProPlusEntry", () => ({
  useProPlusEntry: () => ({
    variant: mockVariant,
    pending: false,
    failed: false,
  }),
  useProPlusEntryExposure: jest.fn(),
}));

const { PricingPlans } =
  require("../PricingPlans") as typeof import("../PricingPlans");

it("keeps the control offer and hides standard Pro in both treatment billing intervals", async () => {
  mockVariant = "control";
  const { rerender } = render(<PricingPlans />);
  expect(
    within(screen.getByRole("article", { name: "Pro plan" })).getByText("$29"),
  ).toBeVisible();

  mockVariant = "test";
  rerender(<PricingPlans key="treatment" />);
  const plus = within(screen.getByRole("article", { name: "Pro+ plan" }));
  expect(plus.getByText("$60")).toBeVisible();
  expect(plus.getByText("Recommended")).toBeVisible();
  expect(
    screen.queryByRole("article", { name: "Pro plan" }),
  ).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("Yearly", { exact: true }));
  expect(
    plus.getByText("$600 billed yearly · $60/month if billed monthly"),
  ).toBeVisible();
  expect(
    screen.queryByRole("article", { name: "Pro plan" }),
  ).not.toBeInTheDocument();
});
