// Sign in to rkito from the command line: `rkito login`, `rkito logout`, and a current access token for the other
// commands. Adapted from rkito-Inc/a2d-vscode src/signIn.ts (F1, 2026-10-12): the same standard OAuth 2.1 for a public
// client. rkito's sign-in server is found from the MCP server's metadata, the CLI's client id is the address of the
// document that describes it (rkito.com/oauth/cli.json), and the person signs in in their browser (authorization code + PKCE, the answer coming back to a
// loopback address on this machine, RFC 8252). The access token is refreshed before it ends, and the refresh token
// rotates. rkito decides everything else: the org, the consent, the scopes. What differs from the extension: the
// tokens go in the OS keychain or ~/.rkito (store.ts), and the browser is opened with the platform's own command.
//
// `rkito agent enroll` makes this machine an agent instead: a one-time code registers the public half of a key made here,
// and from then on the CLI signs in with that key (agentKey.ts), with no person and no refresh token. A machine holds one
// sign-in at a time, a person's or an agent's.
//
// In a GitHub Actions job whose workflow names an agent (githubJob.ts) the CLI is that agent, whatever is kept on the machine:
// it signs in with GitHub's token for the job, and nothing is kept.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { agentTokenForm, looksLikeCode, newAgentKey } from "./agentKey";
import {
  CLIENT_ID,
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
  serverProblem,
  storeTokens,
  wellKnown,
} from "./oauth";
import { githubJob, githubToken, githubTokenForm, type GitHubJob } from "./githubJob";
import { SignInError } from "./signInError";
import { StoreKind, TokenStore } from "./store";

export { SignInError };

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface AuthDeps {
  /** The MCP server's address, without a trailing slash. */
  mcpUrl: string;
  tokens: TokenStore;
  /** Where a GitHub Actions job's sign-in is read from. */
  env?: NodeJS.ProcessEnv;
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

  private async post(url: string, body: URLSearchParams | string, what: string): Promise<any> {
    const res = await this.f(url, {
      method: "POST",
      headers: { "content-type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const answer: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new SignInError(answer.error_description || answer.error || `${what} answered ${res.status}`, answer.error);
    return answer;
  }

  private postForm(url: string, form: URLSearchParams): Promise<TokenResponse> {
    return this.post(url, form, "the token endpoint");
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

  /** Signs in through the browser; answers the stored sign-in and where it went. */
  async login(): Promise<{ tokens: StoredTokens; kind: StoreKind }> {
    const say = this.deps.say ?? (() => undefined);
    // Its key can't be had again: losing it to a sign-in would cost a new code.
    if ((await this.deps.tokens.load())?.tokens.agent) throw new SignInError("this machine is enrolled as an agent. To sign in as yourself, run rkito logout first: the agent then needs a new code to come back");
    const { resource, server } = await this.discover();
    const clientId = CLIENT_ID;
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

  /**
   * Makes this machine the agent a one-time code was made for: a key pair is made here, and rkito gets the public half. The
   * key is kept before anything else is tried, since the code works once. Answers whether a sign-in was replaced.
   */
  async enroll(code: string): Promise<{ tokens: StoredTokens; kind: StoreKind; replaced?: "person" | "agent" }> {
    if (!looksLikeCode(code)) throw new SignInError("that is not an enrollment code: copy it again, whole (it starts with rkito_enr_)");
    const before = (await this.deps.tokens.load())?.tokens;
    const { resource, server } = await this.discover();
    const endpoint = server["x-rkito-agent-enrollment-endpoint"];
    if (!endpoint) throw new SignInError("the sign-in server does not take enrollment codes");
    const { privateJwk, publicJwk } = newAgentKey();
    const answer = await this.post(endpoint, JSON.stringify({ code, jwk: publicJwk }), "the enrollment endpoint");
    if (typeof answer.client_id !== "string") throw new SignInError("rkito's answer named no client");
    const tokens: StoredTokens = {
      issuer: server.issuer,
      resource: resource.resource,
      clientId: answer.client_id,
      accessToken: "",
      expiresAt: 0,
      agent: { clientId: answer.client_id, jwk: privateJwk, org: answer.org, endsAt: answer.expires_at },
    };
    const kind = (await this.deps.tokens.save(tokens))!;
    return { tokens, kind, ...(before ? { replaced: before.agent ? "agent" : "person" } : {}) };
  }

  /**
   * A new token for the enrolled agent. A refusal throws and keeps the key: an agent that waits for an approver or is paused
   * signs in with the same key later, and only rkito knows which refusals are final.
   */
  async agentToken(t: StoredTokens, now = Date.now()): Promise<string> {
    const server = await this.getJson<ServerMetadata>(wellKnown(t.issuer, "oauth-authorization-server"));
    const next = storeTokens(t, await this.postForm(server.token_endpoint, agentTokenForm(t.agent!, server.token_endpoint, t.resource, now)), now);
    await this.deps.tokens.save({ ...next, agent: t.agent });
    return next.accessToken;
  }

  /** The agent this GitHub Actions job is, when its workflow names one. */
  job(): GitHubJob | undefined {
    return githubJob(this.deps.env ?? {});
  }

  /** A new token for the agent this job is. Asked of GitHub each time, since rkito takes GitHub's token once. */
  async jobToken(job: GitHubJob): Promise<StoredTokens> {
    const server = await this.getJson<ServerMetadata>(wellKnown(job.issuer, "oauth-authorization-server"));
    if (server.issuer !== job.issuer || !server.token_endpoint) throw new SignInError("RKITO_ISSUER is not a sign-in server of rkito: copy it from the workflow on the agent's page", "github_job");
    const assertion = await githubToken(this.deps.env ?? {}, job.issuer, this.f);
    try {
      const answer = await this.postForm(server.token_endpoint, githubTokenForm(job, assertion, this.deps.mcpUrl));
      return storeTokens({ issuer: job.issuer, resource: this.deps.mcpUrl, clientId: job.clientId }, answer);
    } catch (e) {
      // There is no key or code here: what helps is the branch on the agent's page.
      if (e instanceof SignInError && e.code === "invalid_client") throw new SignInError(`${e.message}. Check RKITO_AGENT_ID against the branches the agent's page lists`, "no_trust");
      throw e;
    }
  }

  /** The Authorization header for an MCP client on this machine, with a token made now: full life, whatever was kept. Agents only. */
  async agentHeaders(): Promise<{ Authorization: string }> {
    const job = this.job();
    if (job) return { Authorization: `Bearer ${(await this.jobToken(job)).accessToken}` };
    const found = await this.current();
    if (!found?.tokens.agent) throw new SignInError(`this machine is not an agent of ${this.deps.mcpUrl}. Run: rkito agent enroll <code>`, "not_enrolled");
    return { Authorization: `Bearer ${await this.agentToken(found.tokens)}` };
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

  /**
   * A current access token for the MCP server, renewed when close to its end; undefined when signed out. For an enrolled
   * agent a refusal throws, saying why.
   */
  async accessToken(now = Date.now()): Promise<string | undefined> {
    const job = this.job();
    if (job) return (await this.jobToken(job)).accessToken;
    const t = (await this.current())?.tokens;
    if (!t) return undefined;
    if (!needsRefresh(t, now)) return t.accessToken;
    if (t.agent) return this.agentToken(t, now);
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
