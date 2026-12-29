// `rkito audit --local` end to end: a real git repo in a temporary folder, the CLI's own code, and a fake rkito MCP
// server answering work_audit and ledger_locate, which refuses what protocol v0.4 does not allow.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { BOARD_LINES, asV04, blockedAudit, boardAudit } from "./board";
import { dataErrors } from "./spec";
import { ctxFor, fakeRkito, git, tempRepo, type FakeRkito } from "./fakes";

let f: FakeRkito;
let repo: string;

const LOCATE = {
  items: [
    { ref: "code:payments-api/refund.service.ts", repo: "acme/payments-platform", path: "payments-api/refund.service.ts", construct: "arch:service/payments-api" },
    { ref: "code:payments-api/refund-line.dto.ts", repo: "acme/payments-platform", path: "payments-api/refund-line.dto.ts", construct: "arch:service/payments-api" },
    { ref: "code:ledger-db/0007_refund_lines.sql", repo: "acme/payments-platform", path: "ledger-db/0007_refund_lines.sql", owners: [{ ref: "arch:data/ledger-db", kind: "data", name: "ledger-db" }] },
    { ref: "code:notifications/refund-partial.handler.ts", repo: "acme/payments-platform", path: "notifications/refund-partial.handler.ts", construct: "arch:service/notifications" },
  ],
};

beforeEach(async () => {
  f = await fakeRkito();
  f.tools.work_audit = () => ({ data: { audit: boardAudit() } });
  f.tools.ledger_locate = () => ({ data: LOCATE });
  repo = tempRepo();
});

afterEach(async () => {
  await f.close();
});

const stage = () => {
  writeFileSync(join(repo, "payments-api", "refund.service.ts"), "export const refund = 2;\n");
  mkdirSync(join(repo, "notifications"), { recursive: true });
  writeFileSync(join(repo, "notifications", "refund-partial.handler.ts"), "export {};\n");
  git(repo, "add", ".");
};

