// The rkito command: sign in, audit the change about to be committed, and the git hook that runs the audit.
import { parseArgs } from "node:util";
import { runAudit, EXIT } from "./audit";
import { SignInError } from "./auth";
import type { Ctx } from "./ctx";
import { GitProblem, gitFacts } from "./git";
import { guardMode } from "./guard";
import { HookProblem, hookInstalled, installHook, uninstallHook } from "./hook";
import { readClaims } from "./oauth";

export const USAGE = `rkito: your design authority, from the command line.

Usage:
  rkito login                 Sign in to rkito in your browser
  rkito logout                Forget the sign-in on this machine
  rkito status                Who is signed in, where the sign-in is kept, and this repo's guard mode and hook
  rkito audit --local         Audit the change about to be committed (staged, else the working tree against HEAD)
      --json                  Print rkito's answer as JSON
  rkito hook install          Run the audit before each commit (a git pre-commit hook; an existing hook is kept)
  rkito hook uninstall        Remove the hook and put back the one it kept

Options:
  --mcp-url <url>             rkito's MCP server (default https://mcp-eng.rkito.com, or RKITO_MCP_URL)
  -h, --help                  This help
  -v, --version               The version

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
      await ctx.auth().logout();
      ctx.out("Signed out of rkito on this machine.");
      return 0;
    case "status":
      return status(ctx);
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

async function login(ctx: Ctx): Promise<number> {
  try {
    const { tokens, kind } = await ctx.auth().login();
    const claims = readClaims(tokens.accessToken);
    ctx.out(`Signed in to rkito${claims.org ? ` (org ${claims.org})` : ""}.`);
    ctx.out(kind === "keychain" ? "The sign-in is kept in your OS keychain." : `The sign-in is kept in ${ctx.tokens().filePath()} (readable by you only).`);
    return 0;
  } catch (e) {
    const reason = e instanceof SignInError ? e.message : `rkito could not be reached (${(e as Error)?.message ?? e})`;
    ctx.err(`rkito: sign-in didn't complete: ${reason}`);
    return EXIT.error;
  }
}

async function status(ctx: Ctx): Promise<number> {
  ctx.out(`rkito CLI ${ctx.client.version}`);
  ctx.out(`MCP server   ${ctx.mcpUrl}`);
  const found = await ctx.auth().current();
  if (!found) ctx.out("Signed in    no (run rkito login)");
  else {
    const c = readClaims(found.tokens.accessToken);
    const scope = found.tokens.scope ?? c.scope;
    ctx.out(`Signed in    yes${c.org ? ` · org ${c.org}` : ""}${scope ? ` · may ${scope.split(" ").join(", ")}` : ""}`);
    ctx.out(`Kept in      ${found.kind === "keychain" ? "the OS keychain" : `${ctx.tokens().filePath()} (readable by you only)`}`);
  }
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
  return 0;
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
