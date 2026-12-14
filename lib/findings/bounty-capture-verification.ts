import { posix as posixPath, win32 as win32Path } from "node:path";
import { evidenceFilePath } from "@/lib/ai/subagents/evidence-references";
import type {
  BountyHeader,
  BountyRequest,
  BountyResponse,
} from "./bounty-report";

/** Bounded read limit for saved capture files during compose-time verification. */
export const MAX_CAPTURE_FILE_BYTES = 2 * 1024 * 1024;
export const CAPTURE_READ_TIMEOUT_MS = 10_000;
/** Exchanges one capture file may hold; a longer capture cannot be verified. */
export const MAX_CAPTURE_EXCHANGES = 2_000;
/** Headers one captured request or response may carry. */
export const MAX_CAPTURE_HEADERS_PER_MESSAGE = 256;
/**
 * Characters parsed and compared while verifying one report's steps, so a
 * report's verification time stays bounded whatever its captures hold.
 */
export const MAX_CAPTURE_VERIFICATION_WORK = 256 * 1024 * 1024;

/** Remaining verification work, shared by every capture and step of a report. */
export type CaptureVerificationBudget = { remaining: number };

export const createCaptureVerificationBudget = (
  units = MAX_CAPTURE_VERIFICATION_WORK,
): CaptureVerificationBudget => ({ remaining: units });

/** A capture or step exceeded a structure or work limit. */
class CaptureLimitExceeded extends Error {}

const charge = (budget: CaptureVerificationBudget, units: number) => {
  budget.remaining -= units;
  if (budget.remaining < 0) throw new CaptureLimitExceeded();
};

const requireAtMost = (count: number, max: number) => {
  if (count > max) throw new CaptureLimitExceeded();
};

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const TRAVERSAL_SEGMENT = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const PLACEHOLDER_TOKEN = /<[A-Z][A-Z0-9_]{0,63}>/g;
const REQUEST_LINE =
  /^([A-Za-z0-9!#$%&'*+.^_`|~-]{1,20})[ \t]+((?:\/|https?:\/\/|\*|[^/\s:]+:\d+)\S*)[ \t]+HTTP\/(1\.[01]|2(?:\.0)?)[ \t]*$/;
const RESPONSE_STATUS_LINE = /^(HTTP\/1\.[01])[ \t]+(\d{3})(?:[ \t]+(.*))?$/;
const HEADER_LINE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+):[ \t]*(.*)$/;

type CapturedHeader = readonly [name: string, value: string];

type CapturedResponse = {
  httpVersion?: string;
  status: number;
  reason?: string;
  headers: readonly CapturedHeader[];
  /** Null when an encoding cannot be decoded as text (fails closed for steps claiming a body). */
  body: string | null;
};

type CapturedExchange = {
  method: string;
  target: string;
  headers: readonly CapturedHeader[];
  /** Null when framing is truncated or malformed (fails closed for steps claiming a body). */
  body: string | null;
  response?: CapturedResponse;
};

const normalizeNewlines = (value: string) => value.replace(/\r\n?|\n/g, "\n");

const normalizeSafePath = (resolved: string): string =>
  /^[A-Za-z]:[\\/]/.test(resolved)
    ? win32Path.normalize(resolved)
    : posixPath.normalize(resolved);

const safeEvidencePath = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  if (TRAVERSAL_SEGMENT.test(trimmed)) return null;
  const resolved = evidenceFilePath(trimmed);
  if (!resolved || CONTROL_CHARS.test(resolved)) return null;
  if (TRAVERSAL_SEGMENT.test(resolved)) return null;
  return normalizeSafePath(resolved);
};

/**
 * Resolves a step's `capture_ref` only when it refers to a file path that the
 * finding explicitly recorded in `evidence_refs`. Traversal segments, control
 * characters, URLs, and paths outside `evidence_refs` fail closed as `null`.
 */
export const resolveAllowedCapturePath = (
  captureRef: string | undefined,
  evidenceRefs: readonly string[] | undefined,
): string | null => {
  if (!captureRef || !evidenceRefs?.length) return null;
  const targetPath = safeEvidencePath(captureRef);
  if (!targetPath) return null;
  for (const ref of evidenceRefs) {
    const allowedPath = safeEvidencePath(ref);
    if (allowedPath && allowedPath === targetPath) return allowedPath;
  }
  return null;
};

/**
 * Resolves all safe file paths recorded in `finding.evidence_refs`, preserving
 * order and deduplicating aliases (such as `file:/path` and `/path:line`).
 */
