// The parts of Clerk's Backend API a disposable user needs. Plain fetch, so
// the secret never reaches a browser, a trace or a report.
import {randomBytes} from "node:crypto";

const EMAIL_PREFIX = "prep-e2e-";
/** Older than any run, so a sweep never takes a concurrent run's user. */
const STALE_MS = 15 * 60 * 1000;

export class ClerkBackend {
  #secret;
  constructor(secret) {
    this.#secret = secret;
  }

  async #call(method, path, body, {allow404 = false} = {}) {
    const res = await fetch(`https://api.clerk.com/v1${path}`, {
      method,
      headers: {authorization: `Bearer ${this.#secret}`, "content-type": "application/json"},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (allow404 && res.status === 404) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const why = json?.errors?.map((e) => e.long_message || e.message).join("; ") ?? "";
      throw new Error(`clerk ${method} ${path.split("?")[0]}: HTTP ${res.status} ${why}`);
    }
    return json;
  }

  createUser() {
    // `+clerk_test` addresses never receive real mail.
    const email = `${EMAIL_PREFIX}${randomBytes(6).toString("hex")}+clerk_test@example.com`;
    return this.#call("POST", "/users", {email_address: [email], skip_password_requirement: true});
  }

  deleteUser(id) {
    return this.#call("DELETE", `/users/${encodeURIComponent(id)}`, null, {allow404: true});
  }

  /** Users a killed run left behind. */
  async sweep() {
    const users = await this.#call("GET", `/users?query=${EMAIL_PREFIX}&limit=100`);
    const stale = users.filter(
      (u) => u.created_at < Date.now() - STALE_MS && u.email_addresses.some((e) => e.email_address.startsWith(EMAIL_PREFIX)),
    );
    for (const user of stale) await this.deleteUser(user.id);
    return stale.length;
  }

  async testingToken() {
    return (await this.#call("POST", "/testing_tokens")).token;
  }

  async signInTicket(userId) {
    return (await this.#call("POST", "/sign_in_tokens", {user_id: userId, expires_in_seconds: 120})).token;
  }
}
