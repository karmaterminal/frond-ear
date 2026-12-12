// The shim never agrees to MCP revision 2026-07-28. Besides keeping Claude Code's channel
// registration (shim.ts), this keeps each Codex thread on a shim of its own: Codex shares one
// stdio server process across threads only when the handshake lands on 2026-07-28
// (openai/codex 640a5d9e, codex-rs/codex-mcp/src/connection_pool.rs:581); older servers stay
// private to one thread. #234's thread stamp, the holder's latest tie, relies on that.
import assert from "node:assert/strict";
import { createServer, connect, type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";

import { ChannelShim, SUPPORTED_PROTOCOL_VERSIONS } from "../src/shim.ts";

test("the shim answers a 2026-07-28 initialize with an older revision, never 2026-07-28 (#234)", async (t) => {
  assert.equal(
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes("2026-07-28"),
    false,
    "2026-07-28 is not a supported revision",
  );
  const server = createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const input = new PassThrough();
  const output = new PassThrough();
  let buffer = "";
  const written: Array<Record<string, unknown>> = [];
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      written.push(
        JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>,
      );
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  });
  const shim = new ChannelShim({
    input,
    output,
    connect: () => connect(port, "127.0.0.1"),
    ear: "codex",
    log: () => undefined,
    reconnectMs: 20,
    initializeWaitMs: 0,
  });
  t.after(() => {
    shim.stop();
    server.close();
  });
  shim.start();
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "codex", version: "0" } } })}\n`,
  );
  const deadline = Date.now() + 5_000;
  let response: Record<string, unknown> | undefined;
  while (response === undefined && Date.now() < deadline) {
    response = written.find((message) => message.id === 1);
    if (response === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.ok(response, "the initialize response");
  const version = (response.result as { protocolVersion: string })
    .protocolVersion;
  assert.notEqual(version, "2026-07-28");
  assert.equal(version, "2025-06-18");
});
