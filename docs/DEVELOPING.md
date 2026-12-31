# Developing the rkito CLI

For people working on the CLI. The user guide is the [README](../README.md).

## What it is

`rkito` is a thin client of rkito's MCP server, like the VS Code extension (rkito-Inc/a2d-vscode) and the Claude
Code plugin (rkito-Inc/a2d-claude-code). It reads rkito only through the public A2D tools (`mcp/spec/protocol`),
the same tools agents call, and never writes to the ledgers.

It follows design board V6 ("Local audit", the terminal) and the V5–V9 contract, §1.3 (`work_audit`) and §3 (the
CLI's part):
- `rkito login`, `logout`, `status`: OAuth 2.1 for a public client, as the extension signs in;
- `rkito agent enroll <code>`: makes the machine a headless agent (agent provisioning, step 5);
- in a GitHub Actions job, any command as the agent of a trusted branch, with no key (agent provisioning, step 8);
- `rkito audit --local`: the staged diff, else the working tree against HEAD, sent to `work_audit` with the repo, commit and
  branch; printed as board V6 prints it; exit 0 / 1 / 2 by board V9's guard table (which overrides
  the contract's first "exit 1 on would_block");
- `rkito hook install|uninstall`: a git pre-commit hook running the audit, chaining any hook already there.

## Requirements

- Node.js 20 or later, and npm.
- git on the PATH (the tests make real repos in temporary folders).

## Build, test, install

```
npm install
npm run typecheck     # TypeScript, no output
npm test              # all tests (vitest); no network, no CI needed
npm run build         # bundles src/ into dist/rkito.js (esbuild), the `rkito` command
npm run install-local # build, then npm install --global . (rkito on your PATH)
node dist/rkito.js status
```

Against another MCP server (a local one, say): `rkito --mcp-url http://127.0.0.1:8011 login`, or set
`RKITO_MCP_URL`. Never use ports 3000 or 8000 for local services.

## Layout

| Path | What |
| --- | --- |
| `src/bin.ts` | The executable: builds the real context and runs the command |
| `src/cli.ts` | The commands and their help: login, logout, status (with `whoAndWhere`: session_get's organisation, agent and session), agent enroll, audit, hook |
| `src/ctx.ts` | What a command runs with (cwd, env, output, MCP address, auth, files); tests make their own |
| `src/oauth.ts` | OAuth 2.1 for a public client: discovery URLs, PKCE, the authorization request, the redirect check, token forms (pure). Copied from the extension |
| `src/auth.ts` | Sign in and out: discovery, the browser round trip on a loopback address, refresh; enrolling an agent and its tokens. Adapted from the extension's `signIn.ts` |
| `src/agentKey.ts` | An agent's key pair and the statement signed with it (`private_key_jwt`, RFC 7523) (pure) |
| `src/githubJob.ts` | An agent in a GitHub Actions job: `RKITO_AGENT_ID` and `RKITO_ISSUER`, and GitHub's token for the job |
| `src/signInError.ts` | A sign-in that did not work, with the server's error code |
| `src/store.ts` | Where things are kept: the sign-in in the OS keychain (`@napi-rs/keyring`) or `~/.rkito/credentials.json` (0600) |
| `src/mcp.ts` | One MCP tool call in the current revision (2026-07-28): the request, and the A2D envelope or refusal (pure). Copied from the extension |
| `src/repo.ts` | A tool call from this repo: adds `workspace` (repo, commit, branch); names no session |
| `src/git.ts` | The repo's facts (root, owner/name, HEAD, branch) and the change to audit |
| `src/guard.ts` | The guard mode: `RKITO_GUARD_MODE`, else `.rkito/guard-mode`, else guarded |
| `src/audit.ts` | `rkito audit --local`: the change, `work_audit`, the entity count (`entities`, else `ledger_locate`), exit codes |
| `src/format.ts` | The answer as board V6's terminal lines (pure) |
| `src/hook.ts` | The pre-commit hook: its script, install (chaining an existing hook) and uninstall. The VS Code extension recognises the hook by its line `exec rkito audit --local --hook`; `hook.test.ts` pins the text, so change both together |
| `test/fakes.ts` | A fake rkito (MCP tools and the sign-in server) on a loopback port, temporary repos, a captured context |
| `test/spec.ts`, `test/spec/v0.4/` | The MCP protocol spec v0.4 (a copy of mcp's) and its checks: the fake rkito refuses a call the spec does not allow |
| `test/board.ts` | Board V6's example as `work_audit` answers it, and its terminal lines |

Code copied from the extension says so at the top of the file; keep the copies in step by hand when the extension
changes (the CLI does not depend on that repo).

## How signing in works

**The client id is an address.** The CLI registers nowhere. Its `client_id` is `https://rkito.com/oauth/cli.json`, a
Client ID Metadata Document in the www repo (`public/oauth/cli.json`) that rkito's sign-in server reads: the name
people see on the consent page, and the loopback redirect. A change to `REDIRECT_PATH` must be live there first. The api
knows this client by that address, so orgs don't ask an approver about it. A sign-in made by an older version keeps the
client id it registered with until it ends.

**An agent** (`src/auth.ts` `enroll`, `agentToken`):
1. The enrollment endpoint is `x-rkito-agent-enrollment-endpoint` in the sign-in server's metadata.
2. A P-256 key pair is made; `POST { code, jwk }` sends the public members only. The answer's `client_id` and the
   private key are saved before anything else, since the code is now used.
3. A token is asked for with `grant_type=client_credentials` and a statement signed with the key (audience: the token
   endpoint; 2 minutes; a new `jti` each time). It lasts 5 minutes and has no refresh token: near its end the CLI asks
   again. If you are testing with a clock set wrong, the statement is refused.
4. A refusal never deletes the key: an agent waiting for an approver, or paused, uses it again later.
   `whyAgentRefused` (`src/audit.ts`) turns `authorization_pending`, `invalid_client` and `invalid_grant` into what to do.

**An agent in a GitHub Actions job** (`src/githubJob.ts`, `Auth.jobToken`): with `RKITO_AGENT_ID` set the job is that agent, before any
kept sign-in; a workflow that names it wrongly is an error, never a fall back to another sign-in.
1. The token endpoint is in the metadata of `RKITO_ISSUER`, the org's own address, which must name itself.
2. GitHub gives a token for the audience `RKITO_ISSUER` (`ACTIONS_ID_TOKEN_REQUEST_URL`, there only with `id-token: write`).
3. It is traded at the token endpoint with the JWT bearer grant (RFC 7523 section 2.1) and `client_id` = `RKITO_AGENT_ID`.
rkito takes each of GitHub's tokens once, so every command asks for a new one, and nothing is stored. Old versions of the CLI
ignore both variables, so the workflow on the agent's page needs 0.3.0 or later.

## Publishing

`@rkito/cli` is published on public npm under PolyForm Shield 1.0.0 (`LICENSE`, with the `Required Notice` line).
`npm pack --dry-run` lists what goes out: the bundle, README, LICENSE and package.json. www's client document must be
live before a release.

## How the audit is put together

1. `git diff --cached` (the hook: only this); if empty, `git diff HEAD`. Over 2 MB: exit 2.
2. A current access token (renewed a minute before its end).
3. There is no session to start: protocol v0.4 removed `session_start`. A call without a handle works in this client's
   open session, or in one opened for it, so the CLI keeps nothing between runs. Each call carries
   `workspace { repo, commit, branch }`; the branch decides the change intention. rkito's session keeps the last branch it
   was told, so on a detached HEAD the CLI says `HEAD` rather than nothing.
4. `work_audit { diff, base: HEAD, paths, workspace }`.
5. Text output only: "N entities" on the first line is the answer's `entities` when the server sends it; else
   `ledger_locate { paths }` (in pieces of 200), counting the distinct constructs the changed files belong to. If
   the Code Ledger can't say, the count is left out.
6. The lines (format.ts):
   - `pass` lines: the lenses whose findings in the latest earlier run are `fixed: true` and which are not among
     the current findings; when the answer has `lenses` (every result, passes included), only lenses passing
     now, and their titles come from there when the earlier finding names the lens by code only;
   - then the current findings, fail, warn, inconclusive; a finding with a path prints `path:line violation` and
     `→ change` under it; the violation is the result's `answer`, else `evidence`, else `reasoning`;
   - `… N more pass` with N = `passed` minus the `pass` lines shown;
   - `Verdict: would PASS|BLOCK · passed · warns · [inconclusive ·] blocks` (blocks = failing lenses + files
     outside the scope).
7. Exit, by board V9's guard table ("a commit the audit would block"): 0 would pass; would block is 0 in Advisory
   ("committing anyway") and Guarded ("committing anyway, logged": `work_audit` stores every run, `AuditRun`, so
   that is the log; the CLI keeps none) and 1 in Strict only; 2 could not audit. With `--hook`, a 2 becomes 0
   unless the mode is strict, so rkito being offline never stops a commit by surprise.

Everything rkito sends is printed as text: control characters, escape sequences and bidirectional marks are
removed (`clean` in format.ts). Tokens and diffs are never printed or logged.

## Tests

All tests run locally with `npm test`; nothing reaches the network.
- `format.test.ts`: board V6's lines exactly, a blocked change, scope-only blocks, no change intention, text safety.
- `audit.test.ts`: end to end against the fake server and a temporary repo: staged vs working tree, exit codes,
  Advisory mode from the environment and the file, `--json`, errors, and where the audit says it runs.
- `hook.test.ts`: install, chaining and uninstall, the pinned hook text, and real `git commit`s through the built
  CLI: pass; would block (Strict stops it, Guarded and Advisory commit it); rkito offline (Guarded lets it
  through, Strict stops it); `git commit -a`.
- `auth.test.ts`: login through a fake browser round trip (PKCE checked by the fake server), the client id,
  the 0600 file, status and logout, refresh and a refused refresh.
- `agent.test.ts`: enrolling and signing in as an agent; the fake server checks each signed statement as rkito's does.
- `githubJob.test.ts`: a job signing in as an agent; the fake GitHub and sign-in server give and take each token once.
- `store.test.ts`: the file store, and the real OS keychain under a test service name (skipped when the platform
  has none, or under `CI`).
- `oauth.test.ts`, `mcp.test.ts`: copied from the extension.

## Open points

- The earlier runs' findings in §1.3 carry the lens code; the CLI prints the lens title from the finding
  (`lens: { code, title }`) or, when the server sends it, from `lenses`.
- `lenses` and `entities` are always in the answer since v0.4; the CLI still has its fallbacks for an older server
  (earlier-run titles, `ledger_locate`).
