// The audit's answer as the terminal shows it (design board V6, "rkito audit --local"):
//
//   rkito · payments-platform · 3 entities · 14 lenses · CHI-0143 (approved)
//     scope  CHI-0143 scope validation · 4/4 files inside
//     pass   DS-004  Card data only through the vault API
//     pass   RS-002  Every external call has a timeout
//     warn   AD-010  Service size budget · 92% of limit
//     … 11 more pass
//   Verdict: would PASS · 13 pass · 1 warn · 0 block
//
// The pass lines are the lenses that failed in the latest earlier run and pass now (fixed); then each finding (fail,
// warn, inconclusive); then how many other lenses pass. A finding on a line adds where and what to change under it.
// Pure, so it is unit tested. Everything rkito sends is shown as text: control characters are removed first.

/** The work_audit answer (mcp spec, contract §1.3). Fields are optional where an older server may leave them out. */
export interface LensResult {
  lens: { ref?: string; code?: string; title?: string } | string;
  result: "pass" | "warn" | "fail" | "inconclusive";
  severity?: string;
  judge?: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  question?: string;
  answer?: string;
  reasoning?: string;
  evidence?: string;
  change?: string;
}

export interface ChiRef {
  uid?: string;
  name?: string;
  code?: string;
  title?: string;
  status?: string;
}

export interface EarlierFinding {
  lens?: { ref?: string; code?: string; title?: string } | string;
  code?: string;
  title?: string;
  result?: string;
  path?: string;
  startLine?: number;
  fixed?: boolean;
}

export interface Audit {
  uid?: string;
  at?: string;
  verdict: "would_pass" | "would_block";
  lensesInScope: number;
  passed: number;
  /** unjudged: files rkito can't say are inside or outside, because its ledger knows none of the change intention's constructs (newer servers; optional). */
  scope: { inside: number; total: number; outside: string[]; unjudged?: string[]; chi: ChiRef | null };
  findings: LensResult[];
  /** Every lens result, passes included, with code and title (newer servers; optional). */
  lenses?: LensResult[];
  /** How many entities the change touches (newer servers; optional, else the CLI counts with ledger_locate). */
  entities?: number;
  heldWrites?: number;
  fixedHeldWrites?: number;
  earlierRuns?: { uid?: string; at?: string; verdict?: string; findings?: EarlierFinding[] }[];
}

export interface Header {
  repo: string;
  /** The constructs the changed files belong to; left out when rkito couldn't say. */
  entities?: number;
}

// Control characters (C0, DEL, C1), zero-width and bidirectional marks, line and paragraph separators.
const ch = (n: number) => `${String.fromCharCode(92)}u${n.toString(16).padStart(4, "0")}`; // a regex escape, written without one
const UNSAFE = new RegExp(`[${[[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069]].map(([a, b]) => `${ch(a)}-${ch(b)}`).join("")}]+`, "g");

