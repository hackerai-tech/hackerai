/**
 * Pure-JS ANSI SGR-to-HTML renderer using the exact Houston theme 16-color
 * ANSI palette. Avoids loading Shiki + Oniguruma WASM for terminal output.
 */

export const HOUSTON_ANSI_PALETTE = [
  "#17191e", // 0  black (30 / 40)
  "#dc3657", // 1  red (31 / 41)
  "#23d18b", // 2  green (32 / 42)
  "#ffc368", // 3  yellow (33 / 43)
  "#2b7eca", // 4  blue (34 / 44)
  "#ad5dca", // 5  magenta (35 / 45)
  "#24c0cf", // 6  cyan (36 / 46)
  "#eef0f9", // 7  white (37 / 47)
  "#545864", // 8  bright black (90 / 100)
  "#f4587e", // 9  bright red (91 / 101)
  "#4bf3c8", // 10 bright green (92 / 102)
  "#ffd493", // 11 bright yellow (93 / 103)
  "#54b9ff", // 12 bright blue (94 / 104)
  "#cc75f4", // 13 bright magenta (95 / 105)
  "#00daef", // 14 bright cyan (96 / 106)
  "#fafafa", // 15 bright white (97 / 107)
] as const;

const HOUSTON_DEFAULT_FG = "#eef0f9";
const HOUSTON_DEFAULT_BG = "#17191e";

const CUBE_LEVELS = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff] as const;

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (text: string): string =>
  text.replace(HTML_ESCAPE_RE, (char) => HTML_ENTITIES[char]);

const toHexByte = (value: number): string =>
  value.toString(16).padStart(2, "0");

const rgbToHex = (r: number, g: number, b: number): string | null => {
  if (
    !Number.isInteger(r) ||
    !Number.isInteger(g) ||
    !Number.isInteger(b) ||
    r < 0 ||
    r > 255 ||
    g < 0 ||
    g > 255 ||
    b < 0 ||
    b > 255
  ) {
    return null;
  }
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
};

const ansi256ToHex = (index: number): string | null => {
  if (!Number.isInteger(index) || index < 0 || index > 255) {
    return null;
  }
  if (index < 16) {
    return HOUSTON_ANSI_PALETTE[index];
  }
  if (index < 232) {
    const offset = index - 16;
    const r = CUBE_LEVELS[Math.floor(offset / 36)];
    const g = CUBE_LEVELS[Math.floor((offset % 36) / 6)];
    const b = CUBE_LEVELS[offset % 6];
    return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  }
  const gray = toHexByte(8 + (index - 232) * 10);
  return `#${gray}${gray}${gray}`;
};

interface SgrState {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  inverse: boolean;
  hidden: boolean;
}

const createInitialState = (): SgrState => ({
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  strikethrough: false,
  inverse: false,
  hidden: false,
});

const resetState = (state: SgrState): void => {
  state.fg = null;
  state.bg = null;
  state.bold = false;
  state.dim = false;
  state.italic = false;
  state.underline = false;
  state.strikethrough = false;
  state.inverse = false;
  state.hidden = false;
};

const parseStrictInt = (token: string | undefined): number => {
  if (token === undefined || token === "" || !/^\d+$/.test(token)) {
    return NaN;
  }
  return Number.parseInt(token, 10);
};

const applyExtendedColor = (
  state: SgrState,
  isForeground: boolean,
  color: string | null,
): void => {
  if (!color) return;
  if (isForeground) {
    state.fg = color;
  } else {
    state.bg = color;
  }
};

