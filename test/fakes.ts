// Test fakes: rkito's MCP server and sign-in server on a loopback port, a git repo in a temporary folder, and a CLI
// context that captures what it prints. Nothing here reaches the network.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { mkdtempSync as mkdtemp, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { makeCtx, type Ctx } from "../src/ctx";
import { inputErrors, isTool } from "./spec";

/** Temporary folders made by the tests, removed after each test file. */
const made: string[] = [];
export function mkdtempSync(prefix: string): string {
  const dir = mkdtemp(prefix);
  made.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

export interface ToolCall {
  name: string;
  args: any;
  headers: IncomingMessage["headers"];
}

export type ToolHandler = (args: any, call: ToolCall) => { data?: any; session?: any; chi?: any; error?: { code: string; reason: string } };

export interface FakeRkito {
  url: string;
  calls: ToolCall[];
  tools: Record<string, ToolHandler>;
  /** OAuth: what the sign-in server saw. */
  enrollments: any[];
  /** Agents: the one-time codes that work, and what a key signing in is told instead of a token. */
  codes: Set<string>;
  agentRefusal?: { status: number; error: string; error_description: string };
  tokenRequests: URLSearchParams[];
  /** GitHub Actions: the audiences a job asked GitHub's token for. */
  audiences: string[];
  /** OAuth: the code challenge of the last authorization request. */
  lastChallenge?: string;
  close(): Promise<void>;
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });

/** A JWT-shaped access token whose claims the CLI reads for display. */
export const fakeJwt = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

