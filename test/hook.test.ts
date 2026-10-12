// `rkito hook install|uninstall`, and the hook itself: a real `git commit` in a temporary repo runs the built CLI
// against the fake rkito server, and is stopped when the audit would block.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import * as esbuild from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { CHAINED, HOOK_MARK, hookScript } from "../src/hook";
import { blockedAudit, boardAudit } from "./board";
import { ctxFor, fakeRkito, git, mkdtempSync, sessionTools, tempRepo, type FakeRkito } from "./fakes";

let bundle: string;
let f: FakeRkito;
let repo: string;

beforeAll(async () => {
  bundle = join(mkdtempSync(join(tmpdir(), "rkito-cli-build-")), "rkito.js");
  await esbuild.build({ entryPoints: ["src/bin.ts"], bundle: true, format: "cjs", platform: "node", target: "node20", outfile: bundle, external: ["@napi-rs/keyring"], logLevel: "silent" });
});

beforeEach(async () => {
  f = await fakeRkito();
  sessionTools(f);
  f.tools.work_audit = () => ({ data: { audit: boardAudit() } });
  f.tools.ledger_locate = () => ({ data: { items: [] } });
  repo = tempRepo();
});

afterEach(async () => {
  await f.close();
});

const hooks = () => join(repo, ".git", "hooks");

async function installed() {
  const c = await ctxFor(f, repo);
  c.ctx.self.script = bundle;
  expect(await main(["hook", "install"], c.ctx)).toBe(0);
  return c;
}

/** git, run without blocking this process (the fake rkito server answers from it). */
function gitAsync(args: string[], env: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...env } }, (err: any, stdout, stderr) =>
      resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
    );
  });
}

/** `git commit` as a person runs it, with the CLI's home and the fake server in its environment. */
function commit(home: string, env: Record<string, string> = {}) {
  writeFileSync(join(repo, "payments-api", "refund.service.ts"), `export const refund = ${Math.random()};\n`);
  git(repo, "add", ".");
  return gitAsync(["commit", "-q", "-m", "change"], { RKITO_HOME: home, RKITO_TOKEN_STORE: "file", RKITO_MCP_URL: f.url, RKITO_GUARD_MODE: "", ...env });
}

