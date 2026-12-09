import fs from "node:fs";
import path from "node:path";

const buildEnvironmentKeys = [
  "POSTHOG_CLI_API_KEY",
  "POSTHOG_CLI_PROJECT_ID",
  "VERCEL_ENV",
] as const;

const originalBuildEnvironment = Object.fromEntries(
  buildEnvironmentKeys.map((key) => [key, process.env[key]]),
);

async function loadNextConfig(environment: Record<string, string>) {
  jest.resetModules();

  for (const key of buildEnvironmentKeys) {
    delete process.env[key];
  }
  Object.assign(process.env, environment);

  return (await import("../next.config")).default;
}

afterAll(() => {
  for (const key of buildEnvironmentKeys) {
    const originalValue = originalBuildEnvironment[key];
    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
    }
  }
});

describe("Next.js build settings", () => {
  test("enables source maps and type checking for Vercel production", async () => {
    const config = await loadNextConfig({
      POSTHOG_CLI_API_KEY: "phx_test",
      POSTHOG_CLI_PROJECT_ID: "project_test",
      VERCEL_ENV: "production",
    });

    expect(config.productionBrowserSourceMaps).toBe(true);
    expect(config.typescript?.ignoreBuildErrors).toBe(false);
  });

  test("disables source maps and skips duplicate type checking for previews", async () => {
    const config = await loadNextConfig({
      POSTHOG_CLI_API_KEY: "phx_test",
      POSTHOG_CLI_PROJECT_ID: "project_test",
      VERCEL_ENV: "preview",
    });

    expect(config.productionBrowserSourceMaps).toBe(false);
    expect(config.typescript?.ignoreBuildErrors).toBe(true);
  });

  test("keeps local builds type-safe without uploading source maps", async () => {
    const config = await loadNextConfig({
      POSTHOG_CLI_API_KEY: "phx_test",
      POSTHOG_CLI_PROJECT_ID: "project_test",
    });

    expect(config.productionBrowserSourceMaps).toBe(false);
    expect(config.typescript?.ignoreBuildErrors).toBe(false);
  });

  test("sets long-lived Cache-Control headers on /images/* and /fonts/* while keeping images unoptimized", async () => {
    const config = await loadNextConfig({});
    const headers = await config.headers?.();

    expect(headers).toEqual(
      expect.arrayContaining([
        {
          source: "/images/:path*",
          headers: [
            {
              key: "Cache-Control",
              value: "public, max-age=604800, stale-while-revalidate=2592000",
            },
          ],
        },
        {
          source: "/fonts/:path*",
          headers: [
            {
              key: "Cache-Control",
              value: "public, max-age=604800, stale-while-revalidate=2592000",
            },
          ],
        },
      ]),
    );
    expect(config.images?.unoptimized).toBe(true);
    expect(config.experimental?.optimizePackageImports).toEqual(
      expect.arrayContaining([
        "lucide-react",
        "date-fns",
        "radix-ui",
        "@dnd-kit/core",
        "react-day-picker",
        "@workos-inc/widgets",
      ]),
    );
  });

  test("preserves request-time session resolution on /download and ships AVIF/WebP assets without dead images", async () => {
    const downloadPage = (await import("../app/download/page")) as {
      dynamic?: string;
    };
    expect(downloadPage.dynamic).not.toBe("force-static");

    const repoRoot = path.resolve(__dirname, "..");
    for (const expectedAsset of [
      "public/images/hackerai-product-agent.png",
      "public/images/hackerai-product-agent.avif",
      "public/images/hackerai-product-agent.webp",
      "public/images/hackerai-product-finding.jpg",
      "public/images/hackerai-product-finding.avif",
      "public/images/hackerai-product-finding.webp",
      "public/images/hackerai-product-finding-mobile.jpg",
      "public/images/hackerai-product-finding-mobile.avif",
      "public/images/hackerai-product-finding-mobile.webp",
      "public/images/hackerai-product-findings-mobile.jpg",
      "public/images/hackerai-product-findings-mobile.avif",
      "public/images/hackerai-product-findings-mobile.webp",
      "public/images/hackerai-workspace.png",
      "public/icon-192x192.png",
      "public/icon-256x256.png",
      "public/icon-512x512.png",
      "public/apple-touch-icon.png",
    ]) {
      expect(fs.existsSync(path.join(repoRoot, expectedAsset))).toBe(true);
    }

    for (const removedAsset of [
      "public/images/hackerai-mobile.png",
      "public/images/referral-popup-hackerai.avif",
    ]) {
      expect(fs.existsSync(path.join(repoRoot, removedAsset))).toBe(false);
    }
  });
});