export const resolveAllowedCapturePaths = (
  evidenceRefs: readonly string[] | undefined,
): string[] => {
  if (!evidenceRefs?.length) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const ref of evidenceRefs) {
    const allowedPath = safeEvidencePath(ref);
    if (allowedPath && !seen.has(allowedPath)) {
      seen.add(allowedPath);
      paths.push(allowedPath);
    }
  }
  return paths;
};

/**
 * An expected value compiled once per step: newlines normalized, optionally
 * trimmed, and split around Agent placeholders such as `<USER_A_SESSION>`.
 */
type ExpectedPattern = {
  text: string;
  segments: readonly string[];
  /** The last literal segment followed by `;`, for Content-Type parameters. */
  lastWithSemicolon: string;
  trimmed: boolean;
};

const compilePattern = (raw: string, trimmed: boolean): ExpectedPattern => {
  const normalized = normalizeNewlines(raw);
  const text = trimmed ? normalized.trim() : normalized;
  const segments = text.split(PLACEHOLDER_TOKEN);
  return {
    text,
    segments,
    lastWithSemicolon: `${segments[segments.length - 1]};`,
    trimmed,
  };
};

/**
 * Matches the pattern inside a normalized haystack, allowing placeholders to
 * stand in for non-empty captured text while requiring every literal segment
 * to appear in order.
 */
const containsPattern = (
  haystack: string,
  pattern: ExpectedPattern,
  budget: CaptureVerificationBudget,
): boolean => {
  const { text: needle, segments } = pattern;
  if (!needle) return true;
  charge(budget, haystack.length + 1);
  if (segments.length === 1) return haystack.includes(segments[0]);
  if (segments.every((segment) => segment.length === 0)) {
    return haystack.trim().length > 0;
  }

  let cursor = 0;
  let sawPlaceholder = false;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.length === 0) {
      if (i < segments.length - 1) sawPlaceholder = true;
      continue;
    }
    const minIndex = sawPlaceholder ? cursor + 1 : cursor;
    const found = haystack.indexOf(segment, minIndex);
    if (found < 0) return false;
    cursor = found + segment.length;
    sawPlaceholder = i < segments.length - 1;
  }
  if (sawPlaceholder && cursor >= haystack.length) return false;
  return true;
};

const defaultPortFor = (protocol: string) =>
  protocol === "https:" ? "443" : "80";

const hostMatchesUrl = (hostHeader: string, expected: URL): boolean => {
  const normalized = hostHeader.trim().toLowerCase();
  if (!normalized) return false;
  const expectedHost = expected.host.toLowerCase();
  if (normalized === expectedHost) return true;
  if (!expected.port) {
    return (
      normalized === `${expectedHost}:${defaultPortFor(expected.protocol)}`
    );
  }
  return false;
};

/**
 * Extract the path and query exactly as written (matching bounty-report.ts's
 * requestTarget), preserving dot segments such as `../` that are payloads in
 * path-traversal findings.
 */
const rawRequestTarget = (url: string): string => {
  const target =
    url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").replace(/#.*$/, "") ||
    "/";
  return target.startsWith("/") ? target : `/${target}`;
};

const decodePlaceholderEscapes = (value: string) =>
  value.replace(/%3[Cc]([A-Z][A-Z0-9_]{0,63})%3[Ee]/g, "<$1>");

/** Matches the whole normalized haystack against the pattern. */
const matchesAnchored = (
  haystackNorm: string,
  pattern: ExpectedPattern,
  budget: CaptureVerificationBudget,
  allowSemicolonParams = false,
): boolean => {
  charge(budget, haystackNorm.length + 1);
  const haystack = pattern.trimmed ? haystackNorm.trim() : haystackNorm;
  const { text: needle, segments } = pattern;
  if (segments.length === 1) {
    if (haystack === needle) return true;
    return (
      needle.length > 0 &&
      allowSemicolonParams &&
      haystack.length > needle.length &&
      haystack.startsWith(needle) &&
      haystack[needle.length] === ";"
    );
  }
  const first = segments[0];
  if (first.length > 0 && !haystack.startsWith(first)) return false;
  let cursor = first.length;
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (segment.length === 0) {
      cursor += 1;
      if (cursor > haystack.length) return false;
      continue;
    }
    const found = haystack.indexOf(segment, cursor + 1);
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  const last = segments[segments.length - 1];
  if (last.length === 0) return cursor < haystack.length;
  if (haystack.endsWith(last) && haystack.length - last.length >= cursor + 1) {
    return true;
  }
  if (allowSemicolonParams) {
    return (
      haystack.indexOf(pattern.lastWithSemicolon, cursor + 1) >= cursor + 1
    );
  }
  return false;
};

