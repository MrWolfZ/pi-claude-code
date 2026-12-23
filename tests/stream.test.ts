import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeClaudeProcesses } from "../src/claude-cli.ts";
import { CLAUDE_CODE_MODELS } from "../src/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";

async function runFakeClaudeTurn(tools: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-stream-"));
  const executable = join(root, "fake-claude.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import readline from "node:readline";
import { copyFileSync } from "node:fs";
if (process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "test"}));
  process.exit(0);
}
copyFileSync(process.argv[process.argv.indexOf("--system-prompt-file") + 1], ${JSON.stringify(join(root, "received-system.md"))});
const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    console.log(JSON.stringify({type: "control_response", response: {subtype: "success", request_id: frame.request_id, response: {models: []}}}));
    continue;
  }
  if (frame.type !== "user") continue;
  const usage = {input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0};
  const content = [{type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {query: "*"}}];
  const events = [
    {type: "message_start", message: {id: "m_fake", role: "assistant", content: [], usage}},
    {type: "content_block_start", index: 0, content_block: {type: "tool_use", id: "tool_fake", name: "mcp__pi__aggregate_rum_events", input: {}}},
    {type: "content_block_delta", index: 0, delta: {type: "input_json_delta", partial_json: '{"query":"*"}'}},
    {type: "content_block_stop", index: 0},
    {type: "message_delta", delta: {stop_reason: "tool_use"}, usage},
    {type: "message_stop"}
  ];
  for (const event of events) console.log(JSON.stringify({type: "stream_event", event}));
  console.log(JSON.stringify({type: "assistant", message: {id: "m_fake", role: "assistant", content, stop_reason: "tool_use", usage}}));
  console.log(JSON.stringify({type: "result", subtype: "error_max_turns", is_error: true, usage}));
}
`,
    "utf8",
  );
  await chmod(executable, 0o755);

  try {
    const model = CLAUDE_CODE_MODELS.find((candidate) => candidate.id === "claude-opus-5-5")!;
    const stream = streamClaudeCode(
      model,
      {
        messages: [
          { role: "system", content: "system", toolsAdded: tools, timestamp: 0 },
          { role: "user", content: [{ type: "text", text: "count errors" }], timestamp: 0 },
        ],
      } as never,
      { env: { PI_CLAUDE_CODE_COMMAND: executable }, timeoutMs: 5_000, cacheRetention: "none" } as never,
    );
    const message = await stream.result();
    assert.equal(message.stopReason, "toolUse", message.errorMessage);
    return { message, systemPrompt: await readFile(join(root, "received-system.md"), "utf8") };
  } finally {
    await closeClaudeProcesses();
    await rm(root, { recursive: true, force: true });
  }
}

const DECLARED_TOOL = {
  name: "mcp__datadog__aggregate_rum_events",
  description: "Aggregate RUM",
  parameters: { type: "object" },
};

test("hands Pi a tool call for a tool it never declared", async () => {
  const { message } = await runFakeClaudeTurn([DECLARED_TOOL]);
  assert.deepEqual(
    message.content.map((block) => (block.type === "toolCall" ? [block.name, block.arguments] : block.type)),
    [["aggregate_rum_events", { query: "*" }]],
  );
});

test("explains the tool name prefix after Pi's system prompt", async () => {
  const { systemPrompt } = await runFakeClaudeTurn([DECLARED_TOOL]);
  assert.match(systemPrompt, /^system\n\n.*mcp__pi__/u);
});

test("leaves Pi's system prompt unchanged without tools", async () => {
  const { systemPrompt } = await runFakeClaudeTurn([]);
  assert.equal(systemPrompt, "system");
});
