import { randomBytes } from "node:crypto";
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param,
  Patch, Post, Req, Res, StreamableFile,
} from "@nestjs/common";
import type { Prisma } from "./generated/prisma/client";
import type { Request, Response } from "express";
import { z } from "zod";
import { Auth } from "./auth";
import { Database, isConflict, makerSelect } from "./database";
import { cookieOptions, newToken, readToken, tokenHash, visitorCookie, visitorDuration } from "./identity";
import { shiftDay, tehranDay } from "./time";
import { eventInput, projectInput, projectRepository, read, voteInput } from "./validation";

export function projectOwnedBy(userId: string): Prisma.ProjectWhereInput {
  return { OR: [{ makerId: userId }, { coOwners: { some: { id: userId } } }] };
}

export function projectInclude(userId: string | undefined) {
  return {
    maker: { select: makerSelect },
    coOwners: { select: makerSelect, orderBy: { handle: "asc" } },
    images: { select: { id: true, kind: true }, orderBy: [{ position: "asc" }, { id: "asc" }] },
    _count: { select: { votes: true } },
    votes: { where: { userId: userId ?? "" }, select: { userId: true } },
  } satisfies Prisma.ProjectInclude;
}

export function formatProject(project: Prisma.ProjectGetPayload<{ include: ReturnType<typeof projectInclude> }>) {
  return {
    slug: project.slug,
    name: project.name,
    tagline: project.tagline,
    businessModel: project.businessModel,
    monthlyRevenue: project.monthlyRevenue,
    revenueCurrency: project.revenueCurrency,
    monthlyEstimates: project.monthlyEstimates ?? [],
    businessCategory: project.businessCategory,
    updatedAt: project.updatedAt,
    description: project.description,
    category: project.category,
    kind: project.kind,
    stage: project.stage === "open_source" ? "open-source" : project.stage,
    website: project.website,
    repositoryUrl: project.repositoryUrl,
    githubUrl: projectRepository(project.repositoryUrl, project.website),
    links: project.links as { url: string; label: string }[],
    tags: project.tags as string[],
    aiStack: project.aiStack,
    images: project.images.map(({ id, kind }) => ({ id, kind, url: `/api/projects/${encodeURIComponent(project.slug)}/images/${id}` })),
    art: project.art,
    createdAt: project.createdAt,
    maker: project.maker,
    owners: [project.maker, ...project.coOwners],
    votes: project.demoVotes + project._count.votes,
    voted: project.votes.length > 0,
  };
}

function requireProjectImage(images: readonly { kind?: string | null }[]) {
  if (!images.some(({ kind }) => kind !== "icon")) throw new BadRequestException("Add at least one project image before saving.");
}

type ProjectInput = z.infer<typeof projectInput>;

function projectFields(input: Omit<ProjectInput, "images" | "coOwnerHandles">, kind: string | null | undefined = input.kind) {
  return {
    ...input,
    stage: input.stage === "open-source" ? ("open_source" as const) : input.stage,
    art: kind === "game" ? "pixel" :
      { dev: "code", productivity: "workspace", design: "pixel", ai: "code", other: "workspace" }[input.category],
  };
}

function newSlug(name: string) {
  const prefix = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 55);
  return `${prefix || "project"}-${randomBytes(8).toString("hex")}`;
}

