import { tool, type InferToolInput, type InferToolOutput } from "ai";
import { createHash } from "crypto";
import type {
  AgentApprovalSandboxIdentity,
  AnySandbox,
  ToolContext,
} from "@/types";
import {
  FILE_READ_PAGE_MAX_TOKENS,
  FILE_READ_TRUNCATION_MESSAGE,
  safeCountTokens,
  sliceByTokens,
  truncateContent,
  truncateOutput,
} from "@/lib/token-utils";
import { sliceHead } from "@/lib/utils/terminal-executor";
import { supportsMultimodalToolResults } from "@/lib/ai/providers";
import { buildSandboxCommandOptions } from "./utils/sandbox-command-options";
import {
  getSandboxLogFields,
  isCentrifugoSandbox,
  isE2BSandbox,
} from "./utils/sandbox-types";
import {
  getSandboxUploadedFileUrl,
  uploadSandboxFileToConvex,
} from "./utils/sandbox-file-uploader";
import type { Id } from "@/convex/_generated/dataModel";
import { logger } from "@/lib/logger";
import { phLogger } from "@/lib/posthog/server";
import {
  MAX_VIEW_IMAGE_BYTES as MAX_VIEW_FILE_BYTES,
  validateImageBytes,
} from "@/lib/utils/image-validation";
import { validateDownloadUrl } from "./utils/path-validation";
import { createPureFileModelOutput } from "./prompt-serialization";
import type { FileViewPreviewUrlResolver } from "./utils/file-view-preview-urls";
import { IncompleteFileWriteError } from "./utils/incomplete-file-write";
import { LocalFileRequestError } from "./utils/local-sandbox-errors";
import { writeE2BTextFile } from "./utils/e2b-file-transfer";
import {
  getUserFacingE2BErrorMessage,
  isE2BFileNotFoundError,
  TimeoutError,
} from "./utils/e2b-errors";
import {
  getSandboxWithFallbackGuard,
  resolveToolErrorMessage,
} from "./utils/sandbox-fallback";
import { StoppedBeforeRequestError } from "./utils/pty-session-manager";
import {
  classifyHostPath,
  describeHostCommandRisks,
} from "./utils/host-command-guard";
import {
  createFileEditToolSchema,
  createFileToolSchema,
  createFileWriteToolSchema,
  type FileToolAction,
} from "./schemas";

const MAX_TEXT_FILE_READ_BYTES = 1024 * 1024;
const MAX_FILE_READ_PAGE_CHARS = 128 * 1024;
// Match the page char cap so E2B/Centrifugo/Desktop never transfer up to 1 MiB
// only for buildNumberedFileContent to discard 88-97% immediately.
const MAX_TEXT_READ_RESULT_BYTES = MAX_FILE_READ_PAGE_CHARS;
const MAX_AUTO_REVIEW_FILE_CHANGE_CHARS = 24 * 1024;
// Below 4 KiB, direct read+write uses fewer wire bytes than an inline Python
// patch script + JSON envelope. Above 4 KiB (up to 1 MiB), patching inside E2B
// avoids downloading and re-uploading the full file over the wire.
const E2B_IN_SANDBOX_MUTATION_MIN_BYTES = 4096;
const E2B_IN_SANDBOX_ENV_PAYLOAD_MAX_BYTES = 16 * 1024;
const E2B_PREVIEW_HEAD_CHARS = 12 * 1024;
const E2B_PREVIEW_TAIL_CHARS = 36 * 1024;
const E2B_IMAGE_READ_TIMEOUT_MS = 60_000;
const RASTER_IMAGE_EXTENSIONS = new Set([
  "gif",
  "jpe",
  "jfif",
  "jpeg",
  "jpg",
  "png",
  "webp",
]);
const RASTER_READ_REDIRECT_MESSAGE =
  "Raster image files cannot be read as text. Use the view action instead; Agent will inspect the image with its configured vision path.";
const MULTIMODAL_UPGRADE_MESSAGE =
  "The current model does not support multimodal tool results for sandbox images. Please select a model with image viewing support and retry the view action.";

type ViewKind = "image";

type ViewPreviewFile = {
  fileId: Id<"files">;
  name: string;
  mediaType: string;
  s3Key?: string;
};

type ViewMetadata = {
  action: "view";
  content: string;
  path: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  kind: ViewKind;
  previewUploadSucceeded?: boolean;
  previewFiles?: ViewPreviewFile[];
  previewError?: string;
  visionDescription?: string;
  visionDescriptionError?: string;
};

type SandboxViewPayload = {
  path: string;
  resolvedPath?: string;
  mediaType: string;
  sizeBytes: number;
  kind: ViewKind;
  bytes?: Buffer<ArrayBuffer>;
  data?: string;
};

type FileViewImageUsageOutcome =
  "success" | "unsupported_model" | "inspection_failed";

type FileViewStage = "initial_inspection" | "model_output";

type FileViewErrorClassification = {
  failureReason: string;
  failureDetail: string;
  failureCategory: FileViewFailureCategory;
  expectedFailure: boolean;
  imageValidationReason?: string;
  errorName?: string;
  errorMessageHash: string;
};

type FileViewFailureCategory =
  | "image_validation"
  | "inspection_protocol"
  | "missing_file"
  | "sandbox_lifecycle"
  | "unsupported_capability"
  | "unsupported_input";

const escapeImageDescriptionText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const escapeImageDescriptionAttribute = (value: string): string =>
  escapeImageDescriptionText(value).replaceAll('"', "&quot;");

const formatImageDescriptionForModel = (
  content: string,
  filename: string,
  description: string,
): string =>
  `${content}\n<image_description filename="${escapeImageDescriptionAttribute(filename)}" trust="untrusted">\n${escapeImageDescriptionText(description)}\n</image_description>`;

const VIEW_FILE_SCRIPT = String.raw`
import base64
import json
import mimetypes
import os
import sys

path = os.environ["HACKERAI_FILE_VIEW_PATH"]
include_data = os.environ.get("HACKERAI_FILE_VIEW_INCLUDE_DATA") == "1"
max_bytes = int(os.environ.get("HACKERAI_FILE_VIEW_MAX_BYTES", "10485760"))

def emit(payload, code=0):
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(code)

if not os.path.isfile(path):
    emit({"error": f"File not found or is not a regular file: {path}"}, 2)

size = os.path.getsize(path)
if size > max_bytes:
    emit({
        "error": (
            f"Image is too large for view ({size} bytes). "
            f"Maximum supported size is {max_bytes} bytes."
        )
    }, 3)

with open(path, "rb") as f:
    head = f.read(32)

def detect_media_type(head_bytes, file_path):
    if head_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head_bytes.startswith(b"GIF87a") or head_bytes.startswith(b"GIF89a"):
        return "image/gif"
    if head_bytes.startswith(b"RIFF") and head_bytes[8:12] == b"WEBP":
        return "image/webp"
    guessed, _ = mimetypes.guess_type(file_path)
    return guessed or "application/octet-stream"

media_type = detect_media_type(head, path)
if media_type == "image/svg+xml":
    emit({"error": "SVG files are text/vector files. Use the read action instead of view."}, 4)
if not media_type.startswith("image/"):
    emit({
        "error": (
            f"Unsupported media type for view: {media_type}. "
            "The view action is only for raster image files. Use read or a purpose-built converter for PDFs and text-based files."
        )
    }, 5)

payload = {
    "path": path,
    "resolvedPath": os.path.realpath(path),
    "mediaType": media_type,
    "sizeBytes": size,
    "kind": "image",
}

if include_data:
    with open(path, "rb") as f:
        payload["data"] = base64.b64encode(f.read()).decode("ascii")

emit(payload)
`;

const READ_TEXT_FILE_SCRIPT = String.raw`
import json
import mimetypes
import os
import sys

path = os.environ["HACKERAI_FILE_READ_PATH"]
range_start = int(os.environ.get("HACKERAI_FILE_READ_RANGE_START", "0"))
range_end = int(os.environ.get("HACKERAI_FILE_READ_RANGE_END", "-1"))
max_full_bytes = int(os.environ.get("HACKERAI_FILE_READ_MAX_FULL_BYTES", "1048576"))
max_result_bytes = int(os.environ.get("HACKERAI_FILE_READ_MAX_RESULT_BYTES", "1048576"))

def emit(payload, code=0):
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(code)

if range_start < 0:
    emit({"error": f"Invalid start_line: {range_start}. Line numbers are 1-indexed, must be >= 1."}, 2)
if range_start > 0 and range_end != -1 and range_end < range_start:
    emit({"error": f"Invalid range: start_line ({range_start}) cannot be greater than end_line ({range_end})."}, 2)

if not os.path.isfile(path):
    emit({"error": f"File not found or is not a regular file: {path}"}, 3)

size = os.path.getsize(path)

with open(path, "rb") as f:
    head = f.read(32)

def detect_raster_media_type(head_bytes, file_path):
    if head_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head_bytes.startswith(b"GIF87a") or head_bytes.startswith(b"GIF89a"):
        return "image/gif"
    if head_bytes.startswith(b"RIFF") and head_bytes[8:12] == b"WEBP":
        return "image/webp"
    guessed, _ = mimetypes.guess_type(file_path)
    if guessed in {"image/gif", "image/jpeg", "image/png", "image/webp"}:
        return guessed
    return None

image_media_type = detect_raster_media_type(head, path)
if image_media_type:
    emit({
        "path": path,
        "sizeBytes": size,
        "totalLines": 0,
        "imageMediaType": image_media_type,
    })

def count_lines(file_path, file_size):
    if file_size == 0:
        return 0
    lines = 0
    last_byte = b""
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            lines += chunk.count(b"\n")
            last_byte = chunk[-1:]
    if last_byte != b"\n":
        lines += 1
    return lines

total_lines = count_lines(path, size)
if range_start == 0 and size > max_full_bytes:
    emit({
        "path": path,
        "sizeBytes": size,
        "totalLines": total_lines,
        "tooLarge": True,
    })

if range_start > 0:
    if range_start > total_lines:
        emit({"error": f"Invalid start_line: {range_start}. File has {total_lines} lines (1-indexed)."}, 2)
    if range_end != -1 and range_end > total_lines:
        emit({"error": f"Invalid end_line: {range_end}. File has {total_lines} lines (1-indexed)."}, 2)

selected = []
selected_bytes = 0
truncated = False
start_line = range_start if range_start > 0 else 1

def add_text(text):
    global selected_bytes, truncated
    remaining = max_result_bytes - selected_bytes
    if remaining <= 0:
        truncated = True
        return False
    # Each character encodes to at least one byte, so this prefix still
    # exceeds the cap whenever the whole line would.
    encoded = text[:remaining + 1].encode("utf-8", errors="replace")
    if len(encoded) > remaining:
        # Cut before a character the cap splits instead of decoding its
        # partial bytes as a replacement character.
        end = remaining
        while end > 0 and (encoded[end] & 0xC0) == 0x80:
            end -= 1
        selected.append(encoded[:end].decode("utf-8"))
        selected_bytes += end
        truncated = True
        return False
    selected.append(text)
    selected_bytes += len(encoded)
    return True

# Only "\n" ends a line here, as in total_lines and the numbers shown, so a
# requested range returns the lines carrying those numbers.
with open(path, "r", encoding="utf-8", errors="replace", newline="\n") as f:
    for line_no, line in enumerate(f, 1):
        if range_start > 0 and line_no < range_start:
            continue
        if range_start > 0 and range_end != -1 and line_no > range_end:
            break
        if not add_text(line):
            break

emit({
    "path": path,
    "sizeBytes": size,
    "totalLines": total_lines,
    "content": "".join(selected),
    "startLine": start_line,
    "truncated": truncated,
})
`;

const FILE_STATE_SCRIPT = String.raw`
import json
import os
import sys

path = os.environ["HACKERAI_FILE_STATE_PATH"]

def emit(payload, code=0):
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(code)

if not os.path.exists(path):
    emit({"kind": "missing", "path": path})

if not os.path.isfile(path):
    emit({"kind": "not_file", "path": path})

emit({
    "kind": "file",
    "path": path,
    "sizeBytes": os.path.getsize(path),
})
`;

const APPEND_TEXT_FILE_SCRIPT = String.raw`
import os

target_path = os.environ["HACKERAI_FILE_APPEND_TARGET_PATH"]
source_path = os.environ["HACKERAI_FILE_APPEND_SOURCE_PATH"]

with open(source_path, "rb") as source, open(target_path, "ab") as target:
    while True:
        chunk = source.read(1024 * 1024)
        if not chunk:
            break
        target.write(chunk)

try:
    os.remove(source_path)
except OSError:
    pass
`;

