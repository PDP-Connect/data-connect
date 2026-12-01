// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { PDPP_MCP_TOOL_NAMES } from "../../../../../../reference-implementation/vendor/mcp-server/src/server.ts";
import { createAskHarness } from "./harness.ts";
import { createMcpClient } from "./mcp-client.ts";
import { createFakeMcp } from "./testing/fake-mcp.ts";
import { realServerTransport } from "./testing/real-server.ts";
import { createScriptedModel } from "./testing/scripted-model.ts";
import { estimateToolPromptTokens, firstSentence, prefixKeyOf, shortenTool, toolsForModel } from "./tool-prompt.ts";
import { parseToolArguments, selectReadOnlyTools } from "./tool-set.ts";
import type { JsonObject, ToolSpec } from "./types.ts";

const signal = () => new AbortController().signal;

async function realTools(): Promise<ToolSpec[]> {
  const client = createMcpClient({
    fetch: realServerTransport((async () => new Response("{}")) as unknown as typeof fetch),
    url: "/mcp",
  });
  return selectReadOnlyTools(await client.listTools(signal()));
}

/** The smallest arguments the SHORT form alone says are valid: required names, first allowed value or a value of the stated type. */
function argsFromShortForm(schema: JsonObject): JsonObject {
  const properties = (schema.properties ?? {}) as Record<string, JsonObject>;
  const required = (schema.required ?? []) as string[];
  const out: JsonObject = {};
  for (const name of required) {
    out[name] = sampleFor(properties[name] ?? {});
  }
  return out;
}

function sampleFor(schema: JsonObject): unknown {
  if ("const" in schema) {
    return schema.const;
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum[0];
  }
  const alternatives = (schema.anyOf ?? schema.oneOf) as JsonObject[] | undefined;
  if (alternatives?.[0]) {
    return sampleFor(alternatives[0]);
  }
  switch (schema.type) {
    case "string":
      return "x";
    case "integer":
    case "number":
      return 1;
    case "boolean":
      return true;
    case "array":
      return [];
    case "object":
      return argsFromShortForm(schema);
    default:
      return "x";
  }
}

test("first sentence: stops at the sentence end, not at e.g. or a decimal", () => {
  assert.equal(firstSentence("Find records. Then more words."), "Find records.");
  assert.equal(
    firstSentence("Find records, e.g. orders or 3.5 stars. More."),
    "Find records, e.g. orders or 3.5 stars."
  );
  assert.equal(firstSentence("No full stop here"), "No full stop here");
  assert.equal(firstSentence("Line one\n\nSecond paragraph."), "Line one");
  assert.ok(firstSentence("x".repeat(500)).length <= 200);
});

test("short form keeps types, allowed values and the first sentence for required inputs", () => {
  const short = shortenTool({
    description: "Look things up. Long prose follows that the model need not read.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        kind: { description: "Choose the kind. More detail.", enum: ["a", "b"], type: "string" },
        limit: { default: 10, description: "how many", maximum: 100, type: "integer" },
        nested: {
          properties: { deep: { description: "deep one", type: "string" } },
          required: ["deep"],
          type: "object",
        },
        tags: { items: { description: "a tag", type: "string" }, type: "array" },
      },
      required: ["kind"],
      type: "object",
    },
    name: "lookup",
  });
  assert.deepEqual(short, {
    description: "Look things up.",
    inputSchema: {
      properties: {
        kind: { description: "Choose the kind.", enum: ["a", "b"], type: "string" },
        limit: { type: "integer" },
        nested: {
          properties: { deep: { description: "deep one", type: "string" } },
          required: ["deep"],
          type: "object",
        },
        tags: { items: { type: "string" }, type: "array" },
      },
      required: ["kind"],
      type: "object",
    },
    name: "lookup",
  });
});

test("short form shows the permitted operators on a filter keyed by field name", () => {
  const range = { properties: { gt: { type: "number" } }, type: "object" };
  const filter = { additionalProperties: range, type: "object" };
  const { inputSchema } = shortenTool({
    name: "lookup",
    description: "Look up records.",
    inputSchema: { properties: { filter }, type: "object" },
  });
  assert.deepEqual(inputSchema.properties, { filter });
});

test("real server's list: short is far smaller and keeps every tool's name and every parameter", async () => {
  const tools = await realTools();
  const full = estimateToolPromptTokens(tools, "full");
  const short = estimateToolPromptTokens(tools, "short");
  console.log(
    `real tool list as the model reads it: full about ${full} tokens, short about ${short} tokens (about 4 characters per token)`
  );
  for (const tool of tools) {
    console.log(
      `  ${tool.name}: full ${estimateToolPromptTokens([tool], "full")}, short ${estimateToolPromptTokens([tool], "short")}`
    );
  }
  assert.ok(short < full / 3, `short ${short} should be under a third of full ${full}`);
  const shortTools = toolsForModel(tools, "short");
  assert.deepEqual(
    shortTools.map((t) => t.name),
    [...PDPP_MCP_TOOL_NAMES].sort()
  );
  for (const tool of tools) {
    const fullProps = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>).sort();
    const shortTool = shortTools.find((t) => t.name === tool.name);
    const shortProps = Object.keys((shortTool?.inputSchema.properties ?? {}) as Record<string, unknown>).sort();
    assert.deepEqual(shortProps, fullProps, `${tool.name} keeps all parameters`);
    assert.deepEqual(
      [...((shortTool?.inputSchema.required ?? []) as string[])].sort(),
      [...((tool.inputSchema.required ?? []) as string[])].sort(),
      `${tool.name} keeps required marks`
    );
    assert.ok((shortTool?.description.length ?? 999) <= 200, `${tool.name} description is one sentence`);
  }
});

