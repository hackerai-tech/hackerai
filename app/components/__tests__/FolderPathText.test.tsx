import "@testing-library/jest-dom";
import { render } from "@testing-library/react";
import { FolderPathText } from "../FolderPathText";

it.each([
  ["/Users/hackerai/targets/acme", "/Users/hackerai/targets/", "acme"],
  ["/Users/hackerai/targets/acme/", "/Users/hackerai/targets/", "acme/"],
  ["C:\\Users\\hackerai\\acme", "C:\\Users\\hackerai\\", "acme"],
  ["acme", "", "acme"],
])("separates the folder name in %s", (path, parent, name) => {
  const { container } = render(<FolderPathText path={path} />);
  const [full, shortened, visible] = Array.from(
    container.firstElementChild!.children,
  );
  expect(full).toHaveTextContent(path);
  expect(shortened.textContent).toBe(parent);
  expect(visible.textContent).toBe(name);
});