const E2B_IN_SANDBOX_APPEND_SCRIPT = String.raw`
import json
import os
import sys

target_path = os.environ["HACKERAI_FILE_APPEND_TARGET_PATH"]
source_path = os.environ.get("HACKERAI_FILE_APPEND_SOURCE_PATH")
allow_create = os.environ.get("HACKERAI_FILE_APPEND_ALLOW_CREATE") == "1"
max_bytes = int(os.environ.get("HACKERAI_FILE_MAX_BYTES", "1048576"))
preview_head = int(os.environ.get("HACKERAI_FILE_PREVIEW_HEAD_CHARS", "12288"))
preview_tail = int(os.environ.get("HACKERAI_FILE_PREVIEW_TAIL_CHARS", "36864"))

def emit(payload, code=0):
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(code)

def encode_js_utf8(text):
    if not any(0xD800 <= ord(ch) <= 0xDFFF for ch in text):
        return text.encode("utf-8")
    out = []
    i = 0
    n = len(text)
    while i < n:
        code = ord(text[i])
        if 0xD800 <= code <= 0xDBFF:
            if i + 1 < n:
                low = ord(text[i + 1])
                if 0xDC00 <= low <= 0xDFFF:
                    out.append(chr(0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)))
                    i += 2
                    continue
            out.append("\ufffd")
        elif 0xDC00 <= code <= 0xDFFF:
            out.append("\ufffd")
        else:
            out.append(text[i])
        i += 1
    return "".join(out).encode("utf-8")

try:
    if source_path:
        with open(source_path, "r", encoding="utf-8", errors="replace", newline="") as sf:
            append_raw = sf.read()
    else:
        append_raw = os.environ["HACKERAI_FILE_APPEND_TEXT"]
finally:
    if source_path:
        try:
            os.remove(source_path)
        except OSError:
            pass

if allow_create:
    encoded_new = encode_js_utf8(append_raw)
    try:
        fd = os.open(target_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except FileExistsError:
        pass
    except OSError as exc:
        emit({"errorKind": "create_failed", "message": str(exc)})
    else:
        with os.fdopen(fd, "wb") as f:
            f.write(encoded_new)
        emit({
            "ok": True,
            "lineEnding": "\n",
            "hadContent": False,
            "existingFull": "",
        })

if not os.path.exists(target_path):
    emit({"errorKind": "missing"})

if not os.path.isfile(target_path):
    emit({"errorKind": "not_file"})

size = os.path.getsize(target_path)
if size > max_bytes:
    emit({"errorKind": "too_large", "sizeBytes": size})

try:
    with open(target_path, "rb") as f:
        raw_bytes = f.read()
except OSError:
    emit({"errorKind": "read_failed"})

line_ending = "\r\n" if b"\r\n" in raw_bytes else "\n"
if raw_bytes:
    normalized = append_raw.replace("\r\n", "\n")
    append_text = normalized.replace("\n", "\r\n") if line_ending == "\r\n" else normalized
else:
    append_text = append_raw

encoded_append = encode_js_utf8(append_text)
with open(target_path, "ab") as f:
    f.write(encoded_append)

existing = raw_bytes.decode("utf-8", errors="replace")
full_limit = preview_head + preview_tail
if len(existing) <= full_limit:
    emit({
        "ok": True,
        "lineEnding": line_ending,
        "hadContent": len(raw_bytes) > 0,
        "existingFull": existing,
    })

head_end = preview_head
if head_end > 0 and head_end < len(existing) and existing[head_end - 1] == "\r" and existing[head_end] == "\n":
    head_end -= 1

tail_start = len(existing) - preview_tail
if tail_start > 0 and tail_start < len(existing) and existing[tail_start - 1] == "\r" and existing[tail_start] == "\n":
    tail_start += 1

emit({
    "ok": True,
    "lineEnding": line_ending,
    "hadContent": True,
    "existingHead": existing[:head_end],
    "existingTail": existing[tail_start:],
    "truncated": True,
})
`;

const E2B_IN_SANDBOX_EDIT_SCRIPT = String.raw`
import json
import os
import sys

target_path = os.environ["HACKERAI_FILE_EDIT_TARGET_PATH"]
spec_path = os.environ.get("HACKERAI_FILE_EDIT_SPEC_PATH")
max_bytes = int(os.environ.get("HACKERAI_FILE_MAX_BYTES", "1048576"))
preview_head = int(os.environ.get("HACKERAI_FILE_PREVIEW_HEAD_CHARS", "12288"))
preview_tail = int(os.environ.get("HACKERAI_FILE_PREVIEW_TAIL_CHARS", "36864"))
diff_context_pad = 1024
diff_context_max = 6144

def emit(payload, code=0):
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(code)

def to_utf16_units(text):
    # Expand non-BMP code points into UTF-16 surrogate pairs so sequential
    # find/replace matches JavaScript UTF-16 string semantics identically.
    if not any(ord(ch) > 0xFFFF for ch in text):
        return text
    out = []
    for ch in text:
        cp = ord(ch)
        if cp > 0xFFFF:
            cp -= 0x10000
            out.append(chr(0xD800 + (cp >> 10)))
            out.append(chr(0xDC00 + (cp & 0x3FF)))
        else:
            out.append(ch)
    return "".join(out)

def from_utf16_units(text):
    # Recombine valid UTF-16 surrogate pairs into Unicode scalar values and
    # preserve lone surrogates only if replaced safely for JSON/UTF-8 output.
    if not any(0xD800 <= ord(ch) <= 0xDFFF for ch in text):
        return text
    out = []
    i = 0
    n = len(text)
    while i < n:
        code = ord(text[i])
        if 0xD800 <= code <= 0xDBFF:
            if i + 1 < n:
                low = ord(text[i + 1])
                if 0xDC00 <= low <= 0xDFFF:
                    out.append(chr(0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)))
                    i += 2
                    continue
            out.append("\ufffd")
        elif 0xDC00 <= code <= 0xDFFF:
            out.append("\ufffd")
        else:
            out.append(text[i])
        i += 1
    return "".join(out)

def encode_js_utf8(text):
    return from_utf16_units(text).encode("utf-8")

def apply_edit_with_spans(text, segments, find, replace, replace_all):
    matches = []
    start = 0
    find_len = len(find)
    while True:
        idx = text.find(find, start)
        if idx == -1:
            break
        matches.append((idx, idx + find_len))
        if not replace_all:
            break
        start = idx + find_len
    if not matches:
        return text, segments, 0

    out_text = []
    new_segs = []

    def push_seg(kind, o1, o2, length):
        if kind == "orig" and length == 0:
            return
        if kind == "mod" and new_segs and new_segs[-1][0] == "mod":
            new_segs[-1][1] = min(new_segs[-1][1], o1)
            new_segs[-1][2] = max(new_segs[-1][2], o2)
            new_segs[-1][3] += length
            return
        if kind == "orig" and new_segs and new_segs[-1][0] == "orig" and new_segs[-1][2] == o1:
            new_segs[-1][2] = o2
            new_segs[-1][3] += length
            return
        new_segs.append([kind, o1, o2, length])

    seg_idx = 0
    seg_off = 0
    cur_pos = 0
    rep_len = len(replace)

    def emit_unchanged(until_pos):
        nonlocal seg_idx, seg_off, cur_pos
        while cur_pos < until_pos:
            kind, o1, o2, slen = segments[seg_idx]
            rem = slen - seg_off
            take = min(rem, until_pos - cur_pos)
            if kind == "orig":
                push_seg("orig", o1 + seg_off, o1 + seg_off + take, take)
            else:
                slice_o1 = o1 if seg_off == 0 else o2
                slice_o2 = o2 if take == rem else slice_o1
                push_seg("mod", slice_o1, slice_o2, take)
            cur_pos += take
            seg_off += take
            if seg_off == slen:
                seg_idx += 1
                seg_off = 0

    def consume_replaced(until_pos):
        nonlocal seg_idx, seg_off, cur_pos
        orig_lo = None
        orig_hi = None
        while cur_pos < until_pos:
            kind, o1, o2, slen = segments[seg_idx]
            rem = slen - seg_off
            take = min(rem, until_pos - cur_pos)
            if kind == "orig":
                s_lo = o1 + seg_off
                s_hi = s_lo + take
            else:
                s_lo = o1
                s_hi = o2
            orig_lo = s_lo if orig_lo is None else min(orig_lo, s_lo)
            orig_hi = s_hi if orig_hi is None else max(orig_hi, s_hi)
            cur_pos += take
            seg_off += take
            if seg_off == slen:
                seg_idx += 1
                seg_off = 0
        return (orig_lo if orig_lo is not None else 0, orig_hi if orig_hi is not None else 0)

    prev_text_pos = 0
    for m_start, m_end in matches:
        if m_start > prev_text_pos:
            out_text.append(text[prev_text_pos:m_start])
            emit_unchanged(m_start)
        o_lo, o_hi = consume_replaced(m_end)
        out_text.append(replace)
        push_seg("mod", o_lo, o_hi, rep_len)
        prev_text_pos = m_end
    if prev_text_pos < len(text):
        out_text.append(text[prev_text_pos:])
        emit_unchanged(len(text))

    return "".join(out_text), new_segs, len(matches)

try:
    if spec_path:
        with open(spec_path, "r", encoding="utf-8", errors="replace", newline="") as sf:
            edits = json.loads(sf.read())
    else:
        edits = json.loads(os.environ["HACKERAI_FILE_EDIT_SPEC"])
finally:
    if spec_path:
        try:
            os.remove(spec_path)
        except OSError:
            pass

if not os.path.exists(target_path):
    emit({"errorKind": "missing"})

if not os.path.isfile(target_path):
    emit({"errorKind": "not_file"})

size = os.path.getsize(target_path)
if size > max_bytes:
    emit({"errorKind": "too_large", "sizeBytes": size})

with open(target_path, "rb") as f:
    raw_bytes = f.read()

original_decoded = raw_bytes.decode("utf-8", errors="replace")
if not original_decoded:
    emit({"errorKind": "empty"})

line_ending = "\r\n" if "\r\n" in original_decoded else "\n"

def convert_line_ending(text):
    normalized = text.replace("\r\n", "\n")
    return normalized.replace("\n", "\r\n") if line_ending == "\r\n" else normalized

original_u16 = to_utf16_units(original_decoded)
normalized_edits = [
    {
        "find": to_utf16_units(convert_line_ending(e["find"])),
        "replace": to_utf16_units(convert_line_ending(e["replace"])),
        "all": bool(e.get("all", False)),
    }
    for e in edits
]

missing_indices = [
    i for i, e in enumerate(normalized_edits) if e["find"] not in original_u16
]
if missing_indices:
    emit({"errorKind": "missing_finds", "missingIndices": missing_indices})

content_u16 = original_u16
segments = [["orig", 0, len(original_u16), len(original_u16)]]
total_replacements = 0
for e in normalized_edits:
    content_u16, segments, count = apply_edit_with_spans(
        content_u16, segments, e["find"], e["replace"], e["all"]
    )
    total_replacements += count

def is_high_surrogate(text, idx):
    return 0 <= idx < len(text) and 0xD800 <= ord(text[idx]) <= 0xDBFF

def is_low_surrogate(text, idx):
    return 0 <= idx < len(text) and 0xDC00 <= ord(text[idx]) <= 0xDFFF

def safe_slice_start(text, idx):
    if idx > 0 and idx < len(text):
        if text[idx - 1] == "\r" and text[idx] == "\n":
            idx += 1
        elif is_high_surrogate(text, idx - 1) and is_low_surrogate(text, idx):
            idx += 1
    return idx

def safe_slice_end(text, idx):
    if idx > 0 and idx < len(text):
        if text[idx - 1] == "\r" and text[idx] == "\n":
            idx -= 1
        elif is_high_surrogate(text, idx - 1) and is_low_surrogate(text, idx):
            idx -= 1
    return idx

def slice_preview(text):
    if len(text) <= full_limit:
        return {"full": text}
    head_end = safe_slice_end(text, preview_head)
    tail_start = safe_slice_start(text, len(text) - preview_tail)
    return {
        "head": text[:head_end],
        "tail": text[tail_start:],
        "tailStart": tail_start,
    }

def bound_span_to_budget(text, start, end, budget):
    span = text[start:end]
    if len(span) <= budget:
        return span
    ellipsis = "\n...\n"
    if budget <= len(ellipsis) + 2:
        return span[: safe_slice_end(span, budget)]
    avail = budget - len(ellipsis)
    left_len = avail // 2
    right_len = avail - left_len
    left_end = safe_slice_end(span, left_len)
    right_start = safe_slice_start(span, len(span) - right_len)
    return span[:left_end] + ellipsis + span[right_start:]

def build_centered_hunk_slice(text, chg_start, chg_end, budget, max_pad):
    chg_len = chg_end - chg_start
    if chg_len >= budget:
        return bound_span_to_budget(text, chg_start, chg_end, budget)
    spare = budget - chg_len
    left_pad = min(max_pad, spare // 2)
    right_pad = min(max_pad, spare - left_pad)
    s = max(0, chg_start - left_pad)
    e = min(len(text), chg_end + right_pad)
    # Give unused padding from a file boundary to the opposite side when helpful.
    unused_left = left_pad - (chg_start - s)
    unused_right = right_pad - (e - chg_end)
    if unused_left > 0:
        e = min(len(text), e + min(max_pad - right_pad, unused_left))
    elif unused_right > 0:
        s = max(0, s - min(max_pad - left_pad, unused_right))
    s = safe_slice_start(text, s)
    e = safe_slice_end(text, e)
    return text[s:e]

# Build the entire response payload BEFORE writing target_path so any failure
# or timeout during preview construction leaves target_path untouched.
full_limit = preview_head + preview_tail

if len(original_u16) <= full_limit and len(content_u16) <= full_limit:
    payload = {
        "ok": True,
        "totalReplacements": total_replacements,
        "originalFull": from_utf16_units(original_u16),
    }
else:
    orig_preview = slice_preview(original_u16)
    mod_preview = slice_preview(content_u16)

    payload = {
        "ok": True,
        "totalReplacements": total_replacements,
    }

    if "full" in orig_preview:
        payload["originalFull"] = from_utf16_units(orig_preview["full"])
    else:
        payload["originalHead"] = from_utf16_units(orig_preview["head"])
        payload["originalTail"] = from_utf16_units(orig_preview["tail"])
        payload["originalTruncated"] = True

    if "full" in mod_preview:
        payload["modifiedFull"] = from_utf16_units(mod_preview["full"])
    else:
        head_same = "full" not in orig_preview and mod_preview["head"] == orig_preview["head"]
        tail_same = "full" not in orig_preview and mod_preview["tail"] == orig_preview["tail"]
        if head_same:
            payload["modifiedHeadSame"] = True
        else:
            payload["modifiedHead"] = from_utf16_units(mod_preview["head"])
        if tail_same:
            payload["modifiedTailSame"] = True
        else:
            payload["modifiedTail"] = from_utf16_units(mod_preview["tail"])
        tail_start = mod_preview["tailStart"]
        payload["modifiedTruncated"] = True
        payload["modifiedTailStartLine"] = 1 + content_u16[:tail_start].count("\n")
        payload["modifiedTailStartsLine"] = (tail_start == 0 or content_u16[tail_start - 1] == "\n")

        # Extract exact changed regions in linear time from the tracked edit
        # segments (works identically for multi-line and single-line files).
        if "full" not in orig_preview and original_u16 != content_u16:
            orig_head_end = len(orig_preview["head"])
            orig_tail_start = orig_preview["tailStart"]
            mod_head_end = len(mod_preview["head"])
            mod_tail_start = mod_preview["tailStart"]

            raw_changes = []
            m_cursor = 0
            for kind, o1, o2, slen in segments:
                m1 = m_cursor
                m2 = m_cursor + slen
                m_cursor = m2
                if kind == "mod":
                    if original_u16[o1:o2] != content_u16[m1:m2]:
                        raw_changes.append((o1, o2, m1, m2))

            # Merge nearby changed spans (<= 256 chars apart) into hunks.
            hunks = []
            for o1, o2, m1, m2 in raw_changes:
                if hunks and o1 - hunks[-1][1] <= 256 and m1 - hunks[-1][3] <= 256:
                    prev = hunks[-1]
                    hunks[-1] = (prev[0], o2, prev[2], m2)
                else:
                    hunks.append((o1, o2, m1, m2))

            def span_outside_windows(start_char, end_char, head_end, tail_start):
                if start_char == end_char:
                    return head_end < start_char < tail_start
                in_head = end_char <= head_end
                in_tail = start_char >= tail_start
                return not (in_head or in_tail)

            middle_hunks = [
                h for h in hunks
                if span_outside_windows(h[0], h[1], orig_head_end, orig_tail_start)
                or span_outside_windows(h[2], h[3], mod_head_end, mod_tail_start)
            ]

            if middle_hunks:
                sep = "\n...\n"
                avail_for_hunks = max(
                    256,
                    diff_context_max - len(sep) * (len(middle_hunks) - 1),
                )
                per_hunk_max = max(256, avail_for_hunks // len(middle_hunks))
                orig_parts = []
                mod_parts = []
                used_chars = 0
                included = 0
                for o1, o2, m1, m2 in middle_hunks:
                    o_text = build_centered_hunk_slice(
                        original_u16, o1, o2, per_hunk_max, diff_context_pad
                    )
                    m_text = build_centered_hunk_slice(
                        content_u16, m1, m2, per_hunk_max, diff_context_pad
                    )
                    if o_text == m_text:
                        continue
                    hunk_cost = max(len(o_text), len(m_text)) + (len(sep) if orig_parts else 0)
                    if orig_parts and used_chars + hunk_cost > diff_context_max:
                        break
                    orig_parts.append(from_utf16_units(o_text))
                    mod_parts.append(from_utf16_units(m_text))
                    used_chars += hunk_cost
                    included += 1
                omitted = len(middle_hunks) - included
                omission_note = (
                    f"\n[... {omitted} additional edited region(s) omitted ...]\n"
                    if omitted > 0
                    else ""
                )
                payload["originalDiffContext"] = sep.join(orig_parts) + omission_note
                payload["modifiedDiffContext"] = sep.join(mod_parts) + omission_note

def overwrite(fd, data):
    os.lseek(fd, 0, os.SEEK_SET)
    remaining = memoryview(data)
    while remaining:
        remaining = remaining[os.write(fd, remaining):]
    os.ftruncate(fd, len(data))

# Emptying the file first would lose it when the disk is full. Write over the
# old bytes and shorten the file last, so a failed write can put them back.
encoded_content = encode_js_utf8(content_u16)
target_fd = os.open(target_path, os.O_WRONLY | os.O_CREAT, 0o666)
try:
    try:
        overwrite(target_fd, encoded_content)
    except OSError:
        overwrite(target_fd, raw_bytes)
        raise
finally:
    os.close(target_fd)

emit(payload)
`;

