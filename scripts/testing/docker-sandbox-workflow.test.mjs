import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../.github/workflows/docker-sandbox.yml", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const dockerfile = readFileSync(
  new URL("../../docker/Dockerfile", import.meta.url),
  "utf8",
);

function triggersPush(path) {
  const block = workflow.match(
    /^  push:\n(?:^    .*\n)*?^    paths:\n((?:^      - .*\n)+)/m,
  );
  assert.ok(block, "missing sandbox push paths");
  let included = false;
  for (const line of block[1].trimEnd().split("\n")) {
    const pattern = JSON.parse(line.slice("      - ".length));
    const excluded = pattern.startsWith("!");
    if (posix.matchesGlob(path, excluded ? pattern.slice(1) : pattern)) {
      included = !excluded;
    }
  }
  return included;
}

test("sandbox pushes skip relay changes and retain manual builds", () => {
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.equal(triggersPush("docker/Dockerfile"), true);
  assert.equal(triggersPush("docker/centrifugo/README.md"), false);
  assert.equal(triggersPush("docker/centrifugo/docker-compose.yml"), false);
  assert.equal(triggersPush("docker/centrifugo/config.json"), false);
});

test("every sandbox COPY and ADD source is covered by the push paths", () => {
  assert.match(workflow, /^ +context: \.\/docker$/m);
  const instructions = dockerfile
    .replace(/\\\r?\n/g, " ")
    .match(/^[ \t]*(?:COPY|ADD)\s+.+/gim);
  assert.ok(instructions, "expected sandbox image inputs");
  for (const line of instructions) {
    // The image uses explicit paths. Revisit coverage before accepting globs,
    // a whole-context copy, or other Dockerfile syntax here.
    const sources = line.trim().split(/\s+/).slice(1, -1);
    assert.ok(sources.length, line);
    for (const source of sources) {
      assert.match(source, /^[\w.-]+(?:\/[\w.-]+)*$/, line);
      const path = posix.normalize(source);
      assert.doesNotMatch(path, /^(?:\.\.?|centrifugo)(?:\/|$)/, line);
      assert.equal(triggersPush("docker/" + path), true, line);
    }
  }
});
