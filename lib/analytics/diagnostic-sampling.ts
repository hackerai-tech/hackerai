/** Rates share one hash, so each lower rate selects a subset of the 10% IDs. */
const MODULUS = { 0.1: 10, 0.01: 100, 0.001: 1000 } as const;

export type DiagnosticSampleRate = keyof typeof MODULUS;

/** Stable selection of opaque operation IDs; never hash user content. */
export function sampleDiagnosticOperation(
  operationId: string,
  rate: DiagnosticSampleRate = 0.1,
): boolean {
  let hash = 2166136261;
  for (let index = 0; index < operationId.length; index++) {
    hash = Math.imul(hash ^ operationId.charCodeAt(index), 16777619);
  }
  return (hash >>> 0) % MODULUS[rate] === 0;
}