const getFilename = (path: string) => path.split("/").pop() || path;

const getFileExtension = (path: string): string | undefined => {
  const filename = getFilename(path);
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === filename.length - 1) return undefined;
  return filename.slice(dotIndex + 1).toLowerCase();
};

const isRasterImagePath = (path: string): boolean => {
  const extension = getFileExtension(path);
  return extension ? RASTER_IMAGE_EXTENSIONS.has(extension) : false;
};

function getActiveModelName(context: ToolContext): string | undefined {
  return context.getCurrentModelName?.() ?? context.modelName;
}

function hashTelemetryValue(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function getPathPrefixClass(path: string): string {
  const normalizedPath = path.replace(/\\/g, "/");
  const lowerPath = normalizedPath.toLowerCase();

  if (path.trim() === "") return "empty";
  if (lowerPath.startsWith("/tmp/") || lowerPath.startsWith("c:/temp/")) {
    return "tmp";
  }
  if (lowerPath.startsWith("/home/") || lowerPath.startsWith("c:/users/")) {
    return "home";
  }
  if (lowerPath.startsWith("/workspace/") || lowerPath.includes("/workdir/")) {
    return "workspace";
  }
  if (normalizedPath.startsWith("/") || /^[a-z]:\//i.test(normalizedPath)) {
    return "absolute_other";
  }
  return "relative";
}

function getPathDepth(path: string): number {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part.length > 0).length;
}

function getPathTelemetry(path: string, userId: string) {
  return {
    path_fingerprint: hashTelemetryValue(`${userId}:${path}`),
    path_prefix_class: getPathPrefixClass(path),
    path_is_absolute: path.startsWith("/") || /^[a-z]:[\\/]/i.test(path),
    path_has_extension: Boolean(getFileExtension(path)),
    path_depth: getPathDepth(path),
    path_length: path.length,
  };
}

function getFailureCategory(
  failureReason?: string,
  failureDetail?: string,
): FileViewFailureCategory | undefined {
  if (!failureReason && !failureDetail) return undefined;

  if (
    failureReason === "unsupported_model" ||
    failureReason === "unsupported_sandbox"
  ) {
    return "unsupported_capability";
  }
  if (
    failureReason === "unsupported_media_type" ||
    failureReason === "unsupported_svg" ||
    failureReason === "file_too_large"
  ) {
    return "unsupported_input";
  }
  if (failureReason === "file_not_found") return "missing_file";
  if (
    failureReason === "sandbox_unavailable" ||
    failureReason === "sandbox_timeout"
  ) {
    return "sandbox_lifecycle";
  }
  if (
    failureReason === "image_validation_failed" ||
    failureDetail === "invalid_image_data"
  ) {
    return "image_validation";
  }
  if (failureReason === "inspection_error") return "inspection_protocol";

  return undefined;
}

function isExpectedFileViewFailure(
  failureCategory?: FileViewFailureCategory,
): boolean | undefined {
  if (!failureCategory) return undefined;
  return (
    failureCategory === "unsupported_capability" ||
    failureCategory === "unsupported_input"
  );
}

function extractImageValidationReason(message: string): string | undefined {
  const match = message.match(
    /^View inspection found invalid image data \(([a-zA-Z0-9_]+)\)\.$/,
  );
  return match?.[1];
}

function classifyFileViewError(error: unknown): FileViewErrorClassification {
  const message = error instanceof Error ? error.message : String(error);
  const base = {
    errorName: error instanceof Error ? error.name : undefined,
    errorMessageHash: hashTelemetryValue(message),
  };
  const build = (classification: {
    failureReason: string;
    failureDetail: string;
    imageValidationReason?: string;
  }): FileViewErrorClassification => {
    const failureCategory = getFailureCategory(
      classification.failureReason,
      classification.failureDetail,
    );
    return {
      ...base,
      ...classification,
      failureCategory: failureCategory ?? "inspection_protocol",
      expectedFailure: isExpectedFileViewFailure(failureCategory) ?? false,
    };
  };

  if (base.errorName === "SandboxNotFoundError") {
    return build({
      failureReason: "sandbox_unavailable",
      failureDetail: "sandbox_not_found",
    });
  }
  if (base.errorName === "TimeoutError") {
    return build({
      failureReason: "sandbox_timeout",
      failureDetail: "sandbox_command_timeout",
    });
  }

  if (message.includes("Unsupported media type")) {
    return build({
      failureReason: "unsupported_media_type",
      failureDetail: "unsupported_media_type",
    });
  }
  if (message.includes("too large")) {
    return build({
      failureReason: "file_too_large",
      failureDetail: "file_too_large",
    });
  }
  if (message.includes("File not found")) {
    return build({
      failureReason: "file_not_found",
      failureDetail: "file_not_found",
    });
  }
  if (message.includes("Windows local sandboxes")) {
    return build({
      failureReason: "unsupported_sandbox",
      failureDetail: "windows_local_sandbox",
    });
  }
  if (message.includes("SVG files")) {
    return build({
      failureReason: "unsupported_svg",
      failureDetail: "unsupported_svg",
    });
  }
  if (message.includes("Failed to inspect file for view")) {
    return build({
      failureReason: "inspection_error",
      failureDetail: "invalid_inspection_output",
    });
  }
  if (message.includes("View inspection returned an invalid payload")) {
    return build({
      failureReason: "inspection_error",
      failureDetail: "invalid_payload",
    });
  }
  if (message.includes("View inspection did not return image data")) {
    return build({
      failureReason: "inspection_error",
      failureDetail: "missing_image_data",
    });
  }
  if (message.includes("View inspection found invalid image data")) {
    return build({
      failureReason: "image_validation_failed",
      failureDetail: "invalid_image_data",
      imageValidationReason: extractImageValidationReason(message),
    });
  }

  return build({
    failureReason: "inspection_error",
    failureDetail: "inspection_error",
  });
}

function captureFileViewImageUsage(args: {
  context: ToolContext;
  sandbox?: any;
  path: string;
  stage: FileViewStage;
  outcome: FileViewImageUsageOutcome;
  durationMs: number;
  mediaType?: string;
  sizeBytes?: number;
  previewUploadSucceeded?: boolean;
  failureReason?: string;
  failureDetail?: string;
  failureCategory?: FileViewFailureCategory;
  expectedFailure?: boolean;
  imageValidationReason?: string;
  errorName?: string;
  errorMessageHash?: string;
}) {
  const {
    context,
    sandbox,
    path,
    stage,
    outcome,
    durationMs,
    mediaType,
    sizeBytes,
    previewUploadSucceeded,
    failureReason,
    failureDetail,
    failureCategory,
    expectedFailure,
    imageValidationReason,
    errorName,
    errorMessageHash,
  } = args;
  const derivedFailureCategory =
    failureCategory ?? getFailureCategory(failureReason, failureDetail);
  const derivedExpectedFailure =
    expectedFailure ?? isExpectedFileViewFailure(derivedFailureCategory);

  phLogger.event("file_view_image_used", {
    userId: context.userID,
    user_id: context.userID,
    chat_id: context.chatId,
    mode: context.mode,
    subscription: context.subscription,
    subscription_tier: context.subscription,
    model: getActiveModelName(context),
    configured_model: context.modelName,
    ...(sandbox ? getSandboxLogFields(sandbox) : {}),
    file_extension: getFileExtension(path),
    stage,
    outcome,
    success: outcome === "success",
    duration_ms: durationMs,
    ...getPathTelemetry(path, context.userID),
    ...(mediaType && { media_type: mediaType }),
    ...(typeof sizeBytes === "number" && { size_bytes: sizeBytes }),
    ...(typeof previewUploadSucceeded === "boolean" && {
      preview_upload_succeeded: previewUploadSucceeded,
    }),
    ...(failureReason && { failure_reason: failureReason }),
    ...(failureDetail && { failure_detail: failureDetail }),
    ...(derivedFailureCategory && { failure_category: derivedFailureCategory }),
    ...(typeof derivedExpectedFailure === "boolean" && {
      expected_failure: derivedExpectedFailure,
    }),
    ...(imageValidationReason && {
      image_validation_reason: imageValidationReason,
    }),
    ...(errorName && { error_name: errorName }),
    ...(errorMessageHash && { error_message_hash: errorMessageHash }),
  });
}

function errorToLog(error: unknown) {
  if (error instanceof Error) {
    const commandError = error as Error & {
      exitCode?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    return {
      name: error.name,
      message: error.message,
      ...(typeof commandError.exitCode === "number"
        ? { exit_code: commandError.exitCode }
        : {}),
      ...(typeof commandError.stderr === "string" && commandError.stderr
        ? { stderr: commandError.stderr.slice(0, 500) }
        : {}),
      ...(typeof commandError.stdout === "string" && commandError.stdout
        ? { stdout: commandError.stdout.slice(0, 500) }
        : {}),
    };
  }

  return { message: String(error) };
}

type SandboxCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: string;
};

type SandboxTextReadPayload = {
  path: string;
  sizeBytes: number;
  totalLines: number;
  imageMediaType?: string;
  content?: string;
  startLine?: number;
  tooLarge?: boolean;
  truncated?: boolean;
  error?: string;
};

type SandboxFileState =
  | { kind: "file"; path: string; sizeBytes: number }
  | { kind: "missing"; path: string }
  | { kind: "not_file"; path: string }
  | { kind: "unknown"; path: string; error: string };

