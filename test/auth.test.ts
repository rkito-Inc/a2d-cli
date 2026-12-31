// `rkito login`, `status` and `logout` against a fake sign-in server: discovery, the CLI's client document, the browser
// round trip on a loopback address, PKCE, where the tokens are kept, and refresh.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { makeCtx } from "../src/ctx";
import { ctxFor, fakeRkito, tempRepo, type FakeRkito } from "./fakes";

let f: FakeRkito;

beforeEach(async () => {
  f = await fakeRkito();
});

afterEach(async () => {
  await f.close();
});

/** A context whose "browser" follows the sign-in page's redirect back to the CLI's loopback address. */
async function loginCtx() {
  const c = await ctxFor(f, tempRepo(), {}, false);
  const opened: string[] = [];
  const ctx = makeCtx({
    cwd: c.ctx.cwd,
    env: c.ctx.env,
    mcpUrl: f.url,
    version: "0.1.0-test",
    self: c.ctx.self,
    out: (l) => c.out.push(l),
    err: (l) => c.err.push(l),
    openBrowser: (url) => {
      opened.push(url);
      void fetch(url);
    },
  });
  return { ...c, ctx, opened };
}

describe("rkito login", () => {
  it("signs in through the browser and keeps the tokens in ~/.rkito/credentials.json, readable by the owner only", async () => {
    const c = await loginCtx();
    expect(await main(["login"], c.ctx)).toBe(0);
    expect(c.out).toEqual(["Signed in to rkito (org org_demo).", `The sign-in is kept in ${join(c.home, "credentials.json")} (readable by you only).`]);

    // The sign-in page was printed too, for a terminal with no browser.
    expect(c.err[0]).toMatch(/Opening your browser/);
    expect(c.err[1]).toBe(c.opened[0]);
    const asked = new URL(c.opened[0]);
    expect(asked.searchParams.get("resource")).toBe(f.url);
    expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    // The CLI registers nowhere: its client id is the address of the document that describes it.
    expect(asked.searchParams.get("client_id")).toBe("https://rkito.com/oauth/cli.json");
    expect(f.tokenRequests[0].get("client_id")).toBe("https://rkito.com/oauth/cli.json");
    expect(f.tokenRequests[0].get("grant_type")).toBe("authorization_code");

    const file = join(c.home, "credentials.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored).toMatchObject({ issuer: `${f.url}/auth`, resource: f.url, clientId: "https://rkito.com/oauth/cli.json", refreshToken: "refresh_1" });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("status says who is signed in and where; logout forgets it", async () => {
    const c = await loginCtx();
    await main(["login"], c.ctx);
    c.out.length = 0;
    expect(await main(["status"], c.ctx)).toBe(0);
    expect(c.out).toEqual([
      "rkito CLI 0.1.0-test",
      `MCP server   ${f.url}`,
      "Signed in    yes · org org_demo · may ledgers.read",
      `Kept in      ${join(c.home, "credentials.json")} (readable by you only)`,
      // This fake's MCP server takes another token, so who and where cannot be asked: one line says why.
      "rkito        could not say who and where: signed_out: rkito asked to sign in again",
      "Repo         acme/payments-platform · feat/partial-refunds",
      "Guard mode   guarded (from the default)",
      "Commit hook  not installed (rkito hook install)",
    ]);
    expect(await main(["logout"], c.ctx)).toBe(0);
    c.out.length = 0;
    await main(["status"], c.ctx);
    expect(c.out[2]).toBe("Signed in    no (run rkito login)");
  });

  it("a sign-in for another MCP server address doesn't count", async () => {
    const c = await ctxFor(f, tempRepo());
    const other = makeCtx({ env: c.ctx.env, mcpUrl: "https://mcp.example.com/", version: "x", self: c.ctx.self, out: () => undefined, err: () => undefined });
    expect(await other.auth().current()).toBeUndefined();
    expect(await c.ctx.auth().current()).toBeDefined();
  });

  it("says why when the sign-in server won't do", async () => {
    const c = await loginCtx();
    await f.close();
    expect(await main(["login"], c.ctx)).toBe(2);
    expect(c.err.at(-1)).toMatch(/^rkito: sign-in didn't complete: rkito could not be reached/);
  });
});

describe("the access token", () => {
  it("is refreshed a minute before its end, keeping the rotated refresh token", async () => {
    const c = await loginCtx();
    await main(["login"], c.ctx);
    const first = (await c.ctx.tokens().load())!.tokens;
    const token = await c.ctx.auth().accessToken(first.expiresAt - 30_000);
    expect(token).not.toBe(first.accessToken);
    expect(f.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(f.tokenRequests.at(-1)!.get("refresh_token")).toBe("refresh_1");
    expect((await c.ctx.tokens().load())!.tokens.refreshToken).toBe("refresh_2");
  });

  it("a refused refresh signs out", async () => {
    const c = await ctxFor(f, tempRepo());
    await c.ctx.tokens().save({ issuer: `${f.url}/auth`, resource: f.url, clientId: "c", accessToken: "a", refreshToken: "revoked", expiresAt: 0 });
    expect(await c.ctx.auth().accessToken()).toBeUndefined();
    expect(await c.ctx.tokens().load()).toBeUndefined();
  });
});
