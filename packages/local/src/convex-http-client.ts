// Bundle the HTTP client so published installs do not pull the full SDK tree.
export { ConvexHttpClient } from "convex/browser";
// From the same bundle, so `instanceof` matches the errors the client throws.
export { ConvexError } from "convex/values";
