// The repo's guard mode: how strictly rkito checks work here. The same sources as the Claude Code plugin's hook:
// the environment variable RKITO_GUARD_MODE, else the file .rkito/guard-mode at the repo's root, else "guarded".
// (VS Code keeps its own setting, rkito.guardMode.)
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type GuardMode = "advisory" | "guarded" | "strict";
export const DEFAULT_GUARD_MODE: GuardMode = "guarded";

export function isGuardMode(v: unknown): v is GuardMode {
  return v === "advisory" || v === "guarded" || v === "strict";
}

export function guardMode(root: string, env: NodeJS.ProcessEnv = process.env): { mode: GuardMode; from: "env" | "file" | "default" } {
  const fromEnv = env.RKITO_GUARD_MODE?.trim().toLowerCase();
  if (isGuardMode(fromEnv)) return { mode: fromEnv, from: "env" };
  try {
    const fromFile = readFileSync(join(root, ".rkito", "guard-mode"), "utf8").trim().toLowerCase();
    if (isGuardMode(fromFile)) return { mode: fromFile, from: "file" };
  } catch {
    // No file: the default.
  }
  return { mode: DEFAULT_GUARD_MODE, from: "default" };
}
