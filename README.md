# rkito CLI

rkito from the command line: sign in, audit the change you are about to commit against your design authority, and
a git pre-commit hook that runs the audit on every commit.

```
$ rkito audit --local
rkito · payments-platform · 3 entities · 14 lenses · CHI-0143 (approved)
  scope  CHI-0143 scope validation · 4/4 files inside
  pass   DS-004  Card data only through the vault API
  pass   RS-002  Every external call has a timeout
  warn   AD-010  Service size budget · 92% of limit
  … 11 more pass
Verdict: would PASS · 13 pass · 1 warn · 0 block
```

The audit uses the same lenses and the same Ledger as the rkito/cda check on your pull request, so what passes here
passes there: no surprises at the gate. The VS Code extension's local audit asks rkito the same question, so the
two always agree.

The CLI connects to rkito's hosted service; there is nothing to run yourself. Your organisation needs an rkito account.

## Install

You need Node.js 20 or later and git.

```
npm install --global @rkito/cli
rkito --version
```

## Sign in

```
rkito login
```

Your browser opens on rkito's sign-in page (if it doesn't, the CLI prints the address to open). Sign in, choose
your org, and go back to the terminal. rkito decides what the CLI may do, as it does for your coding agents.

Where the sign-in is kept:
- in your OS's credential store when there is one: the macOS Keychain, the Windows Credential Manager, or the
  Secret Service (GNOME Keyring, KWallet) on Linux;
- otherwise in `~/.rkito/credentials.json`, readable by you only (mode 0600). This happens when the platform has
  no credential store the CLI can use, for example a Linux server with no Secret Service running. Set
  `RKITO_TOKEN_STORE=file` to choose the file yourself.

`rkito status` says who is signed in, to which org, where the sign-in is kept, and this repo's guard mode and
hook. Signed in, it also asks rkito who and where you are: the organisation (name, code, id, page), the agent (name,
agent id as in its rkito page, the user id it signs in as, page) and the session (name, id, mode, page). `rkito logout` forgets the sign-in on this machine.

## Run as an agent

A script, a server or a cloud coding session has no person at a browser. Register the agent in rkito (Settings ›
Members › Agents); rkito shows a one-time code. On the machine where the agent runs:

```
rkito agent enroll rkito_enr_…
```

The CLI makes a key pair on that machine, sends rkito the public half with the code, and from then on signs in as the
agent. The private half never leaves the machine.

- **The code works once, for 15 minutes.** A second use is refused. For another machine, or after the key ends, get a
  new code on the agent's page. An agent has one key at a time, so enrolling again ends the earlier one.
- **If the agent still needs an approver,** enrolling works and the agent has no access until someone approves it. You
  don't need a new code then.
- **The key ends** at the agent's rotation limit; `rkito status` shows the date.
- **One sign-in per machine.** Enrolling replaces your own sign-in there. `rkito login` is refused on an enrolled
  machine, so that it can't lose the agent's key; run `rkito logout` first.
- `rkito logout` forgets the key on the machine. To stop it in rkito as well, end it on the agent's page.

The key is kept where a sign-in is (above). On a machine with no credential store that is
`~/.rkito/credentials.json`: anyone who can read that file can sign in as the agent.

### In GitHub Actions: no key

An agent that runs in GitHub Actions needs no code and no secret. In rkito, on the agent's page (Bindings), trust the branch
its workflow runs on, and copy the workflow the page gives. Its parts:

```yaml
permissions:
  contents: read
  id-token: write               # the job may ask GitHub for a token that says which repository and branch it is
jobs:
  agent:
    runs-on: ubuntu-latest
    env:
      RKITO_AGENT_ID: rkito_gh_…  # the trusted branch; not a secret
      RKITO_ISSUER: https://…     # where to sign in
    steps:
      - uses: actions/checkout@v4
      - run: npm install --global @rkito/cli
      - run: rkito status         # signs in; fails the step with the reason when it cannot
```

With `RKITO_AGENT_ID` set, every command runs as that agent, whatever sign-in the machine has, and nothing is kept on it.
rkito lets a job in only from the trusted repository and branch, and only when a push, a person or a schedule started the
run. **Anyone who can push to that branch can sign in as the agent**, so choose a protected one.

