import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Auth, AuthController, profileUpdate } from './auth';
import { Database, makerSelect } from './database';
import { PostsController } from './community';
import { ProjectsController, projectOwnedBy } from './projects';
import { HubController, articleInput } from './hub';
import { SetupsController, setupInput } from './setups';
import { postInput, projectInput, read } from './validation';
import { publicOrigin } from './agent-oauth';
import type { Prisma } from './generated/prisma/client';

const id = z.string().min(1).max(120);
const active = z.boolean();
const text = z.string().trim().min(2).max(12000);
export const actionSchemas = {
  project: projectInput,
  project_update: z.object({ slug: id, project: projectInput }),
  post: postInput,
  reply: z.object({ postId: id, body: text.max(2000), parentId: id.nullable().optional() }),
  profile: profileUpdate,
  group: z.object({ slug: z.string().regex(/^[a-z0-9-]{2,100}$/), name: text.max(160), description: text.min(8).max(1000), kind: z.enum(['topic','peer']), capacity: z.number().int().min(2).max(200).default(50) }),
  group_post: z.object({ slug: id, title: text.max(160), body: text }),
  article: articleInput,
  setup: setupInput,
  message: z.object({ handle: z.string().min(3).max(32), body: text.max(4000) }),
  follow: z.object({ handle: id, active }),
  bookmark: z.object({ postId: id, active }),
  membership: z.object({ slug: id, active }),
  project_vote: z.object({ slug: id, voted: z.boolean() }),
  post_vote: z.object({ postId: id, active }),
  reply_vote: z.object({ replyId: id, active }),
  setup_vote: z.object({ setupId: id, voted: z.boolean() }),
  report: z.object({ postId: id, reason: text.min(4).max(1000) }),
} satisfies Record<string,z.ZodType>;
export type ActionKind = keyof typeof actionSchemas;
export const actionKind = z.enum(Object.keys(actionSchemas) as [ActionKind,...ActionKind[]]);
const canonical = (v: unknown): string => v && typeof v === 'object' ? Array.isArray(v) ? '['+v.map(canonical).join(',')+']' : '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}' : JSON.stringify(v);
const fingerprint = (kind: string, value: unknown) => createHash('sha256').update(kind+':'+canonical(value)).digest('hex');
const inputJson = (data: unknown) => JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;

@Injectable()
export class AgentActions {
  constructor(@Inject(Database) private readonly db: Database) {}

  validate(kind: ActionKind, payload: unknown) { read(actionSchemas[kind] as z.ZodType, payload); }

  async prepare(userId: string, clientId: string, kind: ActionKind, payload: unknown, key: string) {
    this.validate(kind, payload);
    // Validate ownership/role before staging as well as at confirmation.
    if (kind === 'article') {
      const user = await this.db.user.findUniqueOrThrow({ where: { id: userId }, select: { handle: true } });
      const admins = (process.env.COMMUNITY_ADMIN_HANDLES ?? (process.env.NODE_ENV === 'production' ? '' : 'community-editor')).split(',').map(s=>s.trim());
      if (!admins.includes(user.handle)) throw new ForbiddenException('Community editor access is required.');
    }
    if (kind === 'project_update' || (kind === 'post' && (payload as {kind:string}).kind === 'update')) {
      const slug = kind === 'project_update' ? (payload as {slug:string}).slug : (payload as {projectSlug:string}).projectSlug;
      if (!await this.db.project.findFirst({ where: { slug, ...projectOwnedBy(userId) }, select: { id: true } })) throw new ForbiddenException('Only project owners can prepare this change.');
    }
    const where = { userId_clientId_idempotencyKey: { userId, clientId, idempotencyKey: key } };
    const requestHash = fingerprint(kind,payload);
    const draft = await this.db.agentDraft.upsert({ where, update: {}, create: { userId, clientId, kind, payload: inputJson(payload), requestHash, idempotencyKey: key, expiresAt: new Date(Date.now()+7*86400000) } });
    if (draft.kind !== kind || (draft.requestHash || fingerprint(draft.kind,draft.payload)) !== requestHash) throw new ConflictException('This request key belongs to a different draft.');
    return { id: draft.id, status: draft.status, revision: draft.revision, reviewUrl: `${publicOrigin()}/mcp/drafts/${draft.id}`, expiresAt: draft.expiresAt, result: draft.result };
  }

