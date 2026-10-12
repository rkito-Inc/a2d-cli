// Where the CLI keeps what it must remember between runs.
//
// The sign-in (tokens) goes in the OS's credential store when one can be used: the macOS Keychain, the Windows
// Credential Manager, or the Secret Service on Linux (through @napi-rs/keyring, an optional dependency). When there is
// none (no prebuilt binary for the platform, no Secret Service running, the store refusing the write, or
// RKITO_TOKEN_STORE=file), the tokens go in ~/.rkito/credentials.json, readable by the owner only (mode 0600; on
// Windows the file is in your profile folder, which only you can read). `rkito status` says which one is in use.
//
// Everything else (the client id rkito gave this CLI, the session held per repo) goes in ~/.rkito/config.json: names,
// not credentials.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StoredTokens } from "./oauth";

export type StoreKind = "keychain" | "file";

const KEYCHAIN_SERVICE = "rkito";
const KEYCHAIN_ACCOUNT = "tokens";

export function rkitoHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.RKITO_HOME || join(homedir(), ".rkito");
}

function writePrivate(path: string, text: string, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  // writeFileSync keeps an existing file's mode: make sure it is the owner's only.
  chmodSync(path, 0o600);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** ~/.rkito/config.json: the registered client per sign-in server, the session held per repo. */
export interface Config {
  clients?: Record<string, string>;
  sessions?: Record<string, string>;
}

export class ConfigFile {
  private readonly path: string;
  constructor(private readonly home: string) {
    this.path = join(home, "config.json");
  }
  read(): Config {
    return readJson<Config>(this.path) ?? {};
  }
  update(change: (c: Config) => void): void {
    const c = this.read();
    change(c);
    writePrivate(this.path, JSON.stringify(c, null, 2) + "\n", this.home);
  }
}

interface Keychain {
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  delete(): Promise<void>;
}

// Windows limits one credential to 2560 bytes (1280 characters as it stores them), less than a sign-in with its
// tokens: the value is kept in pieces, "tokens" holding how many there are and "tokens.0", "tokens.1"… the pieces.
const PIECE = 1000;

async function openKeychain(service: string): Promise<Keychain | undefined> {
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    const entry = (i?: number) => new AsyncEntry(service, i === undefined ? KEYCHAIN_ACCOUNT : `${KEYCHAIN_ACCOUNT}.${i}`);
    const count = async () => Number((await entry().getPassword()) ?? 0) || 0;
    const remove = async () => {
      const n = await count().catch(() => 0);
      for (let i = 0; i < n; i++) await entry(i).deleteCredential().catch(() => false);
      await entry().deleteCredential().catch(() => false);
    };
    return {
      get: async () => {
        const n = await count();
        if (!n) return undefined;
        const pieces: string[] = [];
        for (let i = 0; i < n; i++) {
          const piece = await entry(i).getPassword();
          if (piece === undefined || piece === null) return undefined;
          pieces.push(piece);
        }
        return pieces.join("");
      },
      set: async (v) => {
        await remove();
        const pieces = v.match(new RegExp(`[^]{1,${PIECE}}`, "g")) ?? [];
        for (let i = 0; i < pieces.length; i++) await entry(i).setPassword(pieces[i]);
        await entry().setPassword(String(pieces.length));
      },
      delete: remove,
    };
  } catch {
    return undefined;
  }
}

export class TokenStore {
  private readonly file: string;
  private keychain?: Promise<Keychain | undefined>;

  constructor(
    private readonly home: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.file = join(home, "credentials.json");
  }

  private chain(): Promise<Keychain | undefined> {
    if (this.env.RKITO_TOKEN_STORE === "file") return Promise.resolve(undefined);
    return (this.keychain ??= openKeychain(this.env.RKITO_KEYCHAIN_SERVICE || KEYCHAIN_SERVICE));
  }

  /** The stored sign-in and where it was found. */
  async load(): Promise<{ tokens: StoredTokens; kind: StoreKind } | undefined> {
    const kc = await this.chain();
    if (kc) {
      try {
        const raw = await kc.get();
        if (raw) return { tokens: JSON.parse(raw) as StoredTokens, kind: "keychain" };
      } catch {
        // A locked or unreadable store: fall through to the file.
      }
    }
    const t = readJson<StoredTokens>(this.file);
    return t ? { tokens: t, kind: "file" } : undefined;
  }

  /** Keeps the sign-in (in the keychain if it can, else the file), or forgets it everywhere. */
  async save(t: StoredTokens | undefined): Promise<StoreKind | undefined> {
    const kc = await this.chain();
    if (!t) {
      if (kc) await kc.delete().catch(() => undefined);
      rmSync(this.file, { force: true });
      return undefined;
    }
    const text = JSON.stringify(t);
    if (kc) {
      try {
        await kc.set(text);
        rmSync(this.file, { force: true });
        return "keychain";
      } catch {
        await kc.delete().catch(() => undefined);
      }
    }
    writePrivate(this.file, text + "\n", this.home);
    return "file";
  }

  filePath(): string {
    return this.file;
  }
}
