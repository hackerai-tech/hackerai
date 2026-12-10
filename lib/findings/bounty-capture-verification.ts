import { evidenceFilePath } from "@/lib/ai/subagents/evidence-references";
import type {
  BountyHeader,
  BountyRequest,
  BountyResponse,
} from "./bounty-report";

/** Bounded read limit for saved capture files during compose-time verification. */
export const MAX_CAPTURE_FILE_BYTES = 2 * 1024 * 1024;
export const CAPTURE_READ_TIMEOUT_MS = 10_000;

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const TRAVERSAL_SEGMENT = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const PLACEHOLDER_TOKEN = /<[A-Z][A-Z0-9_]{0,63}>/g;
const REQUEST_LINE =
  /^([A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,19})[ \t]+(\S+)[ \t]+HTTP\/(1\.[01]|2(?:\.0)?)[ \t]*$/;
const RESPONSE_STATUS_LINE = /^(HTTP\/1\.[01])[ \t]+(\d{3})(?:[ \t]+(.*))?$/;
const HEADER_LINE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+):[ \t]*(.*)$/;

type CapturedHeader = readonly [name: string, value: string];

type CapturedResponse = {
  httpVersion?: string;
  status: number;
  reason?: string;
  headers: readonly CapturedHeader[];
  body: string;
};

type CapturedExchange = {
  method: string;
  target: string;
  headers: readonly CapturedHeader[];
  body: string;
  response?: CapturedResponse;
};

const normalizeNewlines = (value: string) => value.replace(/\r\n?|\n/g, "\n");

const safeEvidencePath = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  if (TRAVERSAL_SEGMENT.test(trimmed)) return null;
  const resolved = evidenceFilePath(trimmed);
  if (!resolved || CONTROL_CHARS.test(resolved)) return null;
  if (TRAVERSAL_SEGMENT.test(resolved)) return null;
  return resolved;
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
 * Matches `needle` inside `haystack`, allowing Agent placeholders such as
 * `<USER_A_SESSION>` to stand in for non-empty captured text while requiring
 * every literal segment to appear in order.
 */