const hasPlaceholder = (value: string | undefined): boolean => {
  if (!value) return false;
  PLACEHOLDER_TOKEN.lastIndex = 0;
  const matched = PLACEHOLDER_TOKEN.test(value);
  PLACEHOLDER_TOKEN.lastIndex = 0;
  return matched;
};

type ExpectedHeader = {
  name: string;
  value: ExpectedPattern;
  allowSemicolonParams: boolean;
  /**
   * Content-Length changes when a secret in the body is replaced by a
   * placeholder, but the header must still exist in the capture.
   */
  presenceOnly: boolean;
};

const compileHeaders = (
  headers: readonly BountyHeader[],
  bodyHasPlaceholders: boolean,
): ExpectedHeader[] =>
  headers.flatMap(([rawName, rawValue]) => {
    const name = rawName.trim().toLowerCase();
    if (!name) return [];
    return [
      {
        name,
        value: compilePattern(rawValue, true),
        allowSemicolonParams: name === "content-type",
        presenceOnly: name === "content-length" && bodyHasPlaceholders,
      },
    ];
  });

const headersMatch = (
  capturedHeaders: readonly CapturedHeader[],
  expectedHeaders: readonly ExpectedHeader[],
  budget: CaptureVerificationBudget,
): boolean => {
  const used = new Set<number>();
  for (const expected of expectedHeaders) {
    charge(budget, capturedHeaders.length);
    const index = capturedHeaders.findIndex(
      ([capturedName, capturedValue], idx) =>
        !used.has(idx) &&
        capturedName === expected.name &&
        (expected.presenceOnly ||
          matchesAnchored(
            capturedValue,
            expected.value,
            budget,
            expected.allowSemicolonParams,
          )),
    );
    if (index < 0) return false;
    used.add(index);
  }
  return true;
};

type ExpectedRequest = {
  method: string;
  url: URL;
  target: ExpectedPattern;
  headers: readonly ExpectedHeader[];
  /** Absent when the step gives no body, which requires an empty capture body. */
  body?: ExpectedPattern;
};

type ExpectedResponse = {
  status: number;
  httpVersion?: string;
  /** Trimmed and lowercased; absent when the step gives no reason. */
  reason?: string;
  headers: readonly ExpectedHeader[];
  /** Absent when the step gives no non-blank body. */
  body?: ExpectedPattern;
};

/**
 * A step's expected exchange, compiled once so checking it against many
 * captured exchanges does not repeat work proportional to the step's size.
 */
export type CaptureStepExpectation = {
  request: ExpectedRequest;
  response?: ExpectedResponse;
};

/**
 * Compiles the step's request and optional response for matching. Returns
 * null when the step has no request or its request can never be captured
 * (an empty method, or a URL that is not absolute HTTP(S)).
 */
