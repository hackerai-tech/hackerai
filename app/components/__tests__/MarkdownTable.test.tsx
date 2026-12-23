import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { downloadFile } from "@/lib/utils/file-download";
import { MarkdownTable } from "../MarkdownTable";

jest.mock("@/lib/utils/file-download", () => ({
  downloadFile: jest.fn(),
}));

const mockedDownloadFile = jest.mocked(downloadFile);

class TestBlob {
  readonly content: string;
  readonly type: string;

  constructor(parts: BlobPart[], options?: BlobPropertyBag) {
    this.content = parts.map(String).join("");
    this.type = options?.type || "";
  }
}

class TestClipboardItem {
  constructor(readonly data: Record<string, TestBlob>) {}
}

const clipboardWrite = jest.fn();
const clipboardWriteText = jest.fn();
const originalBlob = globalThis.Blob;
const originalClipboardItem = globalThis.ClipboardItem;
const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

describe("MarkdownTable", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "Blob", {
      configurable: true,
      value: TestBlob,
    });
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      value: TestClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        write: clipboardWrite.mockResolvedValue(undefined),
        writeText: clipboardWriteText.mockResolvedValue(undefined),
      },
    });
  });

  afterAll(() => {
    Object.defineProperty(globalThis, "Blob", {
      configurable: true,
      value: originalBlob,
    });
    Object.defineProperty(globalThis, "ClipboardItem", {
      configurable: true,
      value: originalClipboardItem,
    });
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("keeps footnotes and numeric scripts distinct in plain text and CSV", async () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>
              12
              <sup>
                <a href="#user-content-fn-1">1</a>
              </sup>
            </td>
            <td>
              10<sup>9</sup>
            </td>
            <td>
              H<sub>2</sub>O
            </td>
            <td>
              x<sup>−12</sup>
            </td>
            <td>
              x<sub>+3</sub>
            </td>
            <td>
              1<sup>st</sup>
            </td>
            <td>
              <sup>-2</sup>
            </td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );
    fireEvent.click(screen.getByTitle("Copy table"));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    const [items] = clipboardWrite.mock.calls[0] as [[TestClipboardItem]];
    expect(items[0].data["text/plain"].content).toBe(
      "12[1]\t10⁹\tH₂O\tx⁻¹²\tx₊₃\t1st\t⁻²",
    );
    const copied = new DOMParser().parseFromString(
      items[0].data["text/html"].content,
      "text/html",
    );
    expect(copied.querySelector("sup > a")?.getAttribute("href")).toBe(
      "#user-content-fn-1",
    );
    expect(copied.querySelector("sub")?.textContent).toBe("2");
    expect(items[0].data["text/html"].content).toContain("10<sup>9</sup>");
    expect(items[0].data["text/html"].content).toContain(
      "<td>'<sup>-2</sup></td>",
    );
    expect(screen.getByRole("link", { name: "1" })).toHaveAttribute(
      "href",
      "#user-content-fn-1",
    );
    fireEvent.click(screen.getByTitle("Download as CSV"));
    expect(mockedDownloadFile).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '"12[1]","10⁹","H₂O","x⁻¹²","x₊₃","1st","⁻²"',
      }),
    );
  });

  it("distinguishes checked, unchecked and empty cells on copy and download", async () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>
              <input type="checkbox" checked disabled />
            </td>
            <td>
              <input type="checkbox" disabled />
            </td>
            <td />
            <td>=1+1</td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Download as CSV"));
    expect(mockedDownloadFile).toHaveBeenCalledWith(
      expect.objectContaining({ content: `"[x]","[ ]","","'=1+1"` }),
    );
    fireEvent.click(screen.getByTitle("Copy table"));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    const [items] = clipboardWrite.mock.calls[0] as [[TestClipboardItem]];
    expect(items[0].data["text/plain"].content).toBe("[x]\t[ ]\t\t'=1+1");
    expect(items[0].data["text/html"].content).toContain(
      "<td>[x]</td><td>[ ]</td><td></td><td>'=1+1</td>",
    );
    expect(screen.getAllByRole("checkbox")[0]).toBeChecked();
  });

  it("downloads formula-like cells as literal spreadsheet text", () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>Label</td>
            <td>Value</td>
          </tr>
          <tr>
            <td>Equals</td>
            <td>=HYPERLINK(&quot;https://example.test&quot;)</td>
          </tr>
          <tr>
            <td>Plus</td>
            <td>+SUM(1,2)</td>
          </tr>
          <tr>
            <td>Minus</td>
            <td>-1+2</td>
          </tr>
          <tr>
            <td>At</td>
            <td>@SUM(1,2)</td>
          </tr>
          <tr>
            <td>Full width</td>
            <td>＝SUM(1,2)</td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Download as CSV"));

    expect(mockedDownloadFile).toHaveBeenCalledWith({
      filename: "table.csv",
      content: [
        '"Label","Value"',
        '"Equals","\'=HYPERLINK(""https://example.test"")"',
        '"Plus","\'+SUM(1,2)"',
        '"Minus","\'-1+2"',
        '"At","\'@SUM(1,2)"',
        '"Full width","\'＝SUM(1,2)"',
      ].join("\r\n"),
      mimeType: "text/csv",
    });
  });

  it("copies safe plain-text and rich table representations", async () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <th>Value</th>
            <th>Details</th>
          </tr>
          <tr>
            <td>
              <strong>=1+1</strong>
            </td>
            <td>{"line\nbreak\tcell"}</td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Copy table"));

    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    const [items] = clipboardWrite.mock.calls[0] as [[TestClipboardItem]];
    const payload = items[0].data;

    expect(payload["text/plain"].content).toBe(
      "Value\tDetails\r\n'=1+1\tline break cell",
    );
    expect(payload["text/html"].content).toContain(
      "<td>'<strong>=1+1</strong></td>",
    );
    expect(payload["text/html"].content).not.toContain(
      "<td><strong>=1+1</strong></td>",
    );
    expect(screen.getByText("=1+1").closest("td")?.innerHTML).toBe(
      "<strong>=1+1</strong>",
    );
  });

  it("exports a line break inside a cell as a space", async () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>Notes</td>
            <td>
              line 1<br />
              line 2
            </td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Download as CSV"));
    expect(mockedDownloadFile).toHaveBeenCalledWith(
      expect.objectContaining({ content: '"Notes","line 1 line 2"' }),
    );

    fireEvent.click(screen.getByTitle("Copy table"));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledTimes(1));
    const [items] = clipboardWrite.mock.calls[0] as [[TestClipboardItem]];
    expect(items[0].data["text/plain"].content).toBe("Notes\tline 1 line 2");
  });

  it("keeps repeated spaces inside a cell when exporting", () => {
    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>
              <code>{"printf 'a  b'"}</code>
            </td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Download as CSV"));
    expect(mockedDownloadFile).toHaveBeenCalledWith(
      expect.objectContaining({ content: "\"printf 'a  b'\"" }),
    );
  });

  it("uses the same safe TSV for the plain-text clipboard fallback", async () => {
    clipboardWrite.mockRejectedValueOnce(new Error("rich copy unavailable"));

    render(
      <MarkdownTable>
        <tbody>
          <tr>
            <td>=1+1</td>
            <td>{"line\nbreak"}</td>
          </tr>
        </tbody>
      </MarkdownTable>,
    );

    fireEvent.click(screen.getByTitle("Copy table"));

    await waitFor(() =>
      expect(clipboardWriteText).toHaveBeenCalledWith("'=1+1\tline break"),
    );
  });
});