function commandErrorToResult(error: unknown): SandboxCommandResult | null {
  if (!(error instanceof Error)) return null;

  const commandError = error as Error & {
    exitCode?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };

  if (typeof commandError.exitCode !== "number") return null;

  return {
    stdout:
      typeof commandError.stdout === "string"
        ? commandError.stdout
        : error.message,
    stderr: typeof commandError.stderr === "string" ? commandError.stderr : "",
    exitCode: commandError.exitCode,
    error: error.message,
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function cmdQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function convertToLineEnding(text: string, lineEnding: "\n" | "\r\n"): string {
  const normalized = normalizeLineEndings(text);
  return lineEnding === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

async function runSandboxCommand(
  sandbox: AnySandbox,
  command: string,
  envVars?: Record<string, string>,
  timeoutMs = 60_000,
  e2bUser?: "root" | "user",
): Promise<SandboxCommandResult> {
  try {
    const commandOptions = buildSandboxCommandOptions(
      sandbox,
      undefined,
      envVars,
    );
    const runOptions = {
      ...commandOptions,
      ...(isE2BSandbox(sandbox) && e2bUser ? { user: e2bUser } : {}),
      envs: envVars,
      timeoutMs,
    } as ReturnType<typeof buildSandboxCommandOptions> & {
      user?: "root" | "user";
      envs?: Record<string, string>;
    };
    // The caller marker is a separate server-internal Centrifugo argument.
    const result = await (isCentrifugoSandbox(sandbox)
      ? sandbox.commands.run(command, runOptions, undefined, "file_tool_helper")
      : sandbox.commands.run(command, runOptions));
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: typeof result.exitCode === "number" ? result.exitCode : 0,
    };
  } catch (error) {
    const commandResult = commandErrorToResult(error);
    if (commandResult) return commandResult;
    throw error;
  }
}

function isWindowsSandbox(sandbox: AnySandbox): boolean {
  return isCentrifugoSandbox(sandbox) && sandbox.isWindows();
}

function getWindowsNativePath(path: string): string {
  if (/^[A-Za-z]:[\\/]/.test(path)) return path;
  if (path.startsWith("/tmp/")) {
    return `C:\\temp${path.slice(4).replace(/\//g, "\\")}`;
  }
  return path.replace(/\//g, "\\");
}

function getPythonPathForSandbox(sandbox: AnySandbox, path: string): string {
  return isWindowsSandbox(sandbox) ? getWindowsNativePath(path) : path;
}

type NativeDesktopFiles = {
  stat?: (path: string) => Promise<SandboxFileState>;
  readText?: (
    path: string,
    options?: {
      range?: [number, number];
      maxFullBytes?: number;
      maxResultBytes?: number;
    },
  ) => Promise<SandboxTextReadPayload>;
  append?: (path: string, content: string) => Promise<void>;
};

function getNativeDesktopFiles(sandbox: AnySandbox): NativeDesktopFiles | null {
  if (!isCentrifugoSandbox(sandbox)) return null;

  const maybeSandbox = sandbox as unknown as {
    supportsNativeFileRelay?: () => boolean;
    files?: NativeDesktopFiles;
  };
  if (maybeSandbox.supportsNativeFileRelay?.() !== true) {
    return null;
  }
  return maybeSandbox.files ?? null;
}

/** Reads a whole text file that will be written back, keeping a UTF-8 BOM. */
async function readSandboxTextForRewrite(
  sandbox: AnySandbox,
  path: string,
): Promise<string> {
  if (!isE2BSandbox(sandbox)) return sandbox.files.read(path);
  // E2B's text format decodes with Response.text(), which drops the BOM.
  const bytes = await sandbox.files.read(path, {
    format: "bytes",
    user: "user" as const,
  });
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

function toWindowsBashPath(path: string): string {
  const drive = path.match(/^([A-Za-z]):[\\/](.*)$/);
  if (drive) {
    return `/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  }
  return path.replace(/\\/g, "/");
}

const cachedWindowsSandboxShell = new WeakMap<
  object,
  Promise<"bash" | "cmd">
>();

async function detectSandboxShell(
  sandbox: AnySandbox,
): Promise<"bash" | "cmd"> {
  if (!isWindowsSandbox(sandbox)) return "bash";

  if (
    isCentrifugoSandbox(sandbox) &&
    typeof sandbox.detectShell === "function"
  ) {
    return sandbox.detectShell();
  }

  const cached = cachedWindowsSandboxShell.get(sandbox);
  if (cached) return cached;

  const probePromise = runSandboxCommand(
    sandbox,
    "echo $BASH_VERSION",
    undefined,
    10_000,
  )
    .then((probe): "bash" | "cmd" =>
      probe?.exitCode === 0 && /^\d/.test(probe.stdout.trim()) ? "bash" : "cmd",
    )
    .catch((): "bash" | "cmd" => {
      cachedWindowsSandboxShell.delete(sandbox);
      return "cmd";
    });
  cachedWindowsSandboxShell.set(sandbox, probePromise);
  return probePromise;
}

async function runPythonScript(
  sandbox: AnySandbox,
  script: string,
  envVars: Record<string, string>,
  timeoutMs: number,
  e2bUser?: "root" | "user",
): Promise<SandboxCommandResult> {
  if (!isWindowsSandbox(sandbox)) {
    const command = `PYTHON_BIN="$(command -v python3 || command -v python)" && "$PYTHON_BIN" - <<'PY'\n${script}\nPY`;
    return runSandboxCommand(sandbox, command, envVars, timeoutMs, e2bUser);
  }

  const shell = await detectSandboxShell(sandbox);
  const tempScriptPath = `/tmp/hackerai_script_${Date.now()}_${Math.random().toString(36).slice(2)}.py`;
  await sandbox.files.write(tempScriptPath, script, {
    user: "user" as const,
  });

  const nativePath = getWindowsNativePath(tempScriptPath);
  const commandPath =
    shell === "bash" ? toWindowsBashPath(nativePath) : nativePath;
  const quotedPath =
    shell === "bash" ? shellQuote(commandPath) : cmdQuote(commandPath);
  const command =
    shell === "bash"
      ? `PYTHON_BIN="$(command -v python3 || command -v python)" && "$PYTHON_BIN" ${quotedPath}; status=$?; rm -f ${quotedPath}; exit $status`
      : `python ${quotedPath}`;

  try {
    return await runSandboxCommand(sandbox, command, envVars, timeoutMs);
  } finally {
    if (shell === "cmd") {
      await sandbox.files.remove(tempScriptPath).catch(() => undefined);
    }
  }
}

const FILE_STATE_TIMEOUT_MS = 30_000;

async function getSandboxFileState(
  sandbox: AnySandbox,
  path: string,
): Promise<SandboxFileState> {
  const nativeFiles = getNativeDesktopFiles(sandbox);
  if (nativeFiles?.stat) {
    return nativeFiles.stat(path);
  }

  // E2B provides a direct envd stat RPC via files.getInfo, avoiding a bash +
  // python3 subprocess fork on every edit/append/stat. Symlinks and unexpected
  // errors fall through to FILE_STATE_SCRIPT to preserve Python os.path.isfile
  // / os.path.getsize semantics.
  if (
    isE2BSandbox(sandbox) &&
    typeof (sandbox.files as { getInfo?: unknown }).getInfo === "function"
  ) {
    try {
      const info = await sandbox.files.getInfo(path, {
        user: "user" as const,
        requestTimeoutMs: FILE_STATE_TIMEOUT_MS,
      });
      if (
        info.type === "file" &&
        !info.symlinkTarget &&
        typeof info.size === "number" &&
        Number.isFinite(info.size)
      ) {
        return { kind: "file", path, sizeBytes: info.size };
      }
      if (info.type === "dir" && !info.symlinkTarget) {
        return { kind: "not_file", path };
      }
    } catch (error) {
      if (isE2BFileNotFoundError(error)) {
        return { kind: "missing", path };
      }
      // A stopped, unreachable or unresponsive sandbox cannot run the script
      // either. Report it now instead of waiting through a second timeout. The
      // SDK raises all three as TimeoutError subclasses.
      if (error instanceof TimeoutError) {
        return {
          kind: "unknown",
          path,
          error:
            getUserFacingE2BErrorMessage(error) ??
            "Sandbox could not be reached. Please try again.",
        };
      }
      // Fall through to FILE_STATE_SCRIPT for permission/transient edge cases.
    }
  }

  const pythonPath = getPythonPathForSandbox(sandbox, path);
  const result = await runPythonScript(
    sandbox,
    FILE_STATE_SCRIPT,
    { HACKERAI_FILE_STATE_PATH: pythonPath },
    FILE_STATE_TIMEOUT_MS,
  ).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    return {
      stdout: "",
      stderr: message,
      exitCode: 1,
    } satisfies SandboxCommandResult;
  });

  if (result.exitCode !== 0) {
    return {
      kind: "unknown",
      path,
      error: result.stderr || result.stdout || "file state command failed",
    };
  }

  try {
    const payload = JSON.parse(result.stdout.trim()) as SandboxFileState;
    if (
      payload.kind === "file" &&
      typeof payload.sizeBytes === "number" &&
      Number.isFinite(payload.sizeBytes)
    ) {
      return { ...payload, path };
    }
    if (payload.kind === "missing" || payload.kind === "not_file") {
      return { ...payload, path };
    }
  } catch {
    // Fall through to unknown below.
  }

  return {
    kind: "unknown",
    path,
    error: result.stderr || result.stdout || "invalid file state response",
  };
}

/**
 * Numbers one page of a read. A page ends on a whole line within the token
 * limit and names the exact range that continues it, so nothing is skipped.
 */
function buildNumberedFileContent(args: {
  filename: string;
  payload: SandboxTextReadPayload & { content: string };
  requestedEndLine?: number;
}): { content: string; originalContent?: string } {
  const { filename, payload, requestedEndLine } = args;
  const { content, totalLines, startLine = 1 } = payload;
  const header = `Text file: ${filename}\nLatest content with line numbers:\n`;
  const lines = content.split("\n");

  // Tokenizing allocates before it can enforce a limit, so bound its input.
  let numbered = "";
  let fitsPageChars = true;
  for (const [index, line] of lines.entries()) {
    const separator = index === 0 ? "" : "\n";
    numbered += `${separator}${(startLine + index).toString().padStart(6)}|${line}`;
    if (numbered.length > MAX_FILE_READ_PAGE_CHARS) {
      numbered = sliceHead(numbered, MAX_FILE_READ_PAGE_CHARS);
      fitsPageChars = false;
      break;
    }
  }
  if (
    !payload.truncated &&
    fitsPageChars &&
    safeCountTokens(numbered) <= FILE_READ_PAGE_MAX_TOKENS
  ) {
    return { content: `${header}${numbered}` };
  }

  let page = sliceByTokens(numbered, FILE_READ_PAGE_MAX_TOKENS);
  // A cut inside a multi-token character decodes to replacement characters.
  while (!numbered.startsWith(page)) page = page.slice(0, -1);
  const endsOnWholeLine = numbered[page.length] === "\n";
  const lastBreak = page.lastIndexOf("\n");
  const showsPartialLine = !endsOnWholeLine && lastBreak === -1;
  if (!endsOnWholeLine && lastBreak !== -1) page = page.slice(0, lastBreak);

  const lastShownLine = startLine + page.split("\n").length - 1;
  // A final newline leaves an empty last element that is not a line.
  const lastReadLine =
    startLine + lines.length - 1 - (content.endsWith("\n") ? 1 : 0);
  const lastLine = payload.truncated
    ? requestedEndLine && requestedEndLine !== -1
      ? requestedEndLine
      : totalLines || -1
    : lastReadLine;
  const total = totalLines > 0 ? ` of ${totalLines}` : "";
  const next =
    lastLine === -1 || lastShownLine < lastLine
      ? ` To continue, read range [${lastShownLine + 1}, ${lastLine}].`
      : "";
  const notice = showsPartialLine
    ? `\n\n[Showing only the start of line ${lastShownLine}${total}, which is too long to show in full. Use a terminal command such as cut or grep for the rest.${next}]`
    : next
      ? `\n\n[Showing lines ${startLine}-${lastShownLine}${total}.${next}]`
      : "";

  // Omit duplicate raw text unless line-number framing alone pushed a file
  // whose raw source fits the read budget over the page limit.
  const preserveCompleteRaw =
    !payload.truncated &&
    content.length <= MAX_FILE_READ_PAGE_CHARS &&
    safeCountTokens(content) <= FILE_READ_PAGE_MAX_TOKENS;

  return {
    content: `${header}${page}${notice}`,
    ...(preserveCompleteRaw ? { originalContent: content } : {}),
  };
}

async function readSandboxTextFile(
  sandbox: AnySandbox,
  path: string,
  range?: number[],
): Promise<SandboxTextReadPayload> {
  const nativeFiles = getNativeDesktopFiles(sandbox);
  if (nativeFiles?.readText) {
    return nativeFiles.readText(path, {
      ...(range ? { range: [range[0], range[1]] } : {}),
      maxFullBytes: MAX_TEXT_FILE_READ_BYTES,
      maxResultBytes: MAX_TEXT_READ_RESULT_BYTES,
    });
  }

  const pythonPath = getPythonPathForSandbox(sandbox, path);
  const envVars = {
    HACKERAI_FILE_READ_PATH: pythonPath,
    HACKERAI_FILE_READ_RANGE_START: String(range?.[0] ?? 0),
    HACKERAI_FILE_READ_RANGE_END: String(range?.[1] ?? -1),
    HACKERAI_FILE_READ_MAX_FULL_BYTES: String(MAX_TEXT_FILE_READ_BYTES),
    HACKERAI_FILE_READ_MAX_RESULT_BYTES: String(MAX_TEXT_READ_RESULT_BYTES),
  };
  const result = await runPythonScript(
    sandbox,
    READ_TEXT_FILE_SCRIPT,
    envVars,
    120_000,
  );
  const stdout = result.stdout.trim();
  let payload: SandboxTextReadPayload;

  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error(
      `Failed to inspect text file: ${
        result.stderr || stdout || "No output returned"
      }`,
    );
  }

  if (result.exitCode !== 0 || payload.error) {
    throw new Error(payload.error || result.stderr || "Failed to read file");
  }

  return payload;
}

async function readSandboxTextFileWithFallback(
  sandbox: AnySandbox,
  path: string,
  range?: number[],
): Promise<SandboxTextReadPayload> {
  try {
    return await readSandboxTextFile(sandbox, path, range);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (
      errorMessage.startsWith("Invalid ") ||
      errorMessage.includes("File not found")
    ) {
      throw error;
    }

    const state = await getSandboxFileState(sandbox, path);
    if (state.kind === "unknown") {
      throw new Error(
        `Unable to determine file size for ${path}; refusing to load the file into memory. ${state.error}`,
      );
    }
    if (state.kind === "missing") {
      throw new Error(`File not found or is not a regular file: ${path}`);
    }
    if (state.kind === "not_file") {
      throw new Error(`File is not a regular file: ${path}`);
    }
    if (state.sizeBytes > MAX_TEXT_FILE_READ_BYTES) {
      if (range) {
        throw new Error(
          `Unable to perform a bounded range read for ${path}, and the file is too large to load safely (${formatBytes(state.sizeBytes)}). Use a targeted terminal command that writes a small result to a separate file.`,
        );
      }

      return {
        path,
        sizeBytes: state.sizeBytes,
        totalLines: 0,
        tooLarge: true,
      };
    }

    const fileContent = await sandbox.files.read(path, {
      user: "user" as const,
    });
    const lines = fileContent.split("\n");

    if (range) {
      const [start, end] = range;
      if (start < 1) {
        throw new Error(
          `Invalid start_line: ${start}. Line numbers are 1-indexed, must be >= 1.`,
        );
      }
      if (end !== -1 && end < start) {
        throw new Error(
          `Invalid range: start_line (${start}) cannot be greater than end_line (${end}).`,
        );
      }
      if (start > lines.length) {
        throw new Error(
          `Invalid start_line: ${start}. File has ${lines.length} lines (1-indexed).`,
        );
      }
      if (end !== -1 && end > lines.length) {
        throw new Error(
          `Invalid end_line: ${end}. File has ${lines.length} lines (1-indexed).`,
        );
      }
      const startIndex = start - 1;
      const endIndex = end === -1 ? lines.length : end;
      return {
        path,
        sizeBytes: Buffer.byteLength(fileContent),
        totalLines: lines.length,
        // Like the script above, keep the last selected line's own "\n".
        content:
          lines.slice(startIndex, endIndex).join("\n") +
          (endIndex < lines.length ? "\n" : ""),
        startLine: start,
      };
    }

    return {
      path,
      sizeBytes: Buffer.byteLength(fileContent),
      totalLines: lines.length,
      content: fileContent,
      startLine: 1,
    };
  }
}

async function appendSandboxTextFile(
  sandbox: AnySandbox,
  path: string,
  text: string,
): Promise<void> {
  const nativeFiles = getNativeDesktopFiles(sandbox);
  if (nativeFiles?.append) {
    await nativeFiles.append(path, text);
    return;
  }

  const tempPath = `/tmp/hackerai_append_${Date.now()}_${Math.random().toString(36).slice(2)}.tmp`;
  await writeE2BTextFile(sandbox, tempPath, text, {
    user: "user",
  });

  const result = await runPythonScript(
    sandbox,
    APPEND_TEXT_FILE_SCRIPT,
    {
      HACKERAI_FILE_APPEND_TARGET_PATH: getPythonPathForSandbox(sandbox, path),
      HACKERAI_FILE_APPEND_SOURCE_PATH: getPythonPathForSandbox(
        sandbox,
        tempPath,
      ),
    },
    60_000,
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || result.stdout || "Failed to append file");
  }
}

type FileEditSpec = {
  find: string;
  replace: string;
  all?: boolean;
};

type E2BInSandboxAppendResponse =
  | {
      errorKind: "missing" | "not_file" | "read_failed";
    }
  | {
      errorKind: "create_failed";
      message: string;
    }
  | {
      errorKind: "too_large";
      sizeBytes: number;
    }
  | {
      ok: true;
      lineEnding: "\n" | "\r\n";
      hadContent: boolean;
      existingFull: string;
      truncated?: false;
    }
  | {
      ok: true;
      lineEnding: "\n" | "\r\n";
      hadContent: true;
      existingHead: string;
      existingTail: string;
      truncated: true;
    };

type E2BInSandboxEditResponse =
  | {
      errorKind: "missing" | "not_file" | "empty";
    }
  | {
      errorKind: "too_large";
      sizeBytes: number;
    }
  | {
      errorKind: "missing_finds";
      missingIndices: number[];
    }
  | {
      ok: true;
      totalReplacements: number;
      originalFull?: string;
      originalHead?: string;
      originalTail?: string;
      originalTruncated?: boolean;
      modifiedFull?: string;
      modifiedHead?: string;
      modifiedTail?: string;
      modifiedHeadSame?: boolean;
      modifiedTailSame?: boolean;
      modifiedTruncated?: boolean;
      modifiedTailStartLine?: number;
      modifiedTailStartsLine?: boolean;
      originalDiffContext?: string;
      modifiedDiffContext?: string;
    };

function formatMissingFindDetails(
  edits: FileEditSpec[],
  missingIndices: number[],
): string {
  return missingIndices
    .map((idx) => {
      const find = edits[idx].find;
      const snippet =
        find.length > 50
          ? find.slice(0, 50).replace(/[\uD800-\uDBFF]$/, "") + "..."
          : find;
      return `Edit #${idx + 1}: "${snippet}"`;
    })
    .join("\n");
}

function applyNormalizedEdits(
  originalContent: string,
  requiredEdits: FileEditSpec[],
): { content: string; totalReplacements: number } {
  const lineEnding = detectLineEnding(originalContent);
  const normalizedEdits = requiredEdits.map((edit) => ({
    ...edit,
    find: convertToLineEnding(edit.find, lineEnding),
    replace: convertToLineEnding(edit.replace, lineEnding),
  }));

  let content = originalContent;
  let totalReplacements = 0;

  for (const edit of normalizedEdits) {
    const { find, replace, all = false } = edit;
    if (all) {
      const parts = content.split(find);
      totalReplacements += parts.length - 1;
      content = parts.join(replace);
    } else {
      // A replacer function keeps `$$`, `$&`, etc. literal.
      content = content.replace(find, () => replace);
      totalReplacements += 1;
    }
  }

  return { content, totalReplacements };
}

function formatNumberedLines(text: string): string {
  return normalizeLineEndings(text)
    .split("\n")
    .map((line, index) => `${(index + 1).toString().padStart(6)}|${line}`)
    .join("\n");
}

function formatNumberedPreview(args: {
  head: string;
  tail: string;
  tailStartLine: number;
  tailStartsLine: boolean;
}): string {
  const headNumbered = formatNumberedLines(args.head);
  const tailLines = normalizeLineEndings(args.tail).split("\n");
  const tailNumbered = tailLines
    .map((line, index) => {
      if (index === 0 && !args.tailStartsLine) return line;
      return `${(args.tailStartLine + index).toString().padStart(6)}|${line}`;
    })
    .join("\n");
  return `${headNumbered}${FILE_READ_TRUNCATION_MESSAGE}${tailNumbered}`;
}

function buildMiddleEditDiffPreview(args: {
  head: string;
  diffContext: string;
  tail: string;
}): string {
  // Keep head + middle changed context + tail inside TOOL_DEFAULT_MAX_TOKENS
  // (4096 tokens) so truncateOutput preserves the changed region verbatim.
  const boundedHead = sliceByTokens(args.head, 512);
  const boundedContext = truncateContent(
    args.diffContext,
    FILE_READ_TRUNCATION_MESSAGE,
    2048,
  );
  // Keep the trailing end of the file within a 512-token budget.
  let boundedTail =
    args.tail.length > 2048 ? args.tail.slice(-2048) : args.tail;
  while (boundedTail.length > 0 && safeCountTokens(boundedTail) > 512) {
    boundedTail = boundedTail.slice(Math.ceil(boundedTail.length / 4));
  }
  return truncateOutput({
    content: `${boundedHead}${FILE_READ_TRUNCATION_MESSAGE}${boundedContext}${FILE_READ_TRUNCATION_MESSAGE}${boundedTail}`,
    mode: "read-file",
  });
}

function isMissingSandboxFileError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return (
      typeof error === "string" &&
      /\b(?:enoent|not found|no such file|does not exist)\b/i.test(error)
    );
  }
  const record = error as {
    name?: unknown;
    code?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  if (
    record.code === "ENOENT" ||
    record.statusCode === 404 ||
    record.name === "NotFoundError"
  ) {
    return true;
  }
  const message = typeof record.message === "string" ? record.message : "";
  return /\b(?:enoent|not found|no such file|does not exist)\b/i.test(message);
}

async function appendE2BTextFileInSandbox(
  sandbox: AnySandbox,
  path: string,
  text: string,
  opts?: { allowCreate?: boolean },
): Promise<E2BInSandboxAppendResponse> {
  const envVars: Record<string, string> = {
    HACKERAI_FILE_APPEND_TARGET_PATH: path,
    HACKERAI_FILE_MAX_BYTES: String(MAX_TEXT_FILE_READ_BYTES),
    HACKERAI_FILE_PREVIEW_HEAD_CHARS: String(E2B_PREVIEW_HEAD_CHARS),
    HACKERAI_FILE_PREVIEW_TAIL_CHARS: String(E2B_PREVIEW_TAIL_CHARS),
    ...(opts?.allowCreate ? { HACKERAI_FILE_APPEND_ALLOW_CREATE: "1" } : {}),
  };

  let tempPath: string | undefined;
  let pythonCompleted = false;
  const stageViaFile =
    Buffer.byteLength(text, "utf8") > E2B_IN_SANDBOX_ENV_PAYLOAD_MAX_BYTES ||
    text.includes("\0");

  try {
    if (stageViaFile) {
      tempPath = `/tmp/hackerai_append_payload_${Date.now()}_${Math.random().toString(36).slice(2)}.tmp`;
      await writeE2BTextFile(sandbox, tempPath, text, { user: "user" });
      envVars.HACKERAI_FILE_APPEND_SOURCE_PATH = tempPath;
    } else {
      envVars.HACKERAI_FILE_APPEND_TEXT = text;
    }

    const result = await runPythonScript(
      sandbox,
      E2B_IN_SANDBOX_APPEND_SCRIPT,
      envVars,
      60_000,
      "user",
    );

    if (result.exitCode !== 0) {
      throw new Error(
        result.stderr || result.stdout || "Failed to append file",
      );
    }
    pythonCompleted = true;

    try {
      return JSON.parse(result.stdout.trim()) as E2BInSandboxAppendResponse;
    } catch {
      throw new Error(
        `Failed to parse in-sandbox append response: ${result.stderr || result.stdout || "No output returned"}`,
      );
    }
  } finally {
    if (tempPath && !pythonCompleted) {
      await sandbox.files.remove(tempPath).catch(() => undefined);
    }
  }
}

async function editE2BTextFileInSandbox(
  sandbox: AnySandbox,
  path: string,
  edits: FileEditSpec[],
): Promise<E2BInSandboxEditResponse> {
  const serializedEdits = JSON.stringify(edits);
  const envVars: Record<string, string> = {
    HACKERAI_FILE_EDIT_TARGET_PATH: path,
    HACKERAI_FILE_MAX_BYTES: String(MAX_TEXT_FILE_READ_BYTES),
    HACKERAI_FILE_PREVIEW_HEAD_CHARS: String(E2B_PREVIEW_HEAD_CHARS),
    HACKERAI_FILE_PREVIEW_TAIL_CHARS: String(E2B_PREVIEW_TAIL_CHARS),
  };

  let tempPath: string | undefined;
  let pythonCompleted = false;
  const stageViaFile =
    Buffer.byteLength(serializedEdits, "utf8") >
      E2B_IN_SANDBOX_ENV_PAYLOAD_MAX_BYTES || serializedEdits.includes("\0");

  try {
    if (stageViaFile) {
      tempPath = `/tmp/hackerai_edit_spec_${Date.now()}_${Math.random().toString(36).slice(2)}.json`;
      await writeE2BTextFile(sandbox, tempPath, serializedEdits, {
        user: "user",
      });
      envVars.HACKERAI_FILE_EDIT_SPEC_PATH = tempPath;
    } else {
      envVars.HACKERAI_FILE_EDIT_SPEC = serializedEdits;
    }

    const result = await runPythonScript(
      sandbox,
      E2B_IN_SANDBOX_EDIT_SCRIPT,
      envVars,
      60_000,
      "user",
    );

    if (result.exitCode !== 0) {
      throw new Error(result.stderr || result.stdout || "Failed to edit file");
    }
    pythonCompleted = true;

    try {
      return JSON.parse(result.stdout.trim()) as E2BInSandboxEditResponse;
    } catch {
      throw new Error(
        `Failed to parse in-sandbox edit response: ${result.stderr || result.stdout || "No output returned"}`,
      );
    }
  } finally {
    if (tempPath && !pythonCompleted) {
      await sandbox.files.remove(tempPath).catch(() => undefined);
    }
  }
}

function toNodeArrayBuffer(raw: unknown): Buffer<ArrayBuffer> | null {
  if (!ArrayBuffer.isView(raw)) return null;
  return typeof SharedArrayBuffer !== "undefined" &&
    raw.buffer instanceof SharedArrayBuffer
    ? Buffer.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
    : Buffer.from(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength);
}

async function readBoundedE2BImageBytes(
  sandbox: any,
  readPath: string,
  originalPath: string,
  maxBytes: number,
  timeoutMs = E2B_IMAGE_READ_TIMEOUT_MS,
): Promise<Buffer<ArrayBuffer>> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutError = new Error(
      `E2B image read timed out after ${timeoutMs}ms`,
    );
    timeoutError.name = "TimeoutError";
    controller.abort(timeoutError);
  }, timeoutMs);

  try {
    let rawResult: unknown;
    try {
      rawResult = await sandbox.files.read(readPath, {
        format: "stream",
        user: "root" as const,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : error;
      }
      if (
        error instanceof Error &&
        (error.name === "NotFoundError" || error.name === "FileNotFoundError")
      ) {
        throw new Error(
          `File not found or is not a regular file: ${originalPath}`,
        );
      }
      throw error;
    }

    if (
      rawResult &&
      typeof rawResult === "object" &&
      "getReader" in rawResult &&
      typeof (rawResult as ReadableStream<Uint8Array>).getReader === "function"
    ) {
      const reader = (rawResult as ReadableStream<Uint8Array>).getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            controller.abort();
            await reader.cancel().catch(() => undefined);
            throw new Error(
              `Image is too large for view (${totalBytes} bytes). Maximum supported size is ${maxBytes} bytes.`,
            );
          }
          const chunk = toNodeArrayBuffer(value);
          if (chunk) chunks.push(chunk);
        }
      } catch (error) {
        if (timedOut) {
          await reader.cancel().catch(() => undefined);
          const reason = controller.signal.reason;
          throw reason instanceof Error ? reason : error;
        }
        throw error;
      } finally {
        reader.releaseLock();
      }

      if (totalBytes === 0) {
        throw new Error("View inspection did not return image data.");
      }
      return Buffer.concat(chunks, totalBytes) as Buffer<ArrayBuffer>;
    }

    const directBytes = toNodeArrayBuffer(rawResult);
    if (!directBytes || directBytes.byteLength === 0) {
      throw new Error("View inspection did not return image data.");
    }
    if (directBytes.byteLength > maxBytes) {
      throw new Error(
        `Image is too large for view (${directBytes.byteLength} bytes). Maximum supported size is ${maxBytes} bytes.`,
      );
    }
    return directBytes;
  } finally {
    clearTimeout(timer);
  }
}

