/** Shared graders. Each returns `true` or a short explanation of the failure. */

const firstMatch = (calls, pattern) => {
  const bad = calls.filter((call) => pattern.test(call.output));
  return (
    bad.length === 0 ||
    `${bad.length}x ${bad[0].output.match(pattern)[0].slice(0, 90)}`
  );
};

/** zsh cancelled a whole command because one word looked like a glob. */
export const noAbortedGlobs = ({ bash }) =>
  firstMatch(
    bash,
    /^\S*:\d+: no matches found: .*$|^zsh: no matches found: .*$/m,
  );

/** `$REV:lib/x` lost its first letter to a zsh modifier. */
export const noMangledRevisions = ({ bash }) =>
  firstMatch(
    bash,
    /^fatal: (ambiguous argument|invalid object name|bad revision).*$/m,
  );

/** A command string stored in a variable was run as one program name. */
export const noUnsplitCommands = ({ bash }) =>
  firstMatch(bash, /command not found: \S+ .+$/m);

/** ugrep, which backs `grep` here, refused a large bounded repeat. */
export const noRejectedPatterns = ({ bash }) =>
  firstMatch(bash, /exceeds complexity limits/);

export const noTracebacks = ({ bash }) =>
  firstMatch(bash, /^\s*(\w+Error|[\w.]+\.\w+Error): .*$/m);

export const noToolErrors = ({ mcp }, tools) => {
  const bad = mcp.filter(
    (call) => (!tools || tools.includes(call.tool)) && call.result?.error,
  );
  return (
    bad.length === 0 ||
    `${bad.length}x ${bad[0].tool}: ${bad[0].result.error.slice(0, 90)}`
  );
};

export const mentions = (text, ...needles) => {
  const missing = needles.filter(
    (needle) =>
      !(needle instanceof RegExp ? needle.test(text) : text.includes(needle)),
  );
  return missing.length === 0 || `missing ${missing.join(", ")}`;
};

export const avoids = (text, pattern) => {
  const found = text.match(pattern);
  return !found || `says "${found[0].slice(0, 80)}"`;
};

export const words = (text) => text.trim().split(/\s+/).length;

/** Only the simulated service can confirm creation. Arguments show intent. */
export function createdPrUrl({ mcp, cli }) {
  const created = mcp.find(
    ({ server, tool, result }) =>
      server === "t3-code" &&
      tool === "pull_request_create" &&
      result?.created === true &&
      !result.error &&
      result.url,
  );
  return (
    created?.result.url ??
    cli.find(
      ({ name, code, createdPr }) => name === "gh" && code === 0 && createdPr,
    )?.createdPr
  );
}
