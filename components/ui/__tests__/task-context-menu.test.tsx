import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, jest } from "@jest/globals";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PointMenu } from "../task-context-menu";

it("keeps the system menu from opening on top of the open menu", () => {
  const onClose = jest.fn();
  const onSelect = jest.fn();
  render(
    <PointMenu label="Task options" point={{ x: 10, y: 10 }} onClose={onClose}>
      <DropdownMenuItem onSelect={onSelect}>Rename</DropdownMenuItem>
    </PointMenu>,
  );

  // The menu key opens this menu when pressed, and the browser asks for the
  // system menu here when it is released. False means that was prevented.
  const menu = screen.getByRole("menu", { name: "Task options" });
  const item = screen.getByRole("menuitem", { name: "Rename" });
  expect(fireEvent.contextMenu(menu)).toBe(false);
  expect(fireEvent.contextMenu(item)).toBe(false);
  expect(item).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();

  // Elsewhere the system menu still opens, and the item still works.
  expect(fireEvent.contextMenu(document.body)).toBe(true);
  fireEvent.click(item);
  expect(onSelect).toHaveBeenCalledTimes(1);
});
