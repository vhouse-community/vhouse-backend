import { Controller, Get, Inject, Module, ServiceUnavailableException } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { json, type Application, type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { Auth, AuthController } from "./auth";
import { SocialAuthController } from "./social-auth";
import { AiCatalog, CatalogController } from "./catalog";
import { MakersController, PostsController } from "./community";
import { Database } from "./database";
import { DashboardController, ProjectsController } from "./projects";
import { SetupsController } from "./setups";
import { HubController } from "./hub";
import { McpController, mountMcp } from "./mcp";
import { AgentOAuth } from "./agent-oauth";
import { AgentActions } from "./agent-actions";
import { AgentApiKeys } from "./agent-api-keys";
import { limitWrites } from "./write-limits";

@Controller()
class HealthController {
  constructor(@Inject(Database) private readonly database: Database) {}

  @Get("health")
  async health() {
    try {
      await this.database.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException("پایگاه داده در دسترس نیست.");
    }
    return { status: "ok" };
  }
}

@Module({
  controllers: [
    McpController, HubController, AuthController, SocialAuthController, DashboardController, ProjectsController, MakersController, PostsController, SetupsController, CatalogController, HealthController,
  ],
  providers: [Auth, Database, AiCatalog, AgentOAuth, AgentActions, AgentApiKeys],
})
class AppModule {}

export async function createApp(logger: boolean = true) {
  const app = await NestFactory.create(AppModule, logger ? {} : { logger: false });
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  if (!Number.isInteger(hops) || hops < 0 || hops > 8) throw new Error("TRUST_PROXY_HOPS must be an integer from 0 to 8");
  const express = app.getHttpAdapter().getInstance() as Application;
  express.set("trust proxy", hops || false);
  const configuredOrigin = process.env.APP_ORIGIN ?? "http://localhost:3000";
  const allowed = new Set([new URL(configuredOrigin).origin]);

  if (configuredOrigin === "http://localhost:3000") {
    allowed.add("http://127.0.0.1:3000");
  } else if (configuredOrigin === "http://127.0.0.1:3000") {
    allowed.add("http://localhost:3000");
  }

  app.use(helmet());
  app.use(cookieParser());
  app.use((request: Request, response: Response, next: NextFunction) => {
    response.setHeader("Cache-Control", "no-store");
    const agentRoute = /^\/(mcp(?:\/|$)|oauth(?:\/|$)|\.well-known\/)/.test(request.path);
    const hostnames = new Set([new URL(configuredOrigin).hostname]);
    if (process.env.NODE_ENV !== 'production') { hostnames.add('localhost'); hostnames.add('127.0.0.1'); }
    if (agentRoute && !hostnames.has(request.hostname)) {
      response.status(403).json({ message: 'Unexpected server hostname.' });
      return;
    }
    const safeMethod = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    const origin = request.get("Origin");
    const fetchSite = request.get("Sec-Fetch-Site");
    const crossSite = fetchSite === "cross-site";
    const originAllowed = origin !== undefined && allowed.has(origin);
    const opaqueSameOrigin = origin === "null" && fetchSite === "same-origin";
    // An exact allowlisted Origin is the primary CSRF signal. Use Fetch Metadata
    // as a fallback when Origin is omitted or serialized as null by a same-origin form.
    if (!safeMethod && (origin !== undefined ? !originAllowed && !opaqueSameOrigin : crossSite)) {
      response.status(403).json({ statusCode: 403, message: "درخواست از نشانی دیگری ارسال شده است." });
      return;
    }
    next();
  });
  app.use(limitWrites());
  const projectBody = json({ limit: "4mb" });
  app.use((request: Request, response: Response, next: NextFunction) => {
    const uploads = (request.method === "POST" && /^\/(projects|mcp)\/?$/i.test(request.path))
      || (request.method === "PATCH" && /^\/(projects|agent\/drafts)\/[^/]+\/?$/i.test(request.path));
    if (uploads) projectBody(request, response, next);
    else next();
  });

  await app.get(AgentOAuth).mount(express);
  mountMcp(express, app.get(AgentOAuth), app.get(AgentActions), app.get(Database), app.get(AgentApiKeys));
  return app;
}
