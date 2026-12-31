// `rkito agent enroll`: a one-time code turns this machine into an agent. The fake sign-in server checks each signed
// statement the way rkito's does: against the public key it was sent, for its own address, once.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { ctxFor, fakeRkito, git, tempRepo, type FakeRkito } from "./fakes";

const CODE = `rkito_enr_${"a".repeat(49)}`;
let f: FakeRkito;

beforeEach(async () => {
  f = await fakeRkito();
  f.codes.add(CODE);
});
afterEach(() => f.close());

const signedOut = () => ctxFor(f, tempRepo(), {}, false);
async function enrolled() {
  const c = await signedOut();
  expect(await main(["agent", "enroll", CODE], c.ctx), c.err.join("\n")).toBe(0);
  return c;
}
const stored = async (c: Awaited<ReturnType<typeof signedOut>>) => (await c.ctx.tokens().load())!.tokens;
const refuse = (error: string, error_description: string, status = 400) => (f.agentRefusal = { status, error, error_description });

/** An audit rkito would pass, on a staged change. */
async function audit(c: Awaited<ReturnType<typeof signedOut>>) {
  f.tools.work_audit = () => ({ data: { audit: { verdict: "would_pass", results: [], findings: [], passed: 1, warned: 0, blocked: 0 } } });
  writeFileSync(join(c.ctx.cwd, "a.ts"), "export const a = 1;\n");
  git(c.ctx.cwd, "add", ".");
  c.err.length = 0;
  return main(["audit", "--local", "--json"], c.ctx);
}

