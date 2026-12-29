import { render, screen } from "@testing-library/react";
import { setMockQueryResult } from "@/__mocks__/convex-react";
import { SharedLinksTab } from "../SharedLinksTab";

it("keeps the first words of a truncated right-to-left task title", () => {
  const title = "תקציר הממצאים של הבדיקה האחרונה";
  setMockQueryResult([
    { id: "chat-1", title, share_id: "share-1", share_date: 1000 },
  ]);
  render(<SharedLinksTab />);
  expect(screen.getByText(title)).toHaveAttribute("dir", "auto");
});
