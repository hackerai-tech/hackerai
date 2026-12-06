import { fireEvent, render, screen } from "@testing-library/react";
import WorkspaceFilePreview from "../WorkspaceFilePreview";
jest.mock("../ComputerCodeBlock", () => ({
  ComputerCodeBlock: ({ children }: { children: string }) => (
    <pre>{children}</pre>
  ),
}));
const callbacks = { onClose: jest.fn(), onDownload: jest.fn(), busy: false };
it("renders a bounded table then switches to the unmodified source", async () => {
  const raw = 'name,note\n"a,b","<script>alert(1)</script>"';
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{ name: "report.csv", path: "reports/report.csv", text: raw }}
    />,
  );
  expect(
    screen.getByRole("table", { name: "Table report.csv" }),
  ).toHaveTextContent("a,b");
  expect(document.querySelector("script")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Source", exact: true }));
  expect(
    await screen.findByText(
      (_, element) => element?.tagName === "PRE" && element.textContent === raw,
    ),
  ).toBeVisible();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});
it("renders Markdown in a sandboxed document and retains raw source for download", () => {
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{
        name: "report.md",
        path: "report.md",
        text: "# Findings\n\n**Example**",
      }}
    />,
  );
  const frame = screen.getByTitle("Rendered report.md");
  expect(frame).toHaveAttribute("sandbox", "");
  expect(frame.getAttribute("srcdoc")).toContain("<h1>Findings</h1>");
  fireEvent.click(
    screen.getByRole("button", { name: "Download previewed file" }),
  );
  expect(callbacks.onDownload).toHaveBeenCalled();
});
it("keeps JSON numbers that would not survive reformatting in the Formatted view", () => {
  const raw = '{"id":12345678901234567890,"t":1e-400}';
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{ name: "ids.json", path: "ids.json", text: raw }}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Formatted", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const pre = screen.getByText((_, element) => element?.tagName === "PRE");
  expect(pre).toHaveTextContent("12345678901234567890");
  expect(pre).toHaveTextContent("1e-400");
});
it("keeps decimal and exponent literals that would lose precision", () => {
  const raw = '{"a":12345678901234567.5,"b":9007199254740993e0}';
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{ name: "precise.json", path: "precise.json", text: raw }}
    />,
  );
  const pre = screen.getByText((_, element) => element?.tagName === "PRE");
  expect(pre).toHaveTextContent("12345678901234567.5");
  expect(pre).toHaveTextContent("9007199254740993e0");
});
it("pretty-prints ordinary JSON in the Formatted view", () => {
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{
        name: "data.json",
        path: "data.json",
        text: '{"a":0.1,"b":[1.5e3,-0,0.0],"c":"9007199254740993"}',
      }}
    />,
  );
  expect(
    screen.getByText((_, element) => element?.tagName === "PRE").textContent,
  ).toBe(
    '{\n  "a": 0.1,\n  "b": [\n    1500,\n    0,\n    0\n  ],\n  "c": "9007199254740993"\n}',
  );
});
it.each([['{"role":"user","role":"admin"}'], ['{"a":1,"\\u0061":2}']])(
  "shows JSON with a repeated key %s unformatted so no value is hidden",
  (raw) => {
    render(
      <WorkspaceFilePreview
        {...callbacks}
        file={{ name: "dup.json", path: "dup.json", text: raw }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Formatted", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText((_, element) => element?.tagName === "PRE").textContent,
    ).toBe(raw);
  },
);
it.each([['{"host":"a","443":"https","80":"http"}'], ['{"10":1,"9":2}']])(
  "shows JSON %s unformatted when formatting would reorder its numeric keys",
  (raw) => {
    render(
      <WorkspaceFilePreview
        {...callbacks}
        file={{ name: "ports.json", path: "ports.json", text: raw }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Formatted", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText((_, element) => element?.tagName === "PRE").textContent,
    ).toBe(raw);
  },
);
it.each([
  ['{"2":1,"10":2,"a":3}', '{\n  "2": 1,\n  "10": 2,\n  "a": 3\n}'],
  ['{"a":1,"4294967295":2}', '{\n  "a": 1,\n  "4294967295": 2\n}'],
])("pretty-prints JSON %s whose key order survives formatting", (raw, out) => {
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{ name: "keys.json", path: "keys.json", text: raw }}
    />,
  );
  expect(
    screen.getByText((_, element) => element?.tagName === "PRE").textContent,
  ).toBe(out);
});
it("pretty-prints JSON whose sibling objects share key names", () => {
  render(
    <WorkspaceFilePreview
      {...callbacks}
      file={{
        name: "siblings.json",
        path: "siblings.json",
        text: '[{"a":{"x":1},"b":{"x":2}},{"a":3}]',
      }}
    />,
  );
  expect(
    screen.getByText((_, element) => element?.tagName === "PRE").textContent,
  ).toBe(
    '[\n  {\n    "a": {\n      "x": 1\n    },\n    "b": {\n      "x": 2\n    }\n  },\n  {\n    "a": 3\n  }\n]',
  );
});
