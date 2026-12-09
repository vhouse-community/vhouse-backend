import type { RequestHandler } from "express";

const windowMs = 60_000;
const maxTrackedClients = 20_000;

const quotas = { auth: 12, content: 60, event: 180 };

type Window = { used: number; expires: number };

export function limitWrites(now: () => number = Date.now): RequestHandler {
  const windows = new Map<string, Window>();
  let nextCleanup = 0;

  return (request, response, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return next();

    const path = request.path.toLowerCase().replace(/\/$/, "");
    const bucket = /^\/auth\/(login|register(?:\/(?:resend|verify))?)$/.test(path) ? "auth" :
      /^\/projects\/[^/]+\/event$/.test(path) ? "event" : "content";
    const key = `${bucket}:${request.ip ?? "unknown"}`;
    const at = now();

    if (at >= nextCleanup) {
      for (const [entry, value] of windows) {
        if (value.expires <= at) windows.delete(entry);
      }
      nextCleanup = at + windowMs;
    }

    const aggregate = windows.get(key);
    if ((!aggregate && windows.size >= maxTrackedClients) ||
        (aggregate && aggregate.expires > at && aggregate.used >= quotas[bucket])) {
      const remaining = aggregate ? Math.max(1, Math.ceil((aggregate.expires - at) / 1000)) : 60;
      response.setHeader("Retry-After", String(remaining));
      response.status(429).json({ statusCode: 429, message: "درخواست‌های زیادی فرستادی. کمی صبر کن و دوباره امتحان کن." });
      return;
    }

    if (!aggregate || aggregate.expires <= at) windows.set(key, { used: 1, expires: at + windowMs });
    else aggregate.used++;
    next();
  };
}