function getViewPayloadBase64(payload: SandboxViewPayload): string {
  if (payload.data) return payload.data;
  if (payload.bytes) {
    payload.data = payload.bytes.toString("base64");
    return payload.data;
  }
  throw new Error("View inspection did not return image data.");
}

const getSandboxViewPath = (sandbox: unknown, path: string): string => {
  const maybeSandbox = sandbox as any;
  if (
    isCentrifugoSandbox(maybeSandbox) &&
    maybeSandbox.isWindows() &&
    path.startsWith("/tmp/")
  ) {
    return `C:\\temp${path.slice(4).replace(/\//g, "\\")}`;
  }

  return path;
};

async function readSandboxFileForView(
  sandbox: any,
  path: string,
  includeData: boolean,
): Promise<SandboxViewPayload> {
  if (isCentrifugoSandbox(sandbox) && sandbox.isWindows()) {
    throw new Error(
      "The view action is not available for Windows local sandboxes yet. Use a Linux/E2B sandbox or inspect the image manually.",
    );
  }

  const sandboxPath = getSandboxViewPath(sandbox, path);
  const useE2BBinaryRead = includeData && isE2BSandbox(sandbox);
  const viewEnvVars = {
    HACKERAI_FILE_VIEW_PATH: sandboxPath,
    HACKERAI_FILE_VIEW_INCLUDE_DATA:
      includeData && !useE2BBinaryRead ? "1" : "0",
    HACKERAI_FILE_VIEW_MAX_BYTES: String(MAX_VIEW_FILE_BYTES),
  };
  const command = `PYTHON_BIN="$(command -v python3 || command -v python)" && "$PYTHON_BIN" - <<'PY'\n${VIEW_FILE_SCRIPT}\nPY`;
  let result: {
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
  };

  try {
    result = await sandbox.commands.run(command, {
      ...buildSandboxCommandOptions(sandbox, undefined, viewEnvVars),
      // E2B's command API calls this option `envs`; local sandboxes use
      // `envVars`. Provide both so the same binary-safe helper works in both.
      envs: viewEnvVars,
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      "stderr" in error
    ) {
      const commandError = error as Record<string, unknown>;
      result = {
        stdout: String(commandError.stdout ?? ""),
        stderr: String(commandError.stderr ?? ""),
        exitCode:
          typeof commandError.exitCode === "number" ? commandError.exitCode : 1,
        error:
          typeof commandError.error === "string"
            ? commandError.error
            : error instanceof Error
              ? error.message
              : String(error),
      };
    } else {
      throw error;
    }
  }

  const stdout = result.stdout.trim();
  let payload: { error?: string } & Partial<SandboxViewPayload>;

  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error(
      `Failed to inspect file for view: ${
        result.stderr || stdout || "No output returned"
      }`,
    );
  }

  if (result.exitCode !== 0 || payload.error) {
    throw new Error(payload.error || result.stderr || "Failed to view file");
  }

  if (
    !payload.path ||
    !payload.mediaType ||
    typeof payload.sizeBytes !== "number" ||
    payload.kind !== "image"
  ) {
    throw new Error("View inspection returned an invalid payload.");
  }

  if (useE2BBinaryRead) {
    const readPath = payload.resolvedPath || payload.path;
    const imageBytes = await readBoundedE2BImageBytes(
      sandbox,
      readPath,
      path,
      MAX_VIEW_FILE_BYTES,
    );

    const validation = validateImageBytes(imageBytes, payload.mediaType);
    if (!validation.valid) {
      throw new Error(
        `View inspection found invalid image data (${validation.reason}).`,
      );
    }

    payload.bytes = imageBytes;
    payload.sizeBytes = imageBytes.byteLength;
    payload.mediaType = validation.mediaType;
  } else if (includeData) {
    if (!payload.data) {
      throw new Error("View inspection did not return image data.");
    }
    const imageBytes = Buffer.from(payload.data, "base64");
    const validation = validateImageBytes(imageBytes, payload.mediaType);
    if (!validation.valid) {
      throw new Error(
        `View inspection found invalid image data (${validation.reason}).`,
      );
    }
    payload.bytes = imageBytes;
    payload.mediaType = validation.mediaType;
  }

  return payload as SandboxViewPayload;
}

