import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaPg } from "@prisma/adapter-pg";
import { databaseUrl } from "./database-url";
import { Prisma, PrismaClient } from "./generated/prisma/client";

function databaseAdapter(url: string) {
  if (/^postgres(?:ql)?:\/\//.test(url)) {
    return new PrismaPg({ connectionString: url, connectionTimeoutMillis: 15_000 });
  }
  if (!url.startsWith("file:")) {
    throw new Error("DATABASE_URL must point to a SQLite file or PostgreSQL database.");
  }

  return new PrismaBetterSqlite3({ url }, { timestampFormat: "unixepoch-ms" });
}

@Injectable()
export class Database extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ adapter: databaseAdapter(databaseUrl()) });
  }

  onModuleInit() {
    return this.$connect();
  }

  onModuleDestroy() {
    return this.$disconnect();
  }
}

export function isConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export const makerSelect = {
  name: true,
  handle: true,
  bio: true,
  skills: true,
  lookingFor: true,
  availability: true,
  contactUrl: true,
  socialLinks: true,
  aiStack: true,
  avatarMimeType: true,
} satisfies Prisma.UserSelect;
