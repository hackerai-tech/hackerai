const { createRequire } = require("node:module");
const path = require("node:path");

const jestPkg = require.resolve("jest/package.json");
const corePkg = createRequire(jestPkg).resolve("@jest/core/package.json");
const TestSequencer = createRequire(corePkg)("@jest/test-sequencer").default;

// Fixed per-file weight (in synthetic byte equivalents) so shard balancing
// accounts for Jest environment/module bootstrap alongside file size.
const BASE_FILE_OVERHEAD = 12_000;

// Deterministic weight floors for known multi-second suites whose file size
// understates their runtime on cold CI runners (e.g. Linux subprocess storms).
// Every shard computes the exact same weights, guaranteeing a lossless 1-to-1
// partition across shards without cross-runner cache coordination.
const KNOWN_HEAVY_WEIGHTS = Object.freeze({
  "lib/ai/tools/utils/__tests__/browser-saved-login-program.test.ts": 1_200_000,
  "lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts": 900_000,
  "app/services/__tests__/desktop-sandbox-bridge.test.ts": 700_000,
  "app/components/__tests__/ChatInput.integration.test.tsx": 550_000,
  "lib/ai/tools/utils/__tests__/browser-session-verification.test.ts": 400_000,
  "lib/db/__tests__/service-query-recovery.test.ts": 400_000,
  "lib/ai/browser-handoff/__tests__/relay-stop.test.ts": 350_000,
  "lib/ai/tools/__tests__/run-terminal-cmd.test.ts": 350_000,
  "lib/actions/__tests__/index.test.ts": 300_000,
  "lib/db/__tests__/actions-save-message.test.ts": 300_000,
  "trigger/__tests__/agent-queue-dispatch.test.ts": 280_000,
  "lib/chat/summarization/__tests__/index.test.ts": 280_000,
  "lib/ai/tools/utils/__tests__/browser-sessions-saved-logins.test.ts": 260_000,
  "lib/ai/tools/utils/__tests__/centrifugo-pty-token-refresh.test.ts": 260_000,
  "lib/utils/__tests__/file-transform-utils.http.test.ts": 240_000,
});

function toPosixRelative(test) {
  const rootDir = test.context?.config?.rootDir ?? process.cwd();
  return path.relative(rootDir, test.path).split(path.sep).join("/");
}

function testWeight(test) {
  const relPath = toPosixRelative(test);
  const size = test.context?.hasteFS?.getSize?.(test.path) ?? 0;
  const known = KNOWN_HEAVY_WEIGHTS[relPath] ?? 0;
  return Math.max(size, known) + BASE_FILE_OVERHEAD;
}

function partitionShard(tests, { shardIndex, shardCount }) {
  if (shardCount <= 1) return [...tests];
  const weighted = tests.map((test) => ({
    test,
    relPath: toPosixRelative(test),
    weight: testWeight(test),
  }));
  // Deterministic LPT order: heaviest first, lexical POSIX path tie-breaker.
  weighted.sort(
    (a, b) =>
      b.weight - a.weight ||
      (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0),
  );
  const loads = new Array(shardCount).fill(0);
  const buckets = Array.from({ length: shardCount }, () => []);
  for (const item of weighted) {
    let target = 0;
    for (let i = 1; i < shardCount; i++) {
      if (loads[i] < loads[target]) target = i;
    }
    buckets[target].push(item.test);
    loads[target] += item.weight;
  }
  return buckets[shardIndex - 1] ?? [];
}

class BalancedTestSequencer extends TestSequencer {
  shard(tests, options) {
    return partitionShard(tests, options);
  }

  sort(tests) {
    const weights = new Map();
    const relPaths = new Map();
    for (const test of tests) {
      test.duration = this.time(test);
      weights.set(test.path, testWeight(test));
      relPaths.set(test.path, toPosixRelative(test));
    }
    return [...tests].sort((testA, testB) => {
      const failedA = this.hasFailed(testA);
      const failedB = this.hasFailed(testB);
      if (failedA !== failedB) return failedA ? -1 : 1;

      const hasTimeA = testA.duration != null;
      const hasTimeB = testB.duration != null;
      if (hasTimeA !== hasTimeB) return hasTimeA ? 1 : -1;
      if (hasTimeA && hasTimeB && testA.duration !== testB.duration) {
        return testB.duration - testA.duration;
      }

      const weightDiff = weights.get(testB.path) - weights.get(testA.path);
      if (weightDiff !== 0) return weightDiff;
      const pathA = relPaths.get(testA.path);
      const pathB = relPaths.get(testB.path);
      return pathA < pathB ? -1 : pathA > pathB ? 1 : 0;
    });
  }
}

BalancedTestSequencer.partitionShard = partitionShard;
BalancedTestSequencer.testWeight = testWeight;
BalancedTestSequencer.KNOWN_HEAVY_WEIGHTS = KNOWN_HEAVY_WEIGHTS;

module.exports = BalancedTestSequencer;