describe("rkito agent enroll", () => {
  it("enrolls with the code, signs in as the agent and says where the key is", async () => {
    const c = await enrolled();
    expect(c.out).toEqual([
      "Enrolled: this machine is now the agent (org org_demo).",
      `Its key was made here and is kept in ${join(c.home, "credentials.json")} (readable by you only).`,
      "The key works until 2027-03-29; after that, enroll again with a new code.",
      "Signed in as the agent.",
    ]);
  });

  it("sends the public half of the key only, and prints neither half", async () => {
    const c = await enrolled();
    const { d, x } = (await stored(c)).agent!.jwk;
    expect(d).toMatch(/^[\w-]{43}$/);
    expect(Object.keys(f.enrollments[0].jwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect([...c.out, ...c.err].join("\n")).not.toContain(d!);
    expect(f.enrollments[0].jwk.x).toBe(x);
  });

  it.skipIf(process.platform === "win32")("keeps the key in a file only its owner can read", async () => {
    const c = await enrolled();
    expect(statSync(join(c.home, "credentials.json")).mode & 0o777).toBe(0o600);
  });

  it("the same code a second time is refused", async () => {
    await enrolled();
    const other = await signedOut();
    expect(await main(["agent", "enroll", CODE], other.ctx)).toBe(2);
    expect(other.err).toEqual(["rkito: not enrolled: the code has already been used"]);
    expect(await other.ctx.tokens().load()).toBeUndefined();
  });

  it("a refused code leaves the sign-in that was there", async () => {
    const c = await ctxFor(f, tempRepo());
    f.codes.clear();
    expect(await main(["agent", "enroll", CODE], c.ctx)).toBe(2);
    expect((await stored(c)).accessToken).toBe("good-token");
  });

  it("something that is not a code is not sent", async () => {
    const c = await signedOut();
    expect(await main(["agent", "enroll", CODE.slice(0, -1)], c.ctx)).toBe(2);
    expect(c.err[0]).toMatch(/not an enrollment code/);
    expect(f.enrollments).toEqual([]);
  });

  it("says that it replaced the person's sign-in", async () => {
    const c = await ctxFor(f, tempRepo());
    expect(await main(["agent", "enroll", CODE], c.ctx)).toBe(0);
    expect(c.out).toContain("It replaces your own sign-in on this machine.");
  });

  it("an agent waiting for an approver is enrolled, and works once approved without a new code", async () => {
    refuse("authorization_pending", "the agent is waiting for an approver");
    const c = await signedOut();
    expect(await main(["agent", "enroll", CODE], c.ctx)).toBe(0);
    expect(c.out.at(-1)).toMatch(/An approver in rkito has not said yes/);
    expect(await audit(c)).toBe(2);
    expect(c.err[0]).toMatch(/Try again once it is approved/);
    f.agentRefusal = undefined;
    expect(await audit(c)).toBe(0);
  });
});

describe("an enrolled agent", () => {
  it("audits as the agent", async () => {
    expect(await audit(await enrolled())).toBe(0);
  });

  it("asks for a new token with its key when the last is near its end", async () => {
    const c = await enrolled();
    const t = await stored(c);
    await c.ctx.tokens().save({ ...t, expiresAt: Date.now() + 90_000 });
    await c.ctx.auth().accessToken();
    expect(f.tokenRequests).toHaveLength(1);
    await c.ctx.tokens().save({ ...t, expiresAt: Date.now() + 30_000 });
    await c.ctx.auth().accessToken();
    expect(f.tokenRequests.map((r) => r.get("grant_type"))).toEqual(["client_credentials", "client_credentials"]);
    expect((await stored(c)).agent).toEqual(t.agent);
  });

  it("told its key was replaced, says how to come back", async () => {
    const c = await enrolled();
    await c.ctx.tokens().save({ ...(await stored(c)), expiresAt: 0 });
    refuse("invalid_client", "the key has been replaced or revoked", 401);
    expect(await audit(c)).toBe(2);
    expect(c.err[0]).toBe("rkito: could not audit: rkito no longer takes this agent's key: the key has been replaced or revoked. Get a new code on the agent's page in rkito, then run: rkito agent enroll <code>");
  });

  it("paused while its token still runs, says so and keeps the key", async () => {
    const c = await enrolled();
    await c.ctx.tokens().save({ ...(await stored(c)), accessToken: "ended-token" });
    refuse("invalid_grant", "the agent is paused or has ended");
    expect(await audit(c)).toBe(2);
    expect(c.err[0]).toBe("rkito: could not audit: rkito refused this agent: the agent is paused or has ended");
    expect((await stored(c)).agent).toBeDefined();
  });

  it("status shows the agent, its org and its key's end", async () => {
    const c = await enrolled();
    c.out.length = 0;
    await main(["status"], c.ctx);
    expect(c.out.slice(2, 4)).toEqual(["Enrolled     as an agent · org org_demo · may ledgers.read", "Agent key    rkito_ak_1 · until 2027-03-29"]);
  });

  it("status says who and where, as rkito says it: the organisation, the agent by both its ids, and the session, each with its page", async () => {
    const c = await enrolled();
    const app = "https://app.example/enterprise/org_demo";
    f.tools.session_get = () => ({
      data: {
        session: { uid: "ses_7Qk2", name: "learning-24", mode: "read" },
        chi: null,
        openQuestions: [],
        agent: { uid: "usr_agent_1", name: "Claude Code", agentUid: "oag_1" },
        org: { uid: "org_demo", name: "Executive Demo", code: "DEMO-EXEC", url: `${app}/` },
        server: { url: "https://mcp.example/mcp" },
        links: { session: `${app}/mcp/sessions/ses_7Qk2`, chi: null, agent: `${app}/settings/members/agents/oag_1` },
      },
    });
    c.out.length = 0;
    await main(["status"], c.ctx);
    expect(c.out.slice(5, 8)).toEqual([
      `Organisation Executive Demo (DEMO-EXEC) · id org_demo · ${app}/`,
      `Agent        Claude Code · agent id oag_1 · sign-in id usr_agent_1 · ${app}/settings/members/agents/oag_1`,
      `Session      learning-24 · id ses_7Qk2 · read · ${app}/mcp/sessions/ses_7Qk2`,
    ]);
  });

  it("login does not take the agent's key away", async () => {
    const c = await enrolled();
    expect(await main(["login"], c.ctx)).toBe(2);
    expect(c.err.at(-1)).toMatch(/enrolled as an agent.*rkito logout first/);
    expect((await stored(c)).agent).toBeDefined();
  });

  it("logout forgets the key and says it still counts in rkito", async () => {
    const c = await enrolled();
    c.out.length = 0;
    await main(["logout"], c.ctx);
    expect(await c.ctx.tokens().load()).toBeUndefined();
    expect(c.out[1]).toMatch(/end it on the agent's page/);
  });
});

describe("rkito agent headers", () => {
  /** Runs it on its own: what it alone printed. */
  async function headers(c: Awaited<ReturnType<typeof signedOut>>) {
    c.out.length = c.err.length = 0;
    return main(["agent", "headers"], c.ctx);
  }

  it("prints the header and nothing else, never the key", async () => {
    const c = await enrolled();
    expect(await headers(c)).toBe(0);
    expect(c.out).toEqual(['{"Authorization":"Bearer good-token"}']);
    expect(c.err).toEqual([]);
  });

  it("makes a new token with the key each time, even when the last still runs", async () => {
    const c = await enrolled();
    await c.ctx.tokens().save({ ...(await stored(c)), accessToken: "older-token", expiresAt: Date.now() + 200_000 });
    expect(await headers(c)).toBe(0);
    expect(c.out).toEqual(['{"Authorization":"Bearer good-token"}']);
    expect((await stored(c)).agent).toBeDefined();
  });

  it.each([
    ["waiting for an approver", "authorization_pending", 400, /waiting for an approver in rkito/],
    ["paused", "invalid_grant", 400, /the agent is paused/],
    ["with a key that has ended", "invalid_client", 401, /Get a new code/],
  ])("an agent %s gets nothing on stdout and a failure, though its last token still runs", async (_name, code, status, why) => {
    const c = await enrolled();
    refuse(code, "the agent is paused", status);
    expect(await headers(c)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.err).toHaveLength(1);
    expect(c.err[0]).toMatch(why);
  });

  it("a person's sign-in is never handed out", async () => {
    const c = await ctxFor(f, tempRepo());
    expect(await headers(c)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.err[0]).toMatch(/not an agent of .*rkito agent enroll <code>/);
  });

  it("gives no token for a server that is not this rkito", async () => {
    const c = await enrolled();
    c.ctx.env.CLAUDE_CODE_MCP_SERVER_URL = "https://mcp.example.com/";
    expect(await headers(c)).toBe(2);
    expect(c.out).toEqual([]);
    c.ctx.env.CLAUDE_CODE_MCP_SERVER_URL = `${f.url}/`;
    expect(await headers(c)).toBe(0);
  });
});

describe("what is published", () => {
  it("carries the licence and its notice", () => {
    const root = join(__dirname, "..");
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).license).toBe("SEE LICENSE IN LICENSE");
    const text = readFileSync(join(root, "LICENSE"), "utf8");
    expect(text).toContain("PolyForm Shield License 1.0.0");
    expect(text).toMatch(/^Required Notice: Copyright 2026 rkito \(https:\/\/rkito\.com\)$/m);
  });
});
