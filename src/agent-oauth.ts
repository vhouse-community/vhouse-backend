import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Application, Request, Response } from 'express';
import { urlencoded, Router } from 'express';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import Provider, { type Adapter, type AdapterPayload, type Configuration, errors } from 'oidc-provider';
import { Database } from './database';
import { Auth } from './auth';
import type { Prisma } from './generated/prisma/client';

export const agentScopes = ['vhouse:manage'];
export const publicOrigin = () => new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin;
export const mcpResource = () => `${publicOrigin()}/api/mcp`;
export const oauthIssuer = () => `${publicOrigin()}/api/oauth`;
const restartParameters = new Set([
  'client_id', 'redirect_uri', 'response_type', 'response_mode', 'scope', 'state',
  'code_challenge', 'code_challenge_method', 'resource', 'nonce', 'prompt', 'max_age',
]);
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));

function continueInBrowser(req: Request, res: Response, destination: string) {
  const fa = req.cookies?.['vhouse-locale'] !== 'en';
  const title = fa ? 'ادامهٔ اتصال در مرورگر' : 'Continue the connection in your browser';
  const label = fa ? 'ادامه' : 'Continue';
  // A 303 from the POST keeps form-action in force over the redirect chain.
  // A new document starts a top-level navigation before OAuth redirects to the client.
  const url = escape(destination);
  return res.type('html').send(`<!doctype html>
<html lang="${fa ? 'fa' : 'en'}" dir="${fa ? 'rtl' : 'ltr'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="0; url=${url}"><title>${title} · vhouse</title><link rel="stylesheet" href="/mcp-consent.css"></head>
<body><main><h1>${title}</h1><p><a href="${url}">${label}</a></p></main></body>
</html>`);
}

export function oauthAdapter(db: Database, kind: string): Adapter {
  const key = (id: string) => `${kind}:${id}`;
  async function unpack(row: Awaited<ReturnType<typeof db.oAuthRecord.findUnique>>) {
    if (!row || (row.expiresAt && row.expiresAt <= new Date())) return undefined;
    return row.payload as AdapterPayload;
  }
  return {
    async upsert(id, payload, expiresIn) {
      const data = { kind, payload: json(payload), expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null, grantId: payload.grantId ?? null, userId: payload.accountId ?? null, uid: payload.uid ?? null, userCode: payload.userCode ?? null };
      await db.oAuthRecord.upsert({ where: { id: key(id) }, create: { id: key(id), ...data }, update: data });
    },
    async find(id) { return unpack(await db.oAuthRecord.findUnique({ where: { id: key(id) } })); },
    async findByUid(uid) { return unpack(await db.oAuthRecord.findUnique({ where: { uid } })); },
    async findByUserCode(userCode) { return unpack(await db.oAuthRecord.findUnique({ where: { userCode } })); },
    async consume(id) {
      // A conditional update makes authorization codes and rotated refresh tokens single use.
      const row = await db.oAuthRecord.findUnique({ where: { id: key(id) } });
      if (!row) return;
      const payload = row.payload as Record<string, unknown>;
      if (payload.consumed) throw new errors.InvalidGrant('Credential already consumed');
      const changed = await db.oAuthRecord.updateMany({ where: { id: key(id), payload: { equals: row.payload! } }, data: { payload: json({ ...payload, consumed: Math.floor(Date.now()/1000) }) } });
      if (!changed.count) throw new errors.InvalidGrant('Credential already consumed');
    },
    async destroy(id) { await db.oAuthRecord.deleteMany({ where: { id: key(id) } }); },
    async revokeByGrantId(grantId) { await db.oAuthRecord.deleteMany({ where: { grantId } }); },
  };
}

@Injectable()
export class AgentOAuth {
  provider!: Provider;
  constructor(@Inject(Database) private readonly db: Database, @Inject(Auth) private readonly auth: Auth) {}

