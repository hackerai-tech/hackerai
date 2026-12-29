import "@testing-library/jest-dom";
import { render } from "@testing-library/react";
import { FolderPathText } from "../FolderPathText";

it.each([
  ["/Users/hackerai/targets/acme", "/Users/hackerai/targets/", "acme"],
  ["/Users/hackerai/targets/acme/", "/Users/hackerai/targets/", "acme/"],
  ["C:\\Users\\hackerai\\acme", "C:\\Users\\hackerai\\", "acme"],
  ["C:/Users\\hackerai/acme", "C:/Users\\hackerai/", "acme"],
  ["\\\\server\\share\\acme", "\\\\server\\share\\", "acme"],
  ["/home/hackerai/acme\\old", "/home/hackerai/", "acme\\old"],
  ["acme", "", "acme"],
])("separates the folder name in %s", (path, parent, name) => {
  const { container } = render(<FolderPathText path={path} />);
  const [full, shortened, visible] = Array.from(
    container.firstElementChild!.children,
  );
  // Hover and screen readers get the whole path, and only once.
  expect(container.firstElementChild).toHaveAttribute("title", path);
  expect(full.textContent).toBe(path);
  expect(full).not.toHaveAttribute("aria-hidden");
  expect(shortened).toHaveAttribute("aria-hidden", "true");
  expect(visible).toHaveAttribute("aria-hidden", "true");
  expect(shortened.textContent).toBe(parent);
  expect(visible.textContent).toBe(name);
});