export async function fakeRkito(): Promise<FakeRkito> {
  const f: FakeRkito = { url: "", calls: [], tools: {}, enrollments: [], codes: new Set(), tokenRequests: [], audiences: [], close: async () => undefined };
  let issued = 0;
  const agentKeys = new Map<string, JsonWebKey>();
  const seen = new Set<string>();
  /** The agent an assertion proves, checked as auth checks it (RFC 7523): the key, who it is for, its life, used once. */
  const provenAgent = (assertion: string): string | undefined => {
    const [h, c, s] = assertion.split(".");
    const read = (p: string) => JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    const claims = read(c);
    const jwk = agentKeys.get(claims.iss);
    const now = Date.now() / 1000;
    if (!jwk || read(h).alg !== "ES256" || claims.sub !== claims.iss || claims.aud !== `${f.url}/auth/token` || seen.has(claims.jti)) return undefined;
    if (!(claims.exp > now && claims.exp <= now + 300)) return undefined;
    seen.add(claims.jti);
    const key = { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" as const };
    return verify("sha256", Buffer.from(`${h}.${c}`), key, Buffer.from(s, "base64url")) ? claims.iss : undefined;
  };
  const server: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", f.url);
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    // Discovery (RFC 9728, RFC 8414): the MCP server and the sign-in server share the fake's origin.
    if (u.pathname === "/.well-known/oauth-protected-resource") return json(200, { resource: f.url, authorization_servers: [`${f.url}/auth`], scopes_supported: ["ledgers.read"] });
    if (u.pathname === "/.well-known/oauth-authorization-server/auth")
      return json(200, {
        issuer: `${f.url}/auth`,
        authorization_endpoint: `${f.url}/auth/authorize`,
        token_endpoint: `${f.url}/auth/token`,
        client_id_metadata_document_supported: true,
        "x-rkito-agent-enrollment-endpoint": `${f.url}/auth/enroll`,
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    // GitHub, as its runner answers a job: a new token each time, for the audience asked, to who holds the job's own bearer.
    if (u.pathname === "/github/token") {
      if (req.headers.authorization !== "Bearer runner-bearer" || u.searchParams.get("api-version") !== "2.0") return json(403, {});
      f.audiences.push(u.searchParams.get("audience")!);
      return json(200, { value: `github-${f.audiences.length}` });
    }
    if (u.pathname === "/auth/enroll") {
      const asked = JSON.parse(await body(req));
      f.enrollments.push(asked);
      if (!f.codes.delete(asked.code)) return json(400, { error: "invalid_grant", error_description: "the code has already been used" });
      const client_id = `rkito_ak_${f.enrollments.length}`;
      agentKeys.set(client_id, asked.jwk);
      return json(201, { client_id, issuer: `${f.url}/auth`, token_endpoint: `${f.url}/auth/token`, token_endpoint_auth_method: "private_key_jwt", resource: f.url, org: "org_demo", expires_at: "2027-03-29T10:00:00.000Z" });
    }
    if (u.pathname === "/auth/authorize") {
      // Signs the person straight in: back to the loopback redirect with a code, the state and the issuer.
      f.lastChallenge = u.searchParams.get("code_challenge") ?? undefined;
      const back = new URL(u.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "code_1");
      back.searchParams.set("state", u.searchParams.get("state")!);
      back.searchParams.set("iss", `${f.url}/auth`);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (u.pathname === "/auth/token") {
      const form = new URLSearchParams(await body(req));
      f.tokenRequests.push(form);
      if (form.get("grant_type") === "authorization_code") {
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (challenge !== f.lastChallenge) return json(400, { error: "invalid_grant", error_description: "PKCE verifier does not match" });
      }
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "revoked") return json(400, { error: "invalid_grant", error_description: "the refresh token was revoked" });
      if (form.get("grant_type") === "client_credentials") {
        if (!provenAgent(form.get("client_assertion") ?? "")) return json(401, { error: "invalid_client", error_description: "the assertion was refused" });
        if (f.agentRefusal) return json(f.agentRefusal.status, { error: f.agentRefusal.error, error_description: f.agentRefusal.error_description });
        return json(200, { access_token: "good-token", token_type: "Bearer", expires_in: 300, scope: "ledgers.read" });
      }
      if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        // As auth checks a job: GitHub's token for this server, taken once.
        const assertion = form.get("assertion") ?? "";
        const good = /^github-\d+$/.test(assertion) && f.audiences[Number(assertion.slice(7)) - 1] === `${f.url}/auth` && !seen.has(assertion);
        seen.add(assertion);
        if (!good) return json(400, { error: "invalid_grant", error_description: "the token has already been used: ask GitHub for a new one" });
        if (f.agentRefusal) return json(f.agentRefusal.status, { error: f.agentRefusal.error, error_description: f.agentRefusal.error_description });
        return json(200, { access_token: "good-token", token_type: "Bearer", expires_in: 300, scope: "ledgers.read" });
      }
      issued++;
      return json(200, { access_token: fakeJwt({ org: "org_demo", sub: "usr_1", scope: "ledgers.read", n: issued }), token_type: "Bearer", expires_in: 3600, refresh_token: `refresh_${issued}`, scope: "ledgers.read" });
    }
    // MCP: one tools/call per POST to the server's address.
    if (req.method === "POST" && u.pathname === "/") {
      if (req.headers.authorization !== "Bearer good-token") return json(401, {});
      const msg = JSON.parse(await body(req));
      // As mcp does (protocol v0.4): a tool it does not have, and arguments the spec does not allow, are refused.
      if (!isTool(msg.params.name)) return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool: ${msg.params.name}` } });
      const wrong = inputErrors(msg.params.name, msg.params.arguments);
      if (wrong.length) return json(200, { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [], _meta: { "com.rkito/a2d": { error: { code: "invalid_arguments", reason: wrong.join("; ") } } } } });
      const call: ToolCall = { name: msg.params.name, args: msg.params.arguments, headers: req.headers };
      f.calls.push(call);
      const handler = f.tools[call.name];
      const answer = handler ? handler(call.args, call) : { error: { code: "unknown_tool", reason: `no tool ${call.name}` } };
      if (answer.error) return json(200, { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: answer.error.reason }], _meta: { "com.rkito/a2d": { error: answer.error } } } });
      return json(200, { jsonrpc: "2.0", id: msg.id, result: { isError: false, structuredContent: { data: answer.data ?? {}, session: answer.session ?? null, chi: answer.chi ?? null, notices: [] } } });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return f;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

/** A repo with an origin remote and one commit; refund.service.ts is in it. */
export function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "rkito-cli-repo-"));
  git(dir, "init", "-q", "-b", "feat/partial-refunds");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "Dev");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "core.hooksPath", ".git/hooks");
  git(dir, "remote", "add", "origin", "https://github.com/acme/payments-platform.git");
  mkdirSync(join(dir, "payments-api"), { recursive: true });
  writeFileSync(join(dir, "payments-api", "refund.service.ts"), "export const refund = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}

export interface Captured {
  ctx: Ctx;
  out: string[];
  err: string[];
  home: string;
}

/** A CLI context on the fake server, in a temporary home, signed in with a token the fake accepts. */
export async function ctxFor(f: FakeRkito, cwd: string, env: Record<string, string> = {}, signedIn = true): Promise<Captured> {
  const home = mkdtempSync(join(tmpdir(), "rkito-cli-home-"));
  const out: string[] = [];
  const err: string[] = [];
  const ctx = makeCtx({
    cwd,
    env: { RKITO_HOME: home, RKITO_TOKEN_STORE: "file", ...env },
    mcpUrl: f.url,
    version: "0.1.0-test",
    self: { node: process.execPath, script: join(home, "missing.js") },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  if (signedIn)
    await ctx.tokens().save({ issuer: `${f.url}/auth`, resource: f.url, clientId: "client_1", accessToken: "good-token", refreshToken: "r", expiresAt: Date.now() + 3_600_000 });
  return { ctx, out, err, home };
}