/** Text from rkito, safe for a terminal: no escape sequences or control characters, on one line. */
export function clean(s: unknown): string {
  return String(s ?? "")
    .replace(UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const STATUS_WORDS: Record<string, string> = { in_review: "in review", in_build: "in build", needs_decision: "needs a decision" };

export function chiLabel(chi: ChiRef | null | undefined): string {
  if (!chi) return "no change intention";
  const name = clean(chi.code || chi.name || chi.uid);
  return chi.status ? `${name} (${STATUS_WORDS[chi.status] ?? clean(chi.status)})` : name;
}

function lensCode(l: LensResult["lens"] | EarlierFinding["lens"], fallback?: string): string {
  if (typeof l === "string") return clean(l.replace(/^steer:(?:lens\/)?/, ""));
  return clean(l?.code || fallback || l?.ref || "");
}

function lensTitle(l: LensResult["lens"] | EarlierFinding["lens"], fallback?: string): string {
  return typeof l === "object" && l ? clean(l.title || fallback) : clean(fallback);
}

const INDENT = "  ";
const DETAIL = " ".repeat(17); // under the title: two, the result (6) and a space, the code (7) and a space.

function row(label: string, code: string, text: string): string {
  return `${INDENT}${label.padEnd(6)} ${code ? `${code.padEnd(7)} ` : ""}${text}`.trimEnd();
}

const ORDER: Record<string, number> = { fail: 0, warn: 1, inconclusive: 2 };

export function formatAudit(a: Audit, h: Header): string[] {
  const chi = a.scope?.chi ?? null;
  const lines: string[] = [];
  const head = [`rkito`, clean(h.repo)];
  if (h.entities !== undefined) head.push(plural(h.entities, "entity", "entities"));
  head.push(plural(a.lensesInScope, "lens", "lenses"), chiLabel(chi));
  lines.push(head.join(" · "));

  // Scope: part of the audit; any file outside fails it.
  const outside = a.scope?.outside ?? [];
  if (chi) {
    const code = clean(chi.code || chi.name || "");
    lines.push(row("scope", "", `${code} scope validation · ${a.scope.inside}/${a.scope.total} files inside`));
    for (const p of outside) lines.push(row("fail", "scope", `${clean(p)} is outside ${code}`));
    const unjudged = a.scope.unjudged?.length ?? 0;
    if (unjudged) lines.push(row("scope", "", `${plural(unjudged, "file", "files")} not judged: rkito's ledger knows none of the constructs ${code} names`));
  } else {
    lines.push(row("scope", "", "no change intention · scope not checked"));
  }

  // Lenses that failed in the latest earlier run and pass now.
  const findings = [...(a.findings ?? [])].sort((x, y) => (ORDER[x.result] ?? 3) - (ORDER[y.result] ?? 3));
  const open = new Set(findings.map((f) => lensCode(f.lens)));
  const latest = [...(a.earlierRuns ?? [])].sort((x, y) => String(y.at ?? "").localeCompare(String(x.at ?? "")))[0];
  // The full lens list (newer servers): titles for earlier findings that name the lens by code only, and which
  // lenses pass now.
  const all = new Map((a.lenses ?? []).map((l) => [lensCode(l.lens), l] as const));
  const fixed = new Map<string, string>();
  for (const f of latest?.findings ?? []) {
    const code = lensCode(f.lens, f.code);
    const now = all.get(code);
    if (now && now.result !== "pass") continue;
    if (f.fixed && code && !open.has(code) && !fixed.has(code)) fixed.set(code, lensTitle(f.lens, f.title) || (now ? lensTitle(now.lens) : ""));
  }
  for (const [code, title] of fixed) lines.push(row("pass", code, title));

  for (const f of findings) {
    const violation = clean(f.answer || f.evidence || f.reasoning);
    const title = lensTitle(f.lens);
    const where = f.path ? `${clean(f.path)}${f.startLine ? `:${f.startLine}` : ""}` : "";
    lines.push(row(f.result, lensCode(f.lens), where ? title : [title, violation].filter(Boolean).join(" · ")));
    if (where) lines.push(`${DETAIL}${violation ? `${where} ${violation}` : where}`);
    if (f.change) lines.push(`${DETAIL}→ ${clean(f.change)}`);
  }

  const more = Math.max(0, (a.passed ?? 0) - fixed.size);
  if (more > 0) lines.push(`${INDENT}… ${more} more pass`);

  const count = (r: string) => findings.filter((f) => f.result === r).length;
  const verdict = [`Verdict: would ${a.verdict === "would_pass" ? "PASS" : "BLOCK"}`, `${a.passed ?? 0} pass`, `${count("warn")} warn`];
  const inconclusive = count("inconclusive");
  if (inconclusive) verdict.push(`${inconclusive} inconclusive`);
  verdict.push(`${count("fail") + outside.length} block`);
  lines.push(verdict.join(" · "));
  return lines;
}
