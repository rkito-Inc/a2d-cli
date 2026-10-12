// Where the sign-in is kept: the OS keychain (in pieces, for Windows' size limit) or ~/.rkito/credentials.json.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StoredTokens } from "../src/oauth";
import { TokenStore } from "../src/store";
import { mkdtempSync } from "./fakes";

const big = (): StoredTokens => ({
  issuer: "https://auth-eng.rkito.com",
  resource: "https://mcp-eng.rkito.com",
  clientId: "client_1",
  // Larger than one Windows credential holds.
  accessToken: `h.${"a".repeat(3000)}.s`,
  refreshToken: "r".repeat(400),
  expiresAt: 1,
  scope: "ledgers.read",
});

const home = () => mkdtempSync(join(tmpdir(), "rkito-cli-store-"));

describe("the file store", () => {
  it("keeps, reads and forgets the sign-in", async () => {
    const h = home();
    const s = new TokenStore(h, { RKITO_TOKEN_STORE: "file" });
    expect(await s.save(big())).toBe("file");
    expect(await s.load()).toEqual({ tokens: big(), kind: "file" });
    await s.save(undefined);
    expect(await s.load()).toBeUndefined();
    expect(existsSync(join(h, "credentials.json"))).toBe(false);
  });
});

let keyring = false;
try {
  await import("@napi-rs/keyring");
  keyring = !process.env.CI;
} catch {
  keyring = false;
}

describe.runIf(keyring)("the OS keychain (a test entry, removed afterwards)", () => {
  it("keeps a sign-in larger than one credential, reads it back whole, and forgets every piece", async () => {
    const h = home();
    const s = new TokenStore(h, { RKITO_KEYCHAIN_SERVICE: `rkito-cli-test-${process.pid}` });
    try {
      expect(await s.save(big())).toBe("keychain");
      expect(existsSync(join(h, "credentials.json"))).toBe(false);
      expect(await s.load()).toEqual({ tokens: big(), kind: "keychain" });
      // A smaller one replaces it, leaving no stale pieces behind.
      const small = { ...big(), accessToken: "a", refreshToken: "r" };
      await s.save(small);
      expect(await s.load()).toEqual({ tokens: small, kind: "keychain" });
    } finally {
      await s.save(undefined);
    }
    expect(await s.load()).toBeUndefined();
  });
});
