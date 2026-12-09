import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { ServiceUnavailableException } from "@nestjs/common";

const localPepper = randomBytes(32).toString("hex");

export function newVerificationCode() {
  return randomInt(100_000, 1_000_000).toString();
}

export function verificationCodeHash(email: string, code: string) {
  const configuredPepper = process.env.AUTH_CODE_PEPPER?.trim();
  const pepper = configuredPepper || (process.env.NODE_ENV === "production" ? "" : localPepper);
  if (!pepper) throw new ServiceUnavailableException("برای تأیید ایمیل، مقدار AUTH_CODE_PEPPER را تنظیم کنید.");
  return createHmac("sha256", pepper).update(email).update("\0").update(code).digest("hex");
}

export function verifyCodeHash(email: string, code: string, expected: string) {
  const actual = verificationCodeHash(email, code);
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export async function sendVerificationEmail(email: string, code: string) {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM?.trim();
  if (!apiKey || !from) {
    throw new ServiceUnavailableException("ارسال ایمیل تأیید پیکربندی نشده است. مقدارهای RESEND_API_KEY و RESEND_FROM را تنظیم کنید.");
  }

  const result = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "Your vhouse verification code",
      text: `Your vhouse sign-up code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`,
      html: `<p>Your vhouse sign-up code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you did not request it, you can ignore this email.</p>`,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new ServiceUnavailableException("ارسال ایمیل تأیید ممکن نشد. بعداً دوباره تلاش کنید.");
  });

  if (!result.ok) {
    throw new ServiceUnavailableException("ارسال ایمیل تأیید ممکن نشد. بعداً دوباره تلاش کنید.");
  }
}
