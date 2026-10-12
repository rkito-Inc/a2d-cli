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

## Install

You need Node.js 20 or later and git.

```
npm install --global github:rkito-Inc/a2d-cli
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
hook. `rkito logout` forgets the sign-in on this machine.

## Audit before you commit

```
rkito audit --local
```

In a git repository, the audit takes:
- what is staged (`git diff --cached`): exactly what `git commit` would record;
- if nothing is staged, the working tree against HEAD. New files that are not yet added are not part of it.

rkito audits it against the change intention for your branch: each lens in scope passes, warns or fails, and every
file must be inside the change intention's scope. A file outside it fails the audit even if every lens passes.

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

The audit runs in a read-only rkito session for the repo, which the CLI keeps and resumes on every run. It never
changes anything in rkito's ledgers.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Would pass, or nothing to audit. Also: would block, in Advisory or Guarded mode (see Guard mode). |
| 1 | Would block, in Strict mode: a lens fails or a file is outside the change intention's scope. |
| 2 | Could not audit: not signed in, not a git repository, rkito unreachable or refusing, a change over 2 MB. |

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
| `--mcp-url <url>` or `RKITO_MCP_URL` | rkito's MCP server. Default `https://mcp-eng.rkito.com`. A sign-in is for one server. |
| `RKITO_GUARD_MODE` | `advisory`, `guarded` or `strict` (see above). |
| `RKITO_TOKEN_STORE=file` | Keep the sign-in in `~/.rkito/credentials.json`, not the OS keychain. |
| `RKITO_HOME` | Where the CLI keeps its files. Default `~/.rkito`. |

## For developers

See [docs/DEVELOPING.md](docs/DEVELOPING.md).
