import { TextDecoder, TextEncoder } from "util";
import { ReadableStream, TransformStream } from "stream/web";

// Learn more: https://github.com/testing-library/jest-dom
if (typeof window !== "undefined") {
  require("@testing-library/jest-dom");
}

// Mock environment variables
process.env.NEXT_PUBLIC_CONVEX_URL = "https://test.convex.cloud";
// Model a billed deployment. Without a Stripe key, Free accounts can resolve to
// SELF_HOSTED_PLAN (lib/auth/entitlements.ts selfHostedPlan); tests of
// that behavior remove this key themselves.
process.env.STRIPE_SECRET_KEY = "sk_test_jest_billed_deployment";
// Ignore a SELF_HOSTED_PLAN exported in the developer's shell.
delete process.env.SELF_HOSTED_PLAN;
delete process.env.SELF_HOSTED_MODE;

// Polyfill TextEncoder/TextDecoder for gpt-tokenizer
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

// Polyfill Web Streams API for AI SDK
global.ReadableStream = ReadableStream;
global.TransformStream = TransformStream;

// Mock window.matchMedia for DOM tests; pure report/PDF tests run in Node.
if (typeof window !== "undefined")
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: jest.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: jest.fn(), // Deprecated
      removeListener: jest.fn(), // Deprecated
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })),
  });

// Global test utilities
global.beforeEach(() => {
  // Clear mocks before each test
  jest.clearAllMocks();
});
