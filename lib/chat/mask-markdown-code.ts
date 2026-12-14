/**
 * Replaces each fenced code block and inline code span with one space, so
 * prose-only checks such as reading direction ignore code. A fence of three or
 * more backticks or tildes closes only on a run of the same character at least
 * as long, so a shorter fence line inside it stays code; an unclosed fence runs
 * to the end. One pass over the text keeps any input linear.
 */
export function maskMarkdownCode(text: string): string {
  let masked = "";
  let copiedTo = 0;
  let index = 0;
  const mask = (start: number, end: number) => {
    masked += `${text.slice(copiedTo, start)} `;
    copiedTo = end;
    index = end;
  };

  while (index < text.length) {
    const char = text[index];
    if (char !== "`" && char !== "~") {
      index++;
      continue;
    }
    const runEnd = runEndFrom(text, index);
    const fenceLength = runEnd - index;

    if (fenceLength >= 3) {
      // Skip shorter runs; the first long enough run closes the fence.
      let end = text.length;
      let scan = runEnd;
      while (scan < text.length) {
        if (text[scan] !== char) {
          scan++;
          continue;
        }
        const closeEnd = runEndFrom(text, scan);
        if (closeEnd - scan >= fenceLength) {
          end = scan + fenceLength;
          break;
        }
        scan = closeEnd;
      }
      mask(index, end);
      continue;
    }

    if (char === "`") {
      // An inline span closes at the next backtick on the same line.
      let close = index + 1;
      while (
        close < text.length &&
        text[close] !== "`" &&
        text[close] !== "\n"
      ) {
        close++;
      }
      if (text[close] === "`") {
        mask(index, close + 1);
        continue;
      }
    }
    index++;
  }
  return masked + text.slice(copiedTo);
}

function runEndFrom(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length && text[end] === text[start]) end++;
  return end;
}