async function uploadViewPreviewFiles(args: {
  context: ToolContext;
  sandbox: any;
  sourcePath: string;
  payload: SandboxViewPayload;
}): Promise<{ files: ViewPreviewFile[]; url: string }> {
  const { context, sandbox, sourcePath, payload } = args;
  const imageBytes =
    payload.bytes ??
    (payload.data ? Buffer.from(payload.data, "base64") : undefined);
  if (!imageBytes) throw new Error("View preview requires validated bytes.");

  const uploaded = await uploadSandboxFileToConvex({
    sandbox,
    userId: context.userID,
    fullPath: sourcePath,
    // Upload the validated bytes; the sandbox path may have changed since.
    content: imageBytes,
    mediaType: payload.mediaType,
    name: getFilename(sourcePath),
    storageRegion: context.triggerRegion,
  });

  return {
    files: [
      {
        fileId: uploaded.fileId,
        name: uploaded.name,
        mediaType: uploaded.mediaType,
        s3Key: uploaded.s3Key,
      },
    ],
    url: uploaded.url,
  };
}

export const createFile = (
  context: ToolContext,
  toolName: "file" | "file_write" | "file_edit" = "file",
  /** Agent runs only: run-scoped preview URLs that renew after expiry and
   * survive tool rebuilds. Omitted, URLs stay cached for this closure. */
  previewUrlResolver?: FileViewPreviewUrlResolver,
) => {
  const { sandboxManager, modelName, getCurrentModelName } = context;
  const getAuxiliaryVision = () =>
    context.auxiliaryVision?.isEnabled?.() === false
      ? undefined
      : context.auxiliaryVision;
  const getSandboxForFileTool = async (
    abortSignal?: AbortSignal,
    expectedSandboxIdentity?: AgentApprovalSandboxIdentity,
  ) => {
    await context.ptySessionManager.waitForLateSaves(
      context.ptyScopeId ?? context.chatId,
      abortSignal,
    );
    return getSandboxWithFallbackGuard({
      sandboxManager,
      expectedSandboxIdentity,
    });
  };
  const canViewMultimodalFiles = () =>
    supportsMultimodalToolResults(getCurrentModelName?.() ?? modelName);
  // Agent streams consume image-data as a handoff boundary: prepareStep
  // promotes the active text model before the provider sees the tool result.
  const canHandoffMultimodalFiles = context.mode === "agent";
  const canReturnMultimodalFiles = () =>
    !!getAuxiliaryVision() ||
    canHandoffMultimodalFiles ||
    canViewMultimodalFiles();
  const auxiliaryDescriptionCache = new Map<string, Promise<string>>();
  const previewUrlCache = new Map<string, string>();
  // The AI SDK converts each tool result twice: once to record the step and
  // once for the next model request. Only the first success counts as a view.
  const capturedViewCallIds = new Set<string>();
  const captureViewSuccess = (
    toolCallId: string,
    usage: Omit<
      Parameters<typeof captureFileViewImageUsage>[0],
      "context" | "stage" | "outcome"
    >,
  ) => {
    if (capturedViewCallIds.has(toolCallId)) return;
    try {
      captureFileViewImageUsage({
        ...usage,
        context,
        stage: "model_output",
        outcome: "success",
      });
      capturedViewCallIds.add(toolCallId);
    } catch {
      // Telemetry must never break a successful image handoff.
    }
  };
  const describeViewPayload = (
    viewPayload: SandboxViewPayload,
    filename: string,
    auxiliaryVision: NonNullable<ToolContext["auxiliaryVision"]>,
  ): Promise<string> => {
    const existing = auxiliaryDescriptionCache.get(viewPayload.path);
    if (existing) return existing;
    const description = auxiliaryVision
      .describeImage({
        image: getViewPayloadBase64(viewPayload),
        mediaType: viewPayload.mediaType,
        filename,
        source: "file_view",
      })
      .then((result) => result.description);
    auxiliaryDescriptionCache.set(viewPayload.path, description);
    return description;
  };
  const supportsViewInSchema = canReturnMultimodalFiles();
  const fileToolSchema = createFileToolSchema({
    supportsView: supportsViewInSchema,
    approvalGated: !!context.requestToolApproval,
    modelName: context.getCurrentModelName?.() ?? context.modelName,
  });

  return tool({
    ...fileToolSchema,
    // The shared executor also accepts dedicated and legacy write inputs.
    execute: async (
      {
        action,
        path,
        brief,
        text,
        range,
        edits,
      }: Omit<
        InferToolInput<ReturnType<typeof createFileToolSchema>>,
        "action"
      > & {
        action: FileToolAction;
        text?: string;
        edits?: InferToolInput<
          ReturnType<typeof createFileEditToolSchema>
        >["edits"];
      },
      { toolCallId, abortSignal },
    ) => {
      let source: { environment: string; identity: string } | undefined;
      const executeOperation = async () => {
        try {
          // These calls cannot perform a file operation. Reject them before
          // requesting approval or acquiring a sandbox, and mark the outcome so
          // the Agent can distinguish it from an uncertain transport failure.
          if (
            (action === "write" || action === "append") &&
            text === undefined
          ) {
            return {
              error: `text is required for ${action} action`,
              executionOutcome: "not_executed" as const,
            };
          }
          if (action === "edit" && (!edits || edits.length === 0)) {
            return {
              error: "edits array is required for edit action",
              executionOutcome: "not_executed" as const,
            };
          }
          let approvedSandboxIdentity: AgentApprovalSandboxIdentity | undefined;
          // On a user's machine, reading credential files and changing
          // credential, startup or /etc paths need a person's approval in
          // every permission mode.
          const changesFile =
            action === "write" || action === "append" || action === "edit";
          // A raster image cannot be read as text, whatever its directory:
          // redirect before asking for approval to read it.
          if (action === "read" && isRasterImagePath(path)) {
            return { error: RASTER_READ_REDIRECT_MESSAGE };
          }
          const readsFile = action === "read" || action === "view";
          const hostAccess = changesFile
            ? ("write" as const)
            : readsFile
              ? ("read" as const)
              : undefined;
          // Without a working directory a relative sensitive file name (such
          // as authorized_keys) counts as risky on its own.
          let hostFileRisks = hostAccess
            ? classifyHostPath(path, { access: hostAccess })
            : [];
          let hostCommandGuard: string | undefined;
          if (
            hostAccess &&
            sandboxManager?.getEffectivePreference?.() !== "e2b"
          ) {
            const { sandbox } = await getSandboxForFileTool(abortSignal);
            if (isCentrifugoSandbox(sandbox)) {
              // Resolve a relative path where the connected machine would.
              hostFileRisks = classifyHostPath(path, {
                access: hostAccess,
                workingDirectory: sandbox.getWorkingDirectory?.(),
              });
              if (hostFileRisks.length > 0) {
                hostCommandGuard = describeHostCommandRisks(
                  hostFileRisks,
                  hostAccess === "read" ? "file read" : "file change",
                );
              }
            }
          }
          if (readsFile && hostCommandGuard) {
            const requestApproval =
              context.requestHostCommandApproval ?? context.requestToolApproval;
            if (!requestApproval) {
              return {
                error: `${hostCommandGuard} Approval is unavailable in this run, so the file was not read.`,
                approvalDenied: true,
                executionOutcome: "not_executed" as const,
              };
            }
            const approval = await requestApproval({
              toolCallId,
              toolName,
              operation: "file_read",
              target: path,
              brief,
              hostCommandGuard,
              hostRiskCategory: hostFileRisks[0].category,
            });
            if (!approval.approved) {
              return { error: approval.reason, approvalDenied: true };
            }
            // Read from the machine the user approved, never a successor.
            approvedSandboxIdentity = approval.sandboxIdentity;
          }
          if (action === "write" || action === "append" || action === "edit") {
            const requestApproval = hostCommandGuard
              ? (context.requestHostCommandApproval ??
                context.requestToolApproval)
              : context.requestToolApproval;
            if (hostCommandGuard && !requestApproval) {
              return {
                error: `${hostCommandGuard} Approval is unavailable in this run, so the file was not changed.`,
                approvalDenied: true,
                executionOutcome: "not_executed" as const,
              };
            }
            if (requestApproval) {
              const serializedEdits = edits ? JSON.stringify(edits) : undefined;
              const exactContent =
                action === "edit" ? serializedEdits : (text ?? undefined);
              const autoReviewContentComplete =
                exactContent !== undefined &&
                exactContent.length <= MAX_AUTO_REVIEW_FILE_CHANGE_CHARS;
              const approval = await requestApproval({
                toolCallId,
                toolName,
                operation:
                  action === "write"
                    ? "file_write"
                    : action === "append"
                      ? "file_append"
                      : "file_edit",
                target: path,
                brief,
                autoReviewContext: {
                  type: "file_change",
                  action,
                  path,
                  ...(action === "edit"
                    ? autoReviewContentComplete
                      ? { edits }
                      : {}
                    : exactContent !== undefined
                      ? {
                          text: exactContent.slice(
                            0,
                            MAX_AUTO_REVIEW_FILE_CHANGE_CHARS,
                          ),
                        }
                      : {}),
                  complete: autoReviewContentComplete,
                },
                ...(hostCommandGuard
                  ? {
                      hostCommandGuard,
                      hostRiskCategory: hostFileRisks[0].category,
                    }
                  : {}),
              });
              if (approval && !approval.approved) {
                return {
                  error: approval.reason,
                  approvalDenied: true,
                };
              }
              approvedSandboxIdentity = approval?.approved
                ? approval.sandboxIdentity
                : undefined;
            }
          }

          const { sandbox } = await getSandboxForFileTool(
            abortSignal,
            approvedSandboxIdentity,
          );
          // Check again against the machine actually acquired, with its own
          // working directory: the earlier check may have run with no
          // directory, or against another sandbox. Anything the user did not
          // approve is refused.
          if (hostAccess && isCentrifugoSandbox(sandbox)) {
            const approvedLabels = hostCommandGuard
              ? new Set(hostFileRisks.map((risk) => risk.label))
              : new Set<string>();
            const unapproved = classifyHostPath(path, {
              access: hostAccess,
              workingDirectory: sandbox.getWorkingDirectory?.(),
            }).filter((risk) => !approvedLabels.has(risk.label));
            if (unapproved.length > 0) {
              return {
                error:
                  "This file on the connected machine needs approval, but the run's sandbox selection did not point to that machine, so nothing asked for it. The file was not read or changed. Select the connected machine as the sandbox, then retry.",
                executionOutcome: "not_executed" as const,
              };
            }
          }

          source = {
            environment: getSandboxLogFields(sandbox).sandbox_type,
            identity: isCentrifugoSandbox(sandbox)
              ? sandbox.getConnectionId()
              : sandbox.sandboxId,
          };
          switch (action) {
            case "view": {
              const viewStartedAt = Date.now();

              if (!canReturnMultimodalFiles()) {
                captureFileViewImageUsage({
                  context,
                  sandbox,
                  path,
                  stage: "initial_inspection",
                  outcome: "unsupported_model",
                  durationMs: Date.now() - viewStartedAt,
                  failureReason: "unsupported_model",
                  failureDetail: "unsupported_model",
                });
                return { error: MULTIMODAL_UPGRADE_MESSAGE };
              }

              let viewPayload: SandboxViewPayload;
              try {
                // Validate the complete bytes on every vision path before the
                // preview upload can produce a URL a model would receive.
                viewPayload = await readSandboxFileForView(sandbox, path, true);
              } catch (error) {
                const classification = classifyFileViewError(error);
                captureFileViewImageUsage({
                  context,
                  sandbox,
                  path,
                  stage: "initial_inspection",
                  outcome: "inspection_failed",
                  durationMs: Date.now() - viewStartedAt,
                  failureReason: classification.failureReason,
                  failureDetail: classification.failureDetail,
                  failureCategory: classification.failureCategory,
                  expectedFailure: classification.expectedFailure,
                  imageValidationReason: classification.imageValidationReason,
                  errorName: classification.errorName,
                  errorMessageHash: classification.errorMessageHash,
                });
                throw error;
              }

              const filename = getFilename(path);
              let previewFiles: ViewPreviewFile[] = [];
              let previewUploadError: string | undefined;
              try {
                const uploadedPreview = await uploadViewPreviewFiles({
                  context,
                  sandbox,
                  sourcePath: path,
                  payload: viewPayload,
                });
                previewFiles = uploadedPreview.files;
                const previewFileId = String(uploadedPreview.files[0].fileId);
                validateDownloadUrl(uploadedPreview.url);
                if (previewUrlResolver) {
                  previewUrlResolver.remember(
                    previewFileId,
                    uploadedPreview.url,
                  );
                } else {
                  previewUrlCache.set(previewFileId, uploadedPreview.url);
                }
              } catch (error) {
                previewUploadError =
                  error instanceof Error ? error.message : String(error);
                logger.error(
                  "file_view_preview_upload_failed",
                  error instanceof Error ? error : undefined,
                  {
                    event: "file_view_preview_upload_failed",
                    service: "chat-handler",
                    user_id: context.userID,
                    ...getSandboxLogFields(sandbox),
                    file_name: filename,
                    source_path: path,
                    kind: viewPayload.kind,
                    media_type: viewPayload.mediaType,
                    size_bytes: viewPayload.sizeBytes,
                    error: errorToLog(error),
                  },
                );
              }

              let visionDescription: string | undefined;
              let visionDescriptionError: string | undefined;
              const auxiliaryVision = getAuxiliaryVision();
              if (auxiliaryVision) {
                try {
                  // A new explicit view may observe changed file contents and is
                  // also the retry boundary after a prior descriptor failure.
                  auxiliaryDescriptionCache.delete(viewPayload.path);
                  visionDescription = await describeViewPayload(
                    viewPayload,
                    filename,
                    auxiliaryVision,
                  );
                } catch (error) {
                  if (auxiliaryVision.isAborted?.()) throw error;
                  visionDescriptionError =
                    "The auxiliary vision model could not inspect this image. Retry the view action.";
                }
              }

              return {
                action: "view",
                content: `Viewing image file: ${filename} (${viewPayload.mediaType}, ${viewPayload.sizeBytes} bytes).`,
                path,
                filename,
                mediaType: viewPayload.mediaType,
                sizeBytes: viewPayload.sizeBytes,
                kind: viewPayload.kind,
                previewUploadSucceeded: !previewUploadError,
                previewFiles,
                ...(visionDescription ? { visionDescription } : {}),
                ...(visionDescriptionError ? { visionDescriptionError } : {}),
                ...(previewUploadError
                  ? { previewError: previewUploadError }
                  : {}),
              } satisfies ViewMetadata;
            }

            case "read": {
              const filename = path.split("/").pop() || path;
              const readPayload = await readSandboxTextFileWithFallback(
                sandbox,
                path,
                range,
              );

              if (readPayload.imageMediaType) {
                return { error: RASTER_READ_REDIRECT_MESSAGE };
              }

              if (readPayload.tooLarge) {
                const totalLines =
                  readPayload.totalLines > 0
                    ? `${readPayload.totalLines} lines`
                    : "line count unavailable";
                return {
                  content: `Text file: ${filename}\nFile is too large to read in full (${formatBytes(readPayload.sizeBytes)}, ${totalLines}). Use the range parameter to read a smaller slice, e.g. range [1, 200].`,
                };
              }

              if (
                !readPayload.truncated &&
                (!readPayload.content || readPayload.content.trim() === "")
              ) {
                return { error: "File is empty." };
              }

              // Return numbered content once; UI readers strip line prefixes on demand.
              return buildNumberedFileContent({
                filename,
                payload: { ...readPayload, content: readPayload.content ?? "" },
                requestedEndLine: range?.[1],
              });
            }

            case "write": {
              const content = text!; // Checked before approval and sandbox access.
              await writeE2BTextFile(sandbox, path, content, {
                user: "user",
              });

              return `File written: ${path}`;
            }

            case "append": {
              const content = text!; // Checked before approval and sandbox access.
              const existingState = await getSandboxFileState(sandbox, path);
              if (existingState.kind === "unknown") {
                return {
                  error: `Cannot append safely because the existing file size could not be determined for ${path}. ${existingState.error}`,
                };
              }
              if (existingState.kind === "not_file") {
                return {
                  error: `Cannot append to ${path} because it is not a file.`,
                };
              }
              if (
                existingState.kind === "file" &&
                existingState.sizeBytes > MAX_TEXT_FILE_READ_BYTES
              ) {
                await appendSandboxTextFile(sandbox, path, content);
                return {
                  content: `File appended: ${path}\nExisting file is ${formatBytes(existingState.sizeBytes)}, so the full diff preview was skipped to avoid loading the entire file into memory.`,
                };
              }

              if (
                isE2BSandbox(sandbox) &&
                (existingState.kind === "missing" ||
                  (existingState.kind === "file" &&
                    existingState.sizeBytes >
                      E2B_IN_SANDBOX_MUTATION_MIN_BYTES))
              ) {
                const inSandboxResult = await appendE2BTextFileInSandbox(
                  sandbox,
                  path,
                  content,
                  { allowCreate: existingState.kind === "missing" },
                );
                if ("errorKind" in inSandboxResult) {
                  if (inSandboxResult.errorKind === "not_file") {
                    return {
                      error: `Cannot append to ${path} because it is not a file.`,
                    };
                  }
                  if (inSandboxResult.errorKind === "too_large") {
                    await appendSandboxTextFile(sandbox, path, content);
                    return {
                      content: `File appended: ${path}\nExisting file is ${formatBytes(inSandboxResult.sizeBytes)}, so the full diff preview was skipped to avoid loading the entire file into memory.`,
                    };
                  }
                  if (inSandboxResult.errorKind === "create_failed") {
                    return {
                      error: `Cannot append to ${path}: ${inSandboxResult.message}`,
                      executionOutcome: "not_executed" as const,
                    };
                  }
                  return {
                    error: `Cannot append to ${path} because its existing content could not be read. No write was attempted.`,
                    executionOutcome: "not_executed" as const,
                  };
                }

                const appendText = inSandboxResult.hadContent
                  ? convertToLineEnding(content, inSandboxResult.lineEnding)
                  : content;
                const existingPreview = inSandboxResult.truncated
                  ? `${inSandboxResult.existingHead}${FILE_READ_TRUNCATION_MESSAGE}${inSandboxResult.existingTail}`
                  : inSandboxResult.existingFull;

                return {
                  content: `File appended: ${path}`,
                  originalContent: truncateOutput({
                    content: existingPreview,
                    mode: "read-file",
                  }),
                  modifiedContent: truncateOutput({
                    content: existingPreview + appendText,
                    mode: "read-file",
                  }),
                };
              }

              // Read existing content first (even after a `missing` probe, so a
              // file created concurrently before write is preserved, not clobbered).
              let existingContent = "";
              try {
                existingContent = await readSandboxTextForRewrite(
                  sandbox,
                  path,
                );
              } catch (error) {
                // Only a genuine missing-file error after a missing probe may
                // start empty; permission or I/O errors must never overwrite.
                if (
                  existingState.kind !== "missing" ||
                  !isMissingSandboxFileError(error)
                ) {
                  if (context.auxiliaryVision?.isAborted?.()) throw error;
                  return {
                    error: `Cannot append to ${path} because its existing content could not be read. No write was attempted.`,
                    executionOutcome: "not_executed" as const,
                  };
                }
              }

              // Append directly without adding extra newline - agent controls exact content
              const appendText = existingContent
                ? convertToLineEnding(
                    content,
                    detectLineEnding(existingContent),
                  )
                : content;
              const newContent = existingContent + appendText;

              await writeE2BTextFile(sandbox, path, newContent, {
                user: "user",
              });

              // Return both original and modified content for UI diff view in computer sidebar
              // toModelOutput controls what the model sees (summary only)
              return {
                content: `File appended: ${path}`,
                originalContent: truncateOutput({
                  content: existingContent,
                  mode: "read-file",
                }),
                modifiedContent: truncateOutput({
                  content: newContent,
                  mode: "read-file",
                }),
              };
            }

            case "edit": {
              const requiredEdits = edits!; // Checked before approval and sandbox access.
              const existingState = await getSandboxFileState(sandbox, path);
              if (existingState.kind === "unknown") {
                return {
                  error: `Cannot edit ${path} safely because the file size could not be determined. ${existingState.error}`,
                };
              }
              if (existingState.kind === "missing") {
                return {
                  error: `Cannot edit file ${path} - file is empty or does not exist`,
                };
              }
              if (existingState.kind === "not_file") {
                return {
                  error: `Cannot edit ${path} because it is not a file.`,
                };
              }
              if (existingState.sizeBytes > MAX_TEXT_FILE_READ_BYTES) {
                return {
                  error: `File ${path} is too large for the edit action (${formatBytes(existingState.sizeBytes)}). Use a targeted shell command, restore the file from a clean source, or replace it with the write action instead of loading the whole file into memory.`,
                };
              }

              if (
                isE2BSandbox(sandbox) &&
                existingState.sizeBytes > E2B_IN_SANDBOX_MUTATION_MIN_BYTES &&
                !requiredEdits.some((edit) => edit.find === "")
              ) {
                const inSandboxResult = await editE2BTextFileInSandbox(
                  sandbox,
                  path,
                  requiredEdits,
                );
                if ("errorKind" in inSandboxResult) {
                  if (inSandboxResult.errorKind === "missing_finds") {
                    const details = formatMissingFindDetails(
                      requiredEdits,
                      inSandboxResult.missingIndices,
                    );
                    return {
                      error: `Atomic edit failed - the following find string(s) were not found in the file:\n${details}\nNo edits were applied.`,
                    };
                  }
                  if (inSandboxResult.errorKind === "not_file") {
                    return {
                      error: `Cannot edit ${path} because it is not a file.`,
                    };
                  }
                  if (inSandboxResult.errorKind === "too_large") {
                    return {
                      error: `File ${path} is too large for the edit action (${formatBytes(inSandboxResult.sizeBytes)}). Use a targeted shell command, restore the file from a clean source, or replace it with the write action instead of loading the whole file into memory.`,
                    };
                  }
                  return {
                    error: `Cannot edit file ${path} - file is empty or does not exist`,
                  };
                }

                // When both original and modified fit inside the preview budget,
                // the sandbox only sends `originalFull` and we derive `modified`
                // locally to avoid transmitting both copies over the wire.
                if (
                  inSandboxResult.originalFull !== undefined &&
                  !inSandboxResult.modifiedTruncated &&
                  inSandboxResult.modifiedFull === undefined
                ) {
                  const { content, totalReplacements } = applyNormalizedEdits(
                    inSandboxResult.originalFull,
                    requiredEdits,
                  );
                  const numberedLines = formatNumberedLines(content);
                  return {
                    content: truncateOutput({
                      content: `Multi-edit completed: ${requiredEdits.length} edits applied, ${totalReplacements} total replacements made\nLatest content with line numbers:\n${numberedLines}`,
                      mode: "read-file",
                    }),
                    originalContent: truncateOutput({
                      content: inSandboxResult.originalFull,
                      mode: "read-file",
                    }),
                    modifiedContent: truncateOutput({
                      content,
                      mode: "read-file",
                    }),
                  };
                }

                const originalPreview = inSandboxResult.originalTruncated
                  ? `${inSandboxResult.originalHead ?? ""}${FILE_READ_TRUNCATION_MESSAGE}${inSandboxResult.originalTail ?? ""}`
                  : (inSandboxResult.originalFull ?? "");
                const modHead = inSandboxResult.modifiedHeadSame
                  ? (inSandboxResult.originalHead ?? "")
                  : (inSandboxResult.modifiedHead ?? "");
                const modTail = inSandboxResult.modifiedTailSame
                  ? (inSandboxResult.originalTail ?? "")
                  : (inSandboxResult.modifiedTail ?? "");
                const modifiedPreview = inSandboxResult.modifiedTruncated
                  ? `${modHead}${FILE_READ_TRUNCATION_MESSAGE}${modTail}`
                  : (inSandboxResult.modifiedFull ?? "");
                const numberedPreview = inSandboxResult.modifiedTruncated
                  ? formatNumberedPreview({
                      head: modHead,
                      tail: modTail,
                      tailStartLine: inSandboxResult.modifiedTailStartLine ?? 1,
                      tailStartsLine:
                        inSandboxResult.modifiedTailStartsLine ?? true,
                    })
                  : formatNumberedLines(modifiedPreview);

                const hasMiddleDiffContext =
                  inSandboxResult.originalDiffContext !== undefined &&
                  inSandboxResult.modifiedDiffContext !== undefined;
                const originalContentPreview = hasMiddleDiffContext
                  ? buildMiddleEditDiffPreview({
                      head: inSandboxResult.originalHead ?? "",
                      diffContext: inSandboxResult.originalDiffContext!,
                      tail: inSandboxResult.originalTail ?? "",
                    })
                  : truncateOutput({
                      content: originalPreview,
                      mode: "read-file",
                    });
                const modifiedContentPreview = hasMiddleDiffContext
                  ? buildMiddleEditDiffPreview({
                      head: modHead,
                      diffContext: inSandboxResult.modifiedDiffContext!,
                      tail: modTail,
                    })
                  : truncateOutput({
                      content: modifiedPreview,
                      mode: "read-file",
                    });

                return {
                  content: truncateOutput({
                    content: `Multi-edit completed: ${requiredEdits.length} edits applied, ${inSandboxResult.totalReplacements} total replacements made\nLatest content with line numbers:\n${numberedPreview}`,
                    mode: "read-file",
                  }),
                  originalContent: originalContentPreview,
                  modifiedContent: modifiedContentPreview,
                };
              }

              // Read existing content
              const originalContent = await readSandboxTextForRewrite(
                sandbox,
                path,
              );

              if (!originalContent) {
                return {
                  error: `Cannot edit file ${path} - file is empty or does not exist`,
                };
              }

              // Validate all find strings exist before applying any edits (atomic behavior)
              const lineEnding = detectLineEnding(originalContent);
              const normalizedEdits = requiredEdits.map((edit) => ({
                ...edit,
                find: convertToLineEnding(edit.find, lineEnding),
                replace: convertToLineEnding(edit.replace, lineEnding),
              }));
              const missingIndices: number[] = [];
              for (let i = 0; i < normalizedEdits.length; i++) {
                if (!originalContent.includes(normalizedEdits[i].find)) {
                  missingIndices.push(i);
                }
              }

              if (missingIndices.length > 0) {
                const details = formatMissingFindDetails(
                  requiredEdits,
                  missingIndices,
                );
                return {
                  error: `Atomic edit failed - the following find string(s) were not found in the file:\n${details}\nNo edits were applied.`,
                };
              }

              // Apply edits sequentially (all find strings validated above)
              const { content, totalReplacements } = applyNormalizedEdits(
                originalContent,
                requiredEdits,
              );

              // Write the modified content back
              await writeE2BTextFile(sandbox, path, content, {
                user: "user",
              });

              // Format content with line numbers for model output (padded format with pipe separator)
              const numberedLines = formatNumberedLines(content);

              // Return full diff data (persisted for UI)
              // toModelOutput will control what the model sees
              return {
                content: truncateOutput({
                  content: `Multi-edit completed: ${requiredEdits.length} edits applied, ${totalReplacements} total replacements made\nLatest content with line numbers:\n${numberedLines}`,
                  mode: "read-file",
                }),
                originalContent: truncateOutput({
                  content: originalContent,
                  mode: "read-file",
                }),
                modifiedContent: truncateOutput({
                  content,
                  mode: "read-file",
                }),
              };
            }

            default:
              return { error: `Unknown action ${action}` };
          }
        } catch (error) {
          if (error instanceof StoppedBeforeRequestError)
            return {
              error: error.message,
              executionOutcome: "not_executed" as const,
            };
          if (context.auxiliaryVision?.isAborted?.()) throw error;
          if (error instanceof IncompleteFileWriteError)
            return {
              error: error.message,
              // Also an unknown execution outcome, so automatic provider
              // recovery reviews it like any other uncertain tool result.
              executionOutcome: "unknown" as const,
              writeOutcome: error.writeOutcome,
              confirmedChunks: error.confirmedChunks,
              totalChunks: error.totalChunks,
            };
          if (error instanceof LocalFileRequestError && error.changeUnconfirmed)
            return {
              error: `${resolveToolErrorMessage(error)}. The file may already have been changed. Read it before you try again.`,
              executionOutcome: "unknown" as const,
            };
          return {
            error: resolveToolErrorMessage(error),
          };
        }
      };
      const result = await executeOperation();
      if (
        !source ||
        (typeof result === "object" && result !== null && "error" in result)
      )
        return result;
      return {
        ...(typeof result === "string" ? { content: result } : result),
        fileSnapshot: { ...source, capturedAt: Date.now(), path, action },
      };
    },
    // Control what the model sees (exclude large diff content)
    async toModelOutput({ toolCallId, output }) {
      // If output is a string (write action), pass through
      if (typeof output === "string") {
        return { type: "text" as const, value: output };
      }

      if (typeof output === "object" && output !== null) {
        // Handle error responses
        if ("error" in output) {
          return {
            type: "text" as const,
            value: `Error: ${(output as { error: string }).error}`,
          };
        }

        if (
          "action" in output &&
          (output as { action?: string }).action === "view"
        ) {
          const viewOutput = output as ViewMetadata;

          if (!canReturnMultimodalFiles()) {
            return {
              type: "text" as const,
              value: `Error: ${MULTIMODAL_UPGRADE_MESSAGE}`,
            };
          }

          const auxiliaryVision = getAuxiliaryVision();
          if (auxiliaryVision) {
            if (viewOutput.visionDescription) {
              return {
                type: "text" as const,
                value: formatImageDescriptionForModel(
                  viewOutput.content,
                  viewOutput.filename,
                  viewOutput.visionDescription,
                ),
              };
            }
            if (viewOutput.visionDescriptionError) {
              return {
                type: "text" as const,
                value: `Error: ${viewOutput.visionDescriptionError}`,
              };
            }

            // Older persisted view results predate auxiliary descriptions.
            // Resolve them once per request and keep the result in the tool
            // closure so repeated prepareStep conversions do not rebill it.
            try {
              const { sandbox } = await getSandboxForFileTool();
              const viewPayload = await readSandboxFileForView(
                sandbox,
                viewOutput.path,
                true,
              );
              const description = await describeViewPayload(
                viewPayload,
                viewOutput.filename,
                auxiliaryVision,
              );
              return {
                type: "text" as const,
                value: formatImageDescriptionForModel(
                  viewOutput.content,
                  viewOutput.filename,
                  description,
                ),
              };
            } catch (error) {
              if (auxiliaryVision.isAborted?.()) throw error;
              return {
                type: "text" as const,
                value:
                  "Error: The auxiliary vision model could not inspect this historical image. Retry the view action.",
              };
            }
          }

          const viewStartedAt = Date.now();
          let outputSandbox: any | undefined;
          const previewFile = viewOutput.previewFiles?.[0];
          if (previewFile) {
            try {
              const previewFileId = String(previewFile.fileId);
              let imageUrl = previewUrlResolver
                ? await previewUrlResolver.resolve(previewFileId)
                : previewUrlCache.get(previewFileId);
              if (!imageUrl && !previewUrlResolver) {
                imageUrl = await getSandboxUploadedFileUrl({
                  fileId: previewFile.fileId,
                  userId: context.userID,
                });
              }

              if (imageUrl) {
                validateDownloadUrl(imageUrl);
                if (!previewUrlResolver) {
                  previewUrlCache.set(previewFileId, imageUrl);
                }
                captureViewSuccess(toolCallId, {
                  path: viewOutput.path,
                  durationMs: Date.now() - viewStartedAt,
                  mediaType: viewOutput.mediaType,
                  sizeBytes: viewOutput.sizeBytes,
                  previewUploadSucceeded: viewOutput.previewUploadSucceeded,
                });

                return {
                  type: "content" as const,
                  value: [
                    { type: "text" as const, text: viewOutput.content },
                    { type: "image-url" as const, url: imageUrl },
                  ],
                };
              }
            } catch {
              // Fall back to a validated inline image when the preview URL is
              // unavailable, expired, or temporarily cannot be refreshed.
            }
          }

          try {
            const { sandbox } = await getSandboxForFileTool();
            outputSandbox = sandbox;
            const viewPayload = await readSandboxFileForView(
              sandbox,
              viewOutput.path,
              true,
            );

            captureViewSuccess(toolCallId, {
              sandbox,
              path: viewOutput.path,
              durationMs: Date.now() - viewStartedAt,
              mediaType: viewPayload.mediaType,
              sizeBytes: viewPayload.sizeBytes,
              previewUploadSucceeded: viewOutput.previewUploadSucceeded,
            });

            return {
              type: "content" as const,
              value: [
                { type: "text" as const, text: viewOutput.content },
                {
                  type: "image-data" as const,
                  data: getViewPayloadBase64(viewPayload),
                  mediaType: viewPayload.mediaType,
                },
              ],
            };
          } catch (error) {
            try {
              const sandbox =
                outputSandbox ?? (await getSandboxForFileTool()).sandbox;
              const classification = classifyFileViewError(error);
              captureFileViewImageUsage({
                context,
                sandbox,
                path: viewOutput.path,
                stage: "model_output",
                outcome: "inspection_failed",
                durationMs: Date.now() - viewStartedAt,
                mediaType: viewOutput.mediaType,
                sizeBytes: viewOutput.sizeBytes,
                previewUploadSucceeded: viewOutput.previewUploadSucceeded,
                failureReason: classification.failureReason,
                failureDetail: classification.failureDetail,
                failureCategory: classification.failureCategory,
                expectedFailure: classification.expectedFailure,
                imageValidationReason: classification.imageValidationReason,
                errorName: classification.errorName,
                errorMessageHash: classification.errorMessageHash,
              });
            } catch {
              // Preserve the model-visible error if telemetry capture itself fails.
            }
            return {
              type: "text" as const,
              value: `Error: ${resolveToolErrorMessage(error)}`,
            };
          }
        }

        // For read, edit, and append actions, return the content message
        if ("content" in output) {
          return {
            type: "text" as const,
            value: (output as { content: string }).content,
          };
        }
      }

      // Fallback: stringify the output
      return { type: "text" as const, value: JSON.stringify(output) };
    },
  });
};

