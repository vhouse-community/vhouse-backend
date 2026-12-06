import { BadRequestException, Body, Controller, Get, Inject, NotFoundException, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Auth } from "./auth";
import { Database, makerSelect } from "./database";
import { Prisma, SetupCategory } from "./generated/prisma/client";
import { isGitHubRepository, read, voteInput } from "./validation";

const setupCategory = z.enum(SetupCategory);
const setupId = z.cuid();
const webLink = z.string().trim().max(2048).refine((value) => {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}, "Enter a full HTTP or HTTPS link.");
const repositoryLink = z.string().trim().max(2048).refine(isGitHubRepository, "Enter a GitHub repository link.");

export const setupInput = z.object({
  category: setupCategory,
  title: z.string().trim().min(4).max(100),
  summary: z.string().trim().min(12).max(220),
  workflow: z.string().trim().min(20).max(6000),
  tools: z.string().trim().max(800).default(""),
  prompt: z.string().trim().max(4000).default(""),
  outcome: z.string().trim().max(1000).default(""),
  outputUrl: webLink.or(z.literal("")).default(""),
  repositoryUrl: repositoryLink.or(z.literal("")).default(""),
  links: z.array(z.object({
    url: webLink,
    label: z.string().trim().max(80).default(""),
  })).max(4).default([]),
});
const order = z.enum(["top", "latest"]);
const pageSize = 20;

const cursorSchema = z.object({
  id: setupId,
  createdAt: z.iso.datetime(),
  votes: z.number().int().nonnegative(),
  sort: order,
  category: setupCategory.optional(),
});

function decodeCursor(value: unknown) {
  const token = read(z.string().max(400).regex(/^[a-zA-Z0-9_-]+$/), value);
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new BadRequestException("Invalid setups cursor.");
  }
  return read(cursorSchema, decoded);
}

function summarySelect(userId?: string) {
  return {
    id: true,
    category: true,
    title: true,
    summary: true,
    outputUrl: true,
    repositoryUrl: true,
    createdAt: true,
    voteCount: true,
    maker: { select: makerSelect },
    votes: { where: { userId: userId ?? "" }, select: { userId: true } },
  } satisfies Prisma.SetupSelect;
}

function formatSetup<T extends { voteCount: number; votes: unknown[] }>({ voteCount, votes, ...setup }: T) {
  return { ...setup, votes: voteCount, voted: votes.length > 0 };
}

@Controller("setups")
export class SetupsController {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get()
  async list(
    @Req() request: Request,
    @Query("category") rawCategory?: string,
    @Query("sort") rawSort?: string,
    @Query("after") after?: string,
  ) {
    const category = read(setupCategory.optional(), rawCategory);
    const sort = read(order.default("top"), rawSort);
    const cursor = after === undefined ? undefined : decodeCursor(after);
    if (cursor && (cursor.sort !== sort || cursor.category !== category)) {
      throw new BadRequestException("This cursor belongs to a different setup feed.");
    }

    const user = await this.auth.current(request);
    const orderBy: Prisma.SetupOrderByWithRelationInput[] = [
      { createdAt: "desc" }, { id: "desc" },
    ];
    if (sort === "top") orderBy.unshift({ voteCount: "desc" });

    let boundary: Prisma.SetupWhereInput | undefined;
    if (cursor) {
      const createdAt = new Date(cursor.createdAt);
      const older = { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: cursor.id } }] };
      boundary = sort === "latest" ? older : {
        OR: [{ voteCount: { lt: cursor.votes } }, { voteCount: cursor.votes, ...older }],
      };
    }

    const rows = await this.database.setup.findMany({
      where: { category, ...boundary },
      select: summarySelect(user?.id),
      orderBy,
      take: pageSize + 1,
    });
    const items = rows.slice(0, pageSize).map(formatSetup);
    const last = rows[pageSize - 1];
    const nextCursor = rows.length > pageSize ? Buffer.from(JSON.stringify({
      id: last.id,
      votes: last.voteCount,
      createdAt: last.createdAt,
      sort,
      category,
    })).toString("base64url") : null;
    return { items, nextCursor };
  }

  @Get(":id")
  async one(@Param("id") rawId: string, @Req() request: Request) {
    if (!setupId.safeParse(rawId).success) throw new NotFoundException("Setup not found.");
    const id = rawId;
    const user = await this.auth.current(request);
    const setup = await this.database.setup.findUnique({
      where: { id },
      select: { ...summarySelect(user?.id), workflow: true, tools: true, prompt: true, outcome: true, links: true },
    });
    if (!setup) throw new NotFoundException("Setup not found.");
    return formatSetup(setup);
  }

  @Post()
  async create(@Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    const setup = await this.database.setup.create({
      data: { ...read(setupInput, body), makerId: user.id },
      select: { id: true },
    });
    return setup;
  }

  @Put(":id/vote")
  async vote(@Param("id") rawId: string, @Body() body: unknown, @Req() request: Request) {
    const user = await this.auth.require(request);
    if (!setupId.safeParse(rawId).success) throw new NotFoundException("Setup not found.");
    const id = rawId;
    const { voted } = read(voteInput, body);
    const key = { setupId: id, userId: user.id };

    try {
      return await this.database.$transaction(async (tx) => {
        // Acquire the setup write lock before reading vote state on either database.
        const current = await tx.setup.update({
          where: { id },
          data: { voteCount: { increment: 0 } },
          select: { voteCount: true },
        });
        const existing = await tx.setupVote.findUnique({
          where: { setupId_userId: key },
          select: { userId: true },
        });
        if (Boolean(existing) === voted) return { voted, votes: current.voteCount };

        if (voted) await tx.setupVote.create({ data: key });
        else await tx.setupVote.delete({ where: { setupId_userId: key } });

        const setup = await tx.setup.update({
          where: { id },
          data: { voteCount: { increment: voted ? 1 : -1 } },
          select: { voteCount: true },
        });
        return { voted, votes: setup.voteCount };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new NotFoundException("Setup not found.");
      }
      throw error;
    }
  }
}
