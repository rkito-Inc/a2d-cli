// The rkito command: sign in, audit the change about to be committed, and the git hook that runs the audit.
import { parseArgs } from "node:util";
import { runAudit, whyAgentRefused, EXIT } from "./audit";
import { SignInError } from "./auth";
import { type Ctx, DEFAULT_MCP_URL } from "./ctx";
import { GitProblem, gitFacts } from "./git";
import { guardMode } from "./guard";
import { HookProblem, hookInstalled, installHook, uninstallHook } from "./hook";
import { readClaims } from "./oauth";
import { callTool, type Fetch } from "./mcp";
import type { StoreKind } from "./store";

export const USAGE = `rkito: your design authority, from the command line.

Usage:
  rkito login                 Sign in to rkito in your browser
  rkito logout                Forget the sign-in on this machine
  rkito status                Who is signed in, where the sign-in is kept, and this repo's guard mode and hook
  rkito agent enroll <code>   Make this machine an agent registered in rkito, with the one-time code rkito showed
  rkito agent headers         Print the agent's Authorization header as JSON, for an MCP client's headersHelper
  rkito audit --local         Audit the change about to be committed (staged, else the working tree against HEAD)
      --json                  Print rkito's answer as JSON
  rkito hook install          Run the audit before each commit (a git pre-commit hook; an existing hook is kept)
  rkito hook uninstall        Remove the hook and put back the one it kept

Options:
  --mcp-url <url>             rkito's MCP server (default: rkito's hosted service, ${DEFAULT_MCP_URL}; or RKITO_MCP_URL)
  -h, --help                  This help
  -v, --version               The version

In a GitHub Actions job, RKITO_AGENT_ID and RKITO_ISSUER (from the agent's page in rkito) make every command run as that
agent, with no key: the job needs the permission id-token: write.

Exit codes for status: 0, or 2 in a job that could not sign in as its agent.
Exit codes for agent enroll: 0 enrolled (also when an approver still has to say yes), 2 not enrolled, or no sign-in yet.
Exit codes for agent headers: 0 printed, 2 no token (the reason is on stderr, and nothing is printed).
Exit codes for audit: 0 would pass (and would block, in Advisory or Guarded mode), 1 would block in Strict mode,
2 could not audit.`;

/** Runs one command; answers the exit code. */
export async function main(argv: string[], ctx: Ctx): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        local: { type: "boolean" },
        json: { type: "boolean" },
        hook: { type: "boolean" },
        "mcp-url": { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    ctx.err(`rkito: ${(e as Error).message}`);
    ctx.err("Run rkito --help for the commands.");
    return EXIT.error;
  }
  const { values, positionals } = parsed;
  const [command, sub] = positionals;
  if (values.version) {
    ctx.out(ctx.client.version);
    return 0;
  }
  if (values.help || !command || command === "help") {
    ctx.out(USAGE);
    return command || values.help ? 0 : EXIT.error;
  }

  switch (command) {
    case "login":
      return login(ctx);
    case "logout":
      return logout(ctx);
    case "status":
      return status(ctx);
    case "agent":
      if (sub === "headers" && positionals.length === 2) return headers(ctx);
      if (sub !== "enroll" || positionals.length !== 3) {
        ctx.err("rkito: rkito agent enroll <code>, with the one-time code from the agent's page in rkito, or rkito agent headers.");
        return EXIT.error;
      }
      return enroll(ctx, positionals[2]);
    case "audit":
      if (!values.local) {
        ctx.err("rkito: say what to audit: rkito audit --local (the change about to be committed).");
        return EXIT.error;
      }
      return runAudit(ctx, { json: values.json, hook: values.hook });
    case "hook":
      return hook(ctx, sub);
    default:
      ctx.err(`rkito: there is no command "${command}". Run rkito --help for the commands.`);
      return EXIT.error;
  }
}

const keptIn = (ctx: Ctx, kind: StoreKind) => (kind === "keychain" ? "your OS keychain" : `${ctx.tokens().filePath()} (readable by you only)`);

async function logout(ctx: Ctx): Promise<number> {
  const agent = (await ctx.tokens().load())?.tokens.agent;
  await ctx.auth().logout();
  ctx.out("Signed out of rkito on this machine.");
  if (agent) ctx.out("The agent's key is gone from here, and coming back needs a new code. To stop the key in rkito too, end it on the agent's page.");
  return 0;
}

