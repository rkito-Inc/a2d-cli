// Copied from rkito-Inc/a2d-vscode test/oauth.test.ts (2026-10-12), without the extension's Get started tab.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CLIENT_NAME,
  StoredTokens,
  authorizeUrl,
  codeTokenForm,
  needsRefresh,
  newPkce,
  readClaims,
  readRedirect,
  refreshTokenForm,
  registrationBody,
  serverProblem,
  storeTokens,
  wellKnown,
} from "../src/oauth";

// What eng publishes today (2026-10-10).
const server = {
  issuer: "https://auth-eng.rkito.com",
  authorization_endpoint: "https://auth-eng.rkito.com/authorize",
  token_endpoint: "https://auth-eng.rkito.com/token",
  registration_endpoint: "https://auth-eng.rkito.com/register",
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
};

describe("discovery", () => {
  it("puts the well-known segment before any path (RFC 9728 and RFC 8414)", () => {
    expect(wellKnown("https://mcp-eng.rkito.com", "oauth-protected-resource")).toBe("https://mcp-eng.rkito.com/.well-known/oauth-protected-resource");
    expect(wellKnown("https://mcp-eng.rkito.com/org_x/", "oauth-protected-resource")).toBe("https://mcp-eng.rkito.com/.well-known/oauth-protected-resource/org_x");
    expect(wellKnown("https://auth.rkito.com/orgs/org_x", "oauth-authorization-server")).toBe("https://auth.rkito.com/.well-known/oauth-authorization-server/orgs/org_x");
  });

  it("accepts eng's sign-in server, and says why when a server won't do", () => {
    expect(serverProblem(server)).toBeUndefined();
    expect(serverProblem({ ...server, registration_endpoint: undefined })).toMatch(/register/);
    expect(serverProblem({ ...server, code_challenge_methods_supported: ["plain"] })).toMatch(/S256/);
  });
});

describe("registration and the authorization request", () => {
  it("registers as a public client with a loopback redirect", () => {
    expect(registrationBody()).toEqual({
      client_name: CLIENT_NAME,
      redirect_uris: ["http://127.0.0.1/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  it("PKCE: the challenge is the verifier's SHA-256, base64url", () => {
    const { verifier, challenge } = newPkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });

  it("asks for the MCP server as the resource, with S256 and the state", () => {
    const u = new URL(authorizeUrl(server, { clientId: "c1", redirectUri: "http://127.0.0.1:5123/callback", challenge: "ch", state: "st", resource: "https://mcp-eng.rkito.com", scopes: ["ledgers.read", "design.propose"] }));
    expect(u.origin + u.pathname).toBe("https://auth-eng.rkito.com/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      response_type: "code",
      client_id: "c1",
      redirect_uri: "http://127.0.0.1:5123/callback",
      code_challenge: "ch",
      code_challenge_method: "S256",
      state: "st",
      resource: "https://mcp-eng.rkito.com",
      scope: "ledgers.read design.propose",
    });
  });
});

describe("the answer from the browser", () => {
  const expected = { state: "st", issuer: server.issuer, issRequired: true };
  const q = (o: Record<string, string>) => new URLSearchParams(o);

  it("gives the code when state and issuer match", () => {
    expect(readRedirect(q({ code: "abc", state: "st", iss: server.issuer }), expected)).toEqual({ code: "abc" });
  });

  it("refuses another state, another issuer, a missing issuer when required, and passes on errors", () => {
    expect(readRedirect(q({ code: "abc", state: "zz", iss: server.issuer }), expected)).toEqual({ error: expect.stringMatching(/state/) });
    expect(readRedirect(q({ code: "abc", state: "st", iss: "https://evil.example" }), expected)).toEqual({ error: expect.stringMatching(/iss/) });
    expect(readRedirect(q({ code: "abc", state: "st" }), expected)).toEqual({ error: expect.stringMatching(/iss/) });
    expect(readRedirect(q({ error: "access_denied", error_description: "You don't have MCP access in this org; ask an admin." }), expected)).toEqual({
      error: "You don't have MCP access in this org; ask an admin.",
    });
  });
});

describe("tokens", () => {
  it("exchanges the code with the verifier and the resource", () => {
    expect(Object.fromEntries(codeTokenForm({ code: "abc", redirectUri: "http://127.0.0.1:1/callback", clientId: "c1", verifier: "v", resource: "https://mcp-eng.rkito.com" }))).toEqual({
      grant_type: "authorization_code",
      code: "abc",
      redirect_uri: "http://127.0.0.1:1/callback",
      client_id: "c1",
      code_verifier: "v",
      resource: "https://mcp-eng.rkito.com",
    });
  });

  it("keeps the rotated refresh token, or the old one if none came back, and the end time", () => {
    const prev = { issuer: server.issuer, resource: "https://mcp-eng.rkito.com", clientId: "c1", refreshToken: "r1" };
    expect(storeTokens(prev, { access_token: "a", token_type: "Bearer", expires_in: 3600, refresh_token: "r2" }, 1000)).toMatchObject({ refreshToken: "r2", expiresAt: 3_601_000 });
    expect(storeTokens(prev, { access_token: "a", token_type: "Bearer", expires_in: 3600 }, 1000).refreshToken).toBe("r1");
  });

  it("refreshes a minute before the end, with the refresh token and the resource", () => {
    const t: StoredTokens = { issuer: server.issuer, resource: "https://mcp-eng.rkito.com", clientId: "c1", accessToken: "a", refreshToken: "r1", expiresAt: 100_000 };
    expect(needsRefresh(t, 30_000)).toBe(false);
    expect(needsRefresh(t, 50_000)).toBe(true);
    expect(Object.fromEntries(refreshTokenForm(t))).toEqual({ grant_type: "refresh_token", refresh_token: "r1", client_id: "c1", resource: "https://mcp-eng.rkito.com" });
  });

  it("reads the org, person, agent and scope for display, and nothing from a broken token", () => {
    const payload = Buffer.from(JSON.stringify({ org: "org_1", sub: "usr_1", agt: "usr_agent", scope: "ledgers.read" })).toString("base64url");
    expect(readClaims(`h.${payload}.s`)).toEqual({ org: "org_1", sub: "usr_1", agt: "usr_agent", scope: "ledgers.read" });
    expect(readClaims("not-a-jwt")).toEqual({});
  });
});