test("arguments built from the short form pass the FULL schema, real server and fake server", async () => {
  const fake = createFakeMcp({ tools: [] });
  void fake;
  const fakeTools: ToolSpec[] = [
    {
      description: "Fetch one item by id. Extra prose.",
      inputSchema: {
        properties: {
          format: { default: "json", enum: ["json", "text"], type: "string" },
          id: { minLength: 1, type: "string" },
          window: {
            properties: { days: { maximum: 30, minimum: 1, type: "integer" } },
            required: ["days"],
            type: "object",
          },
        },
        required: ["id", "format", "window"],
        type: "object",
      },
      name: "get_item",
    },
  ];
  for (const tool of [...(await realTools()), ...fakeTools]) {
    const short = shortenTool(tool);
    const args = argsFromShortForm(short.inputSchema);
    const parsed = parseToolArguments(tool, args);
    assert.ok(parsed.ok, `${tool.name}: ${JSON.stringify(args)} from the short form: ${parsed.ok ? "" : parsed.error}`);
  }
});

test("the model gets the short list, but a call is still checked against the full schema", async () => {
  const fake = createFakeMcp({
    call: () => ({ content: [{ text: "ok", type: "text" }] }),
    tools: [
      {
        annotations: { readOnlyHint: true },
        description: "Look up. More prose.",
        inputSchema: {
          properties: { limit: { description: "n", maximum: 5, type: "integer" } },
          required: ["limit"],
          type: "object",
        },
        name: "lookup",
      },
    ],
  });
  const scripted = createScriptedModel([{ calls: [{ arguments: { limit: 50 }, name: "lookup" }] }, { text: ["done"] }]);
  const harness = createAskHarness({
    model: scripted.model,
    settings: () => ({ thinking: false, toolDescriptionMode: "short" }),
    transport: { fetch: fake.fetch, url: "/mcp" },
  });
  for await (const _ of harness.ask("go")) {
    // drain
  }
  const shown = scripted.received[0]?.tools[0];
  assert.equal(shown?.description, "Look up.");
  assert.deepEqual(shown?.inputSchema, {
    properties: { limit: { description: "n", type: "integer" } },
    required: ["limit"],
    type: "object",
  });
  const toolReply = scripted.received[1]?.messages.find((m) => m.role === "tool");
  assert.match(toolReply?.content ?? "", /Invalid arguments for lookup/);
  assert.equal(
    fake.requests.filter((r) => r.body.method === "tools/call").length,
    0,
    "the over-limit call never reached the server"
  );
});

test("tool order and key order do not change the bytes the model is given", () => {
  const a: ToolSpec = {
    description: "A. Second sentence.",
    inputSchema: { properties: { x: { type: "string" }, y: { type: "string" } }, required: ["y", "x"], type: "object" },
    name: "a",
  };
  const b: ToolSpec = {
    description: "B.",
    inputSchema: { type: "object", properties: { z: { type: "integer" } } },
    name: "b",
  };
  const reshuffledA: ToolSpec = {
    name: "a",
    inputSchema: { type: "object", required: ["x", "y"], properties: { y: { type: "string" }, x: { type: "string" } } },
    description: "A. Second sentence.",
  };
  for (const mode of ["full", "short"] as const) {
    assert.equal(JSON.stringify(toolsForModel([a, b], mode)), JSON.stringify(toolsForModel([b, reshuffledA], mode)));
  }
  assert.equal(prefixKeyOf("s", toolsForModel([a, b])), prefixKeyOf("s", toolsForModel([b, reshuffledA])));
  assert.notEqual(prefixKeyOf("s", toolsForModel([a, b])), prefixKeyOf("t", toolsForModel([a, b])));
  assert.notEqual(prefixKeyOf("s", toolsForModel([a, b], "full")), prefixKeyOf("s", toolsForModel([a, b], "short")));
});

test("two turns, and two questions, start with identical prefix bytes; prefixKey names them", async () => {
  const tools = await realTools();
  void tools;
  const scripted = createScriptedModel((_input, turn) =>
    turn % 2 === 0 ? { calls: [{ arguments: { query: "filters" }, name: "search" }] } : { text: ["done"] }
  );
  const harness = createAskHarness({
    model: scripted.model,
    now: (() => {
      let t = 0;
      return () => (t += 7);
    })(),
    settings: () => ({ thinking: false, toolDescriptionMode: "short" }),
    transport: {
      fetch: realServerTransport(
        (async () =>
          new Response(JSON.stringify({ hits: [], object: "list" }), {
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch
      ),
      url: "/mcp",
    },
  });
  assert.equal(harness.prefixKey(), "");
  for await (const _ of harness.ask("first")) {
    // drain
  }
  const key = harness.prefixKey();
  assert.match(key, /^[0-9a-f]{16}$/);
  for await (const _ of harness.ask("second")) {
    // drain
  }
  assert.equal(harness.prefixKey(), key, "the same across questions");
  const prefixes = scripted.received.map((r) => JSON.stringify([r.messages[0], r.tools]));
  assert.ok(prefixes.length >= 3, "at least three model turns ran");
  assert.equal(new Set(prefixes).size, 1, "every turn's system message and tools are byte-identical");
  assert.equal(scripted.received[0]?.messages[0]?.role, "system");
  assert.doesNotMatch(prefixes[0] ?? "", /\d{4}-\d{2}-\d{2}/, "no date or time in the prefix");
  harness.reset();
  assert.equal(harness.prefixKey(), "");
});