async function enroll(ctx: Ctx, code: string): Promise<number> {
  let done;
  try {
    done = await ctx.auth().enroll(code);
  } catch (e) {
    ctx.err(`rkito: not enrolled: ${e instanceof SignInError ? e.message : `rkito could not be reached (${(e as Error)?.message ?? e})`}`);
    return EXIT.error;
  }
  const { tokens, kind, replaced } = done;
  ctx.out(`Enrolled: this machine is now the agent${tokens.agent!.org ? ` (org ${tokens.agent!.org})` : ""}.`);
  ctx.out(`Its key was made here and is kept in ${keptIn(ctx, kind)}.`);
  if (replaced) ctx.out(replaced === "person" ? "It replaces your own sign-in on this machine." : "It replaces the agent that was enrolled on this machine.");
  if (tokens.agent!.endsAt) ctx.out(`The key works until ${tokens.agent!.endsAt.slice(0, 10)}; after that, enroll again with a new code.`);
  try {
    await ctx.auth().agentToken(tokens);
    ctx.out("Signed in as the agent.");
    return 0;
  } catch (e) {
    if (e instanceof SignInError && e.code === "authorization_pending") {
      ctx.out("An approver in rkito has not said yes: the agent has no access until then. There is nothing more to do here.");
      return 0;
    }
    ctx.err(`rkito: enrolled, but not signed in yet: ${whyAgentRefused(e)}`);
    return EXIT.error;
  }
}

/** For an MCP client's headersHelper: the header alone on stdout, or nothing there and the reason on stderr. */
async function headers(ctx: Ctx): Promise<number> {
  // Claude Code names the server it asks for: the agent's token goes to rkito's MCP server only.
  const asked = ctx.env.CLAUDE_CODE_MCP_SERVER_URL;
  if (asked && (!URL.canParse(asked) || new URL(asked).origin !== new URL(ctx.mcpUrl).origin)) {
    ctx.err(`rkito: no token for ${asked}: this machine's rkito is ${ctx.mcpUrl} (set another with --mcp-url).`);
    return EXIT.error;
  }
  try {
    const header = await ctx.auth().agentHeaders();
    // A step that prints this would put the token in the job's log: GitHub hides it from here on. On stderr, as stdout is the header alone.
    if (ctx.env.GITHUB_ACTIONS === "true") ctx.err(`::add-mask::${header.Authorization.slice("Bearer ".length)}`);
    ctx.out(JSON.stringify(header));
    return 0;
  } catch (e) {
    ctx.err(`rkito: no token: ${e instanceof SignInError && e.code === "not_enrolled" ? e.message : whyAgentRefused(e)}`);
    return EXIT.error;
  }
}

async function login(ctx: Ctx): Promise<number> {
  try {
    const { tokens, kind } = await ctx.auth().login();
    const claims = readClaims(tokens.accessToken);
    ctx.out(`Signed in to rkito${claims.org ? ` (org ${claims.org})` : ""}.`);
    ctx.out(`The sign-in is kept in ${keptIn(ctx, kind)}.`);
    return 0;
  } catch (e) {
    const reason = e instanceof SignInError ? e.message : `rkito could not be reached (${(e as Error)?.message ?? e})`;
    ctx.err(`rkito: sign-in didn't complete: ${reason}`);
    return EXIT.error;
  }
}

/** In a GitHub Actions job that names an agent: signs in as it, and says so or why not. */
async function jobStatus(ctx: Ctx): Promise<{ lines: string[]; refused?: string } | undefined> {
  try {
    const job = ctx.auth().job();
    if (!job) return undefined;
    const { scope } = await ctx.auth().jobToken(job);
    return { lines: [`Signed in    as an agent, from this GitHub Actions job${scope ? ` · may ${scope.split(" ").join(", ")}` : ""}`, `Agent id     ${job.clientId}`] };
  } catch (e) {
    return { lines: ["Signed in    no"], refused: whyAgentRefused(e) };
  }
}

/** A part of a status line: left out when rkito did not give it. */
const part = (label: string, value: unknown) => (typeof value === "string" && value ? `${label}${value}` : null);
const line = (head: string, parts: (string | null)[]) => `${head.padEnd(13)}${parts.filter(Boolean).join(" · ")}`;

/**
 * Who and where, as rkito's session_get says it: the organisation, the agent (by its agent id, as in its rkito page, and
 * the user it signs in as) and the session, each with its name, its ids in full and its page. The call works in this
 * client's open session, or one opened for it, as every CLI call does. When rkito cannot be asked, one line says why.
 */
