import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Auth, AuthController, profileUpdate } from './auth';
import { Database, makerSelect } from './database';
import { ProjectsController, projectOwnedBy } from './projects';
import { newProjectImage, projectInput, read } from './validation';
import { publicOrigin } from './agent-oauth';
import { fallbackHarnesses, fallbackModels } from './catalog';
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

export const draftImageInput = z.object({
  draftId: id.describe('The draft ID from the vhouse review link or prepare_project result.'),
  images: z.array(newProjectImage).min(1).max(5),
});
type DraftImageUpload = z.infer<typeof draftImageInput>;
type StoredDraftImage = { id: string; kind?: string | null } | { data: string; kind?: string | null };

type ProjectPreparation = { clientName?: string; model?: string };

function suggestedAiStack({ clientName, model }: ProjectPreparation) {
  const name = clientName?.trim().toLowerCase();
  const harness = name && fallbackHarnesses.find(tool => tool.name.toLowerCase() === name || tool.id === name);
  const stack = harness ? [{ id: harness.id, name: harness.name, kind: 'harness' as const }] : [];
  if (!model) return stack;
  const search = model.toLowerCase();
  const known = fallbackModels.find(tool => tool.id.toLowerCase() === search || tool.name.toLowerCase() === search);
  return [...stack, {
    id: known?.id ?? `custom/model/${search.replace(/\s+/g, '-')}`,
    name: known?.name ?? model,
    kind: 'model' as const,
  }];
}

@Injectable()
export class AgentActions {
  constructor(@Inject(Database) private readonly db: Database) {}

  validate(kind: ActionKind, payload: unknown) { read(actionSchemas[kind] as z.ZodType, payload); }

  async prepare(userId: string, clientId: string, kind: ActionKind, payload: unknown, key: string, preparation?: ProjectPreparation) {
    this.validate(kind, payload);
    let storedPayload = payload;
    if (kind === 'project' && preparation) {
      const project = payload as Record<string, unknown>;
      if (project.aiStack === undefined) {
        const aiStack = suggestedAiStack(preparation);
        if (aiStack.length) storedPayload = { ...project, aiStack };
      }
    }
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
    const requestHash = fingerprint(kind, preparation?.model ? { payload, model: preparation.model } : payload);
    const draft = await this.db.agentDraft.upsert({ where, update: {}, create: { userId, clientId, kind, payload: inputJson(storedPayload), requestHash, idempotencyKey: key, expiresAt: new Date(Date.now()+7*86400000) } });
    if (draft.kind !== kind || (draft.requestHash || fingerprint(draft.kind,draft.payload)) !== requestHash) throw new ConflictException('This request key belongs to a different draft.');
    const result = {
      id: draft.id,
      status: draft.status,
      revision: draft.revision,
      reviewUrl: `${publicOrigin()}/mcp/drafts/${draft.id}`,
      expiresAt: draft.expiresAt,
      result: draft.result,
    };
    if (kind !== 'project') return result;
    const { images } = draft.payload as { images?: unknown[] };
    return { ...result, imageCount: images?.length ?? 0 };
  }

  async attachProjectImages(userId: string, { draftId, images }: DraftImageUpload) {
    const draft = await this.db.agentDraft.findFirst({
      where: { id: draftId, userId, kind: { in: ['project', 'project_update'] } },
    });
    if (!draft) throw new NotFoundException('Project draft not found.');
    if (draft.status !== 'pending' || draft.expiresAt <= new Date()) {
      throw new ConflictException('Only a pending project draft can receive images.');
    }

    const payload = draft.payload as Record<string, unknown>;
    const isUpdate = draft.kind === 'project_update';
    const project = isUpdate ? payload.project as Record<string, unknown> : payload;
    let currentImages = project.images as StoredDraftImage[] | undefined;
    if (isUpdate && currentImages === undefined) {
      const currentProject = await this.db.project.findFirst({
        where: { slug: read(id, payload.slug), ...projectOwnedBy(userId) },
        select: { images: { select: { id: true, kind: true }, orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
      });
      if (!currentProject) throw new NotFoundException('Project not found.');
      currentImages = currentProject.images;
    }
    const updatedImages = [...(currentImages ?? [])];
    for (const { data, kind } of images) {
      const encoded = data.data.toString('base64');
      if (updatedImages.some(image => 'data' in image && image.data === encoded && (image.kind ?? null) === (kind ?? null))) continue;
      const image = { data: encoded, kind };
      if (kind === 'cover') updatedImages.unshift(image);
      else updatedImages.push(image);
    }
    const reviewUrl = `${publicOrigin()}/mcp/drafts/${draft.id}`;
    const imageCount = updatedImages.length;
    if (imageCount === (currentImages?.length ?? 0)) return { id: draft.id, revision: draft.revision, imageCount, reviewUrl };

    const updatedProject = { ...project, images: updatedImages };
    const updatedPayload = isUpdate ? { ...payload, project: updatedProject } : updatedProject;
    this.validate(read(actionKind, draft.kind), updatedPayload);
    const changed = await this.db.agentDraft.updateMany({
      where: { id: draft.id, userId, status: 'pending', revision: draft.revision, expiresAt: { gt: new Date() } },
      data: { payload: inputJson(updatedPayload), revision: { increment: 1 } },
    });
    if (!changed.count) throw new ConflictException('The draft changed. Retry with the latest draft.');
    return { id: draft.id, revision: draft.revision + 1, imageCount, reviewUrl };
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
