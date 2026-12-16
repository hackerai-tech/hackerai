import type { SelectedModel } from "@/types/chat";

export interface ModelOption {
  id: SelectedModel;
  label: string;
  /** Capability line shown under the name in the selector. */
  description: string;
}

export const AUTO_MODEL_DESCRIPTION =
  "Balances speed and reasoning for each request.";

export const AGENT_MODEL_OPTIONS: ModelOption[] = [
  {
    id: "hackerai-fast",
    label: "HackerAI Fast",
    description: "Quick answers and straightforward tasks.",
  },
  {
    id: "hackerai-pro",
    label: "HackerAI Pro",
    description: "Deeper reasoning for technical tasks.",
  },
  {
    id: "hackerai-max",
    label: "HackerAI Max",
    description: "Advanced reasoning for complex investigations.",
  },
];
