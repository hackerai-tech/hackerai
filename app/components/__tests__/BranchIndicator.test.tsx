import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { BranchIndicator } from "../BranchIndicator";

jest.mock("next/navigation", () => ({ useRouter: () => ({}) }));
jest.mock("../../contexts/GlobalState", () => ({
  useGlobalStateActions: () => ({}),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

it("isolates the parent title from the English branch label and opens the parent", () => {
  const title = "تقرير المراجعة 42!";
  const navigate = jest.fn();
  render(
    <BranchIndicator
      branchedFromChatId="parent"
      branchedFromChatTitle={title}
      onNavigate={navigate}
    />,
  );

  const button = screen.getByRole("button", {
    name: `Open branched-from task ${title}`,
  });
  const isolated = screen.getByText(title).closest('[dir="auto"], bdi');
  expect(isolated?.textContent).toBe(title);
  fireEvent.click(button);
  expect(navigate).toHaveBeenCalledWith("parent");
});
