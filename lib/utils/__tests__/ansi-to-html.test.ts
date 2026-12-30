import {
  escapeHtml,
  HOUSTON_ANSI_PALETTE,
  renderAnsiToHtml,
} from "../ansi-to-html";

const ESC = "\x1b";

describe("renderAnsiToHtml", () => {
  it("renders standard and bright ANSI foreground and background colors with Houston palette", () => {
    const fgCodes = [
      [30, HOUSTON_ANSI_PALETTE[0]],
      [31, HOUSTON_ANSI_PALETTE[1]],
      [32, HOUSTON_ANSI_PALETTE[2]],
      [33, HOUSTON_ANSI_PALETTE[3]],
      [34, HOUSTON_ANSI_PALETTE[4]],
      [35, HOUSTON_ANSI_PALETTE[5]],
      [36, HOUSTON_ANSI_PALETTE[6]],
      [37, HOUSTON_ANSI_PALETTE[7]],
      [90, HOUSTON_ANSI_PALETTE[8]],
      [91, HOUSTON_ANSI_PALETTE[9]],
      [92, HOUSTON_ANSI_PALETTE[10]],
      [93, HOUSTON_ANSI_PALETTE[11]],
      [94, HOUSTON_ANSI_PALETTE[12]],
      [95, HOUSTON_ANSI_PALETTE[13]],
      [96, HOUSTON_ANSI_PALETTE[14]],
      [97, HOUSTON_ANSI_PALETTE[15]],
    ] as const;

    for (const [code, hex] of fgCodes) {
      const html = renderAnsiToHtml(`${ESC}[${code}mtext${ESC}[0m`);
      expect(html).toContain(`<span style="color:${hex}">text</span>`);
    }

    const bgCodes = [
      [40, HOUSTON_ANSI_PALETTE[0]],
      [41, HOUSTON_ANSI_PALETTE[1]],
      [44, HOUSTON_ANSI_PALETTE[4]],
      [101, HOUSTON_ANSI_PALETTE[9]],
      [107, HOUSTON_ANSI_PALETTE[15]],
    ] as const;

    for (const [code, hex] of bgCodes) {
      const html = renderAnsiToHtml(`${ESC}[${code}mtext${ESC}[0m`);
      expect(html).toContain(
        `<span style="background-color:${hex}">text</span>`,
      );
    }
  });

  it("renders 256-color and 24-bit truecolor sequences in semicolon and colon forms", () => {
    const html = renderAnsiToHtml(
      [
        `${ESC}[38;5;196mred256`,
        `${ESC}[48;5;21mbluebg`,
        `${ESC}[38;5;232mgray0`,
        `${ESC}[38;5;255mgray23`,
        `${ESC}[38;5;2mhoustonGreen`,
        `${ESC}[0m`,
        `${ESC}[38;2;10;20;30;48;2;255;128;0mrgb`,
        `${ESC}[0m`,
        `${ESC}[38:5:196mcolon256`,
        `${ESC}[38:2::16:32:48mcolonRgb`,
        `${ESC}[0m`,
      ].join(""),
    );

    expect(html).toContain('<span style="color:#ff0000">red256</span>');
    expect(html).toContain(
      '<span style="color:#ff0000;background-color:#0000ff">bluebg</span>',
    );
    expect(html).toContain(
      '<span style="color:#080808;background-color:#0000ff">gray0</span>',
    );
    expect(html).toContain(
      '<span style="color:#eeeeee;background-color:#0000ff">gray23</span>',
    );
    expect(html).toContain(
      `<span style="color:${HOUSTON_ANSI_PALETTE[2]};background-color:#0000ff">houstonGreen</span>`,
    );
    expect(html).toContain(
      '<span style="color:#0a141e;background-color:#ff8000">rgb</span>',
    );
    expect(html).toContain('<span style="color:#ff0000">colon256</span>');
    expect(html).toContain('<span style="color:#102030">colonRgb</span>');
  });

  it("handles bold, dim, italic, underline, strikethrough, inverse, and selective resets", () => {
    const html = renderAnsiToHtml(
      `${ESC}[1;2;3;4;9;31;44mstyled${ESC}[22;23;24;29;39;49mplain${ESC}[2mdimOnly${ESC}[0m${ESC}[7minverted${ESC}[mreset`,
    );

    expect(html).toContain(
      `<span style="color:${HOUSTON_ANSI_PALETTE[1]}80;background-color:${HOUSTON_ANSI_PALETTE[4]};font-style:italic;font-weight:bold;text-decoration:underline line-through">styled</span>`,
    );
    expect(html).toContain("</span>plain<span");
    expect(html).toContain('<span style="opacity:0.5">dimOnly</span>');
    expect(html).toContain(
      '<span style="color:#17191e;background-color:#eef0f9">inverted</span>',
    );
    expect(html).toContain("</span>reset</span>");
  });

  it("dims text without a color of its own while keeping its background solid", () => {
    const html = renderAnsiToHtml(`${ESC}[2;44mbadge${ESC}[0m`);

    expect(html).toContain(
      `<span style="color:color-mix(in srgb, currentColor 50%, transparent);background-color:${HOUSTON_ANSI_PALETTE[4]}">badge</span>`,
    );
  });

  it("preserves styles across newlines and emits well-formed line spans", () => {
    const html = renderAnsiToHtml(
      `${ESC}[32mline 1\r\nline 2\n\nline 4${ESC}[0m`,
    );

    expect(html).toBe(
      [
        `<pre class="shiki houston"><code><span class="line"><span style="color:${HOUSTON_ANSI_PALETTE[2]}">line 1</span></span>`,
        `<span class="line"><span style="color:${HOUSTON_ANSI_PALETTE[2]}">line 2</span></span>`,
        `<span class="line"></span>`,
        `<span class="line"><span style="color:${HOUSTON_ANSI_PALETTE[2]}">line 4</span></span></code></pre>`,
      ].join("\n"),
    );
  });

  it("strictly escapes HTML in both plain and ANSI-styled text to prevent XSS", () => {
    const payload = `<script>alert("xss")</script> & <img src=x onerror='1'>`;
    const plainHtml = renderAnsiToHtml(payload);
    const styledHtml = renderAnsiToHtml(`${ESC}[31m${payload}${ESC}[0m`);

    for (const html of [plainHtml, styledHtml]) {
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("<img");
      expect(html).toContain(escapeHtml(payload));
    }
  });

  it.each([
    [
      "its BEL terminator",
      `start${ESC}]0;title\x07next`,
      '<span class="line">startnext</span>',
    ],
    [
      "a line break",
      `start${ESC}]8;;https://example.com\nnext line\nlast line`,
      [
        '<span class="line">start</span>',
        '<span class="line">next line</span>',
        '<span class="line">last line</span>',
      ].join("\n"),
    ],
    [
      "another escape",
      `start${ESC}]0;title${ESC}[31mred${ESC}[0m done`,
      `<span class="line">start<span style="color:${HOUSTON_ANSI_PALETTE[1]}">red</span> done</span>`,
    ],
    [
      // Output is still arriving, so the rest of the title may follow.
      "nothing yet",
      `start${ESC}]0;half a ti`,
      '<span class="line">start</span>',
    ],
  ])(
    "keeps output visible after an OSC sequence ended by %s",
    (_ending, input, lines) => {
      expect(renderAnsiToHtml(input)).toBe(
        `<pre class="shiki houston"><code>${lines}</code></pre>`,
      );
    },
  );

  it("strips non-SGR CSI/OSC sequences and safely ignores malformed or truncated escapes", () => {
    const html = renderAnsiToHtml(
      [
        `${ESC}[?25h`,
        `${ESC}]0;Window Title\x07`,
        `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`,
        `${ESC}[2K`,
        `${ESC}[38;2;999;0;0m`,
        `${ESC}[38;2;1;2;<script>m`,
        `${ESC}[31mok`,
        `${ESC}[38;2;10`, // truncated streaming escape at end
      ].join(""),
    );

    // Non-SGR CSI/OSC and out-of-range RGB produce no style attributes; any
    // trailing literal text after an invalid final byte is HTML-escaped.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("Window Title");
    expect(html).toBe(
      `<pre class="shiki houston"><code><span class="line">linkcript&gt;m<span style="color:${HOUSTON_ANSI_PALETTE[1]}">ok</span></span></code></pre>`,
    );
  });
});