  async confirm(userId: string, draftId: string, revision: number) {
    return this.db.$transaction(async tx => {
      const draft = await tx.agentDraft.findFirst({ where: { id: draftId, userId } });
      if (!draft) throw new NotFoundException();
      if (draft.status === 'published') return draft.result;
      if (draft.status !== 'pending' || draft.expiresAt <= new Date() || draft.revision !== revision) throw new ConflictException('The draft changed or expired. Refresh and review it again.');
      const claimed = await tx.agentDraft.updateMany({ where: { id: draftId, userId, status: 'pending', revision }, data: { status: 'publishing' } });
      if (!claimed.count) throw new ConflictException('The draft changed. Refresh and review it again.');
      // Existing controller behavior is reused within the SAME transaction as confirmation.
      const db = new Proxy(tx, { get(target, prop) { if (prop === '$transaction') return async (work: ((db: unknown)=>unknown) | Promise<unknown>[]) => typeof work === 'function' ? work(db) : Promise.all(work); return Reflect.get(target, prop); } }) as unknown as Database;
      const result = await this.execute(db, userId, draft.kind as ActionKind, draft.payload);
      const saved = inputJson(result ?? { ok:true });
      await tx.agentDraft.update({ where: { id: draftId }, data: { status: 'published', result: saved } });
      return saved;
    }, { timeout: 15000 });
  }

  private async execute(db: Database, userId: string, kind: ActionKind, payload: unknown) {
    const user = await db.user.findUniqueOrThrow({ where: { id:userId }, select: { id:true,...makerSelect } });
    const auth = Object.assign(Object.create(Auth.prototype) as Auth, { current: async () => user, require: async () => user });
    const req = {} as Request;
    const projects = new ProjectsController(db,auth), posts = new PostsController(db,auth), hub = new HubController(db,auth), setups = new SetupsController(db,auth);
    // The input is revalidated by each existing handler. No client-supplied owner ID is used.
    const data = payload as Record<string,unknown>;
    const target = (key:string) => read(id,data[key]);
    switch (kind) {
      case 'project': { const p = await projects.createForMaker(payload,user);return { url:`/projects/${p.slug}`,slug:p.slug }; }
      case 'project_update': { const p=await projects.update(target('slug'),data.project,req);return {url:`/projects/${p.slug}`,slug:p.slug}; }
      case 'post': {const p=await posts.create(payload,req);return {url:`/community/posts/${p.id}`,id:p.id};}
      case 'reply': {const r=await hub.reply(target('postId'),{body:data.body,parentId:data.parentId},req);return {url:`/community/posts/${r.postId}#reply-${r.id}`,id:r.id};}
      case 'profile': await new AuthController(db,auth).updateMe(payload,req);return {url:`/makers/${user.handle}`};
      case 'group': {const g=await hub.createGroup(payload,req);return {url:`/groups/${g.slug}`};}
      case 'group_post': {const p=await hub.groupPost(target('slug'),payload,req);return {url:`/community/posts/${p.id}`};}
      case 'article': {const a=await hub.saveArticle(payload,req);return {url:`/${a.kind==='blog'?'blog':'stories'}/${a.slug}`};}
      case 'setup': {const s=await setups.create(payload,req);return {url:`/setups/${s.id}`};}
      case 'message': await hub.sendMessage(payload,req);return {url:'/messages'};
      case 'follow': return hub.follow(target('handle'),{active:data.active},req);
      case 'bookmark': return hub.bookmark(target('postId'),{active:data.active},req);
      case 'membership': return hub.membership(target('slug'),{active:data.active},req);
      case 'project_vote': return projects.vote(target('slug'),{voted:data.voted},req);
      case 'post_vote': return hub.votePost(target('postId'),{active:data.active},req);
      case 'reply_vote': return hub.voteReply(target('replyId'),{active:data.active},req);
      case 'setup_vote': return setups.vote(target('setupId'),{voted:data.voted},req);
      case 'report': await hub.report(payload,req);return {ok:true};
      default: throw new BadRequestException('Unsupported action.');
    }
  }
}