  async mount(app: Application) {
    if (process.env.NODE_ENV === 'production' && !publicOrigin().startsWith('https://')) throw new Error('Production OAuth requires an HTTPS APP_ORIGIN.');
    let keys: { jwks: { keys: Record<string, unknown>[] }; cookies: string[] };
    if (process.env.OAUTH_JWKS && process.env.OAUTH_COOKIE_KEYS) {
      keys = { jwks: JSON.parse(process.env.OAUTH_JWKS), cookies: process.env.OAUTH_COOKIE_KEYS.split(',') };
    } else {
      if (process.env.NODE_ENV === 'production') throw new Error('Set OAUTH_JWKS and OAUTH_COOKIE_KEYS before enabling OAuth in production.');
      const stored = await this.db.oAuthRecord.findUnique({ where: { id: 'Configuration:keys' } });
      if (stored) keys = stored.payload as unknown as typeof keys;
      else {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        keys = { jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'vhouse-local', use: 'sig', alg: 'RS256' }] }, cookies: [randomBytes(32).toString('hex')] };
        await this.db.oAuthRecord.create({ data: { id: 'Configuration:keys', kind: 'Configuration', payload: json(keys) } });
      }
    }
    const config: Configuration = {
      adapter: name => oauthAdapter(this.db, name), jwks: keys.jwks as Configuration['jwks'],
      cookies: { keys: keys.cookies, short: { sameSite: 'lax' }, long: { sameSite: 'lax' } },
      claims: { openid: ['sub'] }, scopes: ['openid', 'offline_access', ...agentScopes],
      responseTypes: ['code'], pkce: { required: () => true }, rotateRefreshToken: true,
      ttl: { AccessToken: 3600, AuthorizationCode: 60, Interaction: 600, IdToken: 3600, RefreshToken: 30*86400, Grant: 30*86400, Session: 14*86400 },
      features: {
        devInteractions: { enabled: false }, registration: { enabled: true }, revocation: { enabled: true },
        resourceIndicators: { enabled: true, defaultResource: () => mcpResource(), useGrantedResource: () => true,
          getResourceServerInfo: (_ctx, resource) => {
            if (resource !== mcpResource()) throw new errors.InvalidTarget();
            return { scope: agentScopes.join(' '), audience: mcpResource(), accessTokenTTL: 3600, accessTokenFormat: 'opaque' };
          } },
      },
      interactions: { url: (_ctx, interaction) => `${oauthIssuer()}/interaction/${interaction.uid}` },
      findAccount: async (_ctx, id) => await this.db.user.findUnique({ where: { id }, select: { id: true } }) ? { accountId: id, claims: async () => ({ sub: id }) } : undefined,
    };
    this.provider = new Provider(oauthIssuer(), config);
    this.provider.proxy = Number(process.env.TRUST_PROXY_HOPS ?? 0) > 0;
    const metadata = (_req: Request, res: Response) => res.json({ resource: mcpResource(), authorization_servers: [oauthIssuer()], scopes_supported: agentScopes, bearer_methods_supported: ['header'], resource_name: 'vhouse MCP' });
    app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp'], metadata);
    // RFC 8414 inserts the issuer path after the well-known name.
    app.get('/.well-known/oauth-authorization-server/api/oauth', (_req, res) => res.redirect(302, `${oauthIssuer()}/.well-known/openid-configuration`));
    const router = Router();
    router.get('/auth', (req, _res, next) => {
      const { searchParams } = new URL(req.url, publicOrigin());
      const scopes = searchParams.get('scope')?.split(' ') ?? [];
      if (searchParams.get('response_type') === 'code' &&
          searchParams.get('resource') === mcpResource() &&
          scopes.includes('offline_access') &&
          !searchParams.has('prompt') && !searchParams.has('request') && !searchParams.has('request_uri')) {
        // Public MCP clients can request offline access without sending a prompt.
        // oidc-provider requires consent before granting that scope.
        const prompt = '&prompt=consent';
        req.url += prompt;
        // The provider derives its public mount path from these two URLs.
        req.originalUrl += prompt;
      }
      next();
    });
    router.get('/interaction/:uid', (req, res, next) => void this.interaction(req, res).catch(next));
    router.post('/interaction/:uid', urlencoded({ extended: false, limit: '8kb' }), (req, res, next) => void this.interaction(req, res, true).catch(next));
    router.post('/interaction/:uid/restart', (req, res, next) => {
      void this.authorizationRestartUrl(req.params.uid).then(url => {
        continueInBrowser(req, res, url ?? '/mcp');
      }).catch(next);
    });
    router.use(this.provider.callback());
    // The public Next/Caddy gateway removes /api before forwarding to Nest.
    app.use('/oauth', (req, _res, next) => { req.originalUrl = `/api${req.originalUrl}`; next(); }, router);
  }

  private async authorizationRestartUrl(uid: string) {
    const interaction = await this.provider.Interaction.find(uid);
    const params = interaction?.params;
    if (
      interaction?.prompt.name !== 'login' ||
      !params ||
      Object.keys(params).some(key => !restartParameters.has(key)) ||
      params.response_type !== 'code' ||
      params.code_challenge_method !== 'S256' ||
      typeof params.code_challenge !== 'string' ||
      typeof params.client_id !== 'string' ||
      typeof params.redirect_uri !== 'string'
    ) return undefined;

    // Re-enter the authorization endpoint to mint new browser cookies and run
    // the provider's client, redirect, PKCE and consent checks again.
    const url = new URL(`${oauthIssuer()}/auth`);
    for (const key of restartParameters) {
      const value = params[key];
      if (key === 'resource' && Array.isArray(value)) {
        for (const resource of value) {
          if (typeof resource === 'string') url.searchParams.append(key, resource);
        }
      } else if (typeof value === 'string' || typeof value === 'number') {
        url.searchParams.set(key, String(value));
      }
    }
    return url.href;
  }

  private async interaction(req: Request, res: Response, submit = false) {
    const fa = req.cookies?.['vhouse-locale'] !== 'en';
    const t = (en: string, faText: string) => fa ? faText : en;
    let details: Awaited<ReturnType<Provider['interactionDetails']>>;
    try {
      details = await this.provider.interactionDetails(req, res);
    } catch (error) {
      if (!(error instanceof errors.SessionNotFound)) throw error;
      const uid = typeof req.params.uid === 'string' ? req.params.uid : '';
      const canRestart = Boolean(uid && await this.authorizationRestartUrl(uid));
      const title = canRestart
        ? t('Continue the connection in this browser', 'اتصال را در همین مرورگر ادامه دهید')
        : t('This connection request is no longer active', 'این درخواست اتصال دیگر فعال نیست');
      const instruction = canRestart
        ? t(
          'The request started in another browser session. Continue here to sign in and review the permissions.',
          'درخواست در نشست دیگری از مرورگر شروع شده است. برای ورود و بررسی دسترسی‌ها از همین‌جا ادامه دهید.',
        )
        : t(
          'Return to your MCP client and start the vhouse connection again. Use the first link it gives you to sign in and confirm in the same browser.',
          'به کلاینت MCP برگردید و اتصال وی‌هاوس را دوباره شروع کنید. لینک اول را باز کنید و ورود و تأیید را در همان مرورگر انجام دهید.',
        );
      const restart = canRestart ? `<form method="post" action="/api/oauth/interaction/${encodeURIComponent(uid)}/restart"><button name="decision" value="allow">${t('Continue', 'ادامه')}</button></form>` : '';
      return res.status(canRestart ? 409 : 410).type('html').send(`<!doctype html>
<html lang="${fa ? 'fa' : 'en'}" dir="${fa ? 'rtl' : 'ltr'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · vhouse</title><link rel="stylesheet" href="/mcp-consent.css"></head>
<body><main><h1>${title}</h1><p>${instruction}</p>${restart}<p><a href="/mcp">${t('Open MCP setup', 'باز کردن راهنمای اتصال MCP')}</a></p></main></body>
</html>`);
    }
    if (details.uid !== req.params.uid) throw new UnauthorizedException();
    const user = await this.auth.current(req);
    const path = `/api/oauth/interaction/${encodeURIComponent(details.uid)}`;
    if (!user) return res.redirect(302, `/login?next=${encodeURIComponent(path)}`);
    if (submit) {
      async function complete(provider: Provider, result: Parameters<Provider['interactionResult']>[2], mergeWithLastSubmission: boolean) {
        const destination = await provider.interactionResult(req, res, result, { mergeWithLastSubmission });
        return continueInBrowser(req, res, destination);
      }
      if (req.body.decision !== 'allow') return complete(this.provider, { error: 'access_denied', error_description: 'User denied access' }, false);
      if (details.prompt.name === 'login') return complete(this.provider, { login: { accountId: user.id } }, false);
      if (details.session?.accountId !== user.id) throw new UnauthorizedException('Sign in with the account that started this connection.');
      const grant = details.grantId ? await this.provider.Grant.find(details.grantId) : new this.provider.Grant({ accountId: user.id, clientId: String(details.params.client_id) });
      if (!grant) throw new UnauthorizedException();
      const requested = String(details.params.scope ?? '').split(' ');
      const selection = new Set((Array.isArray(req.body.permissions) ? req.body.permissions : [req.body.permissions]).filter((s:unknown): s is string => typeof s === 'string'));
      const approved = requested.filter(s => s === 'openid' || selection.has(s));
      const denied = requested.filter(s => !approved.includes(s));
      grant.addOIDCScope(approved.filter(s => ['openid','offline_access',...agentScopes].includes(s)).join(' '));
      grant.rejectOIDCScope(denied.join(' '));
      const missingClaims = details.prompt.details.missingOIDCClaims;
      if (Array.isArray(missingClaims)) grant.addOIDCClaims(missingClaims as string[]);
      grant.addResourceScope(mcpResource(), approved.filter(s => agentScopes.includes(s)).join(' '));
      grant.rejectResourceScope(mcpResource(), denied.filter(s => agentScopes.includes(s)).join(' '));
      const grantId = await grant.save();
      return complete(this.provider, { consent: { grantId } }, true);
    }
    const client = await this.provider.Client.find(String(details.params.client_id));
    const requested = new Set(String(details.params.scope ?? '').split(' '));
    const permissions = [
      ['vhouse:manage', t('Read and prepare changes only for your own projects and profile. Changes require your review on vhouse.', 'خواندن و آماده‌سازی تغییرات فقط برای پروژه‌ها و پروفایل خودتان. تغییرات در وی‌هاوس به تأیید شما نیاز دارند.')],
      ['offline_access', t('Keep the connection through a refresh token until you revoke it.', 'حفظ اتصال با توکن تمدید تا زمانی که دسترسی را لغو کنید.')],
    ].filter(([scope]) => requested.has(scope));
    return res.type('html').send(`<!doctype html><html lang="${fa?'fa':'en'}" dir="${fa?'rtl':'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${t('Connect your assistant','اتصال دستیار شما')} · vhouse</title><link rel="stylesheet" href="/mcp-consent.css"></head><body><main><a href="/mcp">vhouse</a><h1>${t('Connect your assistant','اتصال دستیار شما')}</h1><p>${escape(client?.clientName ?? details.params.client_id)}</p><p>${t('Account','حساب')}: <bdi>${escape(user.name)} (@${escape(user.handle)})</bdi></p><form method="post" action="${path}"><ul>${permissions.map(([scope,text])=>`<li><label>${details.prompt.name==='consent'?`<input type="checkbox" name="permissions" value="${scope}" ${scope==='vhouse:private'?'':'checked'}>`:''} ${text}</label></li>`).join('')}</ul><button name="decision" value="allow">${t(details.prompt.name==='login'?'Continue':'Allow connection',details.prompt.name==='login'?'ادامه':'اجازهٔ اتصال')}</button><button name="decision" value="deny">${t('Cancel','انصراف')}</button></form></main></body></html>`);
  }

  async verify(token: string) {
    const access = await this.provider.AccessToken.find(token);
    if (!access || access.isExpired || access.aud !== mcpResource() || !access.accountId || !access.grantId || !access.clientId) throw new UnauthorizedException();
    const grant = await this.provider.Grant.find(access.grantId);
    const user = await this.db.user.findUnique({ where: { id: access.accountId }, select: { id: true } });
    if (!grant || !user) throw new UnauthorizedException();
    return { userId: access.accountId, clientId: access.clientId, scopes: (access.scope ?? '').split(' '), expiresAt: access.exp! };
  }
}
