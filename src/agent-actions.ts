import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Auth, AuthController, profileUpdate } from './auth';
import { Database, makerSelect } from './database';
import { ProjectsController, projectOwnedBy } from './projects';
import { projectInput, read } from './validation';
import { publicOrigin } from './agent-oauth';
import type { Prisma } from './generated/prisma/client';

const id = z.string().min(1).max(120);
export const actionSchemas = {
  project: projectInput,
  project_update: z.object({ slug: id, project: projectInput }),
  project_delete: z.object({ slug: id }),
  profile: profileUpdate,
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
    let storedPayload = payload;
    if (kind === 'project_update' || kind === 'project_delete') {
      const slug = (payload as {slug:string}).slug;
      const project = await this.db.project.findFirst({
        where: { slug, ...projectOwnedBy(userId) },
        select: { name: true, makerId: true },
      });
      if (!project) throw new ForbiddenException('Only project owners can prepare this change.');
      if (kind === 'project_delete') {
        if (project.makerId !== userId) throw new ForbiddenException('Only the primary project owner can delete it.');
        storedPayload = { slug, name: project.name };
      }
    }
    const where = { userId_clientId_idempotencyKey: { userId, clientId, idempotencyKey: key } };
    const requestHash = fingerprint(kind,payload);
    const draft = await this.db.agentDraft.upsert({ where, update: {}, create: { userId, clientId, kind, payload: inputJson(storedPayload), requestHash, idempotencyKey: key, expiresAt: new Date(Date.now()+7*86400000) } });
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
    const projects = new ProjectsController(db,auth);
    // The input is revalidated by each existing handler. No client-supplied owner ID is used.
    const data = payload as Record<string,unknown>;
    const target = (key:string) => read(id,data[key]);
    switch (kind) {
      case 'project': { const p = await projects.createForMaker(payload,user);return { url:`/projects/${p.slug}`,slug:p.slug }; }
      case 'project_update': { const p=await projects.update(target('slug'),data.project,req);return {url:`/projects/${p.slug}`,slug:p.slug}; }
      case 'project_delete': {
        const slug=target('slug');
        const current=await db.project.findFirst({where:{slug,makerId:user.id},select:{name:true}});
        if(!current||current.name!==data.name)throw new ConflictException('The project changed after this deletion was prepared. Prepare it again.');
        const result=await projects.remove(slug,req);return {url:'/dashboard',slug:result.slug,deleted:true};
      }
      case 'profile': await new AuthController(db,auth).updateMe(payload,req);return {url:`/makers/${user.handle}`};
      default: throw new BadRequestException('Unsupported action.');
    }
  }
}
