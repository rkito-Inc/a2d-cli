// Board V6's example ("feat: partial refunds", CHI-0143) as work_audit answers it (contract §1.3).
import type { Audit } from "../src/format";

export const CHI_0143 = { uid: "chi_0143", name: "partial-refunds", code: "CHI-0143", title: "Partial refunds", status: "approved", branch: "partial-refunds" };

export const boardAudit = (): Audit => ({
  uid: "au_2",
  at: "2026-10-12T01:16:00Z",
  verdict: "would_pass",
  lensesInScope: 14,
  passed: 13,
  scope: { inside: 4, total: 4, outside: [], chi: CHI_0143 },
  findings: [{ lens: { ref: "steer:lens/AD-010", code: "AD-010", title: "Service size budget" }, result: "warn", severity: "minor", judge: "rkito", answer: "92% of limit" }],
  heldWrites: 2,
  fixedHeldWrites: 2,
  earlierRuns: [
    {
      uid: "au_1",
      at: "2026-10-12T01:12:00Z",
      verdict: "would_block",
      findings: [
        { lens: { code: "DS-004", title: "Card data only through the vault API" }, result: "fail", path: "payments-api/refund.service.ts", startLine: 20, fixed: true },
        { lens: { code: "RS-002", title: "Every external call has a timeout" }, result: "fail", path: "payments-api/refund.service.ts", startLine: 23, fixed: true },
      ],
    },
  ],
});

/** The board's terminal, line for line. */
export const BOARD_LINES = [
  "rkito · payments-platform · 3 entities · 14 lenses · CHI-0143 (approved)",
  "  scope  CHI-0143 scope validation · 4/4 files inside",
  "  pass   DS-004  Card data only through the vault API",
  "  pass   RS-002  Every external call has a timeout",
  "  warn   AD-010  Service size budget · 92% of limit",
  "  … 11 more pass",
  "Verdict: would PASS · 13 pass · 1 warn · 0 block",
];

/** The same change before the fixes: blocked by DS-004 and RS-002, and one file outside the change intention. */
export const blockedAudit = (): Audit => ({
  uid: "au_1",
  at: "2026-10-12T01:12:00Z",
  verdict: "would_block",
  lensesInScope: 14,
  passed: 11,
  scope: { inside: 3, total: 4, outside: ["notifications/refund-partial.handler.ts"], chi: CHI_0143 },
  findings: [
    { lens: { code: "AD-010", title: "Service size budget" }, result: "warn", judge: "rkito", answer: "92% of limit" },
    {
      lens: { code: "DS-004", title: "Card data only through the vault API" },
      result: "fail",
      severity: "blocker",
      judge: "rkito",
      path: "payments-api/refund.service.ts",
      startLine: 20,
      answer: "reads pan from the cards table.",
      change: "Read card data with VaultClient.cardFor().",
    },
    {
      lens: { code: "RS-002", title: "Every external call has a timeout" },
      result: "fail",
      severity: "major",
      judge: "rkito",
      path: "payments-api/refund.service.ts",
      startLine: 23,
      answer: "calls fetch() with no timeout.",
      change: "Use the notify client, or pass a timeout.",
    },
  ],
  heldWrites: 0,
  fixedHeldWrites: 0,
  earlierRuns: [],
});

/** An audit above as mcp answers it since protocol v0.4: the entity count, every lens's result, and refs and codes throughout. */
export const asV04 = (a: Audit) => {
  const full = (l: any) => ({ ...l, ref: l.ref ?? `steer:lens/${l.code}` });
  const findings = a.findings.map((f) => ({ ...f, lens: full(f.lens) }));
  const fixed = (a.earlierRuns?.[0]?.findings ?? []).map((f: any) => full(f.lens));
  const others = Array.from({ length: a.passed - fixed.length }, (_, i) => full({ code: `PS-${100 + i}`, title: `Passing lens ${i}` }));
  return {
    ...a,
    entities: 3,
    mock: false,
    findings,
    lenses: [...findings, ...[...fixed, ...others].map((lens) => ({ lens, result: "pass", judge: "rkito" }))],
    earlierRuns: (a.earlierRuns ?? []).map((r) => ({ ...r, findings: r.findings!.map((f: any) => ({ ...f, code: f.lens.code, title: f.lens.title, lens: full(f.lens) })) })),
  };
};
