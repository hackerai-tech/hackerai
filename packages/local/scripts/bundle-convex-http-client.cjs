const { copyFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { buildSync } = require("esbuild");

const result = buildSync({
  entryPoints: ["src/convex-http-client.ts"],
  outfile: "dist/convex-http-client.js",
  bundle: true,
  // Use the portable HTTP entry so Convex's Node WebSocket code stays out.
  platform: "neutral",
  target: "node18",
  format: "cjs",
  metafile: true,
});

const { inputs } = result.metafile.outputs["dist/convex-http-client.js"];
const includesWebSocket = Object.keys(inputs).some(
  (file) =>
    file.endsWith("/simple_client-node.js") ||
    file.includes("/node_modules/ws/"),
);
if (includesWebSocket) {
  throw new Error(
    "The Local Convex HTTP bundle unexpectedly contains WebSocket code.",
  );
}

const convexDirectory = dirname(require.resolve("convex/package.json"));
copyFileSync(join(convexDirectory, "LICENSE"), "dist/CONVEX-LICENSE.txt");
