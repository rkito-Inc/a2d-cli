// An agent in a GitHub Actions job: the CLI asks GitHub for the job's token and trades it for the agent's. The fake sign-in
// server takes each of GitHub's tokens once and only when it was made for it, as rkito's does.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { ctxFor, fakeRkito, git, tempRepo, type FakeRkito } from "./fakes";

const ID = "rkito_gh_7Hk2abc";
let f: FakeRkito;
beforeEach(async () => {
  f = await fakeRkito();
});
afterEach(() => f.close());

const jobEnv = (over: Record<string, string> = {}) => ({
  GITHUB_ACTIONS: "true",
  RKITO_AGENT_ID: ID,
  RKITO_ISSUER: `${f.url}/auth`,
  ACTIONS_ID_TOKEN_REQUEST_URL: `${f.url}/github/token?api-version=2.0`,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-bearer",
  ...over,
});
const job = (over?: Record<string, string>, signedIn = false) => ctxFor(f, tempRepo(), jobEnv(over), signedIn);
const HEADER = '{"Authorization":"Bearer good-token"}';

describe("rkito agent headers in a GitHub Actions job", () => {
  it("signs in with GitHub's token for the job, made for rkito's address only", async () => {
    const c = await job();
    expect(await main(["agent", "headers"], c.ctx), c.err.join("\n")).toBe(0);
    expect(c.out).toEqual([HEADER]);
    expect(f.audiences).toEqual([`${f.url}/auth`]);
    expect(Object.fromEntries(f.tokenRequests[0])).toEqual({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: ID, assertion: "github-1", resource: f.url });
  });

  it("asks GitHub again each time: rkito takes its token once", async () => {
    const c = await job();
    for (let i = 0; i < 2; i++) expect(await main(["agent", "headers"], c.ctx)).toBe(0);
    expect(f.audiences).toHaveLength(2);
  });

  it("has GitHub hide the token in the job's log, and keeps stdout to the header", async () => {
    const c = await job();
    await main(["agent", "headers"], c.ctx);
    expect(c.err).toEqual(["::add-mask::good-token"]);
    expect(c.out).toEqual([HEADER]);
  });

  it("keeps nothing on the machine", async () => {
    const c = await job();
    await main(["agent", "headers"], c.ctx);
    expect(existsSync(join(c.home, "credentials.json"))).toBe(false);
  });

  it.each([
    ["on another branch", "invalid_grant", 400, "the client trusts the branch main only", /^rkito: no token: rkito refused this agent: the client trusts the branch main only$/],
    ["whose trust has ended", "invalid_client", 401, "the trust has ended", /the trust has ended\. Check RKITO_AGENT_ID against the branches the agent's page lists$/],
    ["waiting for an approver", "authorization_pending", 400, "waiting", /Try again once it is approved/],
  ])("a job %s gets nothing on stdout, and why", async (_name, error, status, error_description, why) => {
    f.agentRefusal = { status, error, error_description };
    const c = await job();
    expect(await main(["agent", "headers"], c.ctx)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.err).toHaveLength(1);
    expect(c.err[0]).toMatch(why);
    expect(c.err[0]).not.toMatch(/agent enroll/);
  });

  it.each([
    ["without the permission", { ACTIONS_ID_TOKEN_REQUEST_URL: "" }, /permission id-token: write/],
    ["outside GitHub Actions", { ACTIONS_ID_TOKEN_REQUEST_URL: "", GITHUB_ACTIONS: "" }, /from a GitHub Actions job only/],
    ["with something else for its id", { RKITO_AGENT_ID: "rkito_ak_1" }, /RKITO_AGENT_ID is not the id of a trusted branch/],
    ["without the issuer", { RKITO_ISSUER: "" }, /RKITO_ISSUER is missing/],
    ["that GitHub refuses", { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "other" }, /GitHub gave this job no token \(it answered 403\)/],
  ])("a job %s is told what to change in the workflow, and never uses another sign-in", async (_name, over, why) => {
    const c = await job(over, true); // a person's sign-in is kept on this machine
    expect(await main(["agent", "headers"], c.ctx)).toBe(2);
    expect(c.out).toEqual([]);
    expect(c.err.join("\n")).toMatch(why);
    expect(f.tokenRequests).toEqual([]);
  });

  it("sends GitHub's token to no server that names another issuer", async () => {
    const c = await job({ RKITO_ISSUER: `${f.url}/auth/` });
    expect(await main(["agent", "headers"], c.ctx)).toBe(2);
    expect(c.err[0]).toMatch(/RKITO_ISSUER is not a sign-in server of rkito/);
    expect(f.audiences).toEqual([]);
  });
});

describe("the other commands in a job", () => {
  it("status signs in as the agent, and says so", async () => {
    const c = await job();
    expect(await main(["status"], c.ctx)).toBe(0);
    expect(c.out.slice(2, 4)).toEqual(["Signed in    as an agent, from this GitHub Actions job · may ledgers.read", `Agent id     ${ID}`]);
    expect([...c.out, ...c.err].join("\n")).not.toContain("good-token");
  });

  it("status fails the step when the job could not sign in", async () => {
    f.agentRefusal = { status: 400, error: "invalid_grant", error_description: "the agent is paused or has ended" };
    const c = await job();
    expect(await main(["status"], c.ctx)).toBe(2);
    expect(c.out).toContain("Signed in    no");
    expect(c.err).toEqual(["rkito: not signed in: rkito refused this agent: the agent is paused or has ended"]);
  });

  it("audit runs as the agent", async () => {
    f.tools.work_audit = () => ({ data: { audit: { verdict: "would_pass", results: [], findings: [], passed: 1, warned: 0, blocked: 0 } } });
    const c = await job();
    writeFileSync(join(c.ctx.cwd, "a.ts"), "export const a = 1;\n");
    git(c.ctx.cwd, "add", ".");
    expect(await main(["audit", "--local"], c.ctx), c.err.join("\n")).toBe(0);
    expect(f.tokenRequests.map((r) => r.get("client_id"))).toEqual([ID]);
  });
});
