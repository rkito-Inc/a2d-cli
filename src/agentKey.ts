// A headless agent's own sign-in (agent provisioning, step 5), the parts that need no network: the key pair made on this
// machine, and the signed statement that proves it holds the private half (RFC 7523, private_key_jwt). `rkito agent enroll`
// sends rkito the public half once, with a one-time code; the private half never leaves this machine. auth.ts does the
// requests, store.ts keeps the key.
import { createPrivateKey, generateKeyPairSync, randomUUID, sign, type JsonWebKey } from "node:crypto";

/** The enrolled agent, kept with its latest token (store.ts). `jwk` is the private key. */
export interface AgentKey {
  clientId: string;
  jwk: JsonWebKey;
  /** The org the agent belongs to. */
  org?: string;
  /** When the key stops working (the agent's rotation limit), ISO 8601. */
  endsAt?: string;
}

/** A one-time code as rkito shows it. Its checksum is rkito's to check. */
export const looksLikeCode = (code: string) => /^rkito_enr_[0-9A-Za-z]{49}$/.test(code);

/** A new ES256 key pair: the private key to keep, and the public one to send. */
export function newAgentKey(): { privateJwk: JsonWebKey; publicJwk: JsonWebKey } {
  const privateJwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  const { kty, crv, x, y } = privateJwk;
  return { privateJwk, publicJwk: { kty, crv, x, y } };
}

const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** rkito takes at most 5 minutes; a short life leaves room for a clock that is a little off. */
const ASSERTION_SECONDS = 120;

export function clientAssertion(key: Pick<AgentKey, "clientId" | "jwk">, audience: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const claims = { iss: key.clientId, sub: key.clientId, aud: audience, iat, exp: iat + ASSERTION_SECONDS, jti: randomUUID() };
  const text = `${part({ alg: "ES256", typ: "JWT" })}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(text), { key: createPrivateKey({ key: key.jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `${text}.${signature.toString("base64url")}`;
}

export function agentTokenForm(key: AgentKey, tokenEndpoint: string, resource: string, now = Date.now()): URLSearchParams {
  return new URLSearchParams({
    grant_type: "client_credentials",
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: clientAssertion(key, tokenEndpoint, now),
    resource,
  });
}