const applySgrParameters = (state: SgrState, rawParams: string): void => {
  if (rawParams.length === 0) {
    resetState(state);
    return;
  }

  const parts = rawParams.split(";");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    // ISO 8613-6 colon-delimited subparameters (e.g. 38:5:196 or 38:2::r:g:b)
    if (part.includes(":")) {
      const sub = part.split(":");
      const head = parseStrictInt(sub[0]);
      if (head === 38 || head === 48) {
        const isFg = head === 38;
        const mode = parseStrictInt(sub[1]);
        if (mode === 5 && sub.length >= 3) {
          applyExtendedColor(state, isFg, ansi256ToHex(parseStrictInt(sub[2])));
        } else if (mode === 2) {
          // 38:2:<colorspace>:r:g:b (standard) or 38:2:r:g:b (common shorthand)
          const color =
            sub.length >= 6
              ? rgbToHex(
                  parseStrictInt(sub[3]),
                  parseStrictInt(sub[4]),
                  parseStrictInt(sub[5]),
                )
              : sub.length >= 5
                ? rgbToHex(
                    parseStrictInt(sub[2]),
                    parseStrictInt(sub[3]),
                    parseStrictInt(sub[4]),
                  )
                : null;
          applyExtendedColor(state, isFg, color);
        }
      } else if (head === 4) {
        const style = parseStrictInt(sub[1]);
        state.underline = style !== 0;
      }
      continue;
    }

    const code = part === "" ? 0 : parseStrictInt(part);
    if (Number.isNaN(code)) continue;

    if (code === 0) {
      resetState(state);
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 8) {
      state.hidden = true;
    } else if (code === 9) {
      state.strikethrough = true;
    } else if (code === 21 || code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 28) {
      state.hidden = false;
    } else if (code === 29) {
      state.strikethrough = false;
    } else if (code >= 30 && code <= 37) {
      state.fg = HOUSTON_ANSI_PALETTE[code - 30];
    } else if (code === 38 || code === 48) {
      const isFg = code === 38;
      const mode = parseStrictInt(parts[i + 1]);
      if (mode === 5 && i + 2 < parts.length) {
        applyExtendedColor(
          state,
          isFg,
          ansi256ToHex(parseStrictInt(parts[i + 2])),
        );
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        applyExtendedColor(
          state,
          isFg,
          rgbToHex(
            parseStrictInt(parts[i + 2]),
            parseStrictInt(parts[i + 3]),
            parseStrictInt(parts[i + 4]),
          ),
        );
        i += 4;
      }
    } else if (code === 39) {
      state.fg = null;
    } else if (code >= 40 && code <= 47) {
      state.bg = HOUSTON_ANSI_PALETTE[code - 40];
    } else if (code === 49) {
      state.bg = null;
    } else if (code >= 90 && code <= 97) {
      state.fg = HOUSTON_ANSI_PALETTE[code - 90 + 8];
    } else if (code >= 100 && code <= 107) {
      state.bg = HOUSTON_ANSI_PALETTE[code - 100 + 8];
    }
  }
};

const buildInlineStyle = (state: SgrState): string => {
  const effectiveFg = state.inverse
    ? (state.bg ?? HOUSTON_DEFAULT_BG)
    : state.fg;
  const effectiveBg = state.inverse
    ? (state.fg ?? HOUSTON_DEFAULT_FG)
    : state.bg;

  const declarations: string[] = [];

  if (effectiveFg) {
    declarations.push(`color:${state.dim ? `${effectiveFg}80` : effectiveFg}`);
  } else if (state.dim) {
    // Opacity would fade the background too, so fade only the inherited color.
    declarations.push(
      effectiveBg
        ? "color:color-mix(in srgb, currentColor 50%, transparent)"
        : "opacity:0.5",
    );
  }

  if (effectiveBg) {
    declarations.push(`background-color:${effectiveBg}`);
  }

  if (state.italic) {
    declarations.push("font-style:italic");
  }

  if (state.bold) {
    declarations.push("font-weight:bold");
  }

  if (state.underline && state.strikethrough) {
    declarations.push("text-decoration:underline line-through");
  } else if (state.underline) {
    declarations.push("text-decoration:underline");
  } else if (state.strikethrough) {
    declarations.push("text-decoration:line-through");
  }

  if (state.hidden) {
    declarations.push("visibility:hidden");
  }

  return declarations.join(";");
};

const isCsiParamByte = (code: number): boolean => code >= 0x30 && code <= 0x3f;
const isCsiIntermediateByte = (code: number): boolean =>
  code >= 0x20 && code <= 0x2f;
const isCsiFinalByte = (code: number): boolean => code >= 0x40 && code <= 0x7e;
const isSgrParamString = (params: string): boolean => /^[0-9;:]*$/.test(params);

