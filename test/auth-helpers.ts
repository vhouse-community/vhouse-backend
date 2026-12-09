import assert from "node:assert/strict";
import type { TestContext } from "node:test";

export type AccountDetails = { name: string; handle: string; email: string; password: string };

// Intercepts Resend calls so tests can read the verification code from the email
// the API actually composed, without touching the network.
export function verificationMailbox(t: TestContext) {
  const codes = new Map<string, string>();
  const original = globalThis.fetch;
  process.env.RESEND_API_KEY ||= "test-resend-key";
  process.env.RESEND_FROM ||= "vhouse <no-reply@example.test>";
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://api.resend.com/emails") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { to?: string[]; text?: string };
      const code = /(\d{6})/.exec(payload.text ?? "")?.[1];
      if (code && payload.to?.[0]) codes.set(payload.to[0], code);
      return Response.json({ id: "test-email" });
    }
    return original(input, init);
  };
  t.after(() => { globalThis.fetch = original; });
  return {
    code(email: string) {
      const code = codes.get(email);
      assert.ok(code, `No verification code was captured for ${email}`);
      return code;
    },
  };
}

export type Mailbox = ReturnType<typeof verificationMailbox>;

// Confirms the pending sign-up and returns the session cookie.
export async function verifyAccount(
  mailbox: Mailbox,
  post: (path: string, body: object) => Promise<Response>,
  details: AccountDetails,
) {
  const verified = await post("/auth/register/verify", { email: details.email, code: mailbox.code(details.email) });
  assert.equal(verified.status, 200);
  const cookie = verified.headers.getSetCookie?.()[0] ?? verified.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0];
}

// Completes the email-verification sign-up and returns the session cookie.
export async function registerAccount(
  mailbox: Mailbox,
  post: (path: string, body: object) => Promise<Response>,
  details: AccountDetails,
) {
  const registered = await post("/auth/register", details);
  assert.equal(registered.status, 202);
  assert.equal(registered.headers.get("set-cookie"), null);
  return verifyAccount(mailbox, post, details);
}
