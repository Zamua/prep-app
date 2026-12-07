// Where the suite may run, and with which key. It writes data and creates
// users, so every check here refuses rather than guesses.
import {readFileSync} from "node:fs";

const PRODUCTION_HOSTS = new Set(["prepcards.app", "www.prepcards.app"]);

export function baseUrl(env) {
  if (!env.BASE_URL) throw new Error("BASE_URL is required");
  const url = new URL(env.BASE_URL);
  if (PRODUCTION_HOSTS.has(url.hostname.replace(/\.$/, ""))) {
    throw new Error(`refusing to run against production host ${url.hostname}`);
  }
  return url.origin;
}

/** The Clerk secret from CLERK_SECRET_KEY, or from CLERK_SECRET_FILE (a bare
 * key or a CLERK_SECRET_KEY= line). Development keys only. */
export function clerkSecret(env) {
  let key = env.CLERK_SECRET_KEY;
  if (!key && env.CLERK_SECRET_FILE) {
    const text = readFileSync(env.CLERK_SECRET_FILE, "utf8");
    const line = /^\s*(?:export\s+)?CLERK_SECRET_KEY\s*=\s*["']?([^"'\s]+)/m.exec(text);
    key = line ? line[1] : text.trim();
  }
  if (!key) throw new Error("set CLERK_SECRET_KEY or CLERK_SECRET_FILE");
  if (!key.startsWith("sk_test_")) throw new Error("refusing a Clerk secret that is not a development key (sk_test_)");
  return key;
}

/** The Clerk frontend API host the target serves. A target on a production
 * Clerk instance is refused whatever its hostname. */
export async function clerkFrontendHost(origin) {
  const res = await fetch(`${origin}/`, {redirect: "manual", headers: {"X-Activity-Skip": "1"}});
  const html = await res.text();
  const key = /data-clerk-publishable-key="(pk_[A-Za-z0-9_=]+)"/.exec(html)?.[1];
  if (!key) throw new Error(`${origin}/ serves no Clerk publishable key (HTTP ${res.status})`);
  if (!key.startsWith("pk_test_")) throw new Error("refusing a target on a production Clerk instance");
  return Buffer.from(key.slice("pk_test_".length), "base64").toString("utf8").replace(/\$+$/, "");
}