export const compileCaptureStep = (step: {
  request?: BountyRequest;
  response?: BountyResponse;
}): CaptureStepExpectation | null => {
  const { request, response } = step;
  if (!request) return null;
  const method = request.method.trim();
  if (!method) return null;
  const trimmedUrl = request.url.trim();
  let url: URL;
  try {
    url = new URL(trimmedUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const expectedRequest: ExpectedRequest = {
    method,
    url,
    target: compilePattern(
      decodePlaceholderEscapes(rawRequestTarget(trimmedUrl)),
      true,
    ),
    headers: compileHeaders(request.headers, hasPlaceholder(request.body)),
    ...(request.body !== undefined && {
      body: compilePattern(request.body, false),
    }),
  };
  if (!response) return { request: expectedRequest };

  const reason = response.reason?.trim();
  const body = response.body?.trim() ? response.body : undefined;
  return {
    request: expectedRequest,
    response: {
      status: response.status,
      ...(response.http_version !== undefined && {
        httpVersion: response.http_version,
      }),
      ...(reason && { reason: reason.toLowerCase() }),
      headers: compileHeaders(response.headers, hasPlaceholder(response.body)),
      ...(body !== undefined && { body: compilePattern(body, true) }),
    },
  };
};

const requestMatchesExchange = (
  exchange: CapturedExchange,
  request: ExpectedRequest,
  budget: CaptureVerificationBudget,
): boolean => {
  charge(budget, 1);
  if (exchange.method !== request.method) return false;

  if (/^https?:\/\//i.test(exchange.target)) {
    charge(budget, exchange.target.length);
    let capturedUrl: URL;
    try {
      capturedUrl = new URL(exchange.target);
    } catch {
      return false;
    }
    if (
      capturedUrl.protocol !== request.url.protocol ||
      capturedUrl.host.toLowerCase() !== request.url.host.toLowerCase() ||
      !matchesAnchored(
        normalizeNewlines(rawRequestTarget(exchange.target)),
        request.target,
        budget,
      )
    ) {
      return false;
    }
  } else {
    charge(budget, exchange.target.length);
    if (
      !matchesAnchored(
        normalizeNewlines(exchange.target),
        request.target,
        budget,
      )
    ) {
      return false;
    }
    charge(budget, exchange.headers.length);
    const hostHeader = exchange.headers.find(([name]) => name === "host")?.[1];
    if (!hostHeader || !hostMatchesUrl(hostHeader, request.url)) return false;
  }

  if (!headersMatch(exchange.headers, request.headers, budget)) return false;

  if (request.body) {
    return (
      exchange.body !== null &&
      matchesAnchored(exchange.body, request.body, budget)
    );
  }
  return exchange.body === "";
};

const responseMatchesExchange = (
  captured: CapturedResponse | undefined,
  expected: ExpectedResponse,
  budget: CaptureVerificationBudget,
): boolean => {
  if (!captured) return false;
  if (captured.status !== expected.status) return false;
  if (expected.httpVersion !== undefined) {
    if (
      !captured.httpVersion ||
      captured.httpVersion.toUpperCase() !== expected.httpVersion
    ) {
      return false;
    }
  } else if (
    captured.httpVersion &&
    captured.httpVersion.toUpperCase() !== "HTTP/1.1"
  ) {
    return false;
  }
  if (expected.reason) {
    charge(budget, captured.reason?.length ?? 0);
    if (
      !captured.reason?.trim() ||
      captured.reason.trim().toLowerCase() !== expected.reason
    ) {
      return false;
    }
  }

  if (!headersMatch(captured.headers, expected.headers, budget)) return false;

  if (expected.body) {
    if (
      captured.body === null ||
      !containsPattern(captured.body, expected.body, budget)
    ) {
      return false;
    }
  }
  return true;
};

const stripCurlDirection = (line: string, prefix: "> " | "< ") =>
  line.startsWith(prefix) ? line.slice(2) : line === prefix[0] ? "" : null;

const matchRequestLine = (line: string) => {
  const curl = stripCurlDirection(line, "> ");
  const text = curl ?? line;
  const match = text.match(REQUEST_LINE);
  if (!match) return null;
  return {
    method: match[1],
    target: match[2],
    isCurl: curl !== null,
  };
};

const matchResponseStatusLine = (line: string) => {
  const curl = stripCurlDirection(line, "< ");
  const text = curl ?? line;
  const match = text.match(RESPONSE_STATUS_LINE);
  if (!match) return null;
  return {
    httpVersion: match[1],
    status: Number(match[2]),
    reason: match[3]?.trim() || undefined,
    isCurl: curl !== null,
  };
};

// HTTP framing counts bytes. Decode a chunked entity only after joining
// its payload bytes, since a chunk boundary can split a UTF-8 character.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const readRawLine = (
  content: Buffer,
  offset: number,
): { line: string; nextOffset: number } => {
  let end = offset;
  while (end < content.length) {
    const ch = content[end];
    if (ch === 10) {
      return {
        line: utf8.decode(content.subarray(offset, end)),
        nextOffset: end + 1,
      };
    }
    if (ch === 13) {
      const next =
        end + 1 < content.length && content[end + 1] === 10 ? end + 2 : end + 1;
      return {
        line: utf8.decode(content.subarray(offset, end)),
        nextOffset: next,
      };
    }
    end++;
  }
  return { line: utf8.decode(content.subarray(offset, end)), nextOffset: end };
};

const consumeUtf8Bytes = (
  content: Buffer,
  startOffset: number,
  byteCount: number,
) => {
  if (byteCount > content.length - startOffset)
    return { body: null, nextOffset: content.length, complete: false };
  const nextOffset = startOffset + byteCount;
  return {
    body: utf8.decode(content.subarray(startOffset, nextOffset)),
    nextOffset,
    complete: true,
  };
};

type ParsedContentLength =
  { kind: "absent" } | { kind: "valid"; length: number } | { kind: "invalid" };

const parseContentLength = (
  headers: readonly CapturedHeader[],
): ParsedContentLength => {
  const values = headers
    .filter(([name]) => name === "content-length")
    .map(([, value]) => value.trim());
  if (values.length === 0) return { kind: "absent" };
  if (!values.every((value) => /^\d+$/.test(value))) return { kind: "invalid" };
  const parsed = Number(values[0]);
  if (!Number.isSafeInteger(parsed)) return { kind: "invalid" };
  if (values.some((value) => Number(value) !== parsed)) {
    return { kind: "invalid" };
  }
  return { kind: "valid", length: parsed };
};

const hasChunkedEncoding = (headers: readonly CapturedHeader[]): boolean =>
  headers.some(
    ([name, value]) =>
      name === "transfer-encoding" &&
      value
        .toLowerCase()
        .split(",")
        .some((token) => token.trim() === "chunked"),
  );

const consumeChunkedBody = (
  content: Buffer,
  startOffset: number,
): { body: string; nextOffset: number } | null => {
  let pos = startOffset;
  const parts: Buffer[] = [];
  while (pos < content.length) {
    const { line, nextOffset } = readRawLine(content, pos);
    const sizeToken = line.split(";", 1)[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeToken)) return null;
    const chunkSize = Number.parseInt(sizeToken, 16);
    if (!Number.isSafeInteger(chunkSize)) return null;
    pos = nextOffset;
    if (chunkSize === 0) {
      // Consume optional trailers and require the terminating empty line.
      while (pos < content.length) {
        const trailer = readRawLine(content, pos);
        pos = trailer.nextOffset;
        if (trailer.line === "") {
          return { body: utf8.decode(Buffer.concat(parts)), nextOffset: pos };
        }
      }
      return null;
    }
    if (chunkSize > content.length - pos) return null;
    parts.push(content.subarray(pos, pos + chunkSize));
    pos += chunkSize;
    if (pos >= content.length) return null;
    const sep = readRawLine(content, pos);
    if (sep.line !== "") return null;
    pos = sep.nextOffset;
  }
  return null;
};

