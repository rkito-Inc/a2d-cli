// What a command runs with: where it is, where it writes, and how it reaches rkito. The CLI's entry point builds the
// real one; tests build one with a fake MCP server, a temporary home and captured output.
import { Auth } from "./auth";
import type { Fetch } from "./mcp";
import type { Self } from "./hook";
import { TokenStore, rkitoHome } from "./store";

/** rkito's hosted service: the one line that changes when the public release moves to another address. README.md shows it too (test/address.test.ts). */
export const DEFAULT_MCP_URL = "https://mcp-eng.rkito.com";

export interface Ctx {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The MCP server's address, without a trailing slash. */
  mcpUrl: string;
  client: { name: string; version: string };
  self: Self;
  out(line: string): void;
  err(line: string): void;
  auth(): Auth;
  tokens(): TokenStore;
  /** For tests: how MCP calls are sent. */
  mcpFetch?: Fetch;
}

export interface CtxOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  mcpUrl?: string;
  version: string;
  self: Self;
  out?: (line: string) => void;
  err?: (line: string) => void;
  fetch?: typeof fetch;
  openBrowser?: (url: string) => void;
}

export function makeCtx(o: CtxOptions): Ctx {
  const env = o.env ?? process.env;
  const home = rkitoHome(env);
  const mcpUrl = (o.mcpUrl || env.RKITO_MCP_URL || DEFAULT_MCP_URL).replace(/\/+$/, "");
  const err = o.err ?? ((l: string) => process.stderr.write(l + "\n"));
  const tokens = new TokenStore(home, env);
  const auth = new Auth({ mcpUrl, tokens, env, fetch: o.fetch, openBrowser: o.openBrowser, say: err });
  return {
    cwd: o.cwd ?? process.cwd(),
    env,
    mcpUrl,
    client: { name: "rkito-cli", version: o.version },
    self: o.self,
    out: o.out ?? ((l: string) => process.stdout.write(l + "\n")),
    err,
    auth: () => auth,
    tokens: () => tokens,
    ...(o.fetch ? { mcpFetch: (u, init) => o.fetch!(u, init) as any } : {}),
  };
}
