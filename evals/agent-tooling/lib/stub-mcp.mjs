// Minimal stdio MCP server. Serves recorded tool schemas and lets a case decide
// each response, so real tool descriptions are exercised without a live service.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const [server, control, schemaFile] = process.argv.slice(2);
const { instructions, tools } = JSON.parse(readFileSync(schemaFile, "utf8"));
const handlerFile = join(control, "mcp", `${server}.mjs`);
const handlers = existsSync(handlerFile)
  ? (await import(pathToFileURL(handlerFile).href)).default
  : {};
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

function validate(schema, args) {
  const known = Object.keys(schema?.properties ?? {});
  const unknown = Object.keys(args).filter((key) => !known.includes(key));
  if (unknown.length && schema?.additionalProperties !== true)
    return `Unknown argument "${unknown[0]}". Accepted arguments: ${known.join(", ")}.`;
  const missing = (schema?.required ?? []).filter(
    (key) => args[key] === undefined,
  );
  if (missing.length) return `Missing required argument "${missing[0]}".`;
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1.0.0" },
        ...(instructions ? { instructions } : {}),
      },
    });
  else if (method === "tools/list") send({ id, result: { tools } });
  else if (method === "tools/call") {
    const args = params.arguments ?? {};
    const tool = tools.find((t) => t.name === params.name);
    const invalid = validate(tool?.inputSchema, args);
    let result;
    if (invalid)
      result = {
        error: `Invalid parameters for tool '${params.name}': ${invalid}`,
      };
    else {
      try {
        result = (await handlers[params.name]?.(args)) ?? {
          error: "This service is offline.",
        };
      } catch (error) {
        result = { error: error.message };
      }
    }
    appendFileSync(
      join(control, "mcp.jsonl"),
      JSON.stringify({ server, tool: params.name, args, result }) + "\n",
    );
    const text =
      result.error ??
      (typeof result === "string"
        ? result
        : (result.text ?? JSON.stringify(result)));
    send({
      id,
      result: {
        content: [{ type: "text", text }],
        isError: Boolean(result.error),
      },
    });
  } else send({ id, result: {} });
}
