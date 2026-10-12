// `rkito hook install|uninstall`: a git pre-commit hook that runs `rkito audit --local` before each commit. A hook
// that was already there is kept: it is renamed pre-commit.rkito-chained, runs first, and is put back on uninstall.
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "./git";

export const HOOK_MARK = "# rkito pre-commit hook";
export const CHAINED = "pre-commit.rkito-chained";

/** How to run this CLI when `rkito` is not on the hook's PATH (git GUIs often have a short PATH). */
export interface Self {
  node: string;
  script: string;
}

const sh = (s: string) => `'${s.replace(/\\/g, "/").replace(/'/g, `'\\''`)}'`;

export function hookScript(self: Self): string {
  return [
    "#!/bin/sh",
    `${HOOK_MARK}: runs \`rkito audit --local\` on what is about to be committed.`,
    "# Installed by `rkito hook install`; `rkito hook uninstall` removes it and puts back the hook it chained.",
    "# Skip it once with: git commit --no-verify",
    'hooks=$(dirname "$0")',
    `if [ -x "$hooks/${CHAINED}" ]; then`,
    `  "$hooks/${CHAINED}" "$@" || exit $?`,
    "fi",
    "if command -v rkito >/dev/null 2>&1; then",
    "  exec rkito audit --local --hook",
    "fi",
    `if [ -f ${sh(self.script)} ]; then`,
    `  exec ${sh(self.node)} ${sh(self.script)} audit --local --hook`,
    "fi",
    'echo "rkito: the rkito command was not found; the commit goes ahead without the audit." >&2',
    "exit 0",
    "",
  ].join("\n");
}

export class HookProblem extends Error {}

async function hooksDir(root: string): Promise<string> {
  const out = (await git(root, ["rev-parse", "--git-path", "hooks"]))?.trim();
  if (!out) throw new HookProblem("git could not say where this repository's hooks are");
  return resolve(root, out);
}

export async function installHook(root: string, self: Self): Promise<{ path: string; chained: boolean; updated: boolean }> {
  const dir = await hooksDir(root);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "pre-commit");
  const chainedPath = join(dir, CHAINED);
  let updated = false;
  if (existsSync(path)) {
    if (readFileSync(path, "utf8").includes(HOOK_MARK)) updated = true;
    else if (existsSync(chainedPath)) throw new HookProblem(`both ${path} and ${chainedPath} exist; move one of them first`);
    else renameSync(path, chainedPath);
  }
  writeFileSync(path, hookScript(self));
  chmodSync(path, 0o755);
  return { path, chained: existsSync(chainedPath), updated };
}

export async function uninstallHook(root: string): Promise<{ path: string; removed: boolean; restored: boolean }> {
  const dir = await hooksDir(root);
  const path = join(dir, "pre-commit");
  const chainedPath = join(dir, CHAINED);
  if (!existsSync(path) || !readFileSync(path, "utf8").includes(HOOK_MARK)) return { path, removed: false, restored: false };
  rmSync(path);
  const restored = existsSync(chainedPath);
  if (restored) renameSync(chainedPath, path);
  return { path, removed: true, restored };
}

export async function hookInstalled(root: string): Promise<boolean> {
  try {
    const path = join(await hooksDir(root), "pre-commit");
    return existsSync(path) && readFileSync(path, "utf8").includes(HOOK_MARK);
  } catch {
    return false;
  }
}