`rkito agent headers` works here too, for an MCP client in the job. It tells GitHub to hide the token in the job's log; even
so, do not print it.

### Claude Code as the agent

On a machine enrolled as an agent, Claude Code can use rkito's MCP server as that agent. Add the server with the CLI as
its `headersHelper`:

```json
{
  "mcpServers": {
    "rkito": {
      "type": "http",
      "url": "https://mcp-eng.rkito.com",
      "headersHelper": "rkito agent headers"
    }
  }
}
```

`rkito agent headers` signs in with the agent's key and prints `{"Authorization":"Bearer …"}`, a token that works for 5
minutes. It never prints the key. Claude Code runs it when it connects, and again when rkito says the token has ended. If
the agent waits for an approver, is paused or its key has ended, the command prints nothing, says why on stderr and exits
with 2.

In a project's `.mcp.json`, Claude Code runs a `headersHelper` only once that folder is trusted. A session with no person,
such as `claude -p`, can't answer that question: add the server for the user instead
(`claude mcp add-json --scope user rkito '{"type":"http","url":"https://mcp-eng.rkito.com","headersHelper":"rkito agent headers"}'`).

## Audit before you commit

```
rkito audit --local
```

In a git repository, the audit takes:
- what is staged (`git diff --cached`): exactly what `git commit` would record;
- if nothing is staged, the working tree against HEAD. New files that are not yet added are not part of it.

rkito audits it against the change intention for your branch: each lens in scope passes, warns or fails, and every
file must be inside the change intention's scope. A file outside it fails the audit even if every lens passes.
When rkito's ledger knows none of the constructs the change intention names, or rkito only guessed them from its words and
nobody has confirmed one, it can't judge the scope: the audit says how many files that is, and they don't fail it.

How to read it:
- the first line: the repo, how many entities (systems, components, data) the change touches, how many lenses
  apply, and the change intention with its state;
- `scope`: how many of the changed files are inside the change intention;
- `pass`: a lens that failed on your last run and passes now;
- `fail`, `warn`, `inconclusive`: a lens that needs you. A finding on a line says where, what is wrong, and (after
  `→`) what to change;
- `… N more pass`: the other lenses, all passing;
- `Verdict`: would the PR check pass or block, with the counts.

`rkito audit --local --json` prints rkito's whole answer as JSON instead, with the earlier runs and the held
writes of your agent's session.

The CLI tells rkito the repo, the commit and the branch on every run; rkito finds the change intention from the branch.
On a detached HEAD there is none, and only the lenses are checked. The audit never
changes anything in rkito's ledgers.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Would pass, or nothing to audit. Also: would block, in Advisory or Guarded mode (see Guard mode). |
| 1 | Would block, in Strict mode: a lens fails or a file is outside the change intention's scope. |
| 2 | Could not audit: not signed in, an agent rkito refuses, not a git repository, rkito unreachable or refusing, a change over 2 MB. |

## Run it on every commit

```
rkito hook install
```

This adds a git pre-commit hook to the repo. Each `git commit` then runs the audit on what is being committed and
shows you the result. What happens when it would block depends on the guard mode (below): in Advisory and Guarded
mode the commit goes ahead, in Strict mode the hook stops it. A pre-commit hook that was already there is kept: it
runs first, as before. `rkito hook uninstall` removes the rkito hook and puts the earlier one back.

To commit once without the audit: `git commit --no-verify`.

If rkito can't be reached (offline, signed out), the hook says so and lets the commit go ahead, except in Strict
mode.

## Guard mode

How strictly rkito checks work in this repo. The CLI reads it from the environment variable `RKITO_GUARD_MODE`,
else from the file `.rkito/guard-mode` at the repo's root (one word), else uses Guarded. The Claude Code plugin
reads the same.

| | Advisory | Guarded | Strict |
| --- | --- | --- | --- |
| The audit would block | Allowed: exit 0, the commit goes ahead | Allowed and logged: exit 0, the commit goes ahead | Not allowed: exit 1, the hook stops the commit |
| rkito can't audit | exit 2; the hook lets the commit go ahead | exit 2; the hook lets the commit go ahead | exit 2; the hook stops the commit |

