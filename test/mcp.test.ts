// Copied from rkito-Inc/a2d-vscode test/mcp.test.ts (2026-10-12).
import { describe, expect, it } from "vitest";
import { MCP_VERSION, ToolError, callTool, replyMessage, toolEnvelope, toolRequest } from "../src/mcp";

const client = { name: "rkito-cli", version: "0.1.0" };

describe("a tool call", () => {
  it("mirrors the method and tool in headers, and carries the version and client in _meta", () => {
    const req = toolRequest("ledger_locate", { session: "s" }, "tok", client, 7);
    expect(req.headers).toMatchObject({ "mcp-protocol-version": MCP_VERSION, "mcp-method": "tools/call", "mcp-name": "ledger_locate", authorization: "Bearer tok" });
    expect(req.body).toEqual({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "ledger_locate",
        arguments: { session: "s" },
        _meta: { "io.modelcontextprotocol/protocolVersion": MCP_VERSION, "io.modelcontextprotocol/clientInfo": client, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    });
  });
});

describe("the answer", () => {
  it("is the envelope in structuredContent", () => {
    expect(toolEnvelope({ result: { isError: false, structuredContent: { data: { items: [] } } } })).toEqual({ data: { items: [] } });
  });

  it("is a ToolError with rkito's code and reason when refused", () => {
    const refused = { result: { isError: true, _meta: { "com.rkito/a2d": { error: { code: "ledger_unavailable", reason: "not connected" } } } } };
    expect(() => toolEnvelope(refused)).toThrow(ToolError);
    try {
      toolEnvelope(refused);
    } catch (e) {
      expect(e).toMatchObject({ code: "ledger_unavailable", reason: "not connected" });
    }
  });

  it("reads JSON or a one-event stream", () => {
    expect(replyMessage("application/json", '{"a":1}')).toEqual({ a: 1 });
    expect(replyMessage("text/event-stream", 'event: message\ndata: {"a":2}\n\n')).toEqual({ a: 2 });
  });
});

describe("callTool", () => {
  const fetcher = (status: number, body: unknown) => async () => ({
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
  });

  it("answers the envelope", async () => {
    const env = await callTool(fetcher(200, { result: { isError: false, structuredContent: { ok: 1 } } }), "https://m", "t", client, "x", {});
    expect(env).toEqual({ ok: 1 });
  });

  it("says to sign in again on 401", async () => {
    await expect(callTool(fetcher(401, {}), "https://m", "t", client, "x", {})).rejects.toMatchObject({ code: "signed_out" });
  });
});
