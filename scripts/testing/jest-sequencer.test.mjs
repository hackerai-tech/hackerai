import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const Sequencer = require("./jest-sequencer.cjs");
const suitePath = (file) => relative(root, file).replaceAll("\\", "/");

test("BalancedTestSequencer partitions every test losslessly, deterministically, and balances heavy suites", () => {
  const sizes = new Map([
    [
      "lib/ai/tools/utils/__tests__/browser-saved-login-program.test.ts",
      50_000,
    ],
    ["lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts", 45_000],
    ["app/services/__tests__/desktop-sandbox-bridge.test.ts", 674_000],
    ["app/components/__tests__/ChatInput.integration.test.tsx", 195_000],
    ["lib/fast-a.test.ts", 4_000],
    ["lib/fast-b.test.ts", 4_000],
    ["lib/fast-c.test.ts", 4_000],
    ["lib/fast-d.test.ts", 4_000],
    ["lib/large-fast.test.ts", 250_000],
  ]);
  const makeTests = (paths) =>
    paths.map((rel) => ({
      path: join(root, rel),
      context: {
        config: {
          rootDir: root,
          cache: false,
          cacheDirectory: tmpdir(),
          id: "t",
        },
        hasteFS: {
          getSize: (p) => sizes.get(suitePath(p)) ?? 1_000,
        },
      },
    }));
  const paths = [...sizes.keys()];
  const forward = makeTests(paths);
  const reversed = makeTests([...paths].reverse());

  const seen = new Set();
  const shardTops = [];
  for (let shardIndex = 1; shardIndex <= 4; shardIndex++) {
    const a = Sequencer.partitionShard(forward, { shardIndex, shardCount: 4 });
    const b = Sequencer.partitionShard(reversed, { shardIndex, shardCount: 4 });
    assert.deepEqual(
      a.map((t) => t.path),
      b.map((t) => t.path),
      `shard ${shardIndex} must be input-order independent`,
    );
    shardTops.push(suitePath(a[0].path));
    for (const t of a) {
      assert.equal(seen.has(t.path), false, `duplicate test ${t.path}`);
      seen.add(t.path);
    }
  }
  assert.equal(seen.size, paths.length);
  // Top 4 heaviest suites must land on 4 distinct shards.
  assert.deepEqual(
    new Set(shardTops),
    new Set([
      "lib/ai/tools/utils/__tests__/browser-saved-login-program.test.ts",
      "lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts",
      "app/services/__tests__/desktop-sandbox-bridge.test.ts",
      "app/components/__tests__/ChatInput.integration.test.tsx",
    ]),
  );

  // Cold sort places medium-sized heavy suites ahead of larger fast suites.
  const seq = new Sequencer();
  const sorted = seq.sort(reversed).map((t) => suitePath(t.path));
  assert.equal(
    sorted[0],
    "app/components/__tests__/ChatInput.integration.test.tsx",
  );
  assert.ok(
    sorted.indexOf(
      "lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts",
    ) < sorted.indexOf("lib/large-fast.test.ts"),
  );
});

// A renamed or split suite silently loses its weight and unbalances the shards.
test("every measured slow suite still exists", () => {
  assert.deepEqual(
    Object.keys(Sequencer.MEASURED_SECONDS).filter(
      (file) => !existsSync(join(root, file)),
    ),
    [],
  );
});
