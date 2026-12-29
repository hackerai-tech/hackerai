#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const input = process.env.APP_URL ?? "https://hackerai.co";
const target = URL.canParse(input) ? new URL(input) : null;
if (
  !target ||
  !["http:", "https:"].includes(target.protocol) ||
  target.username ||
  target.password
) {
  throw new Error("APP_URL must be an HTTP(S) URL without credentials");
}

const template = fs.readFileSync(
  path.join(__dirname, "../src/index.html"),
  "utf8",
);
const token = "__APP_URL__";
if (template.split(token).length !== 2) {
  throw new Error("Expected exactly one __APP_URL__ in the Desktop loader");
}

const dist = path.join(__dirname, "../dist");
fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(
  path.join(dist, "index.html"),
  template.replace(token, () => JSON.stringify(target.href)),
);
