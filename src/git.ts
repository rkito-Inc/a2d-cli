// The repo's git facts and the change to audit. Read with the git command, never a shell.
import { execFile } from "node:child_process";

/** The audit's diff limit (work_audit takes up to 2 MB). */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024;

export function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.quotepath=off", ...args], { cwd, timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? undefined : stdout),
    );
  });
}

/** owner/name from a git remote URL. Copied from rkito-Inc/a2d-vscode src/mapRepo.ts (2026-10-12). */
export function repoFromRemote(remote: string | undefined): string | undefined {
  const m = remote?.trim().match(/^(?:https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/|[^@\s]+@[^:\s]+:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export interface GitFacts {
  root: string;
  repo: string;
  commit: string;
  onBranch?: string;
}

export class GitProblem extends Error {}

/** The repo at cwd: its root, owner/name, HEAD and branch. Throws GitProblem when it isn't a usable repo. */
export async function gitFacts(cwd: string): Promise<GitFacts> {
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!root) throw new GitProblem("this folder is not in a git repository");
  const repo = repoFromRemote(await git(root, ["remote", "get-url", "origin"]));
  if (!repo) throw new GitProblem("this repository has no origin remote rkito can name (owner/name)");
  const commit = (await git(root, ["rev-parse", "HEAD"]))?.trim();
  if (!commit || !/^[0-9a-f]{7,64}$/.test(commit)) throw new GitProblem("this repository has no commit yet; the audit compares against HEAD");
  const branch = (await git(root, ["branch", "--show-current"]))?.trim();
  return { root, repo, commit, ...(branch ? { onBranch: branch } : {}) };
}

export interface LocalChange {
  /** "staged": what `git commit` would record; "working": the working tree against HEAD (nothing staged). */
  source: "staged" | "working";
  diff: string;
  paths: string[];
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

/**
 * The staged change, else (with "any") the working tree against HEAD; undefined when there is nothing to audit.
 * The pre-commit hook asks for "staged" only: that is what the commit records (git points GIT_INDEX_FILE at the
 * index being committed, also for `git commit -a`).
 */
export async function localChange(root: string, which: "staged" | "any" = "any"): Promise<LocalChange | undefined> {
  const sources = [
    ["staged", ["--cached"]],
    ["working", ["HEAD"]],
  ] as const;
  for (const [source, extra] of which === "staged" ? sources.slice(0, 1) : sources) {
    const diff = await git(root, [...DIFF, ...extra]);
    if (diff === undefined) throw new GitProblem("git could not read the change");
    if (!diff.trim()) continue;
    const names = (await git(root, [...DIFF, "--name-only", ...extra])) ?? "";
    const paths = names.split(/\r?\n/).filter(Boolean);
    return { source, diff, paths };
  }
  return undefined;
}

/** The repo's name without its owner, as the audit's first line shows it. */
export function repoName(repo: string): string {
  return repo.split("/").pop() ?? repo;
}
