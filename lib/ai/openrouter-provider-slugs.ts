/**
 * OpenRouter reports providers by display name ("InferenceNet"), while
 * `provider.ignore` takes slugs ("inference-net"). Display names are not
 * reliably convertible, so only verified pairs are mapped. Source: the
 * public https://openrouter.ai/api/v1/providers list, for the providers
 * serving the paid recovery models (DeepSeek V4.1 Flash 1017 zero-data-retention
 * endpoints, Ergo, Kimi K3 and Grok 4.6; checked 2026-12-08). An unlisted name
 * stays unknown rather than guessed.
 */
const OPENROUTER_PROVIDER_SLUGS: Readonly<Record<string, string>> = {
  akashml: "akashml",
  alibaba: "alibaba",
  "amazon bedrock": "amazon-bedrock",
  baseten: "baseten",
  chutes: "chutes",
  cloudflare: "cloudflare",
  cohere: "cohere",
  coreweave: "coreweave",
  crusoe: "crusoe",
  deepinfra: "deepinfra",
  digitalocean: "digitalocean",
  doubleword: "doubleword",
  featherless: "featherless",
  fireworks: "fireworks",
  google: "google-vertex",
  inceptron: "inceptron",
  inferencenet: "inference-net",
  "io net": "io-net",
  ionstream: "ionstream",
  kt: "kt",
  makora: "makora",
  mistral: "mistral",
  modal: "modal",
  modelrun: "modelrun",
  "moonshot ai": "moonshotai",
  morph: "morph",
  "near ai": "near-ai",
  nebius: "nebius",
  parasail: "parasail",
  "pareto inference": "pareto-inference",
  "particle ai": "particle-ai",
  "pearl research": "pearl-research",
  primalabs: "primalabs",
  primeintellect: "primeintellect",
  reka: "reka",
  relace: "relace",
  river: "river",
  "sail research": "sail-research",
  tenstorrent: "tenstorrent",
  together: "together",
  venice: "venice",
  wafer: "wafer",
  xai: "xai",
};

/** Verified OpenRouter slug for a provider display name, or undefined. */
export const resolveOpenRouterProviderSlug = (
  displayName: string | undefined,
): string | undefined => {
  const key = displayName?.trim().toLowerCase();
  return key && Object.hasOwn(OPENROUTER_PROVIDER_SLUGS, key)
    ? OPENROUTER_PROVIDER_SLUGS[key]
    : undefined;
};
