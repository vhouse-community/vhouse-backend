import {
  Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Post, Query, Req, Res, StreamableFile,
} from "@nestjs/common";
import type { Prisma } from "./generated/prisma/client";
import type { Request, Response } from "express";
import { Auth } from "./auth";
import { Database, makerSelect } from "./database";
import { formatProject, projectInclude, projectOwnedBy } from "./projects";
import { projectRepository, postInput, postKind, read, replyCursor, replyInput } from "./validation";

@Controller("makers")
export class MakersController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get()
  async list() {
    const makers = await this.database.user.findMany({
      select: { ...makerSelect, _count: { select: { projects: true, coOwnedProjects: true, posts: true } } },
      orderBy: { name: "asc" },
    });
    return makers.map(({ _count, ...maker }) => ({
      ...maker,
      projectCount: _count.projects + _count.coOwnedProjects,
      postCount: _count.posts,
    })).sort((a, b) => b.projectCount - a.projectCount);
  }

  @Get(":handle/avatar")
  async avatar(@Param("handle") handle: string, @Res({ passthrough: true }) response: Response) {
    const user = await this.database.user.findUnique({
      where: { handle },
      select: { avatarData: true, avatarMimeType: true },
    });
    if (!user?.avatarData || !user.avatarMimeType) throw new NotFoundException("این تصویر پیدا نشد.");
    response.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    return new StreamableFile(Buffer.from(user.avatarData), { type: user.avatarMimeType });
  }

  @Get(":handle")
  async one(@Param("handle") handle: string, @Req() request: Request) {
    const user = await this.auth.current(request);
    const maker = await this.database.user.findUnique({
      where: { handle },
      select: {
        ...makerSelect,
        id: true,
        posts: { where: { hidden: false }, include: postInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }] },
      },
    });
    if (!maker) throw new NotFoundException("این سازنده پیدا نشد.");
    const { id, posts, ...profile } = maker;
    const projects = await this.database.project.findMany({
      where: projectOwnedBy(id),
      include: projectInclude(user?.id),
      orderBy: { createdAt: "desc" },
    });
    return { ...profile, projects: projects.map(formatProject), posts: posts.map(formatPost) };
  }
}

const postInclude = {
  maker: { select: makerSelect },
  project: { select: { slug: true, name: true, category: true, art: true, stage: true, website: true, repositoryUrl: true } },
  _count: { select: { replies: true } },
} satisfies Prisma.PostInclude;

const replySelect = {
  id: true,
  body: true,
  createdAt: true,
  maker: { select: makerSelect },
} satisfies Prisma.ReplySelect;

const replyPageSize = 30;

function formatPost(post: Prisma.PostGetPayload<{ include: typeof postInclude }>) {
  return {
    id: post.id,
    kind: post.kind,
    topic: post.topic,
    title: post.title,
    body: post.body,
    createdAt: post.createdAt,
    maker: post.maker,
    projectSlug: post.project?.slug,
    project: post.project && {
      slug: post.project.slug, name: post.project.name, category: post.project.category, art: post.project.art,
      openSource: post.project.stage === "open_source",
      githubUrl: projectRepository(post.project.repositoryUrl, post.project.website),
    },
    replyCount: post._count.replies,
  };
}

@Controller("posts")
export class PostsController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get()
  async list(@Query("kind") rawKind?: string, @Query("projectSlug") projectSlug?: string) {
    const kind = rawKind === undefined ? undefined : read(postKind, rawKind);
    const posts = await this.database.post.findMany({
      where: {
        hidden: false,
        ...(kind === "help" ? { OR: [{ kind: "help" }, { kind: "discussion", topic: "help" }] } : { kind }),
        project: typeof projectSlug === "string" ? { slug: projectSlug } : undefined,
      },
      include: postInclude,
      orderBy: { createdAt: "desc" },
    });
    return posts.map(formatPost);
  }

  @Get(":id")
  async one(@Param("id") id: string) {
    const post = await this.database.post.findUnique({ where: { id, hidden: false }, include: postInclude });
    if (!post) throw new NotFoundException("این نوشته پیدا نشد.");
    return formatPost(post);
  }

  @Post()
  async create(@Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    const { projectSlug, ...content } = read(postInput, body);
    let projectId: string | undefined;
    if (projectSlug) {
      const project = await this.database.project.findUnique({
        where: { slug: projectSlug },
        select: {
          id: true, makerId: true,
          coOwners: { where: { id: user.id }, select: { id: true } },
        },
      });
      if (!project) throw new NotFoundException("این پروژه پیدا نشد.");
      if (content.kind === "update" && project.makerId !== user.id && !project.coOwners.length) {
        throw new ForbiddenException("فقط مالکان پروژه می‌توانند پیشرفت آن را ثبت کنند.");
      }
      projectId = project.id;
    }

    const post = await this.database.post.create({
      data: { ...content, makerId: user.id, projectId },
      include: postInclude,
    });
    const followers = await this.database.follow.findMany({ where: { followedId: user.id }, select: { followerId: true } });
    if (followers.length) await this.database.notification.createMany({ data: followers.map(f => ({ userId: f.followerId, text: `${user.name} published ${post.title}`, href: `/community/posts/${post.id}` })) });
    return formatPost(post);
  }

  @Get(":id/replies")
  async replies(@Param("id") postId: string, @Query("before") rawBefore?: string) {
    await this.requirePost(postId);
    const before = rawBefore === undefined ? undefined : read(replyCursor, rawBefore);
    const cursor = before && await this.database.reply.findUnique({
      where: { id: before, postId },
      select: { id: true, createdAt: true },
    });
    if (before && !cursor) throw new NotFoundException("این پاسخ پیدا نشد.");

    const replies = await this.database.reply.findMany({
      where: {
        postId,
        OR: cursor ? [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ] : undefined,
      },
      select: replySelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: replyPageSize + 1,
    });
    const items = replies.slice(0, replyPageSize);
    const nextCursor = replies.length > replyPageSize ? items.at(-1)?.id : undefined;
    return { items: items.reverse(), nextCursor: nextCursor ?? null };
  }

  @Post(":id/replies")
  async reply(@Param("id") postId: string, @Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    const content = read(replyInput, body);
    await this.requirePost(postId);
    return this.database.reply.create({
      data: { ...content, makerId: user.id, postId },
      select: replySelect,
    });
  }

  private async requirePost(id: string) {
    const post = await this.database.post.findUnique({ where: { id, hidden: false }, select: { id: true } });
    if (!post) throw new NotFoundException("این نوشته پیدا نشد.");
  }
}