const isBodylessResponse = (requestMethod: string, status: number): boolean =>
  requestMethod === "HEAD" ||
  (status >= 100 && status < 200) ||
  status === 204 ||
  status === 304;

/**
 * Checks whether `offset` begins a genuine new raw HTTP request block rather
 * than ambiguous request-line-shaped prose inside an unframed body.
 */
const startsNewRawRequest = (content: Buffer, offset: number): boolean => {
  const first = readRawLine(content, offset);
  const req = matchRequestLine(first.line);
  if (!req) return false;
  if (req.isCurl || /^https?:\/\//i.test(req.target)) return true;
  let scan = first.nextOffset;
  while (scan < content.length) {
    const next = readRawLine(content, scan);
    if (next.line.trim() === "") return false;
    const header = next.line.match(HEADER_LINE);
    if (!header) return false;
    if (header[1].toLowerCase() === "host") return true;
    scan = next.nextOffset;
  }
  return false;
};

const parseRawHttpExchanges = (content: Buffer): CapturedExchange[] => {
  const exchanges: CapturedExchange[] = [];
  let offset = 0;

  while (offset < content.length) {
    const first = readRawLine(content, offset);
    if (first.line.startsWith("* ")) {
      offset = first.nextOffset;
      continue;
    }
    const req = matchRequestLine(first.line);
    if (!req) {
      offset = first.nextOffset;
      continue;
    }
    offset = first.nextOffset;

    const headers: CapturedHeader[] = [];
    while (offset < content.length) {
      const current = readRawLine(content, offset);
      if (current.line.startsWith("* ")) {
        offset = current.nextOffset;
        continue;
      }
      if (req.isCurl) {
        const text = stripCurlDirection(current.line, "> ");
        if (text === null) break;
        if (text.trim() === "") {
          offset = current.nextOffset;
          break;
        }
        const header = text.match(HEADER_LINE);
        if (!header) break;
        headers.push([header[1].toLowerCase(), header[2].trim()]);
        requireAtMost(headers.length, MAX_CAPTURE_HEADERS_PER_MESSAGE);
        offset = current.nextOffset;
      } else {
        if (current.line.trim() === "") {
          offset = current.nextOffset;
          break;
        }
        if (
          matchRequestLine(current.line) ||
          matchResponseStatusLine(current.line)
        ) {
          break;
        }
        const header = current.line.match(HEADER_LINE);
        if (!header) break;
        headers.push([header[1].toLowerCase(), header[2].trim()]);
        requireAtMost(headers.length, MAX_CAPTURE_HEADERS_PER_MESSAGE);
        offset = current.nextOffset;
      }
    }

    let requestBody: string | null = "";
    let resStart: ReturnType<typeof matchResponseStatusLine> = null;
    const reqChunked = !req.isCurl && hasChunkedEncoding(headers);
    const reqContentLength: ParsedContentLength =
      req.isCurl || reqChunked
        ? { kind: "absent" }
        : parseContentLength(headers);

    const advanceToOptionalResponse = () => {
      while (offset < content.length) {
        const sep = readRawLine(content, offset);
        if (sep.line.trim() === "") {
          offset = sep.nextOffset;
          continue;
        }
        const nextRes = matchResponseStatusLine(sep.line);
        if (nextRes) resStart = nextRes;
        break;
      }
    };

    if (reqChunked) {
      const consumed = consumeChunkedBody(content, offset);
      if (consumed) {
        requestBody = consumed.body;
        offset = consumed.nextOffset;
        advanceToOptionalResponse();
      } else {
        requestBody = null;
        offset = content.length;
      }
    } else if (reqContentLength.kind === "invalid") {
      requestBody = null;
      offset = content.length;
    } else if (reqContentLength.kind === "valid") {
      // Bound the request body by Content-Length so request-line-shaped body
      // content cannot split the body or create a synthetic exchange.
      const consumed = consumeUtf8Bytes(
        content,
        offset,
        reqContentLength.length,
      );
      offset = consumed.nextOffset;
      if (consumed.complete) {
        requestBody = consumed.body;
        advanceToOptionalResponse();
      } else {
        requestBody = null;
        offset = content.length;
      }
    } else {
      const requestBodyLines: string[] = [];
      let prevBlank = true;
      while (offset < content.length) {
        const current = readRawLine(content, offset);
        if (req.isCurl && current.line.startsWith("* ")) {
          offset = current.nextOffset;
          continue;
        }
        const nextRes = matchResponseStatusLine(current.line);
        if (nextRes) {
          resStart = nextRes;
          break;
        }
        if (
          (req.isCurl && matchRequestLine(current.line)?.isCurl) ||
          (!req.isCurl && prevBlank && startsNewRawRequest(content, offset))
        ) {
          break;
        }
        requestBodyLines.push(current.line);
        prevBlank = current.line.trim() === "";
        offset = current.nextOffset;
      }
      while (
        requestBodyLines.length > 0 &&
        requestBodyLines[requestBodyLines.length - 1].trim() === ""
      ) {
        requestBodyLines.pop();
      }
      requestBody = requestBodyLines.join("\n");
    }

    let response: CapturedResponse | undefined;
    if (resStart) {
      // Skip 1xx interim responses (e.g. 100 Continue) when followed by the final status line.
      let statusLine = resStart;
      offset = readRawLine(content, offset).nextOffset;
      let responseHeaders: CapturedHeader[] = [];
      while (true) {
        responseHeaders = [];
        while (offset < content.length) {
          const current = readRawLine(content, offset);
          if (statusLine.isCurl && current.line.startsWith("* ")) {
            offset = current.nextOffset;
            continue;
          }
          if (statusLine.isCurl) {
            const text = stripCurlDirection(current.line, "< ");
            if (text === null) break;
            if (text.trim() === "") {
              offset = current.nextOffset;
              break;
            }
            const header = text.match(HEADER_LINE);
            if (!header) break;
            responseHeaders.push([header[1].toLowerCase(), header[2].trim()]);
            requireAtMost(
              responseHeaders.length,
              MAX_CAPTURE_HEADERS_PER_MESSAGE,
            );
            offset = current.nextOffset;
          } else {
            if (current.line.trim() === "") {
              offset = current.nextOffset;
              break;
            }
            if (startsNewRawRequest(content, offset)) break;
            const header = current.line.match(HEADER_LINE);
            if (!header) break;
            responseHeaders.push([header[1].toLowerCase(), header[2].trim()]);
            requireAtMost(
              responseHeaders.length,
              MAX_CAPTURE_HEADERS_PER_MESSAGE,
            );
            offset = current.nextOffset;
          }
        }
        if (
          statusLine.status >= 100 &&
          statusLine.status < 200 &&
          offset < content.length
        ) {
          const next = readRawLine(content, offset);
          const nextStatus = matchResponseStatusLine(next.line);
          if (nextStatus) {
            statusLine = nextStatus;
            offset = next.nextOffset;
            continue;
          }
        }
        break;
      }

      let responseBody: string | null = "";
      if (isBodylessResponse(req.method, statusLine.status)) {
        responseBody = "";
      } else {
        const resChunked =
          !statusLine.isCurl && hasChunkedEncoding(responseHeaders);
        const resContentLength: ParsedContentLength =
          statusLine.isCurl || resChunked
            ? { kind: "absent" }
            : parseContentLength(responseHeaders);

        if (resContentLength.kind === "invalid") {
          responseBody = null;
          offset = content.length;
        } else if (resContentLength.kind === "valid") {
          const consumed = consumeUtf8Bytes(
            content,
            offset,
            resContentLength.length,
          );
          offset = consumed.nextOffset;
          if (consumed.complete) {
            responseBody = consumed.body;
          } else {
            responseBody = null;
            offset = content.length;
          }
        } else if (resChunked) {
          const consumed = consumeChunkedBody(content, offset);
          if (consumed) {
            responseBody = consumed.body;
            offset = consumed.nextOffset;
          } else {
            // Malformed chunked framing: consume remaining bytes so they cannot
            // spawn a synthetic exchange, and mark the body unreadable so no
            // step body can match undecoded chunk framing.
            responseBody = null;
            offset = content.length;
          }
        } else {
          const responseBodyLines: string[] = [];
          let prevBlank = true;
          while (offset < content.length) {
            const current = readRawLine(content, offset);
            if (statusLine.isCurl) {
              if (matchRequestLine(current.line)?.isCurl) break;
              if (current.line.startsWith("* ")) {
                offset = current.nextOffset;
                continue;
              }
            } else if (prevBlank && startsNewRawRequest(content, offset)) {
              break;
            }
            responseBodyLines.push(current.line);
            prevBlank = current.line.trim() === "";
            offset = current.nextOffset;
          }
          responseBody = responseBodyLines.join("\n");
        }
      }

      response = {
        httpVersion: statusLine.httpVersion,
        status: statusLine.status,
        reason: statusLine.reason,
        headers: responseHeaders,
        body: responseBody,
      };
    }

    exchanges.push({
      method: req.method,
      target: req.target,
      headers,
      body: requestBody,
      response,
    });
    requireAtMost(exchanges.length, MAX_CAPTURE_EXCHANGES);
  }

  return exchanges;
};

const parseJsonHeaders = (value: unknown): CapturedHeader[] => {
  if (Array.isArray(value)) {
    requireAtMost(value.length, MAX_CAPTURE_HEADERS_PER_MESSAGE);
    return value.flatMap((entry) => {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string"
      ) {
        return [[entry[0].toLowerCase(), entry[1]] as const];
      }
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as Record<string, unknown>).name === "string" &&
        typeof (entry as Record<string, unknown>).value === "string"
      ) {
        return [
          [
            ((entry as Record<string, unknown>).name as string).toLowerCase(),
            (entry as Record<string, unknown>).value as string,
          ] as const,
        ];
      }
      return [];
    });
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    requireAtMost(entries.length, MAX_CAPTURE_HEADERS_PER_MESSAGE);
    return entries.flatMap(([name, headerValue]) =>
      typeof headerValue === "string"
        ? [[name.toLowerCase(), headerValue] as const]
        : [],
    );
  }
  return [];
};

