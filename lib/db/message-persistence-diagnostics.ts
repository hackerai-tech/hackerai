import type { UIMessagePart } from "ai";

const UNKNOWN_PART_TYPE = "unknown";

const getPartType = (part: unknown): string => {
  if (!part || typeof part !== "object") return UNKNOWN_PART_TYPE;
  const type = (part as { type?: unknown }).type;
  return typeof type === "string" && type.length > 0 ? type : UNKNOWN_PART_TYPE;
};

export function getMessagePersistenceDiagnostics(
  parts: UIMessagePart<any, any>[],
) {
  const partTypes: Record<string, number> = {};
  let largestPartType = UNKNOWN_PART_TYPE;
  let largestPartSizeBytes = 0;
  let textChars = 0;
  let reasoningChars = 0;
  let toolPartCount = 0;
  let dataPartCount = 0;
  let stepStartCount = 0;
  // Accumulate exact UTF-8 byte size of JSON.stringify(parts) in the same pass
  // ("[]" = 2 bytes, plus each serialized element and "," separators) instead
  // of stringifying the entire parts array a second time.
  let serializedPartsBytes = 2;
  let allPartsSerializable = true;

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const partType = getPartType(part);
    partTypes[partType] = (partTypes[partType] ?? 0) + 1;

    let partSizeBytes = 0;
    try {
      const serialized = JSON.stringify(part);
      if (serialized === undefined) {
        // JSON.stringify encodes undefined/function/symbol array elements as "null".
        serializedPartsBytes += 4;
      } else {
        partSizeBytes = Buffer.byteLength(serialized, "utf-8");
        serializedPartsBytes += partSizeBytes;
      }
    } catch {
      allPartsSerializable = false;
    }
    if (index > 0) {
      serializedPartsBytes += 1;
    }

    if (partSizeBytes > largestPartSizeBytes) {
      largestPartType = partType;
      largestPartSizeBytes = partSizeBytes;
    }

    if (partType === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") textChars += text.length;
    } else if (partType === "reasoning") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") reasoningChars += text.length;
    } else if (partType === "step-start") {
      stepStartCount++;
    }

    if (partType.startsWith("tool-") || partType === "dynamic-tool") {
      toolPartCount++;
    }
    if (partType.startsWith("data-")) {
      dataPartCount++;
    }
  }

  const partsSizeBytes = allPartsSerializable ? serializedPartsBytes : 0;

  return {
    part_count: parts.length,
    parts_size_bytes: partsSizeBytes,
    parts_size_kb: Math.round(partsSizeBytes / 1024),
    part_types: partTypes,
    largest_part_type: largestPartType,
    largest_part_size_bytes: largestPartSizeBytes,
    largest_part_size_kb: Math.round(largestPartSizeBytes / 1024),
    text_chars: textChars,
    reasoning_chars: reasoningChars,
    tool_part_count: toolPartCount,
    data_part_count: dataPartCount,
    step_start_count: stepStartCount,
  };
}
