// The CLI's rkito session for a repo: read only, on no change intention (rkito works out the change intention from the
// branch), one per person and repo, resumed on every run so rkito sees the branch and commit of this run. Adapted from
// rkito-Inc/a2d-vscode src/workspaceSession.ts (2026-10-12): the same start, resume and restart-when-gone, with the
// handle held in ~/.rkito/config.json instead of the editor's workspace state. The handle is a name, not a credential;
// every call is checked against the signed-in person.
import { ToolError, callTool, type Fetch } from "./mcp";
import type { GitFacts } from "./git";
import type { ConfigFile } from "./store";

export const SESSION_NAME = "cli";
const RESTART = new Set(["no_session", "session_ended"]);

export interface SessionDeps {
  mcpUrl: string;
  token: string;
  config: ConfigFile;
  client: { name: string; version: string };
  fetch?: Fetch;
}

export class RepoSession {
  private uid?: string;
  constructor(
    private readonly deps: SessionDeps,
    private readonly facts: GitFacts,
  ) {}

  private key(): string {
    return `${this.deps.mcpUrl} ${this.facts.repo}`;
  }

  /** Calls a tool on this repo's session, starting or resuming it, and once more if rkito says it is gone. */
  async call(name: string, args: Record<string, unknown>): Promise<any> {
    let session = await this.session();
    try {
      return await this.tool(name, { ...args, session });
    } catch (e) {
      if (!(e instanceof ToolError) || !RESTART.has(e.code)) throw e;
      this.forget();
      session = await this.session();
      return this.tool(name, { ...args, session });
    }
  }

  private forget(): void {
    this.uid = undefined;
    this.deps.config.update((c) => {
      if (c.sessions) delete c.sessions[this.key()];
    });
  }

  /** The repo's session: the one held for it (resumed, so rkito has this run's branch and commit), else one resumed or started. */
  private async session(): Promise<string> {
    if (this.uid) return this.uid;
    const f = this.facts;
    const where = { repo: f.repo, commit: f.commit, ...(f.onBranch ? { onBranch: f.onBranch } : {}) };
    const client = `${this.deps.client.name} ${this.deps.client.version}`;
    const held = this.deps.config.read().sessions?.[this.key()];
    let started: any;
    if (held) {
      try {
        started = await this.tool("session_start", { ...where, client, resume: held });
      } catch (e) {
        if (!(e instanceof ToolError) || e.code === "signed_out" || e.code === "call_failed") throw e;
        started = undefined; // Gone or not mine any more: find or start another below.
      }
    }
    if (!started?.session) {
      started = await this.tool("session_start", { ...where, client, name: SESSION_NAME });
      if (!started?.session) {
        // A session by that name exists: resume this person's own for this repo, else start another.
        const mine = (started?.data?.existing?.sessions ?? []).find((s: any) => s.repo === f.repo && /^cli(-\d+)?$/.test(s.name));
        started = await this.tool("session_start", mine ? { ...where, client, resume: mine.uid } : { ...where, client, name: SESSION_NAME, new: true });
      }
    }
    const uid = started?.session?.uid;
    if (!uid) throw new ToolError("call_failed", "rkito didn't start a session");
    this.uid = uid;
    if (uid !== held) {
      this.deps.config.update((c) => {
        c.sessions = { ...c.sessions, [this.key()]: uid };
      });
    }
    return uid;
  }

  private tool(name: string, args: Record<string, unknown>) {
    const f: Fetch = this.deps.fetch ?? ((u, init) => fetch(u, init) as any);
    return callTool(f, this.deps.mcpUrl, this.deps.token, this.deps.client, name, args);
  }
}