const decodeHarContentText = (
  content: Record<string, unknown> | undefined,
): string | null => {
  if (!content || typeof content.text !== "string") return "";
  const encoding = content.encoding;
  if (encoding === undefined || encoding === "") return content.text;
  if (typeof encoding !== "string" || encoding.toLowerCase() !== "base64") {
    return null;
  }
  const compact = content.text.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return null;
  }
  const decoded = Buffer.from(compact, "base64");
  if (decoded.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    return null;
  }
};

const toJsonExchange = (entry: unknown): CapturedExchange | null => {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const req = record.request;
  if (!req || typeof req !== "object") return null;
  const reqRecord = req as Record<string, unknown>;
  if (typeof reqRecord.method !== "string" || typeof reqRecord.url !== "string")
    return null;

  const postData = reqRecord.postData as Record<string, unknown> | undefined;
  const reqBody =
    typeof reqRecord.body === "string"
      ? reqRecord.body
      : typeof postData?.text === "string"
        ? postData.text
        : "";

  let response: CapturedResponse | undefined;
  if (record.response && typeof record.response === "object") {
    const resRecord = record.response as Record<string, unknown>;
    if (typeof resRecord.status === "number") {
      const content = resRecord.content as Record<string, unknown> | undefined;
      const body =
        typeof resRecord.body === "string"
          ? resRecord.body
          : decodeHarContentText(content);
      const rawVersion =
        typeof resRecord.http_version === "string"
          ? resRecord.http_version
          : typeof resRecord.httpVersion === "string"
            ? resRecord.httpVersion
            : undefined;
      const reason =
        typeof resRecord.reason === "string"
          ? resRecord.reason
          : typeof resRecord.statusText === "string"
            ? resRecord.statusText
            : undefined;
      response = {
        ...(rawVersion && { httpVersion: rawVersion }),
        status: resRecord.status,
        ...(reason && { reason }),
        headers: parseJsonHeaders(resRecord.headers),
        body,
      };
    }
  }

  return {
    method: reqRecord.method,
    target: reqRecord.url,
    headers: parseJsonHeaders(reqRecord.headers),
    body: reqBody,
    response,
  };
};

