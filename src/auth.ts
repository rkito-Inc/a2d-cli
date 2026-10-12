// Sign in to rkito from the command line: `rkito login`, `rkito logout`, and a current access token for the other
// commands. Adapted from rkito-Inc/a2d-vscode src/signIn.ts (F1, 2026-10-12): the same standard OAuth 2.1 for a public
// client. rkito's sign-in server is found from the MCP server's metadata, the CLI registers itself once (dynamic client
// registration), and the person signs in in their browser (authorization code + PKCE, the answer coming back to a
// loopback address on this machine, RFC 8252). The access token is refreshed before it ends, and the refresh token
// rotates. rkito decides everything else: the org, the consent, the scopes. What differs from the extension: the
// tokens go in the OS keychain or ~/.rkito (store.ts), and the browser is opened with the platform's own command.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  REDIRECT_PATH,
  ResourceMetadata,
  ServerMetadata,
  StoredTokens,
  TokenResponse,
  authorizeUrl,
  codeTokenForm,
  needsRefresh,
  newPkce,
  newState,
  readRedirect,
  refreshTokenForm,
  registrationBody,
  serverProblem,
  storeTokens,
  wellKnown,
} from "./oauth";
import { ConfigFile, StoreKind, TokenStore } from "./store";

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export class SignInError extends Error {}

export interface AuthDeps {
  /** The MCP server's address, without a trailing slash. */
  mcpUrl: string;
  tokens: TokenStore;
  config: ConfigFile;
  fetch?: typeof fetch;
  /** Opens the sign-in page; by default the platform's browser. */
  openBrowser?: (url: string) => void;
  /** Says what is happening, on stderr. */
  say?: (line: string) => void;
  timeoutMs?: number;
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;margin:48px;max-width:560px"><h2>${title}</h2><p>${text}</p></body>`;

/** Opens a URL in the default browser without a shell (so the URL's & and ? stay as they are). */
export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = execFile(cmd, args, { windowsHide: true }, () => undefined);
  child.on("error", () => undefined);
  child.unref();
}

export class Auth {
  private readonly f: typeof fetch;
  constructor(private readonly deps: AuthDeps) {
    this.f = deps.fetch ?? fetch;
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await this.f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new SignInError(`${url} answered ${res.status}`);
    return (await res.json()) as T;
  }

  private async postForm(url: string, form: URLSearchParams): Promise<TokenResponse> {
    const res = await this.f(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new SignInError(body.error_description || body.error || `the token endpoint answered ${res.status}`);
    return body as TokenResponse;
  }

  /** The stored sign-in, if it is for this MCP server. A sign-in for another address doesn't count. */
  async current(): Promise<{ tokens: StoredTokens; kind: StoreKind } | undefined> {
    const found = await this.deps.tokens.load();
    return found && found.tokens.resource === this.deps.mcpUrl ? found : undefined;
  }

  private async discover(): Promise<{ resource: ResourceMetadata; server: ServerMetadata }> {
    const resource = await this.getJson<ResourceMetadata>(wellKnown(this.deps.mcpUrl, "oauth-protected-resource"));
    const issuer = resource.authorization_servers?.[0];
    if (!issuer) throw new SignInError("the MCP server names no sign-in server");
    const server = await this.getJson<ServerMetadata>(wellKnown(issuer, "oauth-authorization-server"));
    if (server.issuer !== issuer) throw new SignInError("the sign-in server's metadata names a different issuer");
    const problem = serverProblem(server);
    if (problem) throw new SignInError(problem);
    return { resource, server };
  }

  /** The client id this CLI registered with the server, registering once if needed. */
  private async clientId(server: ServerMetadata): Promise<string> {
    const known = this.deps.config.read().clients?.[server.issuer];
    if (known) return known;
    const res = await this.f(server.registration_endpoint!, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(registrationBody()),
      signal: AbortSignal.timeout(30_000),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body.client_id) throw new SignInError(body.error_description || body.error || `registration answered ${res.status}`);
    this.deps.config.update((c) => {
      c.clients = { ...c.clients, [server.issuer]: body.client_id };
    });
    return body.client_id;
  }

  /** Signs in through the browser; answers the stored sign-in and where it went. */
  async login(): Promise<{ tokens: StoredTokens; kind: StoreKind }> {
    const say = this.deps.say ?? (() => undefined);
    const { resource, server } = await this.discover();
    const clientId = await this.clientId(server);
    const { verifier, challenge } = newPkce();
    const state = newState();
    const answer = await this.browserRoundTrip((redirectUri) => {
      const url = authorizeUrl(server, { clientId, redirectUri, challenge, state, resource: resource.resource, scopes: resource.scopes_supported ?? [] });
      say("Opening your browser to sign in to rkito. If it doesn't open, go to:");
      say(url);
      return url;
    });
    const read = readRedirect(answer.query, { state, issuer: server.issuer, issRequired: !!server.authorization_response_iss_parameter_supported });
    if ("error" in read) throw new SignInError(read.error);
    const tokens = storeTokens(
      { issuer: server.issuer, resource: resource.resource, clientId },
      await this.postForm(server.token_endpoint, codeTokenForm({ code: read.code, redirectUri: answer.redirectUri, clientId, verifier, resource: resource.resource })),
    );
    const kind = (await this.deps.tokens.save(tokens))!;
    return { tokens, kind };
  }

  /** Waits for the browser's answer on a loopback address of this machine (RFC 8252). */
  private browserRoundTrip(url: (redirectUri: string) => string): Promise<{ query: URLSearchParams; redirectUri: string }> {
    const open = this.deps.openBrowser ?? openInBrowser;
    return new Promise((resolve, reject) => {
      let redirectUri = "";
      const server = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        if (u.pathname !== REDIRECT_PATH) {
          res.writeHead(404).end();
          return;
        }
        const failed = !!u.searchParams.get("error");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(failed ? page("Sign-in didn't complete", "Go back to your terminal to see why.") : page("Signed in to rkito", "You can close this tab and go back to your terminal."));
        finish(() => resolve({ query: u.searchParams, redirectUri }));
      });
      const timer = setTimeout(() => finish(() => reject(new SignInError("no answer from the browser within 5 minutes"))), this.deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
      const finish = (then: () => void) => {
        clearTimeout(timer);
        server.close();
        server.closeAllConnections?.();
        then();
      };
      server.on("error", (e) => finish(() => reject(e)));
      server.listen(0, "127.0.0.1", () => {
        redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}${REDIRECT_PATH}`;
        open(url(redirectUri));
      });
    });
  }

  /** A current access token for the MCP server, refreshed when close to its end; undefined when signed out. */
  async accessToken(now = Date.now()): Promise<string | undefined> {
    const t = (await this.current())?.tokens;
    if (!t) return undefined;
    if (!needsRefresh(t, now)) return t.accessToken;
    if (!t.refreshToken) {
      await this.deps.tokens.save(undefined);
      return undefined;
    }
    try {
      const server = await this.getJson<ServerMetadata>(wellKnown(t.issuer, "oauth-authorization-server"));
      const next = storeTokens(t, await this.postForm(server.token_endpoint, refreshTokenForm(t)), now);
      await this.deps.tokens.save(next);
      return next.accessToken;
    } catch (err) {
      // A refused refresh means the connection ended (unused too long, access changed): sign in again. A network
      // failure keeps the sign-in for next time.
      if (err instanceof SignInError) await this.deps.tokens.save(undefined);
      return undefined;
    }
  }

  async logout(): Promise<void> {
    await this.deps.tokens.save(undefined);
  }
}