@Controller("projects")
export class ProjectsController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get()
  async list(@Req() request: Request) {
    const user = await this.auth.current(request);
    const projects = await this.database.project.findMany({
      include: projectInclude(user?.id),
      orderBy: { createdAt: "desc" },
    });
    return projects.map(formatProject);
  }

  @Get(":slug")
  async one(@Param("slug") slug: string, @Req() request: Request) {
    const user = await this.auth.current(request);
    const project = await this.database.project.findUnique({
      where: { slug },
      include: projectInclude(user?.id),
    });
    if (!project) throw new NotFoundException("این پروژه پیدا نشد.");
    return formatProject(project);
  }

  @Get(":slug/images/:id")
  async image(@Param("slug") slug: string, @Param("id") id: string, @Res({ passthrough: true }) response: Response) {
    const image = await this.database.projectImage.findFirst({
      where: { id, project: { slug } }, select: { data: true, mimeType: true },
    });
    if (!image) throw new NotFoundException("این تصویر پیدا نشد.");
    response.setHeader("Cache-Control", "public, max-age=300");
    return new StreamableFile(Buffer.from(image.data), { type: image.mimeType });
  }

  @Post()
  async create(@Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    return this.createForMaker(body, user);
  }

  async createForMaker(body: unknown, user: { id: string; handle: string }) {
    const { images = [], coOwnerHandles, ...input } = read(projectInput, body);
    requireProjectImage(images);
    const create = images.map((image, position) => {
      if ("id" in image) throw new BadRequestException("برای پروژه تازه باید تصویر جدید اضافه کنی.");
      return { ...image, position };
    });
    const fields = projectFields(input);
    const coOwners = await this.resolveCoOwners(coOwnerHandles, user.handle);
    const project = await this.database.project.create({
      data: {
        ...fields,
        slug: newSlug(fields.name),
        maker: { connect: { id: user.id } },
        coOwners: { connect: coOwners },
        images: { create },
      },
      include: projectInclude(user.id),
    });
    return formatProject(project);
  }

  @Patch(":slug")
  async update(@Param("slug") slug: string, @Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    const { images, coOwnerHandles, ...input } = read(projectInput, body);
    const existing = await this.database.project.findUnique({
      where: { slug },
      select: {
        id: true, makerId: true, kind: true, images: { select: { id: true, kind: true } },
        coOwners: { where: { id: user.id }, select: { id: true } },
      },
    });
    if (!existing) throw new NotFoundException("این پروژه پیدا نشد.");
    const isPrimaryOwner = existing.makerId === user.id;
    if (!isPrimaryOwner && !existing.coOwners.length) {
      throw new ForbiddenException("فقط مالکان پروژه می‌توانند آن را ویرایش کنند.");
    }
    if (!isPrimaryOwner && coOwnerHandles !== undefined) {
      throw new ForbiddenException("فقط مالک اصلی می‌تواند فهرست هم‌مالکان را تغییر دهد.");
    }

    requireProjectImage(images ?? existing.images);
    const coOwners = coOwnerHandles === undefined ? undefined : await this.resolveCoOwners(coOwnerHandles, user.handle);

    const keep = images?.flatMap((image) => "id" in image ? [image.id] : []) ?? [];
    if (new Set(keep).size !== keep.length || keep.some((id) => !existing.images.some((image) => image.id === id))) {
      throw new BadRequestException("تصویر انتخاب‌شده متعلق به این پروژه نیست یا تکراری است.");
    }

    const project = await this.database.project.update({
      where: { id: existing.id, AND: projectOwnedBy(user.id) },
      data: {
        ...projectFields(input, input.kind === undefined ? existing.kind : input.kind),
        coOwners: coOwners && { set: coOwners },
        images: images && {
          deleteMany: { id: { notIn: keep } },
          update: images.flatMap((image, position) => "id" in image ? [{ where: { id: image.id }, data: { position, kind: image.kind } }] : []),
          create: images.flatMap((image, position) => "id" in image ? [] : [{ ...image, position }]),
        },
      },
      include: projectInclude(user.id),
    }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "P2025") {
        throw new BadRequestException("پروژه یا دسترسی شما تغییر کرده است. صفحه را تازه کنید.");
      }
      throw error;
    });
    return formatProject(project);
  }

  @Delete(":slug")
  async remove(@Param("slug") slug: string, @Req() request: Request) {
    const user = await this.auth.require(request);
    const project = await this.database.project.findFirst({
      where: { slug, makerId: user.id },
      select: { id: true, slug: true },
    });
    if (!project) throw new NotFoundException("Only the primary owner can delete this project.");
    await this.database.project.delete({ where: { id: project.id } });
    return { slug: project.slug, deleted: true };
  }

  @Post(":slug/vote")
  @HttpCode(200)
  async vote(@Param("slug") slug: string, @Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    const { voted } = read(voteInput, body);
    const project = await this.findProject(slug);
    const vote = { projectId: project.id, userId: user.id };
    if (voted) {
      try {
        await this.database.vote.create({ data: vote });
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    } else {
      await this.database.vote.deleteMany({ where: vote });
    }

    const votes = await this.database.vote.count({ where: { projectId: project.id } });
    return { voted, votes: votes + project.demoVotes };
  }

  @Post(":slug/event")
  @HttpCode(204)
  async event(
    @Param("slug") slug: string, @Body() body: unknown, @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { kind } = read(eventInput, body);
    const project = await this.findProject(slug);
    let visitor = readToken(request.cookies?.[visitorCookie]);
    if (!visitor) {
      visitor = newToken();
      response.cookie(visitorCookie, visitor, { ...cookieOptions(), maxAge: visitorDuration });
    }
    try {
      await this.database.event.create({
        data: { projectId: project.id, kind, viewerHash: tokenHash(visitor), day: tehranDay() },
      });
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }

  private async resolveCoOwners(handles: string[] = [], primaryHandle: string) {
    const requested = handles.filter((handle) => handle !== primaryHandle);
    if (!requested.length) return [];

    const users = await this.database.user.findMany({
      where: { handle: { in: requested } },
      select: { id: true, handle: true },
    });
    const found = new Set(users.map((user) => user.handle));
    const missing = requested.filter((handle) => !found.has(handle));
    if (missing.length) {
      throw new BadRequestException(`این نام‌های کاربری پیدا نشدند: ${missing.map((handle) => `@${handle}`).join("، ")}`);
    }
    return users.map(({ id }) => ({ id }));
  }

  private async findProject(slug: string) {
    const project = await this.database.project.findUnique({
      where: { slug },
      select: { id: true, demoVotes: true },
    });
    if (!project) throw new NotFoundException("این پروژه پیدا نشد.");
    return project;
  }
}

@Controller("dashboard")
export class DashboardController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get()
  async index(@Req() request: Request) {
    const user = await this.auth.require(request);
    const today = tehranDay();
    const days = Array.from({ length: 30 }, (_, index) => shiftDay(today, index - 29));
    const byProject = new Map<string, Map<string, { views: number; clicks: number }>>();
    const aggregate = {
      by: ["projectId", "day", "kind"],
      where: { project: projectOwnedBy(user.id), day: { gte: days[0], lte: today } },
      _count: { _all: true },
    } satisfies Prisma.EventGroupByArgs;
    const [projects, counts] = await this.database.$transaction([
      this.database.project.findMany({
        where: projectOwnedBy(user.id),
        include: projectInclude(user.id),
        orderBy: { createdAt: "desc" },
      }),
      this.database.event.groupBy(aggregate),
    ]);

    for (const row of counts) {
      const daily = byProject.get(row.projectId) ?? new Map<string, { views: number; clicks: number }>();
      const count = daily.get(row.day) ?? { views: 0, clicks: 0 };
      count[row.kind === "view" ? "views" : "clicks"] = row._count._all;
      daily.set(row.day, count);
      byProject.set(row.projectId, daily);
    }
    return projects.map((project) => {
      const daily = byProject.get(project.id);
      let views = 0;
      let clicks = 0;
      const series = days.map((day) => {
        const count = daily?.get(day) ?? { views: 0, clicks: 0 };
        views += count.views;
        clicks += count.clicks;
        return { day, ...count };
      });
      return { ...formatProject(project), views, clicks, series };
    });
  }
}
