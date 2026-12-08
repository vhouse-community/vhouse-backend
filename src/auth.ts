import {
  Body, ConflictException, Controller, Get, HttpCode, Inject, Injectable, Patch, Post,
  Req, Res, UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Database, isConflict, makerSelect } from "./database";
import {
  cookieOptions, hashPassword, newToken, readToken, sessionCookie, sessionDuration, tokenHash, verifyPassword,
} from "./identity";
import { availability, avatarImage, publicContact, credentials, read, registration, aiStack } from "./validation";

const bioLengthError = "معرفی کوتاه باید حداکثر ۵۰۰ نویسه داشته باشد.";
export const profileUpdate = z.object({
  name: registration.shape.name.optional(),
  handle: registration.shape.handle.optional(),
  bio: z.string({ error: bioLengthError }).trim().max(500, { error: bioLengthError }).optional(),
  skills: z.string().trim().max(200).optional(),
  lookingFor: z.string().trim().max(500).optional(),
  availability: availability.optional(),
  contactUrl: publicContact.optional(),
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
  async register(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { password, ...profile } = read(registration, body);
    try {
      const user = await this.database.user.create({
        data: { ...profile, passwordHash: await hashPassword(password) },
        select: { id: true, ...makerSelect },
      });
      const { id, ...maker } = user;
      await this.auth.signIn(id, request, response);
      return maker;
    } catch (error) {
      if (!isConflict(error)) throw error;
      throw new ConflictException("این ایمیل یا نام کاربری قبلاً ثبت شده است.");
    }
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