const matchesWithPlaceholders = (
  haystackRaw: string,
  needleRaw: string,
): boolean => {
  const haystack = normalizeNewlines(haystackRaw);
  const needle = normalizeNewlines(needleRaw).trim();
  if (!needle) return true;
  const segments = needle.split(PLACEHOLDER_TOKEN);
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

const decodePlaceholderEscapes = (value: string) =>
  value.replace(/%3[Cc]([A-Z][A-Z0-9_]{0,63})%3[Ee]/g, "<$1>");

const matchesAnchoredWithPlaceholders = (
  haystackRaw: string,
  needleRaw: string,
  allowSemicolonParams = false,
): boolean => {
  const haystack = normalizeNewlines(haystackRaw).trim();
  const needle = normalizeNewlines(needleRaw).trim();
  const segments = needle.split(PLACEHOLDER_TOKEN);
  if (segments.length === 1) {
    if (haystack === needle) return true;
    return (
      needle.length > 0 &&
      allowSemicolonParams &&
      haystack.startsWith(`${needle};`)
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
    return haystack.indexOf(`${last};`, cursor + 1) >= cursor + 1;
  }
  return false;
};

const targetMatches = (capturedTarget: string, expectedTarget: string) => {
  const decodedExpected = decodePlaceholderEscapes(expectedTarget);
  return matchesAnchoredWithPlaceholders(capturedTarget, decodedExpected);
};

const hasPlaceholder = (value: string | undefined): boolean => {
  if (!value) return false;
  PLACEHOLDER_TOKEN.lastIndex = 0;
  const matched = PLACEHOLDER_TOKEN.test(value);
  PLACEHOLDER_TOKEN.lastIndex = 0;
  return matched;
};

const headersMatch = (
  capturedHeaders: readonly CapturedHeader[],
  expectedHeaders: readonly BountyHeader[],
  bodyHasPlaceholders: boolean,
): boolean => {
  for (const [rawName, rawValue] of expectedHeaders) {
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    // Content-Length changes when a secret in the body is replaced by a placeholder.
    if (name === "content-length" && bodyHasPlaceholders) continue;
    const matched = capturedHeaders.some(
      ([capturedName, capturedValue]) =>
        capturedName === name &&
        matchesAnchoredWithPlaceholders(capturedValue, rawValue, true),
    );
    if (!matched) return false;
  }
  return true;
};

const requestMatchesExchange = (
  exchange: CapturedExchange,
  request: BountyRequest,
): boolean => {
  const expectedMethod = request.method.trim().toUpperCase();
  if (!expectedMethod || exchange.method.toUpperCase() !== expectedMethod) {
    return false;
  }
  let expectedUrl: URL;
  try {
    expectedUrl = new URL(request.url.trim());
  } catch {
    return false;
  }
  if (expectedUrl.protocol !== "http:" && expectedUrl.protocol !== "https:") {
    return false;
  }
  const expectedTarget = expectedUrl.pathname + expectedUrl.search;

  if (/^https?:\/\//i.test(exchange.target)) {
    let capturedUrl: URL;
    try {
      capturedUrl = new URL(exchange.target);
    } catch {
      return false;
    }
    if (
      capturedUrl.protocol !== expectedUrl.protocol ||
      capturedUrl.host.toLowerCase() !== expectedUrl.host.toLowerCase() ||
      !targetMatches(capturedUrl.pathname + capturedUrl.search, expectedTarget)
    ) {
      return false;
    }
  } else {
    if (!targetMatches(exchange.target, expectedTarget)) return false;
    const hostHeader = exchange.headers.find(([name]) => name === "host")?.[1];
    if (!hostHeader || !hostMatchesUrl(hostHeader, expectedUrl)) return false;
  }

  if (
    !headersMatch(
      exchange.headers,
      request.headers,
      hasPlaceholder(request.body),
    )
  ) {
    return false;
  }

  if (request.body && request.body.trim().length > 0) {
    if (!matchesWithPlaceholders(exchange.body, request.body)) return false;
  }
  return true;
};

const responseMatchesExchange = (
  captured: CapturedResponse | undefined,
  expected: BountyResponse,
): boolean => {
  if (!captured) return false;
  if (captured.status !== expected.status) return false;
  const expectedVersion = expected.http_version ?? "HTTP/1.1";
  if (
    captured.httpVersion &&
    captured.httpVersion.toUpperCase() !== expectedVersion
  ) {
    return false;
  }
  if (
    expected.reason?.trim() &&
    captured.reason?.trim() &&
    captured.reason.trim().toLowerCase() !==
      expected.reason.trim().toLowerCase()
  ) {
    return false;
  }

  if (
    !headersMatch(
      captured.headers,
      expected.headers,
      hasPlaceholder(expected.body),
    )
  ) {
    return false;
  }

  if (expected.body && expected.body.trim().length > 0) {
    if (!matchesWithPlaceholders(captured.body, expected.body)) return false;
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

const parseRawHttpExchanges = (content: string): CapturedExchange[] => {
  const lines = normalizeNewlines(content).split("\n");
  const exchanges: CapturedExchange[] = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].startsWith("* ")) {
      i++;
      continue;
    }
    const req = matchRequestLine(lines[i]);
    if (!req) {
      i++;
      continue;
    }
    i++;

    const headers: CapturedHeader[] = [];
    while (i < lines.length) {
      if (lines[i].startsWith("* ")) {
        i++;
        continue;
      }
      if (req.isCurl) {
        const text = stripCurlDirection(lines[i], "> ");
        if (text === null) break;
        if (text.trim() === "") {
          i++;
          break;
        }
        const header = text.match(HEADER_LINE);
        if (!header) break;
        headers.push([header[1].toLowerCase(), header[2].trim()]);
        i++;
      } else {
        if (lines[i].trim() === "") {
          i++;
          break;
        }
        if (matchRequestLine(lines[i]) || matchResponseStatusLine(lines[i])) {
          break;
        }
        const header = lines[i].match(HEADER_LINE);
        if (!header) break;
        headers.push([header[1].toLowerCase(), header[2].trim()]);
        i++;
      }
    }

    const requestBodyLines: string[] = [];
    let resStart: ReturnType<typeof matchResponseStatusLine> = null;
    while (i < lines.length) {
      if (req.isCurl && lines[i].startsWith("* ")) {
        i++;
        continue;
      }
      const nextRes = matchResponseStatusLine(lines[i]);
      if (nextRes) {
        resStart = nextRes;
        break;
      }
      if (matchRequestLine(lines[i])) break;
      requestBodyLines.push(lines[i]);
      i++;
    }
    while (
      requestBodyLines.length > 0 &&
      requestBodyLines[requestBodyLines.length - 1].trim() === ""
    ) {
      requestBodyLines.pop();
    }

    let response: CapturedResponse | undefined;
    if (resStart) {
      // Skip 1xx interim responses (e.g. 100 Continue) when followed by the final status line.
      let statusLine = resStart;
      i++;
      let responseHeaders: CapturedHeader[] = [];
      while (true) {
        responseHeaders = [];
        while (i < lines.length) {
          if (statusLine.isCurl && lines[i].startsWith("* ")) {
            i++;
            continue;
          }
          if (statusLine.isCurl) {
            const text = stripCurlDirection(lines[i], "< ");
            if (text === null) break;
            if (text.trim() === "") {
              i++;
              break;
            }
            const header = text.match(HEADER_LINE);
            if (!header) break;
            responseHeaders.push([header[1].toLowerCase(), header[2].trim()]);
            i++;
          } else {
            if (lines[i].trim() === "") {
              i++;
              break;
            }
            if (matchRequestLine(lines[i])) break;
            const header = lines[i].match(HEADER_LINE);
            if (!header) break;
            responseHeaders.push([header[1].toLowerCase(), header[2].trim()]);
            i++;
          }
        }
        if (
          statusLine.status >= 100 &&
          statusLine.status < 200 &&
          i < lines.length
        ) {
          const nextStatus = matchResponseStatusLine(lines[i]);
          if (nextStatus) {
            statusLine = nextStatus;
            i++;
            continue;
          }
        }
        break;
      }

      const responseBodyLines: string[] = [];
      while (i < lines.length) {
        if (matchRequestLine(lines[i])) break;
        if (statusLine.isCurl && lines[i].startsWith("* ")) {
          i++;
          continue;
        }
        responseBodyLines.push(lines[i]);
        i++;
      }
      response = {
        httpVersion: statusLine.httpVersion,
        status: statusLine.status,
        reason: statusLine.reason,
        headers: responseHeaders,
        body: responseBodyLines.join("\n"),
      };
    }

    exchanges.push({
      method: req.method,
      target: req.target,
      headers,
      body: requestBodyLines.join("\n"),
      response,
    });
  }

  return exchanges;
};

const parseJsonHeaders = (value: unknown): CapturedHeader[] => {
  if (Array.isArray(value)) {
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
    return Object.entries(value as Record<string, unknown>).flatMap(
      ([name, headerValue]) =>
        typeof headerValue === "string"
          ? [[name.toLowerCase(), headerValue] as const]
          : [],
    );
  }
  return [];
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
          : typeof content?.text === "string"
            ? content.text
            : "";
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
  return candidates.flatMap((entry) => {
    const exchange = toJsonExchange(entry);
    return exchange ? [exchange] : [];
  });
};

/**
 * Verifies that a saved capture file actually contains the step's exchange:
 * its request method and URL (plus request body when given) and, whenever the
 * step includes a response, a matching response in the same captured exchange.
 */
export const captureContainsStepExchange = (
  content: string,
  step: { request?: BountyRequest; response?: BountyResponse },
): boolean => {
  if (!step.request || !content || content.includes("\0")) return false;
  const exchanges = [
    ...parseRawHttpExchanges(content),
    ...parseJsonExchanges(content),
  ];
  return exchanges.some(
    (exchange) =>
      requestMatchesExchange(exchange, step.request!) &&
      (!step.response ||
        responseMatchesExchange(exchange.response, step.response)),
  );
};