const parseJsonExchanges = (content: string): CapturedExchange[] => {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const candidates: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        (parsed as Record<string, unknown>).log &&
        typeof (parsed as Record<string, unknown>).log === "object" &&
        Array.isArray(
          ((parsed as Record<string, unknown>).log as Record<string, unknown>)
            .entries,
        )
      ? (((parsed as Record<string, unknown>).log as Record<string, unknown>)
          .entries as unknown[])
      : [parsed];
  requireAtMost(candidates.length, MAX_CAPTURE_EXCHANGES);
  return candidates.flatMap((entry) => {
    const exchange = toJsonExchange(entry);
    return exchange ? [exchange] : [];
  });
};

const normalizeHeaders = (
  headers: readonly CapturedHeader[],
): CapturedHeader[] =>
  headers.map(([name, value]) => [name, normalizeNewlines(value)] as const);

/**
 * Normalizes the newlines of every value a step compares by content, once per
 * capture rather than once per comparison. Framing was already decided on the
 * raw bytes.
 */
const normalizeExchange = (exchange: CapturedExchange): CapturedExchange => ({
  ...exchange,
  headers: normalizeHeaders(exchange.headers),
  body: exchange.body === null ? null : normalizeNewlines(exchange.body),
  ...(exchange.response && {
    response: {
      ...exchange.response,
      headers: normalizeHeaders(exchange.response.headers),
      body:
        exchange.response.body === null
          ? null
          : normalizeNewlines(exchange.response.body),
    },
  }),
});

