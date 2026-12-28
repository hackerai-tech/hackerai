import assert from "node:assert/strict";
import test from "node:test";
import cases from "./preview.mjs";

test("preview evaluate cannot escape its VM into the host process", async () => {
  const previewCase = cases.find(
    (candidate) => candidate.id === "preview-watch-page",
  );
  assert.ok(previewCase);
  const server = previewCase.mcp["t3-code"](null, {
    url: "https://preview.example.test/",
    title: "HackerAI",
    field: "Do anything",
    button: "Send",
    before: "HackerAI",
    states: [[0, "HackerAI"]],
  });

  const result = await server.preview_evaluate({
    expression: "this.constructor.constructor('return process.version')()",
  });

  assert.match(result.error ?? "", /code generation|process is not defined/i);

  const injectedFunctionResult = await server.preview_evaluate({
    expression: "setTimeout.constructor('return typeof process')()",
  });

  assert.match(
    injectedFunctionResult.error ?? "",
    /code generation|process is not defined/i,
  );
});
