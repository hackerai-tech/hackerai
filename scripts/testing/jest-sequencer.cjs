const { createRequire } = require("node:module");
const path = require("node:path");

const jestPkg = require.resolve("jest/package.json");
const corePkg = createRequire(jestPkg).resolve("@jest/core/package.json");
const TestSequencer = createRequire(corePkg)("@jest/test-sequencer").default;

// Weights are estimated milliseconds on a GitHub-hosted runner. Most files are
// dominated by Jest environment and module startup, then scale with file size.
const BASE_FILE_MS = 170;
const BYTES_PER_MS = 70;

// Measured seconds for files whose size does not predict their runtime, mostly
// suites that spawn real processes or wait on real timers. Refresh a row from
// the per-file times in a `Jest (n/4)` log when a shard becomes the long pole.
// Every shard computes the exact same weights, guaranteeing a lossless 1-to-1
// partition across shards without cross-runner cache coordination.
const MEASURED_SECONDS = Object.freeze({
  "app/components/__tests__/ChatInput.integration.test.tsx": 31,
  "lib/chat/summarization/__tests__/index.test.ts": 29,
  "lib/ai/tools/utils/__tests__/browser-saved-login-gate.test.ts": 22,
  "lib/ai/tools/utils/__tests__/browser-saved-login-recheck-limits.test.ts": 20,
  "lib/db/__tests__/service-query-recovery.test.ts": 19,
  "lib/ai/tools/utils/__tests__/browser-saved-login-broker.test.ts": 18,
  "lib/ai/tools/utils/__tests__/browser-wrapper-receipt.test.ts": 18,
  "app/(chat)/findings/__tests__/page.test.tsx": 17,
  "lib/ai/tools/utils/__tests__/browser-saved-login-recheck.test.ts": 17,
  "lib/findings/__tests__/cvss40.test.ts": 16,
  "lib/ai/browser-handoff/__tests__/bridge-program-process.test.ts": 14,
  "app/services/__tests__/desktop-sandbox-bridge.test.ts": 13,
  "lib/ai/tools/utils/__tests__/centrifugo-sandbox.test.ts": 13,
  "app/components/__tests__/AgentBrowserPreview.test.tsx": 11,
  "lib/ai/browser-handoff/__tests__/relay-stop.test.ts": 11,
  "lib/ai/tools/utils/__tests__/browser-saved-login-rotation.test.ts": 11,
  "lib/api/__tests__/agent-stream-runner-multi-compaction.test.ts": 10,
  "lib/actions/__tests__/index.test.ts": 9,
  "app/hooks/__tests__/useSandboxPreference.test.tsx": 8,
  "app/hooks/__tests__/useStickToBottom.selection.test.ts": 8,
  "lib/ai/tools/utils/__tests__/browser-saved-login-program.test.ts": 8,
  "lib/ai/tools/utils/__tests__/browser-saved-login-takeover.test.ts": 8,
  "trigger/__tests__/subagent-result-handoff.test.ts": 8,
  "lib/ai/browser-handoff/__tests__/relay-program.test.ts": 7,
  "lib/ai/tools/__tests__/file-e2b-wire-optimization.test.ts": 7,
  "app/components/__tests__/ChatItem.projects.test.tsx": 6,
  "app/components/__tests__/WorkspaceFilesPanel.test.tsx": 6,
  "app/components/__tests__/chat.integration.test.tsx": 6,
  "app/components/findings/__tests__/FindingDetail.test.tsx": 6,
  "lib/ai/tools/utils/__tests__/browser-session-verification.test.ts": 6,
  "app/__tests__/providers.test.tsx": 5,
  "app/components/__tests__/CancelSubscriptionDialog.test.tsx": 5,
  "app/components/__tests__/ComputerWorkspace.test.tsx": 5,
  "lib/__tests__/suspensions-abort-transport.test.ts": 5,
  "lib/ai/tools/__tests__/interact-terminal-session.test.ts": 5,
  "lib/ai/tools/__tests__/run-terminal-cmd.test.ts": 5,
  "lib/ai/tools/utils/__tests__/e2b-file-transfer.test.ts": 5,
  "lib/ai/tools/utils/__tests__/sandbox-lifecycle.test.ts": 5,
  "lib/rate-limit/__tests__/token-bucket.integration.test.ts": 5,
  "lib/sandbox/__tests__/workspace-files.test.ts": 5,
  "app/api/subscription/webhook/__tests__/route.test.ts": 1,
  "lib/ai/browser-handoff/__tests__/capture.test.ts": 1,
  "lib/analytics/__tests__/desktop-ack.test.ts": 1,
  "lib/analytics/__tests__/desktop-invocation-rejection-diagnostics.test.ts": 1,
});

function toPosixRelative(test) {
  const rootDir = test.context?.config?.rootDir ?? process.cwd();
  return path.relative(rootDir, test.path).split(path.sep).join("/");
}

function testWeight(test) {
  const seconds = MEASURED_SECONDS[toPosixRelative(test)];
  if (seconds !== undefined) return seconds * 1000;
  const size = test.context?.hasteFS?.getSize?.(test.path) ?? 0;
  return BASE_FILE_MS + size / BYTES_PER_MS;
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
BalancedTestSequencer.MEASURED_SECONDS = MEASURED_SECONDS;

module.exports = BalancedTestSequencer;
