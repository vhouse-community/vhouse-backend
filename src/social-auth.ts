import {
  ConflictException, Controller, Get, Inject, Logger, Req, Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { Auth } from "./auth";
import { Database, isConflict } from "./database";

type Provider = "google" | "github";
type Screen = "login" | "register";
type OAuthState = {
  state: string;
  verifier: string;
  nonce: string;
  next: string;
  screen: Screen;
  expiresAt: number;
};

const stateMaxAge = 10 * 60 * 1000;
const googleJwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const oauthStateSchema = z.object({
  state: z.string().min(32),
  verifier: z.string().min(43),
  nonce: z.string().min(32),
  next: z.string(),
  screen: z.enum(["login", "register"]),
  expiresAt: z.number().int(),
});

function isProvider(value: string): value is Provider {
  return value === "google" || value === "github";
}

function providerSettings(provider: Provider) {
  const prefix = provider === "google" ? "GOOGLE" : "GITHUB";
  return {
    clientId: process.env[`${prefix}_CLIENT_ID`]?.trim() ?? "",
    clientSecret: process.env[`${prefix}_CLIENT_SECRET`]?.trim() ?? "",
  };
}

function configured(provider: Provider) {
  const { clientId, clientSecret } = providerSettings(provider);
  return Boolean(clientId && clientSecret);
}

function publicOrigin() {
  return new URL(process.env.APP_ORIGIN ?? "http://localhost:3000").origin;
}

function safeNext(value: unknown) {
  if (typeof value !== "string" || !/^\/(?![\/\\])/.test(value) || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) {
    return "/profile";
  }
  return value;
}

function stateCookieName(provider: Provider) {
  return `vhouse_oauth_${provider}`;
}

function cookieBase() {
  return {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === "true",
    sameSite: "lax" as const,
    path: "/",
  };
}

function stateSecret(provider: Provider) {
  return process.env.OAUTH_STATE_SECRET?.trim() || providerSettings(provider).clientSecret;
}

function signState(value: OAuthState, provider: Provider) {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  const signature = createHmac("sha256", stateSecret(provider)).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function readState(value: unknown, provider: Provider): OAuthState | null {
  if (typeof value !== "string") return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", stateSecret(provider)).update(payload).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const parsed = oauthStateSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.expiresAt <= Date.now()) return null;
    return { ...parsed.data, next: safeNext(parsed.data.next) };
  } catch {
    return null;
  }
}

function oauthRedirect(provider: Provider) {
  return new URL(`/api/auth/oauth/${provider}/callback`, publicOrigin()).toString();
}

function profileHandle(provider: Provider, hint: string) {
  const base = hint.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 23) || provider;
  return `${base}-${randomBytes(4).toString("hex")}`;
}

function userName(value: string | undefined) {
  const name = value?.trim().slice(0, 80);
  return name && name.length >= 2 ? name : "Vhouse maker";
}

async function responseJson(response: globalThis.Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => null);
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