When the audit would block in Advisory or Guarded mode, you still see every finding, then:

```
rkito: would block at the PR gate; committing anyway (guarded mode, logged: rkito keeps this audit run).
```

"Logged" means rkito keeps every audit run on its side, so the run stays visible in the change intention's
history and for review; the CLI writes no log of its own. The rkito/cda check on your pull request will still
block the change until the findings are fixed.

```
mkdir -p .rkito && echo advisory > .rkito/guard-mode
```

## Settings

| Setting | What |
| --- | --- |
| `--mcp-url <url>` or `RKITO_MCP_URL` | rkito's MCP server. Default: rkito's hosted service, `https://mcp-eng.rkito.com`. A sign-in is for one server. |
| `RKITO_GUARD_MODE` | `advisory`, `guarded` or `strict` (see above). |
| `RKITO_TOKEN_STORE=file` | Keep the sign-in in `~/.rkito/credentials.json`, not the OS keychain. |
| `RKITO_HOME` | Where the CLI keeps its files. Default `~/.rkito`. |

## Licence

[PolyForm Shield 1.0.0](LICENSE). The source is available, and you may use the CLI for any purpose, commercial use
included, except to provide a product that competes with rkito.

## For developers

See [docs/DEVELOPING.md](docs/DEVELOPING.md).

## Releasing

`@rkito/cli` is published to npm only by the `publish` workflow (`.github/workflows/publish.yml`), when a version tag is
pushed. Only rkito's maintainers tag, and only when a release has been agreed.

1. **Choose the version** (semver, `X.Y.Z`). A fix raises Z; something new, or a change people must act on, raises Y while
   the CLI is below 1.0.0. npm takes a version once, ever.
2. **Update**, in one pull request: `npm version X.Y.Z --no-git-tag-version` sets `package.json` and `package-lock.json`; a
   line in `CHANGELOG.md`; this README, when a command, option or setting has changed.
3. **Check before tagging:** `npm ci`, `npm run typecheck`, `npm test`, and `npm pack --dry-run` (the bundle, README, LICENSE
   and package.json, nothing else). `npm run install-local`, then try `rkito --version`, `rkito login` and `rkito audit --local`.
   Then merge to `main`.
4. **Tag** the merged commit on `main`; the tag is the version with a `v`:
   ```
   git fetch origin && git tag vX.Y.Z origin/main && git push origin vX.Y.Z
   ```
5. **What the workflow does.** It stops unless the tag equals the version in `package.json`; installs, type-checks and tests;
   lists what will be published; and publishes with public access and npm provenance, which links the package to the
   commit and the workflow run that built it.
6. **Check it worked:**
   - `npm view @rkito/cli version` says the new version (npm can take a minute);
   - `npm view @rkito/cli dist.attestations` is not empty, and the package's page on npmjs.com shows its provenance;
   - `npm install --global @rkito/cli@latest`, then `rkito --version`.

**Credentials.** The workflow runs in the `npm` environment. It uses no token: npm trusts the workflow's own GitHub
identity (trusted publishing). That is set on npmjs.com, in the package's settings, under **Trusted Publisher**: organisation
`rkito-Inc`, repository `rkito-cli`, workflow filename `publish.yml`, environment `npm`, and `npm publish` ticked under allowed
actions. If one of these is renamed, change it there too, or npm refuses the release (nothing is published; fix it and
re-run the job).

**Roll back.** A published version can't be replaced. The usual way is forward: revert on `main`, raise Z, release again. Until
then:
- `npm dist-tag add @rkito/cli@<previous> latest` makes new installs take the previous version;
- `npm deprecate @rkito/cli@X.Y.Z "<why, and which version to use>"` warns whoever installs the bad one;
- `npm unpublish @rkito/cli@X.Y.Z` removes it, which npm limits (freely within 72 hours, if no package depends on it).

The licence is PolyForm Shield 1.0.0 (see [Licence](#licence)); it ships in the package.
