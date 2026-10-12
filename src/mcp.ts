// Copied from rkito-Inc/a2d-vscode src/mcp.ts (2026-10-12) and kept in step with it by hand: the CLI and the
// extension call rkito's MCP server the same way.
//
// Calling rkito's MCP server: one tools/call per request, in the current MCP
// revision (2026-07-28), which keeps nothing between requests: the version and the client go in each request's
// _meta, and the method and tool are mirrored in headers the server checks against the body. The answer's
// structuredContent is the A2D envelope ({ data, session, chi, notices }); a refusal carries its code in
// _meta["com.rkito/a2d"].error. Pure apart from the fetch it is given, so it is unit tested.

export const MCP_VERSION = "2026-07-28";
const META = "io.modelcontextprotocol";
const A2D = "com.rkito/a2d";

export interface ToolRequest {
  headers: Record<string, string>;
  body: unknown;
}

/** The HTTP request for one tool call. */
export function toolRequest(name: string, args: Record<string, unknown>, token: string, client: { name: string; version: string }, id: number): ToolRequest {
  return {
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${token}`,
    },
    body: {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: { [`${META}/protocolVersion`]: MCP_VERSION, [`${META}/clientInfo`]: client, [`${META}/clientCapabilities`]: {} },
      },
    },
  };
}

/** A tool's refusal, or a failed call, in words a person can act on. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string,
  ) {
    super(`${code}: ${reason}`);
  }
}

/** The JSON-RPC message in a reply, which may come as JSON or as a one-event stream. */
export function replyMessage(contentType: string | null, text: string): any {
  if (contentType?.includes("text/event-stream")) {
    const data = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

/** The envelope of a tool's answer, or the ToolError it stands for. */
export function toolEnvelope(message: any): any {
  if (message?.error) throw new ToolError("call_failed", String(message.error.message ?? "the call failed"));
  const result = message?.result;
  if (!result) throw new ToolError("call_failed", "rkito sent no answer");
  if (result.isError) {
    const error = result._meta?.[A2D]?.error;
    throw new ToolError(error?.code ?? "refused", error?.reason ?? result.content?.[0]?.text ?? "rkito refused the call");
  }
  return result.structuredContent;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

let nextId = 1;

/** Calls one tool; answers its envelope, or throws a ToolError. */
export async function callTool(fetcher: Fetch, url: string, token: string, client: { name: string; version: string }, name: string, args: Record<string, unknown>): Promise<any> {
  const req = toolRequest(name, args, token, client, nextId++);
  const res = await fetcher(url, { method: "POST", headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(30_000) });
  if (res.status === 401) throw new ToolError("signed_out", "rkito asked to sign in again");
  const text = await res.text();
  let message;
  try {
    message = replyMessage(res.headers.get("content-type"), text);
  } catch {
    throw new ToolError("call_failed", `rkito answered ${res.status}`);
  }
  return toolEnvelope(message);
}