@Controller("auth")
export class SocialAuthController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get("providers")
  providers() {
    return { google: configured("google"), github: configured("github") };
  }

  @Get("oauth/:provider")
  async start(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const rawProvider = Array.isArray(request.params.provider) ? request.params.provider[0] : request.params.provider;
    if (!isProvider(rawProvider)) return response.redirect(302, this.failureUrl("login", "provider_unavailable", "/profile"));
    const provider = rawProvider;
    const screen: Screen = request.query.screen === "register" ? "register" : "login";
    const next = safeNext(request.query.next);
    const settings = providerSettings(provider);
    if (!settings.clientId || !settings.clientSecret || !stateSecret(provider)) {
      return response.redirect(302, this.failureUrl(screen, "provider_unavailable", next));
    }

    const state: OAuthState = {
      state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(32).toString("base64url"),
      nonce: randomBytes(32).toString("base64url"),
      next,
      screen,
      expiresAt: Date.now() + stateMaxAge,
    };
    const challenge = createHash("sha256").update(state.verifier).digest("base64url");
    response.cookie(stateCookieName(provider), signState(state, provider), {
      ...cookieBase(),
      maxAge: stateMaxAge,
    });

    const authorization = new URL(provider === "google"
      ? "https://accounts.google.com/o/oauth2/v2/auth"
      : "https://github.com/login/oauth/authorize");
    authorization.searchParams.set("client_id", settings.clientId);
    authorization.searchParams.set("redirect_uri", oauthRedirect(provider));
    authorization.searchParams.set("response_type", "code");
    authorization.searchParams.set("scope", provider === "google" ? "openid email profile" : "read:user user:email");
    authorization.searchParams.set("state", state.state);
    authorization.searchParams.set("code_challenge", challenge);
    authorization.searchParams.set("code_challenge_method", "S256");
    if (provider === "google") authorization.searchParams.set("nonce", state.nonce);
    return response.redirect(302, authorization.toString());
  }

  @Get("oauth/:provider/callback")
  async callback(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const rawProvider = Array.isArray(request.params.provider) ? request.params.provider[0] : request.params.provider;
    if (!isProvider(rawProvider)) return response.redirect(302, this.failureUrl("login", "oauth_failed", "/profile"));
    const provider = rawProvider;
    const clearState = () => response.clearCookie(stateCookieName(provider), cookieBase());
    const state = readState(request.cookies?.[stateCookieName(provider)], provider);
    const returnedState = typeof request.query.state === "string" ? request.query.state : "";
    const code = typeof request.query.code === "string" ? request.query.code : "";
    const screen = state?.screen ?? "login";
    const next = state?.next ?? "/profile";
    if (request.query.error) {
      clearState();
      return response.redirect(302, this.failureUrl(screen, "provider_cancelled", next));
    }
    if (!state || !returnedState || returnedState !== state.state || !code) {
      clearState();
      return response.redirect(302, this.failureUrl(screen, "oauth_failed", next));
    }

    try {
      const identity = provider === "google"
        ? await this.googleIdentity(code, state)
        : await this.githubIdentity(code, state);
      const userId = await this.resolveUser(provider, identity.subject, identity.email, identity.name, identity.handleHint);
      await this.auth.signIn(userId, request, response);
      clearState();
      return response.redirect(302, new URL(next, publicOrigin()).toString());
    } catch (error) {
      Logger.warn(`OAuth callback failed for ${provider}: ${error instanceof Error ? error.message : "unknown error"}`);
      clearState();
      const code = error instanceof ConflictException ? "email_conflict" : "oauth_failed";
      return response.redirect(302, this.failureUrl(screen, code, next));
    }
  }

  private async googleIdentity(code: string, state: OAuthState) {
    const settings = providerSettings("google");
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        code,
        code_verifier: state.verifier,
        grant_type: "authorization_code",
        redirect_uri: oauthRedirect("google"),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const tokens = await responseJson(tokenResponse);
    if (!tokenResponse.ok || typeof tokens.id_token !== "string") throw new Error("Google token exchange failed.");
    const { payload } = await jwtVerify(tokens.id_token, googleJwks, {
      audience: settings.clientId,
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      maxTokenAge: "10m",
    });
    if (payload.nonce !== state.nonce || typeof payload.sub !== "string" || payload.email_verified !== true || typeof payload.email !== "string") {
      throw new Error("Google identity claims are invalid.");
    }
    return {
      subject: payload.sub,
      email: z.email().safeParse(payload.email.trim().toLowerCase()).success ? payload.email.trim().toLowerCase() : "",
      name: typeof payload.name === "string" ? payload.name : undefined,
      handleHint: typeof payload.given_name === "string" ? payload.given_name : payload.email.split("@")[0],
    };
  }

  private async githubIdentity(code: string, state: OAuthState) {
    const settings = providerSettings("github");
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        code,
        code_verifier: state.verifier,
        redirect_uri: oauthRedirect("github"),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const tokens = await responseJson(tokenResponse);
    if (!tokenResponse.ok || typeof tokens.access_token !== "string") throw new Error("GitHub token exchange failed.");
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokens.access_token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "vhouse",
    };
    const [userResponse, emailResponse] = await Promise.all([
      fetch("https://api.github.com/user", { headers, signal: AbortSignal.timeout(20_000) }),
      fetch("https://api.github.com/user/emails?per_page=100", { headers, signal: AbortSignal.timeout(20_000) }),
    ]);
    const user = await responseJson(userResponse);
    const emails: unknown = await emailResponse.json().catch(() => null);
    if (!userResponse.ok || !emailResponse.ok || !Array.isArray(emails)) throw new Error("GitHub profile lookup failed.");
    const verifiedEmails = emails.filter((item): item is { email: string; verified: boolean; primary: boolean } =>
      typeof item === "object" && item !== null && "email" in item && typeof item.email === "string"
        && "verified" in item && item.verified === true && "primary" in item && typeof item.primary === "boolean");
    const email = verifiedEmails.find((item) => item.primary)?.email ?? verifiedEmails[0]?.email;
    if (typeof user.id !== "number" || typeof user.login !== "string" || !email || !z.email().safeParse(email).success) {
      throw new Error("GitHub did not return a verified email address.");
    }
    return {
      subject: String(user.id),
      email: email.trim().toLowerCase(),
      name: typeof user.name === "string" ? user.name : user.login,
      handleHint: user.login,
    };
  }

  private async resolveUser(provider: Provider, providerUserId: string, email: string, name: string | undefined, handleHint: string) {
    if (!email) throw new Error("The identity provider did not return a valid email.");
    const linked = await this.database.authIdentity.findUnique({
      where: { provider_providerUserId: { provider, providerUserId } },
      select: { userId: true },
    });
    if (linked) return linked.userId;

    const existing = await this.database.user.findUnique({
      where: { email },
      select: { id: true, emailVerifiedAt: true },
    });
    if (existing) {
      if (!existing.emailVerifiedAt) throw new ConflictException("Sign in to your existing account before connecting this provider.");
      try {
        await this.database.authIdentity.create({ data: { provider, providerUserId, userId: existing.id } });
        return existing.id;
      } catch (error) {
        if (!isConflict(error)) throw error;
        const raced = await this.database.authIdentity.findUnique({
          where: { provider_providerUserId: { provider, providerUserId } },
          select: { userId: true },
        });
        if (raced) return raced.userId;
        throw error;
      }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const user = await this.database.user.create({
          data: {
            email,
            name: userName(name),
            handle: profileHandle(provider, handleHint),
            emailVerifiedAt: new Date(),
            authIdentities: { create: { provider, providerUserId } },
          },
          select: { id: true },
        });
        return user.id;
      } catch (error) {
        if (!isConflict(error)) throw error;
        const racedIdentity = await this.database.authIdentity.findUnique({
          where: { provider_providerUserId: { provider, providerUserId } },
          select: { userId: true },
        });
        if (racedIdentity) return racedIdentity.userId;
        const racedUser = await this.database.user.findUnique({ where: { email }, select: { id: true, emailVerifiedAt: true } });
        if (racedUser) {
          if (!racedUser.emailVerifiedAt) throw new ConflictException("Sign in to your existing account before connecting this provider.");
          await this.database.authIdentity.create({ data: { provider, providerUserId, userId: racedUser.id } });
          return racedUser.id;
        }
      }
    }
    throw new Error("Could not create an account for this provider.");
  }

  private failureUrl(screen: Screen, error: string, next: string) {
    const target = new URL(screen === "register" ? "/register" : "/login", publicOrigin());
    target.searchParams.set("oauthError", error);
    if (next !== "/profile") target.searchParams.set("next", next);
    return target.toString();
  }
}
