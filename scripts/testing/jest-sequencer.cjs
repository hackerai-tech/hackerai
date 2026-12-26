const { createRequire } = require("node:module");
const path = require("node:path");

const jestPkg = require.resolve("jest/package.json");
const corePkg = createRequire(jestPkg).resolve("@jest/core/package.json");
const TestSequencer = createRequire(corePkg)("@jest/test-sequencer").default;

// Fixed per-file weight (in bytes of test source) so shard balancing accounts
// for Jest environment/module bootstrap alongside file size.
const BASE_FILE_OVERHEAD = 12_000;

// Ordinary suites run through about this much test source per second on CI.
const BYTES_PER_CI_SECOND = 75_000;

// Seconds each slow suite takes on a CI runner, copied from the Jest job logs,
// for suites whose file size understates their runtime. A shard can't finish
// before its slowest file, so split a suite that outgrows the rest of this list.
// Every shard computes the exact same weights, guaranteeing a lossless 1-to-1
// partition across shards without cross-runner cache coordination.
const SLOW_SUITE_SECONDS = Object.freeze({
  "app/components/__tests__/ChatInput.integration.test.tsx": 29,
  "lib/ai/tools/utils/__tests__/browser-saved-login-expiry.test.ts": 21,
  "lib/chat/summarization/__tests__/index.test.ts": 20,
  "lib/ai/tools/utils/__tests__/browser-saved-login-broker.test.ts": 19,
  "lib/db/__tests__/service-query-recovery.test.ts": 18,
  "lib/ai/tools/utils/__tests__/browser-saved-login-gate.test.ts": 16,
  "lib/ai/tools/utils/__tests__/browser-saved-login-program.test.ts": 16,
  "lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts": 15,
  "app/services/__tests__/desktop-sandbox-bridge.test.ts": 14,
  "lib/ai/browser-handoff/__tests__/bridge-program-process.test.ts": 14,
  "lib/ai/tools/utils/__tests__/browser-saved-login-expiry-checks.test.ts": 14,
  "app/(chat)/findings/__tests__/page.test.tsx": 13,
  "lib/ai/tools/utils/__tests__/browser-saved-login-rotation.test.ts": 12,
  "lib/ai/browser-handoff/__tests__/relay-stop.test.ts": 11,
  "lib/ai/tools/utils/__tests__/centrifugo-sandbox.test.ts": 11,
  "lib/findings/__tests__/cvss40.test.ts": 11,
  "app/components/findings/__tests__/FindingDetail.test.tsx": 10,
  "lib/api/__tests__/agent-stream-runner-multi-compaction.test.ts": 10,
  "app/components/__tests__/AgentBrowserPreview.test.tsx": 9,
  "lib/actions/__tests__/index.test.ts": 9,
  "lib/ai/tools/__tests__/file-e2b-wire-optimization.test.ts": 8,
  "trigger/__tests__/subagent-result-handoff.test.ts": 8,
  "app/hooks/__tests__/useSandboxPreference.test.tsx": 7,
  "lib/billing/__tests__/payment-risk-shadow-rule.test.ts": 7,
  "app/components/__tests__/WorkspaceFilesPanel.test.tsx": 6,
  "app/components/__tests__/chat.integration.test.tsx": 6,
  "lib/ai/tools/utils/__tests__/browser-session-verification.test.ts": 6,
  "lib/sandbox/__tests__/workspace-files.test.ts": 6,
  "lib/utils/__tests__/terminal-executor.test.ts": 6,
});

function toPosixRelative(test) {
  const rootDir = test.context?.config?.rootDir ?? process.cwd();
  return path.relative(rootDir, test.path).split(path.sep).join("/");
}

function testWeight(test) {
  const relPath = toPosixRelative(test);
  const size = test.context?.hasteFS?.getSize?.(test.path) ?? 0;
  const measured = (SLOW_SUITE_SECONDS[relPath] ?? 0) * BYTES_PER_CI_SECOND;
  return Math.max(size, measured) + BASE_FILE_OVERHEAD;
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
BalancedTestSequencer.SLOW_SUITE_SECONDS = SLOW_SUITE_SECONDS;

module.exports = BalancedTestSequencer;