/**
 * Renders terminal text containing ANSI SGR escape sequences into escaped HTML
 * matching Shiki's Houston ANSI markup structure (`<pre class="shiki houston">
 * <code><span class="line">...</span></code></pre>`).
 *
 * Uses linear-time scanning with strict HTML escaping and fixed CSS values so
 * untrusted terminal output cannot inject HTML or cause regex backtracking.
 */
export const renderAnsiToHtml = (input: string): string => {
  const normalized = input.includes("\r\n")
    ? input.replace(/\r\n/g, "\n")
    : input;

  // Fast path: no ANSI escape sequences at all — emit a single text node inside
  // <code> to avoid creating thousands of redundant line spans for plain logs.
  if (!normalized.includes("\x1b")) {
    return `<pre class="shiki houston"><code>${escapeHtml(normalized)}</code></pre>`;
  }

  const state = createInitialState();
  const chunks: string[] = [
    '<pre class="shiki houston"><code><span class="line">',
  ];

  const emitText = (segment: string): void => {
    if (!segment) return;
    const style = buildInlineStyle(state);
    const lines = segment.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        chunks.push('</span>\n<span class="line">');
      }
      const lineText = lines[i];
      if (!lineText) continue;
      const escaped = escapeHtml(lineText);
      if (style) {
        chunks.push(`<span style="${style}">${escaped}</span>`);
      } else {
        chunks.push(escaped);
      }
    }
  };

  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    const esc = normalized.indexOf("\x1b", pos);
    if (esc === -1) {
      emitText(normalized.slice(pos));
      break;
    }

    if (esc > pos) {
      emitText(normalized.slice(pos, esc));
    }

    if (esc + 1 >= len) {
      // Trailing bare ESC byte (e.g. truncated streaming chunk)
      break;
    }

    const next = normalized.charCodeAt(esc + 1);

    // CSI sequence: ESC [ <params> <intermediates> <final>
    if (next === 0x5b /* '[' */) {
      let cursor = esc + 2;
      const paramStart = cursor;
      while (cursor < len && isCsiParamByte(normalized.charCodeAt(cursor))) {
        cursor++;
      }
      const paramEnd = cursor;
      const interStart = cursor;
      while (
        cursor < len &&
        isCsiIntermediateByte(normalized.charCodeAt(cursor))
      ) {
        cursor++;
      }
      const interEnd = cursor;

      if (cursor >= len) {
        // Incomplete CSI sequence at end of buffer; drop cleanly.
        break;
      }

      const finalByte = normalized.charCodeAt(cursor);
      if (isCsiFinalByte(finalByte)) {
        if (finalByte === 0x6d /* 'm' */ && interStart === interEnd) {
          const params = normalized.slice(paramStart, paramEnd);
          if (isSgrParamString(params)) {
            applySgrParameters(state, params);
          }
        }
        pos = cursor + 1;
      } else {
        pos = cursor;
      }
      continue;
    }

    // OSC sequence: ESC ] ... (BEL | ESC \). A line break or another escape
    // ends an unfinished one, so the output after it stays visible.
    if (next === 0x5d /* ']' */) {
      let cursor = esc + 2;
      while (cursor < len) {
        const ch = normalized.charCodeAt(cursor);
        if (ch === 0x07 /* BEL */) {
          cursor++;
          break;
        }
        if (ch === 0x1b) {
          if (normalized.charCodeAt(cursor + 1) === 0x5c /* '\' */) {
            cursor += 2;
          }
          break;
        }
        if (ch === 0x0a /* LF */) break;
        cursor++;
      }
      pos = cursor;
      continue;
    }

    // 3-byte charset designation sequences like ESC ( B
    if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b) {
      pos = Math.min(len, esc + 3);
      continue;
    }

    // Standard 2-byte ESC sequence (e.g. ESC =, ESC >, ESC M)
    if (next >= 0x40 && next <= 0x7e) {
      pos = esc + 2;
      continue;
    }

    pos = esc + 1;
  }

  chunks.push("</span></code></pre>");
  return chunks.join("");
};
