type MessageWithParts = {
  parts?: unknown[];
};

type SanitizePartResult = {
  part: unknown;
  changed: boolean;
};

const PROVIDER_METADATA_KEYS = [
  "providerMetadata",
  "callProviderMetadata",
  "resultProviderMetadata",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

function stripOpenRouterReasoningDetailsFromMetadata(metadata: unknown): {
  metadata: unknown;
  changed: boolean;
} {
  if (!isRecord(metadata)) return { metadata, changed: false };

  const openrouter = metadata.openrouter;
  if (!isRecord(openrouter) || !hasOwn(openrouter, "reasoning_details")) {
    return { metadata, changed: false };
  }

  const { reasoning_details, ...openrouterRest } = openrouter;
  const cleanedMetadata = { ...metadata };
  if (Object.keys(openrouterRest).length > 0) {
    cleanedMetadata.openrouter = openrouterRest;
  } else {
    delete cleanedMetadata.openrouter;
  }

  return { metadata: cleanedMetadata, changed: true };
}

function sanitizeOpenRouterReasoningPartMetadata(
  part: unknown,
): SanitizePartResult {
  if (!isRecord(part)) return { part, changed: false };

  let changed = false;
  const cleanedPart = { ...part };

  for (const key of PROVIDER_METADATA_KEYS) {
    if (!hasOwn(cleanedPart, key)) continue;

    const result = stripOpenRouterReasoningDetailsFromMetadata(
      cleanedPart[key],
    );
    if (!result.changed) continue;

    changed = true;
    if (
      isRecord(result.metadata) &&
      Object.keys(result.metadata).length === 0
    ) {
      delete cleanedPart[key];
    } else {
      cleanedPart[key] = result.metadata;
    }
  }

  return changed ? { part: cleanedPart, changed } : { part, changed: false };
}

function stripAllProviderMetadataFromPart(part: unknown): SanitizePartResult {
  if (!isRecord(part)) return { part, changed: false };

  let hasMetadata = false;
  for (const key of PROVIDER_METADATA_KEYS) {
    if (hasOwn(part, key)) {
      hasMetadata = true;
      break;
    }
  }
  if (!hasMetadata) return { part, changed: false };

  const cleanedPart = { ...part };
  for (const key of PROVIDER_METADATA_KEYS) {
    delete cleanedPart[key];
  }
  return { part: cleanedPart, changed: true };
}

/**
 * Strips all client-unused `*ProviderMetadata` fields from message parts.
 * Use ONLY for client-facing queries — backend model history needs provider
 * metadata for Anthropic/Gemini/OpenAI multi-turn prompt continuity.
 */
export function stripProviderMetadataFromParts<T extends unknown[]>(
  parts: T,
): T {
  let changed = false;
  const nextParts: unknown[] = [];

  for (const part of parts) {
    const result = stripAllProviderMetadataFromPart(part);
    if (result.changed) changed = true;
    nextParts.push(result.part);
  }

  return changed ? (nextParts as T) : parts;
}

function getProviderMetadataEntries(
  part: unknown,
): Partial<Record<(typeof PROVIDER_METADATA_KEYS)[number], unknown>> | null {
  if (!isRecord(part)) return null;
  let found = false;
  const entries: Partial<
    Record<(typeof PROVIDER_METADATA_KEYS)[number], unknown>
  > = {};
  for (const key of PROVIDER_METADATA_KEYS) {
    if (hasOwn(part, key) && part[key] !== undefined) {
      entries[key] = part[key];
      found = true;
    }
  }
  return found ? entries : null;
}

/**
 * Rehydrates client-stripped `*ProviderMetadata` fields on client-supplied
 * historical messages (e.g. local-desktop regenerate payloads) from backend
 * Convex messages matched by message ID and part identity.
 */
export function rehydrateProviderMetadataFromBackendMessages<
  T extends { id?: string; parts?: unknown[] },
>(clientMessages: T[], backendMessages: ReadonlyArray<T>): T[] {
  if (clientMessages.length === 0 || backendMessages.length === 0) {
    return clientMessages;
  }

  const backendById = new Map<string, T>();
  for (const msg of backendMessages) {
    if (typeof msg.id === "string" && msg.id.length > 0) {
      backendById.set(msg.id, msg);
    }
  }
  if (backendById.size === 0) return clientMessages;

  let anyMessageChanged = false;
  const nextMessages = clientMessages.map((clientMsg) => {
    if (
      typeof clientMsg.id !== "string" ||
      !Array.isArray(clientMsg.parts) ||
      clientMsg.parts.length === 0
    ) {
      return clientMsg;
    }
    const backendMsg = backendById.get(clientMsg.id);
    if (!backendMsg || !Array.isArray(backendMsg.parts)) {
      return clientMsg;
    }

    const usedBackendIndices = new Set<number>();
    let messageChanged = false;

    const nextParts = clientMsg.parts.map((clientPart, idx) => {
      if (!isRecord(clientPart)) return clientPart;
      const partType = clientPart.type;
      const toolCallId =
        typeof clientPart.toolCallId === "string"
          ? clientPart.toolCallId
          : undefined;

      let matchedIndex = -1;
      const directCandidate = backendMsg.parts![idx];
      if (
        !usedBackendIndices.has(idx) &&
        isRecord(directCandidate) &&
        directCandidate.type === partType &&
        (toolCallId === undefined ||
          directCandidate.toolCallId === toolCallId) &&
        (typeof clientPart.text !== "string" ||
          directCandidate.text === clientPart.text)
      ) {
        matchedIndex = idx;
      } else {
        for (let bIdx = 0; bIdx < backendMsg.parts!.length; bIdx += 1) {
          if (usedBackendIndices.has(bIdx)) continue;
          const candidate = backendMsg.parts![bIdx];
          if (!isRecord(candidate) || candidate.type !== partType) continue;
          if (toolCallId !== undefined) {
            if (candidate.toolCallId !== toolCallId) continue;
          } else if (
            typeof clientPart.text === "string" &&
            candidate.text !== clientPart.text
          ) {
            continue;
          }
          matchedIndex = bIdx;
          break;
        }
      }

      if (matchedIndex === -1) return clientPart;
      usedBackendIndices.add(matchedIndex);

      const backendMetadata = getProviderMetadataEntries(
        backendMsg.parts![matchedIndex],
      );
      if (!backendMetadata) return clientPart;

      let partChanged = false;
      const mergedPart: Record<string, unknown> = { ...clientPart };
      for (const key of PROVIDER_METADATA_KEYS) {
        if (
          hasOwn(backendMetadata, key) &&
          (!hasOwn(mergedPart, key) || mergedPart[key] === undefined)
        ) {
          mergedPart[key] = backendMetadata[key];
          partChanged = true;
        }
      }

      if (!partChanged) return clientPart;
      messageChanged = true;
      return mergedPart;
    });

    if (!messageChanged) return clientMsg;
    anyMessageChanged = true;
    return { ...clientMsg, parts: nextParts };
  });

  return anyMessageChanged ? nextMessages : clientMessages;
}

export function stripOpenRouterReasoningMetadataFromParts<T extends unknown[]>(
  parts: T,
): T {
  let changed = false;
  const nextParts: unknown[] = [];

  for (const part of parts) {
    const result = sanitizeOpenRouterReasoningPartMetadata(part);
    if (result.changed) changed = true;
    nextParts.push(result.part);
  }

  return changed ? (nextParts as T) : parts;
}

export function stripOpenRouterReasoningMetadataFromMessage<
  T extends MessageWithParts,
>(message: T): T {
  if (!Array.isArray(message.parts)) return message;

  const parts = stripOpenRouterReasoningMetadataFromParts(message.parts);
  return parts === message.parts ? message : { ...message, parts };
}

export function stripOpenRouterReasoningMetadataFromMessages<
  T extends MessageWithParts,
>(messages: T[]): T[] {
  let changed = false;
  const nextMessages = messages.map((message) => {
    const sanitized = stripOpenRouterReasoningMetadataFromMessage(message);
    if (sanitized !== message) changed = true;
    return sanitized;
  });

  return changed ? nextMessages : messages;
}
