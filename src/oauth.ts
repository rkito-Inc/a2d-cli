// Copied from rkito-Inc/a2d-vscode src/oauth.ts (F1, 2026-10-12) and kept in step with it by hand: the CLI and the
// extension sign in the same way. Changes here: the client's id, where the tokens are kept (see store.ts), and an
// enrolled agent's key (agentKey.ts).
//
// OAuth 2.1 for a public client (F1, Sign in), the parts that need no network or editor: PKCE (RFC 7636),
// the authorization request with its resource (RFC 8707), the response check including the issuer (RFC 9207),
// the token requests, and reading a token's claims for display. Pure, so it is unit tested. rkito's sign-in server
// is found from the MCP server's protected-resource metadata (RFC 9728) and its own metadata (RFC 8414).
import { createHash, randomBytes } from "node:crypto";
import type { AgentKey } from "./agentKey";

/** This client's id: the address of the document that describes it (www, public/oauth/cli.json), which auth reads. */
export const CLIENT_ID = "https://rkito.com/oauth/cli.json";
export const REDIRECT_PATH = "/callback";

export interface ResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
}

export interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  client_id_metadata_document_supported?: boolean;
  /** Where an agent sends its one-time code and public key. */
  "x-rkito-agent-enrollment-endpoint"?: string;
  revocation_endpoint?: string;
  code_challenge_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

/** What the CLI keeps in the OS keychain, or in ~/.rkito/credentials.json (store.ts). */
export interface StoredTokens {
  issuer: string;
  resource: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scope?: string;
  /** This machine is an enrolled agent: the key it signs in with. It has no refresh token; it asks for a new token. */
  agent?: AgentKey;
}

const b64url = (b: Buffer) => b.toString("base64url");

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export function newState(): string {
  return b64url(randomBytes(16));
}

/** The well-known URL for a resource's or a server's metadata: the well-known segment goes before any path. */
export function wellKnown(base: string, name: "oauth-protected-resource" | "oauth-authorization-server"): string {
  const u = new URL(base);
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.origin}/.well-known/${name}${path}`;
}

/** Checks the server can do what this client needs; returns the reason when it can't. */
export function serverProblem(m: ServerMetadata): string | undefined {
  if (!m.authorization_endpoint || !m.token_endpoint) return "the sign-in server publishes no authorization or token endpoint";
  if (!m.client_id_metadata_document_supported) return "the sign-in server does not take client documents";
  if (m.code_challenge_methods_supported && !m.code_challenge_methods_supported.includes("S256")) return "the sign-in server does not support PKCE S256";
  return undefined;
}

export function authorizeUrl(
  m: ServerMetadata,
  p: { clientId: string; redirectUri: string; challenge: string; state: string; resource: string; scopes: string[] },
): string {
  const u = new URL(m.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", p.clientId);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", p.state);
  u.searchParams.set("resource", p.resource);
  if (p.scopes.length) u.searchParams.set("scope", p.scopes.join(" "));
  return u.toString();
}

/** The code from the redirect, or why it can't be used: a different state, a different issuer, or an error. */
export function readRedirect(query: URLSearchParams, expected: { state: string; issuer: string; issRequired: boolean }): { code: string } | { error: string } {
  const error = query.get("error");
  if (error) return { error: query.get("error_description") || error };
  if (query.get("state") !== expected.state) return { error: "the sign-in answer did not match this request (state)" };
  const iss = query.get("iss");
  if ((iss || expected.issRequired) && iss !== expected.issuer) return { error: "the sign-in answer came from a different server (iss)" };
  const code = query.get("code");
  return code ? { code } : { error: "the sign-in answer carried no code" };
}

export function codeTokenForm(p: { code: string; redirectUri: string; clientId: string; verifier: string; resource: string }): URLSearchParams {
  return new URLSearchParams({
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    client_id: p.clientId,
    code_verifier: p.verifier,
    resource: p.resource,
  });
}

export function refreshTokenForm(t: StoredTokens): URLSearchParams {
  return new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refreshToken ?? "", client_id: t.clientId, resource: t.resource });
}

export function storeTokens(prev: { issuer: string; resource: string; clientId: string; refreshToken?: string }, r: TokenResponse, now = Date.now()): StoredTokens {
  return {
    issuer: prev.issuer,
    resource: prev.resource,
    clientId: prev.clientId,
    accessToken: r.access_token,
    // Refresh tokens rotate: keep the new one, or the old one if none came back.
    refreshToken: r.refresh_token ?? prev.refreshToken,
    expiresAt: now + Math.max(0, r.expires_in ?? 3600) * 1000,
    scope: r.scope,
  };
}

/** Whether the access token is too close to its end to use (a minute's margin). */
export function needsRefresh(t: StoredTokens, now = Date.now()): boolean {
  return t.expiresAt - now < 60_000;
}

/** The claims of a JWT, read for display only: the MCP server verifies the token, the CLI never trusts it. */
export interface ShownClaims {
  org?: string;
  sub?: string;
  agt?: string;
  scope?: string;
}

export function readClaims(jwt: string): ShownClaims {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
    return { org: payload.org, sub: payload.sub, agt: payload.agt, scope: payload.scope };
  } catch {
    return {};
  }
}
