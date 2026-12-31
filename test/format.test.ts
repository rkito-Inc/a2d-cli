import { describe, expect, it } from "vitest";
import { chiLabel, clean, formatAudit } from "../src/format";
import { BOARD_LINES, blockedAudit, boardAudit } from "./board";

describe("the audit in the terminal (board V6)", () => {
  it("prints the board's lines exactly: header, scope, the lenses fixed since the last run, the findings, the rest, the verdict", () => {
    expect(formatAudit(boardAudit(), { repo: "payments-platform", entities: 3 })).toEqual(BOARD_LINES);
  });

  it("a blocked change: files outside the change intention fail the scope, and each failing lens says where and what to change", () => {
    expect(formatAudit(blockedAudit(), { repo: "payments-platform", entities: 3 })).toEqual([
      "rkito · payments-platform · 3 entities · 14 lenses · CHI-0143 (approved)",
      "  scope  CHI-0143 scope validation · 3/4 files inside",
      "  fail   scope   notifications/refund-partial.handler.ts is outside CHI-0143",
      "  fail   DS-004  Card data only through the vault API",
      "                 payments-api/refund.service.ts:20 reads pan from the cards table.",
      "                 → Read card data with VaultClient.cardFor().",
      "  fail   RS-002  Every external call has a timeout",
      "                 payments-api/refund.service.ts:23 calls fetch() with no timeout.",
      "                 → Use the notify client, or pass a timeout.",
      "  warn   AD-010  Service size budget · 92% of limit",
      "  … 11 more pass",
      "Verdict: would BLOCK · 11 pass · 1 warn · 3 block",
    ]);
  });

  it("scope blocks even when every lens passes", () => {
    const a = { ...boardAudit(), verdict: "would_block" as const, passed: 14, findings: [], earlierRuns: [], scope: { inside: 3, total: 4, outside: ["x/y.ts"], chi: boardAudit().scope.chi } };
    const lines = formatAudit(a, { repo: "r" });
    expect(lines).toContain("  fail   scope   x/y.ts is outside CHI-0143");
    expect(lines.at(-1)).toBe("Verdict: would BLOCK · 14 pass · 0 warn · 1 block");
  });

  it("says how many files could not be judged, and does not count them as blocks", () => {
    const a = { ...boardAudit(), verdict: "would_pass" as const, passed: 14, findings: [], earlierRuns: [], scope: { inside: 1, total: 3, outside: [], unjudged: ["a.ts", "b.ts"], chi: boardAudit().scope.chi } };
    const lines = formatAudit(a, { repo: "r" });
    expect(lines).toContain("  scope  2 files not judged: rkito's ledger knows none of the constructs CHI-0143 names");
    expect(lines.at(-1)).toBe("Verdict: would PASS · 14 pass · 0 warn · 0 block");
  });

  it("with no change intention, with inconclusive lenses, and without the entity count", () => {
    const a = {
      ...boardAudit(),
      lensesInScope: 1,
      passed: 0,
      scope: { inside: 0, total: 2, outside: [], chi: null },
      findings: [{ lens: "steer:lens/DS-009", result: "inconclusive" as const, answer: "no added lines in this file" }],
      earlierRuns: [],
    };
    expect(formatAudit(a, { repo: "api" })).toEqual([
      "rkito · api · 1 lens · no change intention",
      "  scope  no change intention · scope not checked",
      "  inconclusive DS-009  no added lines in this file",
      "Verdict: would PASS · 0 pass · 0 warn · 1 inconclusive · 0 block",
    ]);
  });

  it("an earlier run's findings may name the lens by code only", () => {
    const a = { ...boardAudit(), earlierRuns: [{ at: "2026-10-12T01:12:00Z", findings: [{ code: "DS-004", result: "fail", fixed: true }, { code: "RS-002", result: "fail", fixed: false }] }] };
    const lines = formatAudit(a, { repo: "payments-platform", entities: 1 });
    expect(lines[0]).toBe("rkito · payments-platform · 1 entity · 14 lenses · CHI-0143 (approved)");
    expect(lines).toContain("  pass   DS-004");
    expect(lines).not.toContain("  pass   RS-002");
    expect(lines).toContain("  … 12 more pass");
  });

  it("with the full lens list (newer servers): titles for code-only earlier findings, and only lenses passing now", () => {
    const pass = (code: string, title: string) => ({ lens: { code, title }, result: "pass" as const, judge: "rkito" });
    const a = {
      ...boardAudit(),
      lenses: [pass("DS-004", "Card data only through the vault API"), { lens: { code: "RS-002", title: "Every external call has a timeout" }, result: "inconclusive" as const }],
      earlierRuns: [{ at: "2026-10-12T01:12:00Z", findings: [{ code: "DS-004", result: "fail", fixed: true }, { code: "RS-002", result: "fail", fixed: true }] }],
    };
    const lines = formatAudit(a, { repo: "r" });
    expect(lines).toContain("  pass   DS-004  Card data only through the vault API");
    expect(lines.some((l) => l.includes("pass   RS-002"))).toBe(false);
  });

  it("names the change intention's state in words", () => {
    expect(chiLabel({ code: "CHI-0151", status: "in_review" })).toBe("CHI-0151 (in review)");
    expect(chiLabel({ name: "partial-refunds", status: "needs_decision" })).toBe("partial-refunds (needs a decision)");
    expect(chiLabel(null)).toBe("no change intention");
  });

  it("shows rkito's text as text: no escape sequences, control characters or line breaks reach the terminal", () => {
    const esc = String.fromCharCode(27);
    const bidi = String.fromCharCode(0x202e);
    expect(clean(`${esc}[31mred${esc}[0m\nnext${bidi}line`)).toBe("[31mred [0m next line");
    const a = { ...boardAudit(), findings: [{ lens: { code: "AD-010", title: `Size${esc}]0;owned${String.fromCharCode(7)}` }, result: "warn" as const }] };
    expect(formatAudit(a, { repo: "r" }).join("\n")).not.toContain(esc);
  });
});
