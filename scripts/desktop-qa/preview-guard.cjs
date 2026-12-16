"use strict";
const { realpathSync, statSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { homedir } = require("node:os");
const { join } = require("node:path");

// These two guest helpers inspect window identity. Only QA-Focus may prepare
// an offline page. Never accept a path or a command from page content.

function helper(name, action) {
  const file = join(homedir(), "QA", name);
  try {
    if (realpathSync(file) !== file) return "unsafe";
    const stat = statSync(file);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o022) !== 0
    )
      return "unsafe";
    const p = spawnSync(file, [action], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 16000,
      maxBuffer: 512,
    });
    const label = (p.stdout || "").trim();
    if (p.signal || p.error) return "unknown";
    if (p.status === 0 && ["prepared", "ready"].includes(label)) return label;
    if (p.status === 1 && ["behind", "missing"].includes(label)) return label;
  } catch {
    // Missing helpers and inaccessible windows both block first contact.
  }
  return "unknown";
}
// Only a displaced, otherwise valid privacy window permits the temporary
// offline guard. Never open a login page, select a profile or send input here.
function readyWindow(run = helper) {
  const first = run("QA-Neutral", "check");
  if (first === "ready") return "QA-Neutral";
  if (first !== "behind") return null;
  const focus = run("QA-Focus", "check");
  if (focus === "ready") return "QA-Focus";
  if (focus !== "missing") return null;
  if (!["prepared", "ready"].includes(run("QA-Focus", "prepare"))) return null;
  return run("QA-Focus", "check") === "ready" ? "QA-Focus" : null;
}
module.exports = { readyWindow };