describe("rkito audit --local", () => {
  it("audits the staged change and prints board V6's lines; exit 0 when it would pass", async () => {
    stage();
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    expect(c.out).toEqual(BOARD_LINES);

    const audit = f.calls.find((x) => x.name === "work_audit")!;
    expect(audit.headers["mcp-name"]).toBe("work_audit");
    const head = git(repo, "rev-parse", "HEAD").trim();
    expect(audit.args.workspace).toEqual({ repo: "acme/payments-platform", commit: head, branch: "feat/partial-refunds" });
    expect(audit.args.base).toBe(head);
    expect(audit.args.paths).toEqual(["notifications/refund-partial.handler.ts", "payments-api/refund.service.ts"]);
    expect(audit.args.diff).toContain("+export const refund = 2;");
    expect(audit.args.diff).toContain("diff --git a/notifications/refund-partial.handler.ts");
  });

  it("with nothing staged, audits the working tree against HEAD", async () => {
    writeFileSync(join(repo, "payments-api", "refund.service.ts"), "export const refund = 3;\n");
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    const audit = f.calls.find((x) => x.name === "work_audit")!;
    expect(audit.args.diff).toContain("+export const refund = 3;");
    expect(audit.args.paths).toEqual(["payments-api/refund.service.ts"]);
  });

  it("only the staged change when it is staged: what the commit records", async () => {
    stage();
    writeFileSync(join(repo, "payments-api", "refund.service.ts"), "export const refund = 99;\n");
    const c = await ctxFor(f, repo);
    await main(["audit", "--local"], c.ctx);
    const diff = f.calls.find((x) => x.name === "work_audit")!.args.diff;
    expect(diff).toContain("+export const refund = 2;");
    expect(diff).not.toContain("99");
  });

  it("nothing to audit: says so, no call to rkito, exit 0", async () => {
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    expect(c.out).toEqual(["rkito · payments-platform · nothing to audit (no staged change, and the working tree matches HEAD)"]);
    expect(f.calls).toEqual([]);
  });

  it("would block: exit 1 in Strict mode only; Guarded prints the findings, says it is logged, and exits 0 (board V9)", async () => {
    stage();
    f.tools.work_audit = () => ({ data: { audit: blockedAudit() } });
    const strict = await ctxFor(f, repo, { RKITO_GUARD_MODE: "strict" });
    expect(await main(["audit", "--local"], strict.ctx)).toBe(1);
    expect(strict.out.at(-1)).toBe("Verdict: would BLOCK · 11 pass · 1 warn · 3 block");
    expect(strict.err).toEqual(["rkito: would block at the PR gate (strict mode). Fix the findings above, then commit again."]);

    const guarded = await ctxFor(f, repo); // the default mode
    expect(await main(["audit", "--local"], guarded.ctx)).toBe(0);
    expect(guarded.out.at(-1)).toBe("Verdict: would BLOCK · 11 pass · 1 warn · 3 block");
    expect(guarded.out).toContain("                 → Read card data with VaultClient.cardFor().");
    expect(guarded.err).toEqual(["rkito: would block at the PR gate; committing anyway (guarded mode, logged: rkito keeps this audit run)."]);
  });

  it("Advisory mode never exits 1; the mode comes from RKITO_GUARD_MODE, else .rkito/guard-mode", async () => {
    stage();
    f.tools.work_audit = () => ({ data: { audit: blockedAudit() } });
    const byEnv = await ctxFor(f, repo, { RKITO_GUARD_MODE: "advisory" });
    expect(await main(["audit", "--local"], byEnv.ctx)).toBe(0);
    expect(byEnv.err).toEqual(["rkito: would block at the PR gate; committing anyway (advisory mode)."]);

    mkdirSync(join(repo, ".rkito"));
    writeFileSync(join(repo, ".rkito", "guard-mode"), "strict\n");
    const byFile = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], byFile.ctx)).toBe(1);
    // The environment wins over the file.
    const advisory = await ctxFor(f, repo, { RKITO_GUARD_MODE: "advisory" });
    expect(await main(["audit", "--local"], advisory.ctx)).toBe(0);
  });

  it("uses the answer's entity count when the server sends it, without asking the Code Ledger", async () => {
    stage();
    f.tools.work_audit = () => ({ data: { audit: { ...boardAudit(), entities: 5 } } });
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    expect(c.out[0]).toBe("rkito · payments-platform · 5 entities · 14 lenses · CHI-0143 (approved)");
    expect(f.calls.map((x) => x.name)).not.toContain("ledger_locate");
  });

  it("--json prints rkito's answer, and keeps the exit code (1: would block in Strict mode)", async () => {
    stage();
    f.tools.work_audit = () => ({ data: { audit: blockedAudit() } });
    const c = await ctxFor(f, repo, { RKITO_GUARD_MODE: "strict" });
    expect(await main(["audit", "--local", "--json"], c.ctx)).toBe(1);
    expect(JSON.parse(c.out.join("\n"))).toEqual({ audit: blockedAudit() });
    expect(f.calls.map((x) => x.name)).not.toContain("ledger_locate");
  });

  it("the header leaves out the entity count when the Code Ledger can't say", async () => {
    stage();
    f.tools.ledger_locate = () => ({ error: { code: "ledger_unavailable", reason: "not connected" } });
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    expect(c.out[0]).toBe("rkito · payments-platform · 14 lenses · CHI-0143 (approved)");
  });

  it("exit 2 when it can't audit: signed out, refused, rkito unreachable, not a repo, too large", async () => {
    stage();
    const signedOut = await ctxFor(f, repo, {}, false);
    expect(await main(["audit", "--local"], signedOut.ctx)).toBe(2);
    expect(signedOut.err.join("\n")).toMatch(/not signed in to rkito\. Run: rkito login/);

    f.tools.work_audit = () => ({ error: { code: "ledger_unavailable", reason: "the Architecture ledger is not connected" } });
    const refused = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], refused.ctx)).toBe(2);
    expect(refused.err[0]).toBe("rkito: could not audit: ledger_unavailable: the Architecture ledger is not connected");

    const json = await ctxFor(f, repo);
    expect(await main(["audit", "--local", "--json"], json.ctx)).toBe(2);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ error: { reason: "ledger_unavailable: the Architecture ledger is not connected" } });

    const notRepo = await ctxFor(f, repo);
    notRepo.ctx.cwd = notRepo.home; // a temporary folder outside any repo
    expect(await main(["audit", "--local"], notRepo.ctx)).toBe(2);
    expect(notRepo.err[0]).toMatch(/not in a git repository/);

    writeFileSync(join(repo, "big.txt"), ("y".repeat(99) + "\n").repeat(22_000));
    git(repo, "add", "big.txt");
    const big = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], big.ctx)).toBe(2);
    expect(big.err[0]).toMatch(/rkito audits up to 2 MB/);

    await f.close();
    const down = await ctxFor(f, repo);
    git(repo, "rm", "-q", "--cached", "big.txt");
    expect(await main(["audit", "--local"], down.ctx)).toBe(2);
    expect(down.err[0]).toMatch(/rkito could not be reached/);
  });

  it("asks for the sub-command: rkito audit without --local", async () => {
    const c = await ctxFor(f, repo);
    expect(await main(["audit"], c.ctx)).toBe(2);
    expect(c.err[0]).toMatch(/rkito audit --local/);
  });
});

describe("where the audit runs", () => {
  it("names no session: rkito works in this client's open one, or opens one", async () => {
    stage();
    await main(["audit", "--local"], (await ctxFor(f, repo)).ctx);
    expect(f.calls.map((x) => [x.name, x.args.session])).toEqual([["work_audit", undefined], ["ledger_locate", undefined]]);
  });

  it("says this run's branch, which decides the change intention", async () => {
    stage();
    const c = await ctxFor(f, repo);
    await main(["audit", "--local"], c.ctx);
    git(repo, "checkout", "-q", "-b", "feat/other");
    await main(["audit", "--local"], c.ctx);
    expect(f.calls.filter((x) => x.name === "work_audit").map((x) => x.args.workspace.branch)).toEqual(["feat/partial-refunds", "feat/other"]);
  });

  it("on no branch says HEAD, so rkito does not go on with the branch before", async () => {
    git(repo, "checkout", "-q", "--detach");
    stage();
    await main(["audit", "--local"], (await ctxFor(f, repo)).ctx);
    expect(f.calls[0].args.workspace.branch).toBe("HEAD");
  });
});

describe("an answer as protocol v0.4 gives it", () => {
  it.each([["would pass", boardAudit], ["would block", blockedAudit]])("one that %s is allowed by the spec", (_n, audit) => {
    expect(dataErrors("work_audit", { audit: asV04(audit()) })).toEqual([]);
  });

  it("prints board V6's lines in one call: the entity count is in it", async () => {
    stage();
    f.tools.work_audit = () => ({ data: { audit: asV04(boardAudit()) } });
    const c = await ctxFor(f, repo);
    expect(await main(["audit", "--local"], c.ctx)).toBe(0);
    expect(c.out).toEqual(BOARD_LINES);
    expect(f.calls.map((x) => x.name)).toEqual(["work_audit"]);
  });
});