/**
 * A capture file parsed once for every step of a report.
 * - `exchanges`: the exchanges the file holds.
 * - `unreadable`: empty, binary, or not text, so it cannot contain any step.
 * - `unverifiable`: past a structure or work limit, so it might contain a
 *   step but cannot show whether it does.
 */
export type ParsedCapture =
  | { kind: "exchanges"; exchanges: readonly CapturedExchange[] }
  | { kind: "unreadable" }
  | { kind: "unverifiable" };

export const UNREADABLE_CAPTURE: ParsedCapture = { kind: "unreadable" };
const UNVERIFIABLE_CAPTURE: ParsedCapture = { kind: "unverifiable" };

export const parseCapture = (
  content: string | Uint8Array,
  budget: CaptureVerificationBudget,
): ParsedCapture => {
  if (!content.length) return UNREADABLE_CAPTURE;
  const bytes =
    typeof content === "string"
      ? Buffer.from(content)
      : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (bytes.includes(0)) return UNREADABLE_CAPTURE;
  try {
    // Parsing and newline normalization each read the capture about once.
    charge(budget, 2 * bytes.length);
    let exchanges = parseRawHttpExchanges(bytes);
    if (exchanges.length === 0)
      exchanges = parseJsonExchanges(utf8.decode(bytes));
    return { kind: "exchanges", exchanges: exchanges.map(normalizeExchange) };
  } catch (error) {
    // A binary or malformed text capture cannot verify a step.
    if (error instanceof TypeError) return UNREADABLE_CAPTURE;
    if (error instanceof CaptureLimitExceeded) return UNVERIFIABLE_CAPTURE;
    throw error;
  }
};

/**
 * Checks whether a parsed capture contains the step's exchange: its request
 * method, raw URL target/authority, provided request headers, request body
 * (when given), and, whenever the step includes a response, a matching
 * response in the same captured exchange. Returns `unverifiable` when the
 * capture or the report's work budget is past its limit.
 */
export const matchCaptureStep = (
  capture: ParsedCapture,
  step: CaptureStepExpectation,
  budget: CaptureVerificationBudget,
): "match" | "no_match" | "unverifiable" => {
  if (capture.kind !== "exchanges") {
    return capture.kind === "unreadable" ? "no_match" : "unverifiable";
  }
  try {
    return capture.exchanges.some(
      (exchange) =>
        requestMatchesExchange(exchange, step.request, budget) &&
        (!step.response ||
          responseMatchesExchange(exchange.response, step.response, budget)),
    )
      ? "match"
      : "no_match";
  } catch (error) {
    if (error instanceof CaptureLimitExceeded) return "unverifiable";
    throw error;
  }
};

/**
 * Verifies one step against one saved capture file with a fresh work budget.
 * Fails closed: a capture past a limit does not verify the step.
 */
export const captureContainsStepExchange = (
  content: string | Uint8Array,
  step: { request?: BountyRequest; response?: BountyResponse },
): boolean => {
  const expected = compileCaptureStep(step);
  if (!expected) return false;
  const budget = createCaptureVerificationBudget();
  return (
    matchCaptureStep(parseCapture(content, budget), expected, budget) ===
    "match"
  );
};
