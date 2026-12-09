import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import {
  fillEnvTemplate,
  SETUP_ENV_KEYS,
  type SetupEnvKey,
} from "../lib/env-template";

const exampleTemplate = readFileSync(
  path.join(__dirname, "..", "..", ".env.local.example"),
  "utf8",
);

describe("fillEnvTemplate", () => {
  it("writes every value setup collects into the real .env.local.example", () => {
    const values = Object.fromEntries(
      SETUP_ENV_KEYS.map((key) => [key, `value-for-${key}`]),
    ) as Record<SetupEnvKey, string>;

    const parsed = parse(fillEnvTemplate(exampleTemplate, values));

    for (const key of SETUP_ENV_KEYS) {
      expect(parsed[key]).toBe(`value-for-${key}`);
    }
  });

  it("keeps template defaults for skipped optional values", () => {
    const parsed = parse(
      fillEnvTemplate(exampleTemplate, {
        OPENROUTER_API_KEY: "sk-or-test",
        OPENAI_API_KEY: "",
      }),
    );

    expect(parsed.OPENROUTER_API_KEY).toBe("sk-or-test");
    expect(parsed.OPENAI_API_KEY).toBe("");
    expect(parsed.AWS_S3_REGION).toBe("us-east-1");
  });

  it("rejects a template that dropped a variable setup writes", () => {
    const template = exampleTemplate.replace(/^OPENAI_API_KEY=.*$/m, "");

    expect(() => fillEnvTemplate(template, {})).toThrow("OPENAI_API_KEY");
  });
});