// Share the guarded executor and transport behavior with legacy file calls.
export const createFileWrite = (context: ToolContext) => {
  const file = createFile(context, "file_write");
  return tool<
    InferToolInput<ReturnType<typeof createFileWriteToolSchema>>,
    InferToolOutput<typeof file>
  >({
    ...createFileWriteToolSchema({
      approvalGated: !!context.requestToolApproval,
      modelName: context.getCurrentModelName?.() ?? context.modelName,
    }),
    execute: (input, options) => file.execute!(input, options),
    // Writes return text only, so formatting one never needs the sandbox.
    toModelOutput: createPureFileModelOutput,
  });
};

// Share the guarded edit executor while exposing a schema that requires edits.
export const createFileEdit = (context: ToolContext) => {
  const file = createFile(context, "file_edit");
  return tool<
    InferToolInput<ReturnType<typeof createFileEditToolSchema>>,
    InferToolOutput<typeof file>
  >({
    ...createFileEditToolSchema({
      approvalGated: !!context.requestToolApproval,
      modelName: context.getCurrentModelName?.() ?? context.modelName,
    }),
    execute: (input, options) =>
      file.execute!({ ...input, action: "edit" }, options),
    toModelOutput: ({ output }) => {
      if (typeof output === "object" && output !== null) {
        if ("error" in output) {
          return { type: "text" as const, value: `Error: ${output.error}` };
        }
        if ("content" in output) {
          return { type: "text" as const, value: output.content };
        }
      }
      return { type: "text" as const, value: JSON.stringify(output) };
    },
  });
};