async function whoAndWhere(ctx: Ctx): Promise<string[]> {
  try {
    const token = await ctx.auth().accessToken();
    if (!token) return [];
    const f: Fetch = ctx.mcpFetch ?? ((u, init) => fetch(u, init) as any);
    const answer = await callTool(f, ctx.mcpUrl, token, ctx.client, "session_get", {});
    const d = answer?.data ?? {};
    const org = d.org ?? {};
    const lines = [line("Organisation", [org.name ? `${org.name}${org.code ? ` (${org.code})` : ""}` : null, part("id ", org.uid), part("", org.url)])];
    if (d.agent) lines.push(line("Agent", [d.agent.name ?? null, part("agent id ", d.agent.agentUid), part("sign-in id ", d.agent.uid), part("", d.links?.agent)]));
    else lines.push(line("Agent", ["none: signed in as yourself"]));
    const s = d.session ?? {};
    lines.push(line("Session", [s.name ?? null, part("id ", s.uid), s.mode ?? null, part("", d.links?.session)]));
    return lines;
  } catch (e) {
    return [line("rkito", [`could not say who and where: ${(e as Error).message}`])];
  }
}

async function status(ctx: Ctx): Promise<number> {
  ctx.out(`rkito CLI ${ctx.client.version}`);
  ctx.out(`MCP server   ${ctx.mcpUrl}`);
  const job = await jobStatus(ctx);
  const found = job ? undefined : await ctx.auth().current();
  if (job) for (const line of job.lines) ctx.out(line);
  else if (!found) ctx.out("Signed in    no (run rkito login)");
  else if (found.tokens.agent) {
    const { clientId, org, endsAt } = found.tokens.agent;
    const scope = found.tokens.scope;
    ctx.out(`Enrolled     as an agent${org ? ` · org ${org}` : ""}${scope ? ` · may ${scope.split(" ").join(", ")}` : " · not signed in yet"}`);
    ctx.out(`Agent key    ${clientId}${endsAt ? ` · until ${endsAt.slice(0, 10)}` : ""}`);
    ctx.out(`Kept in      ${found.kind === "keychain" ? "the OS keychain" : `${ctx.tokens().filePath()} (readable by you only)`}`);
  } else {
    const c = readClaims(found.tokens.accessToken);
    const scope = found.tokens.scope ?? c.scope;
    ctx.out(`Signed in    yes${c.org ? ` · org ${c.org}` : ""}${scope ? ` · may ${scope.split(" ").join(", ")}` : ""}`);
    ctx.out(`Kept in      ${found.kind === "keychain" ? "the OS keychain" : `${ctx.tokens().filePath()} (readable by you only)`}`);
  }
  if (job ? !job.refused : found) for (const line of await whoAndWhere(ctx)) ctx.out(line);
  try {
    const facts = await gitFacts(ctx.cwd);
    const g = guardMode(facts.root, ctx.env);
    const from = g.from === "env" ? "RKITO_GUARD_MODE" : g.from === "file" ? ".rkito/guard-mode" : "the default";
    ctx.out(`Repo         ${facts.repo}${facts.onBranch ? ` · ${facts.onBranch}` : ""}`);
    ctx.out(`Guard mode   ${g.mode} (from ${from})`);
    ctx.out(`Commit hook  ${(await hookInstalled(facts.root)) ? "installed" : "not installed (rkito hook install)"}`);
  } catch (e) {
    if (!(e instanceof GitProblem)) throw e;
    ctx.out(`Repo         none here (${e.message})`);
  }
  if (job?.refused) ctx.err(`rkito: not signed in: ${job.refused}`);
  return job?.refused ? EXIT.error : 0;
}

async function hook(ctx: Ctx, sub: string | undefined): Promise<number> {
  try {
    const { root } = await gitFacts(ctx.cwd);
    if (sub === "install") {
      const r = await installHook(root, ctx.self);
      ctx.out(`${r.updated ? "Updated" : "Installed"} the rkito pre-commit hook: ${r.path}`);
      if (r.chained) ctx.out("The hook that was there runs first, as before.");
      ctx.out("Each commit now runs rkito audit --local. Skip it once with git commit --no-verify.");
      return 0;
    }
    if (sub === "uninstall") {
      const r = await uninstallHook(root);
      if (!r.removed) ctx.out("The rkito pre-commit hook is not installed here.");
      else ctx.out(`Removed the rkito pre-commit hook${r.restored ? "; the hook it kept is back in place" : ""}.`);
      return 0;
    }
    ctx.err("rkito: rkito hook install, or rkito hook uninstall.");
    return EXIT.error;
  } catch (e) {
    if (e instanceof GitProblem || e instanceof HookProblem) {
      ctx.err(`rkito: ${e.message}`);
      return EXIT.error;
    }
    throw e;
  }
}
