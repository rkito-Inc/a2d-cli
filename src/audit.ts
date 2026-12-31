// `rkito audit --local`: the change about to be committed, audited by rkito with the same lenses and ledger as the
// rkito/cda pull request check, plus scope. The CLI is a thin client of the MCP tool work_audit (the VS Code
// extension calls the same tool, so the two always agree):
//   1. the change: the staged diff (`git diff --cached`), else the working tree against HEAD;
//   2. work_audit with the diff, HEAD as the base, the changed paths and where it runs (repo.ts);
//   3. the number of entities the change touches (the first line): the answer's `entities`, else counted with
//      ledger_locate on the changed paths;
//   4. the answer as board V6 prints it (format.ts), or as JSON with --json.
// Exit codes (board V9's guard table): 0 would pass, or would block in Advisory or Guarded mode (committing anyway;
// in Guarded it is logged, as work_audit keeps every run); 1 would block in Strict mode; 2 could not audit.
import { SignInError } from "./auth";
import { ToolError } from "./mcp";
import { Audit, formatAudit } from "./format";
import { GitProblem, MAX_DIFF_BYTES, gitFacts, localChange, repoName } from "./git";
import { guardMode } from "./guard";
import { RepoCalls } from "./repo";
import type { Ctx } from "./ctx";

export const EXIT = { pass: 0, block: 1, error: 2 } as const;

export interface AuditOptions {
  json?: boolean;
  /** Run by the pre-commit hook: only the staged change, and an audit that can't run doesn't stop the commit unless the mode is strict. */
  hook?: boolean;
}

class CannotAudit extends Error {}

const LOCATE_MAX = 200;

/** How many constructs the changed paths belong to, or undefined when the Code Ledger couldn't say. */
async function entities(rkito: RepoCalls, paths: string[]): Promise<number | undefined> {
  try {
    const seen = new Set<string>();
    for (let i = 0; i < paths.length && i < LOCATE_MAX * 5; i += LOCATE_MAX) {
      const env = await rkito.call("ledger_locate", { paths: paths.slice(i, i + LOCATE_MAX) });
      for (const item of env?.data?.items ?? []) {
        const c = item?.construct ?? item?.owners?.[0]?.ref;
        if (typeof c === "string") seen.add(c);
      }
    }
    return seen.size;
  } catch {
    return undefined;
  }
}

/** What to do about a sign-in rkito no longer takes. An agent asks for a new token, which works or says why not. */
async function signedOut(ctx: Ctx): Promise<string> {
  const job = ctx.auth().job();
  const agent = job ? undefined : (await ctx.auth().current())?.tokens;
  if (!job && !agent?.agent) return "rkito asked to sign in again. Run: rkito login";
  try {
    await (job ? ctx.auth().jobToken(job) : ctx.auth().agentToken(agent!));
    return "rkito ended this agent's token; it has a new one. Run the command again";
  } catch (e) {
    return whyAgentRefused(e);
  }
}

/** Why an agent got no token, and what helps. */
export function whyAgentRefused(e: unknown): string {
  if (!(e instanceof SignInError)) return `rkito could not be reached (${(e as Error)?.message ?? e})`;
  if (e.code === "github_job") return e.message;
  if (e.code === "authorization_pending") return "this agent is waiting for an approver in rkito. Try again once it is approved";
  if (e.code === "invalid_client") return `rkito no longer takes this agent's key: ${e.message}. Get a new code on the agent's page in rkito, then run: rkito agent enroll <code>`;
  return `rkito refused this agent: ${e.message}`;
}

export async function runAudit(ctx: Ctx, opts: AuditOptions): Promise<number> {
  let mode: ReturnType<typeof guardMode>["mode"] = "guarded";
  try {
    const facts = await gitFacts(ctx.cwd);
    mode = guardMode(facts.root, ctx.env).mode;
    const change = await localChange(facts.root, opts.hook ? "staged" : "any");
    if (!change) {
      if (opts.json) ctx.out(JSON.stringify({ audit: null, reason: "nothing to audit" }, null, 2));
      else ctx.out(`rkito · ${repoName(facts.repo)} · nothing to audit (no staged change, and the working tree matches HEAD)`);
      return EXIT.pass;
    }
    const bytes = Buffer.byteLength(change.diff, "utf8");
    if (bytes > MAX_DIFF_BYTES) throw new CannotAudit(`the change is ${(bytes / 1048576).toFixed(1)} MB; rkito audits up to 2 MB at a time`);

    const token = await ctx.auth().accessToken();
    if (!token) throw new CannotAudit("you're not signed in to rkito. Run: rkito login (an agent: rkito agent enroll <code>)");
    const rkito = new RepoCalls({ mcpUrl: ctx.mcpUrl, token, client: ctx.client, fetch: ctx.mcpFetch }, facts);
    const env = await rkito.call("work_audit", { diff: change.diff, base: facts.commit, paths: change.paths });
    const audit: Audit | undefined = env?.data?.audit;
    if (!audit || (audit.verdict !== "would_pass" && audit.verdict !== "would_block")) throw new CannotAudit("rkito's answer had no verdict");

    if (opts.json) ctx.out(JSON.stringify(env.data, null, 2));
    else {
      const n = typeof audit.entities === "number" ? audit.entities : await entities(rkito, change.paths);
      for (const line of formatAudit(audit, { repo: repoName(facts.repo), entities: n })) ctx.out(line);
    }

    if (audit.verdict === "would_pass") return EXIT.pass;
    // Board V9's guard table: a commit the audit would block is allowed in Advisory, allowed and logged in Guarded
    // (work_audit keeps every run on rkito's side: that is the log), and not allowed in Strict.
    if (mode === "advisory") {
      ctx.err("rkito: would block at the PR gate; committing anyway (advisory mode).");
      return EXIT.pass;
    }
    if (mode === "guarded") {
      ctx.err("rkito: would block at the PR gate; committing anyway (guarded mode, logged: rkito keeps this audit run).");
      return EXIT.pass;
    }
    ctx.err(`rkito: ${opts.hook ? "commit blocked" : "would block at the PR gate"} (strict mode). Fix the findings above, then commit again.`);
    return EXIT.block;
  } catch (e) {
    const reason =
      e instanceof ToolError ? (e.code === "signed_out" ? await signedOut(ctx) : `${e.code}: ${e.reason}`) : e instanceof SignInError ? whyAgentRefused(e) : e instanceof CannotAudit || e instanceof GitProblem ? e.message : `rkito could not be reached (${(e as Error)?.message ?? e})`;
    if (opts.json) ctx.out(JSON.stringify({ error: { reason } }, null, 2));
    ctx.err(`rkito: could not audit: ${reason}`);
    if (opts.hook && mode !== "strict") {
      ctx.err(`rkito: the commit goes ahead without the audit (guard mode ${mode}).`);
      return EXIT.pass;
    }
    return EXIT.error;
  }
}
