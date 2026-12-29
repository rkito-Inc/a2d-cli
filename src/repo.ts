// Calls to rkito's tools from a repo. Every call says where it works (workspace: the repo, HEAD and the branch), and rkito
// finds the change intention from the branch. No call names a session: since protocol v0.4 nobody starts one, and a call
// without a handle works in this client's open session, or in one opened for it. So the CLI keeps nothing between runs.
import { callTool, type Fetch } from "./mcp";
import type { GitFacts } from "./git";

export interface RepoDeps {
  mcpUrl: string;
  token: string;
  client: { name: string; version: string };
  fetch?: Fetch;
}

/** Where the CLI works, as rkito's tools take it (the protocol's Workspace). */
export function workspaceOf(f: GitFacts): { repo: string; commit: string; branch: string } {
  // rkito's session keeps the last branch it was told. On no branch (a detached HEAD) say so, as git does, or the audit
  // would run against the change intention of the branch before.
  return { repo: f.repo, commit: f.commit, branch: f.onBranch ?? "HEAD" };
}

export class RepoCalls {
  constructor(
    private readonly deps: RepoDeps,
    private readonly facts: GitFacts,
  ) {}

  call(name: string, args: Record<string, unknown>): Promise<any> {
    const f: Fetch = this.deps.fetch ?? ((u, init) => fetch(u, init) as any);
    return callTool(f, this.deps.mcpUrl, this.deps.token, this.deps.client, name, { ...args, workspace: workspaceOf(this.facts) });
  }
}
