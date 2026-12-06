import { Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Database } from './database';
import { read } from './validation';

const availableScopes = ['vhouse:read', 'vhouse:private', 'vhouse:draft'] as const;
const createInput = z.object({
  name: z.string().trim().min(1, 'برای نام ایجنت ۱ تا ۸۰ نویسه وارد کنید.').max(80, 'برای نام ایجنت ۱ تا ۸۰ نویسه وارد کنید.'),
  scopes: z.array(z.enum(availableScopes)).min(1, 'حداقل یک دسترسی انتخاب کنید.').max(availableScopes.length)
    .refine(items => new Set(items).size === items.length, 'هر دسترسی را فقط یک بار انتخاب کنید.'),
});
const keyPattern = /^vhak_[A-Za-z0-9_-]{43}$/;
const keyExpiryMs = 90 * 24 * 60 * 60 * 1000;
const lastUsedWriteIntervalMs = 15 * 60 * 1000;

function hashKey(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function safeKey(key: {
  id: string; name: string; prefix: string; scopes: unknown; createdAt: Date; expiresAt: Date;
  lastUsedAt: Date | null; revokedAt: Date | null;
}) {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    scopes: Array.isArray(key.scopes) ? key.scopes.filter((scope): scope is string => typeof scope === 'string') : [],
    createdAt: key.createdAt,
    expiresAt: key.expiresAt,
    lastUsedAt: key.lastUsedAt,
    revokedAt: key.revokedAt,
  };
}

@Injectable()
export class AgentApiKeys {
  constructor(@Inject(Database) private readonly db: Database) {}

  async list(userId: string) {
    const keys = await this.db.agentApiKey.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 });
    return keys.map(safeKey);
  }

  async create(userId: string, input: unknown) {
    const { name, scopes } = read(createInput, input);
    const token = `vhak_${randomBytes(32).toString('base64url')}`;
    const now = new Date();
    const key = await this.db.agentApiKey.create({
      data: {
        userId,
        name,
        keyHash: hashKey(token),
        prefix: `${token.slice(0, 13)}…`,
        scopes,
        expiresAt: new Date(now.getTime() + keyExpiryMs),
      },
    });
    return { ...safeKey(key), token };
  }

  async revoke(userId: string, id: string) {
    const key = await this.db.agentApiKey.findFirst({ where: { id, userId }, select: { id: true } });
    if (!key) throw new NotFoundException();
    await this.db.agentApiKey.updateMany({ where: { id, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    return { revoked: true };
  }

  async verify(token: string) {
    if (!keyPattern.test(token)) throw new UnauthorizedException();
    const key = await this.db.agentApiKey.findUnique({ where: { keyHash: hashKey(token) } });
    const now = new Date();
    if (!key || key.revokedAt || key.expiresAt <= now) throw new UnauthorizedException();
    const scopes = Array.isArray(key.scopes)
      ? key.scopes.filter((scope): scope is string => typeof scope === 'string' && (availableScopes as readonly string[]).includes(scope))
      : [];
    if (key.lastUsedAt === null || key.lastUsedAt.getTime() <= now.getTime() - lastUsedWriteIntervalMs) {
      await this.db.agentApiKey.updateMany({ where: { id: key.id, revokedAt: null }, data: { lastUsedAt: now } });
    }
    return {
      id: key.id,
      userId: key.userId,
      name: key.name,
      scopes,
      expiresAt: Math.floor(key.expiresAt.getTime() / 1000),
    };
  }
}
