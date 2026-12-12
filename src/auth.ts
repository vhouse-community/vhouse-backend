import {
  Body, ConflictException, Controller, Get, HttpCode, HttpException, Inject, Injectable, Patch, Post,
  Req, Res, UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Database, isConflict, makerSelect } from "./database";
import {
  cookieOptions, hashPassword, newToken, readToken, sessionCookie, sessionDuration, tokenHash, verifyPassword,
} from "./identity";
import { availability, avatarImage, publicContact, credentials, read, registration, aiStack } from "./validation";
import { newVerificationCode, sendVerificationEmail, verificationCodeHash, verifyCodeHash } from "./verification-email";

const bioLengthError = "معرفی کوتاه باید حداکثر ۵۰۰ نویسه داشته باشد.";
const registrationEmail = z.object({ email: registration.shape.email });
const registrationCode = z.object({ email: registration.shape.email, code: z.string().regex(/^\d{6}$/) });
const verificationLifetime = 10 * 60 * 1000;
const resendDelay = 60 * 1000;
const maxVerificationAttempts = 5;
function socialProfile(hosts: string[]) {
  return z.string().trim().max(2048).refine((value) => {
    if (!/^https:\/\/[^\s\\]+$/i.test(value) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return hosts.includes(url.hostname) && !url.port && !url.username && !url.password && url.pathname !== "/";
  }, { error: `Use an HTTPS profile link on ${hosts[0]}.` }).optional();
}

export const profileUpdate = z.object({
  name: registration.shape.name.optional(),
  handle: registration.shape.handle.optional(),
  bio: z.string({ error: bioLengthError }).trim().max(500, { error: bioLengthError }).optional(),
  skills: z.string().trim().max(200).optional(),
  lookingFor: z.string().trim().max(500).optional(),
  availability: availability.optional(),
  contactUrl: publicContact.optional(),
  socialLinks: z.strictObject({
    github: socialProfile(["github.com", "www.github.com"]),
    linkedin: socialProfile(["linkedin.com", "www.linkedin.com"]),
    x: socialProfile(["x.com", "www.x.com", "twitter.com", "www.twitter.com"]),
    telegram: socialProfile(["t.me"]),
  }).optional(),
  aiStack: aiStack.optional(),
  avatar: avatarImage.nullable().optional(),
}).refine((value) => Object.values(value).some((item) => item !== undefined), {
  error: "Provide at least one profile field.",
});

@Injectable()
export class Auth {
  constructor(@Inject(Database) private readonly database: Database) {}

  async current(request: Request) {
    const token = readToken(request.cookies?.[sessionCookie]);
    if (!token) return null;

    const session = await this.database.session.findUnique({
      where: { tokenHash: tokenHash(token) },
      select: {
        expiresAt: true,
        user: { select: { id: true, ...makerSelect } },
      },
    });
    return session && session.expiresAt.getTime() > Date.now() ? session.user : null;
  }

  async require(request: Request) {
    const user = await this.current(request);
    if (!user) throw new UnauthorizedException("برای ادامه وارد حساب شوید.");
    return user;
  }

  async signIn(userId: string, request: Request, response: Response) {
    const token = newToken();
    const previous = readToken(request.cookies?.[sessionCookie]);
    const now = new Date();
    await this.database.$transaction([
      this.database.session.deleteMany({
        where: {
          OR: [
            { expiresAt: { lte: now } },
            ...(previous ? [{ tokenHash: tokenHash(previous) }] : []),
          ],
        },
      }),
      this.database.session.create({
        data: {
          tokenHash: tokenHash(token),
          userId,
          expiresAt: new Date(now.getTime() + sessionDuration),
        },
      }),
    ]);
    response.cookie(sessionCookie, token, { ...cookieOptions(), maxAge: sessionDuration });
  }

  async signOut(request: Request, response: Response) {
    const token = readToken(request.cookies?.[sessionCookie]);
    if (token) {
      await this.database.session.deleteMany({ where: { tokenHash: tokenHash(token) } });
    }
    response.clearCookie(sessionCookie, cookieOptions());
  }
}

@Controller("auth")
export class AuthController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Post("register")
  @HttpCode(202)
  async register(@Body() body: unknown) {
    const { password, ...profile } = read(registration, body);
    const now = new Date();
    await this.database.emailVerification.deleteMany({ where: { expiresAt: { lte: now } } });
    const existing = await this.database.user.findFirst({
      where: { OR: [{ email: profile.email }, { handle: profile.handle }] },
      select: { id: true },
    });
    if (existing) throw new ConflictException("این ایمیل یا نام کاربری قبلاً ثبت شده است.");

    const pendingHandle = await this.database.emailVerification.findFirst({
      where: { handle: profile.handle, email: { not: profile.email }, expiresAt: { gt: now } },
      select: { email: true },
    });
    if (pendingHandle) throw new ConflictException("این نام کاربری در حال ثبت است. نام دیگری انتخاب کنید.");

    const pending = await this.database.emailVerification.findUnique({ where: { email: profile.email } });
    if (pending && pending.expiresAt > now && now.getTime() - pending.lastSentAt.getTime() < resendDelay) {
      throw new HttpException("کد تأیید همین حالا فرستاده شده است. کمی بعد دوباره تلاش کنید.", 429);
    }

    const code = newVerificationCode();
    const passwordHash = await hashPassword(password);
    try {
      await this.database.emailVerification.upsert({
        where: { email: profile.email },
        create: {
          ...profile,
          passwordHash,
          codeHash: verificationCodeHash(profile.email, code),
          expiresAt: new Date(now.getTime() + verificationLifetime),
          lastSentAt: now,
        },
        update: {
          ...profile,
          passwordHash,
          codeHash: verificationCodeHash(profile.email, code),
          expiresAt: new Date(now.getTime() + verificationLifetime),
          lastSentAt: now,
          attempts: 0,
        },
      });
      await sendVerificationEmail(profile.email, code);
      return { ok: true };
    } catch (error) {
      if (!isConflict(error)) throw error;
      throw new ConflictException("این ایمیل یا نام کاربری قبلاً ثبت شده است.");
    }
  }

  @Post("register/resend")
  @HttpCode(202)
  async resendRegistrationCode(@Body() body: unknown) {
    const { email } = read(registrationEmail, body);
    const pending = await this.database.emailVerification.findUnique({ where: { email } });
    const now = new Date();
    if (!pending || pending.expiresAt <= now) {
      if (pending) await this.database.emailVerification.deleteMany({ where: { email, expiresAt: { lte: now } } });
      return { ok: true };
    }
    if (now.getTime() - pending.lastSentAt.getTime() < resendDelay) {
      throw new HttpException("کمی صبر کنید تا بتوانید کد دیگری بفرستید.", 429);
    }

    const code = newVerificationCode();
    await this.database.emailVerification.update({
      where: { email },
      data: {
        codeHash: verificationCodeHash(email, code),
        expiresAt: new Date(now.getTime() + verificationLifetime),
        lastSentAt: now,
        attempts: 0,
      },
    });
    await sendVerificationEmail(email, code);
    return { ok: true };
  }

  @Post("register/verify")
  @HttpCode(200)
  async verifyRegistration(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { email, code } = read(registrationCode, body);
    const pending = await this.database.emailVerification.findUnique({ where: { email } });
    const now = new Date();
    if (!pending || pending.expiresAt <= now || pending.attempts >= maxVerificationAttempts) {
      if (pending) await this.database.emailVerification.deleteMany({ where: { email, expiresAt: { lte: now } } });
      throw new UnauthorizedException("کد تأیید نادرست است یا اعتبارش تمام شده است.");
    }
    if (!verifyCodeHash(email, code, pending.codeHash)) {
      await this.database.emailVerification.updateMany({
        where: { email, codeHash: pending.codeHash, attempts: { lt: maxVerificationAttempts } },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException("کد تأیید نادرست است یا اعتبارش تمام شده است.");
    }

    let user: { id: string; name: string; handle: string; bio: string; skills: string; lookingFor: string; availability: string; contactUrl: string; socialLinks: unknown; aiStack: unknown; avatarMimeType: string | null };
    try {
      user = await this.database.$transaction(async (transaction) => {
        const consumed = await transaction.emailVerification.deleteMany({
          where: { email, codeHash: pending.codeHash, expiresAt: { gt: new Date() }, attempts: { lt: maxVerificationAttempts } },
        });
        if (consumed.count !== 1) throw new UnauthorizedException("کد تأیید نادرست است یا اعتبارش تمام شده است.");
        return transaction.user.create({
          data: {
            email,
            name: pending.name,
            handle: pending.handle,
            passwordHash: pending.passwordHash,
            emailVerifiedAt: new Date(),
          },
          select: { id: true, ...makerSelect },
        });
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      await this.database.emailVerification.deleteMany({ where: { email } });
      throw new ConflictException("این ایمیل یا نام کاربری قبلاً ثبت شده است.");
    }

    const { id, ...maker } = user;
    await this.auth.signIn(id, request, response);
    return maker;
  }

  @Post("login")
  @HttpCode(200)
  async login(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { email, password } = read(credentials, body);
    const user = await this.database.user.findUnique({
      where: { email },
      select: { id: true, passwordHash: true, ...makerSelect },
    });
    const verified = await verifyPassword(password, user?.passwordHash);
    if (!user || !verified) throw new UnauthorizedException("ایمیل یا گذرواژه درست نیست.");

    const { id, passwordHash: _passwordHash, ...maker } = user;
    await this.auth.signIn(id, request, response);
    return maker;
  }

  @Post("logout")
  @HttpCode(204)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    await this.auth.signOut(request, response);
  }

  @Get("me")
  @HttpCode(200)
  async me(@Req() request: Request, @Res() response: Response) {
    const user = await this.auth.current(request);
    if (!user) return response.json(null);

    const { id: _id, ...maker } = user;
    return response.json(maker);
  }

  @Patch("me")
  async updateMe(@Body() body: unknown, @Req() request: Request) {
    const { id } = await this.auth.require(request);
    const { avatar, ...fields } = read(profileUpdate, body);
    try {
      return await this.database.user.update({
        where: { id },
        data: {
          ...fields,
          ...(avatar === undefined ? {} : avatar === null
            ? { avatarData: null, avatarMimeType: null }
            : { avatarData: avatar.data, avatarMimeType: avatar.mimeType }),
        },
        select: makerSelect,
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
      throw new ConflictException("این نام کاربری قبلاً استفاده شده است.");
    }
  }
}