describe("rkito hook install", () => {
  it("writes a pre-commit hook that runs rkito audit --local --hook, with this CLI as the fallback", async () => {
    const c = await installed();
    const text = readFileSync(join(hooks(), "pre-commit"), "utf8");
    expect(text).toBe(hookScript({ node: process.execPath, script: bundle }));
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(text).toContain(HOOK_MARK);
    expect(text).toContain("exec rkito audit --local --hook");
    expect(c.out[0]).toMatch(/^Installed the rkito pre-commit hook: /);
  });

  it("pins the hook's text: the VS Code extension recognises it by a line with `rkito` followed by `audit` or `hook`", () => {
    expect(hookScript({ node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\dev\\rkito.js" }).split("\n")).toEqual([
      "#!/bin/sh",
      "# rkito pre-commit hook: runs `rkito audit --local` on what is about to be committed.",
      "# Installed by `rkito hook install`; `rkito hook uninstall` removes it and puts back the hook it chained.",
      "# Skip it once with: git commit --no-verify",
      'hooks=$(dirname "$0")',
      'if [ -x "$hooks/pre-commit.rkito-chained" ]; then',
      '  "$hooks/pre-commit.rkito-chained" "$@" || exit $?',
      "fi",
      "if command -v rkito >/dev/null 2>&1; then",
      "  exec rkito audit --local --hook",
      "fi",
      "if [ -f 'C:/Users/dev/rkito.js' ]; then",
      "  exec 'C:/Program Files/nodejs/node.exe' 'C:/Users/dev/rkito.js' audit --local --hook",
      "fi",
      'echo "rkito: the rkito command was not found; the commit goes ahead without the audit." >&2',
      "exit 0",
      "",
    ]);
    const lines = hookScript({ node: "node", script: "rkito.js" }).split("\n");
    expect(lines).toContain("  exec rkito audit --local --hook");
    expect(lines.some((l) => /rkito.*\b(audit|hook)\b/.test(l))).toBe(true);
  });

  it("keeps an existing hook: it runs first, and comes back on uninstall", async () => {
    writeFileSync(join(hooks(), "pre-commit"), "#!/bin/sh\necho mine-ran >> \"$(git rev-parse --git-dir)/mine.log\"\n");
    chmodSync(join(hooks(), "pre-commit"), 0o755);
    const c = await installed();
    expect(c.out).toContain("The hook that was there runs first, as before.");
    expect(existsSync(join(hooks(), CHAINED))).toBe(true);

    const r = await commit(c.home);
    expect(r.status).toBe(0);
    expect(readFileSync(join(repo, ".git", "mine.log"), "utf8").trim()).toBe("mine-ran");

    // Installing again updates ours and keeps theirs.
    expect(await main(["hook", "install"], c.ctx)).toBe(0);
    expect(c.out.at(-3)).toMatch(/^Updated the rkito pre-commit hook/);

    expect(await main(["hook", "uninstall"], c.ctx)).toBe(0);
    expect(c.out.at(-1)).toBe("Removed the rkito pre-commit hook; the hook it kept is back in place.");
    expect(readFileSync(join(hooks(), "pre-commit"), "utf8")).toContain("mine-ran");
    expect(existsSync(join(hooks(), CHAINED))).toBe(false);
  });

  it("a failing chained hook stops the commit before the audit runs", async () => {
    writeFileSync(join(hooks(), "pre-commit"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(hooks(), "pre-commit"), 0o755);
    const c = await installed();
    expect((await commit(c.home)).status).not.toBe(0);
    expect(f.calls).toEqual([]);
  });

  it("uninstall when it isn't installed says so", async () => {
    const c = await ctxFor(f, repo);
    expect(await main(["hook", "uninstall"], c.ctx)).toBe(0);
    expect(c.out).toEqual(["The rkito pre-commit hook is not installed here."]);
  });
});

describe("the hook on commit", () => {
  it("lets a change through that would pass, printing the audit", async () => {
    const c = await installed();
    const r = await commit(c.home);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("Verdict: would PASS"); // git sends a hook's output to stderr
    expect(f.calls.find((x) => x.name === "work_audit")!.args.diff).toContain("+export const refund = ");
  });

  it("a change that would block: stopped in Strict mode only; Guarded commits it and says it is logged; Advisory commits it (board V9)", async () => {
    f.tools.work_audit = () => ({ data: { audit: blockedAudit() } });
    const c = await installed();
    const before = git(repo, "rev-parse", "HEAD");
    const strict = await commit(c.home, { RKITO_GUARD_MODE: "strict" });
    expect(strict.status).not.toBe(0);
    expect(strict.stderr).toContain("rkito: commit blocked (strict mode). Fix the findings above, then commit again.");
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);

    const guarded = await commit(c.home);
    expect(guarded.status).toBe(0);
    expect(guarded.stderr).toContain("Verdict: would BLOCK");
    expect(guarded.stderr).toContain("rkito: would block at the PR gate; committing anyway (guarded mode, logged: rkito keeps this audit run).");
    const afterGuarded = git(repo, "rev-parse", "HEAD");
    expect(afterGuarded).not.toBe(before);

    const advisory = await commit(c.home, { RKITO_GUARD_MODE: "advisory" });
    expect(advisory.status).toBe(0);
    expect(advisory.stderr).toContain("committing anyway (advisory mode)");
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(afterGuarded);
  });

  it("when rkito can't be reached the commit goes ahead, except in Strict mode", async () => {
    const c = await installed();
    await f.close();
    const guarded = await commit(c.home);
    expect(guarded.status).toBe(0);
    expect(guarded.stderr).toContain("the commit goes ahead without the audit (guard mode guarded)");
    const strict = await commit(c.home, { RKITO_GUARD_MODE: "strict" });
    expect(strict.status).not.toBe(0); // the hook exits 2; git reports a refused commit as 1
    expect(strict.stderr).toContain("rkito: could not audit");
  });

  it("with git commit -a, audits what the commit records", async () => {
    const c = await installed();
    writeFileSync(join(repo, "payments-api", "refund.service.ts"), "export const refund = 42;\n");
    const r = await gitAsync(["commit", "-q", "-a", "-m", "all"], { RKITO_HOME: c.home, RKITO_TOKEN_STORE: "file", RKITO_MCP_URL: f.url });
    expect(r.status).toBe(0);
    expect(f.calls.find((x) => x.name === "work_audit")!.args.diff).toContain("+export const refund = 42;");
  });
});

it("the built CLI runs: --version", () => {
  expect(execFileSync(process.execPath, [bundle, "--version"], { encoding: "utf8" }).trim()).toMatch(/^\d+\.\d+\.\d+/);
});
