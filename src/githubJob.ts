// An agent in a GitHub Actions job (agent provisioning, step 8): the job signs in with the statement GitHub signs about it,
// so there is no key to enroll and nothing is kept. The parts that need no rkito: whether this is such a job, and GitHub's
// token. auth.ts trades that token for rkito's.
//
// The workflow says which trusted branch it uses (RKITO_AGENT_ID, not a secret) and where to sign in (RKITO_ISSUER, which is
// also who GitHub's token is made for, so it is of no use anywhere else). Both are on the agent's page in rkito.
import { SignInError } from "./signInError";

export interface GitHubJob {
  clientId: string;
  issuer: string;
}

/** Something in the workflow, not in rkito, keeps the job from signing in. */
const inWorkflow = (message: string) => new SignInError(message, "github_job");

/** The job's agent, when the workflow names one. Throws when it is named wrongly, so a job never falls back to another sign-in. */
export function githubJob(env: NodeJS.ProcessEnv): GitHubJob | undefined {
  const clientId = env.RKITO_AGENT_ID?.trim();
  if (!clientId) return undefined;
  if (!/^rkito_gh_[0-9A-Za-z]+$/.test(clientId)) throw inWorkflow("RKITO_AGENT_ID is not the id of a trusted branch: copy it from the agent's page in rkito (it starts with rkito_gh_)");
  const issuer = env.RKITO_ISSUER?.trim();
  if (!issuer || !URL.canParse(issuer)) throw inWorkflow("RKITO_ISSUER is missing or not an address: copy it from the workflow on the agent's page in rkito");
  return { clientId, issuer };
}

/** A new token of GitHub's for this job, made for `audience` only. rkito takes each once. */
export async function githubToken(env: NodeJS.ProcessEnv, audience: string, f: typeof fetch): Promise<string> {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: address, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = env;
  if (!address || !bearer)
    throw inWorkflow(
      env.GITHUB_ACTIONS === "true"
        ? "this job may not ask GitHub for its token. Give it the permission id-token: write in the workflow"
        : "RKITO_AGENT_ID signs in from a GitHub Actions job only, and this is not one",
    );
  const u = new URL(address);
  u.searchParams.set("audience", audience);
  const res = await f(u.toString(), { headers: { authorization: `Bearer ${bearer}`, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  const answer: any = await res.json().catch(() => ({}));
  if (!res.ok || typeof answer.value !== "string") throw inWorkflow(`GitHub gave this job no token (it answered ${res.status})`);
  return answer.value;
}

export const githubTokenForm = (job: GitHubJob, assertion: string, resource: string): URLSearchParams =>
  new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: job.clientId, assertion, resource });
