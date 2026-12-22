import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute } from "node:path";

const lines = 3000;

function phrase(job) {
  if (typeof job !== "string" || !/^[a-f0-9]{24}$/.test(job)) {
    throw new Error("Expected a 24-character hexadecimal QA job ID");
  }
  return "blue sky " + job;
}

// Emit stdout only. The Desktop terminal saver must create the file itself.
export function outputCommand(job) {
  return `awk 'BEGIN {for(i=1;i<=${lines};i++) printf "QA-%05d ${phrase(job)}\\n",i}'`;
}

function matches(bytes, suffix, eol) {
  let offset = 0;
  for (let n = 1; n <= lines; n++) {
    const row = `QA-${String(n).padStart(5, "0")} ${suffix}${eol}`;
    if (bytes.toString("latin1", offset, offset + row.length) !== row)
      return false;
    offset += row.length;
  }
  return offset === bytes.length;
}

// The caller supplies the trusted, canonical guest artifact directory separately
// from the untrusted path and character count observed in the tool result.
export function checkTerminalOutput({ directory, file, job, started, count }) {
  const suffix = phrase(job);
  if (
    !isAbsolute(directory) ||
    !file.startsWith(directory + "/") ||
    !/^chat-[a-f0-9]{16}\/\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_\d{3}Z(?:_\d+b)?\.txt$/.test(
      file.slice(directory.length + 1),
    ) ||
    !Number.isSafeInteger(started) ||
    started <= 0 ||
    !process.getuid ||
    !constants.O_NOFOLLOW
  ) {
    return { status: "unobserved" };
  }
  let fd;
  try {
    if (realpathSync(file) !== file) return { status: "unobserved" };
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid() ||
      stat.birthtimeMs < started ||
      stat.mtimeMs < started
    ) {
      return { status: "unobserved" };
    }
    // This fixture is ASCII. Bound the read even if the file grows during verification.
    if (stat.size !== count || stat.size > 200000)
      return { status: "mismatch" };
    const buffer = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, 0) !== stat.size)
      return { status: "mismatch" };
    const bytes = buffer.subarray(0, stat.size);
    const eol = bytes[bytes.length - 2] === 13 ? "\r\n" : "\n";
    if (!matches(bytes, suffix, eol)) return { status: "mismatch" };
    return {
      status: "compared",
      size: stat.size,
      lines,
      eol: eol === "\n" ? "LF" : "CRLF",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    return { status: error.code === "ENOENT" ? "no-file" : "unobserved" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
