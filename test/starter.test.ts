import "reflect-metadata";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app";
import { Database } from "../src/database";
import { shiftDay, tehranDay, tehranWeekStart } from "../src/time";
import { registerAccount, verificationMailbox } from "./auth-helpers";

const owner = {
  email: "owner@example.com",
  password: "example-passphrase",
  name: "سازنده اول",
  handle: "owner",
};

const project = {
  name: "Example Project",
  tagline: "به تیم سازنده کمک می‌کند.",
  description: "این پروژه برای تست رابط برنامه‌نویسی ساخته شده است.",
  category: "dev",
  stage: "open-source",
  website: "https://example.com",
  tags: ["TypeScript"],
};

test("maker collaboration profiles and ideas without product links", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "vhouse-starter-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  process.env.DATABASE_URL = `file:${join(directory, "test.db")}`;
  process.env.APP_ORIGIN = "http://localhost:3000";
  process.env.COOKIE_SECURE = "false";
  await writeFile(join(directory, "test.db"), "");
  execFileSync(process.platform === "win32" ? "prisma.cmd" : "prisma", ["db", "push"], { stdio: "pipe" });
  const app = await createApp(false);
  t.after(() => app.close());
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  function request(path: string, method = "GET", body?: object, session?: string) {
    const headers = new Headers();
    if (session) headers.set("Cookie", session);
    if (body) headers.set("Content-Type", "application/json");
    return fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  }
  const ownerCookie = await registerAccount(verificationMailbox(t), (path, body) => request(path, "POST", body), owner);
  const collaboration = { skills: "TypeScript, طراحی", lookingFor: "A designer to test an idea", availability: "open", contactUrl: "https://example.com/contact" };
  assert.equal((await request("/auth/me", "PATCH", collaboration)).status, 401);
  assert.equal((await request("/auth/me", "PATCH", { contactUrl: "javascript:alert(1)" }, ownerCookie)).status, 400);
  assert.equal((await request("/auth/me", "PATCH", { contactUrl: "https://name:secret@example.com" }, ownerCookie)).status, 400);
  assert.equal((await request("/auth/me", "PATCH", { availability: "anything" }, ownerCookie)).status, 400);
  assert.equal((await request("/auth/me", "PATCH", { skills: "a".repeat(201) }, ownerCookie)).status, 400);
  const socialLinks = {
    github: "https://github.com/maker", linkedin: "https://www.linkedin.com/in/maker",
    x: "https://x.com/maker", telegram: "https://t.me/maker",
  };
  assert.deepEqual((await (await request(`/makers/${owner.handle}`)).json()).socialLinks, {});
  assert.equal((await request("/auth/me", "PATCH", { socialLinks })).status, 401);
  for (const github of ["javascript:alert(1)", "http://github.com/me", "https://github.com.evil.test/me",
    "https://user@github.com/me", socialLinks.x, "https://github.com:9090/me"]) {
    assert.equal((await request("/auth/me", "PATCH", { socialLinks: { github } }, ownerCookie)).status, 400);
  }
  assert.equal((await request("/auth/me", "PATCH", { socialLinks }, ownerCookie)).status, 200);
  const profileChange = await request("/auth/me", "PATCH", collaboration, ownerCookie);
  assert.equal(profileChange.status, 200);
  assert.equal((await profileChange.json()).contactUrl, collaboration.contactUrl);
  const stack = [
    { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", kind: "model" },
    { id: "harness/codex", name: "Codex", kind: "harness" },
    { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", kind: "model" },
  ];
  const stackChange = await request("/auth/me", "PATCH", { aiStack: stack }, ownerCookie);
  assert.equal(stackChange.status, 200);
  assert.deepEqual((await stackChange.json()).aiStack, stack.slice(0, 2));
  assert.equal((await request("/auth/me", "PATCH", { aiStack: [{ id: "x", name: "Bad", kind: "framework" }] }, ownerCookie)).status, 400);
  assert.equal((await request("/auth/me", "PATCH", { aiStack: Array.from({ length: 13 }, (_, index) => ({ id: `custom/${index}`, name: `Tool ${index}`, kind: "other" })) }, ownerCookie)).status, 400);
  const publicMaker = await (await request(`/makers/${owner.handle}`)).json();
  assert.deepEqual(publicMaker.socialLinks, socialLinks);
  const clearedLinks = await request("/auth/me", "PATCH", { socialLinks: {} }, ownerCookie);
  assert.equal((await clearedLinks.json()).contactUrl, collaboration.contactUrl);
  assert.deepEqual((await (await request(`/makers/${owner.handle}`)).json()).socialLinks, {});
  assert.equal(publicMaker.skills, collaboration.skills);
  assert.equal(publicMaker.availability, "open");
  assert.deepEqual(publicMaker.aiStack, stack.slice(0, 2));
  assert.equal(Object.hasOwn(publicMaker, "email"), false);
  assert.equal((await request("/auth/me", "PATCH", { contactUrl: "" }, ownerCookie)).status, 200);
  assert.equal((await (await request(`/makers/${owner.handle}`)).json()).contactUrl, "");
  assert.equal((await request("/auth/me", "PATCH", { handle: "Bad Handle" }, ownerCookie)).status, 400);
  const renamed = await request("/auth/me", "PATCH", { handle: "Owner-Renamed" }, ownerCookie);
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).handle, "owner-renamed");
  assert.equal((await request("/makers/owner-renamed")).status, 200);
  assert.equal((await request("/auth/me", "PATCH", { handle: owner.handle }, ownerCookie)).status, 200);
  const notAnImage = Buffer.from("<svg/>").toString("base64");
  assert.equal((await request("/auth/me", "PATCH", { avatar: { data: notAnImage } }, ownerCookie)).status, 400);
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]).toString("base64");
  const withPhoto = await request("/auth/me", "PATCH", { avatar: { data: photo } }, ownerCookie);
  assert.equal(withPhoto.status, 200);
  assert.equal((await withPhoto.json()).avatarMimeType, "image/jpeg");
  const photoResponse = await request(`/makers/${owner.handle}/avatar`);
  assert.equal(photoResponse.status, 200);
  assert.match(photoResponse.headers.get("content-type") ?? "", /^image\/jpeg/);
  const cleared = await request("/auth/me", "PATCH", { avatar: null }, ownerCookie);
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).avatarMimeType, null);
  assert.equal((await request(`/makers/${owner.handle}/avatar`)).status, 404);
  assert.equal((await request("/projects", "POST", project, ownerCookie)).status, 400);
  assert.equal((await request("/projects", "POST", { ...project, images: [] }, ownerCookie)).status, 400);
  const images = [{ data: photo }];
  for (const stage of ["idea", "building"]) {
    const idea = await request("/projects", "POST", { ...project, images, stage, website: "" }, ownerCookie);
    assert.equal(idea.status, 201);
    const draft = await idea.json();
    assert.equal(draft.website, "");
    await app.get(Database).project.delete({ where: { slug: draft.slug } });
  }
  const noLink = await request("/projects", "POST", { ...project, images, stage: "idea", website: undefined }, ownerCookie);
  assert.equal(noLink.status, 201);
  await app.get(Database).project.delete({ where: { slug: (await noLink.json()).slug } });
  const builtProject = await request("/projects", "POST", {
    ...project, images,
    stage: "idea",
    aiStack: [{ id: "openai/gpt-5", name: "GPT-5", kind: "model" }, { id: "harness/claude-code", name: "Claude Code", kind: "harness" }],
  }, ownerCookie);
  assert.equal(builtProject.status, 201);
  const built = await builtProject.json();
  assert.deepEqual(built.aiStack, [
    { id: "openai/gpt-5", name: "GPT-5", kind: "model" },
    { id: "harness/claude-code", name: "Claude Code", kind: "harness" },
  ]);
  const path = `/projects/${built.slug}`;
  assert.equal((await request(path, "PATCH", { ...project, images: [] }, ownerCookie)).status, 400);
  const preserved = await request(path, "PATCH", project, ownerCookie);
  assert.equal(preserved.status, 200);
  assert.deepEqual((await preserved.json()).images, built.images);

  const setup = [
    { ...built.aiStack[0], primary: true }, built.aiStack[1],
    { id: "skill/review", name: "Review", kind: "skill", notes: "بررسی دسترس‌پذیری" },
  ];
  assert.equal((await request(path, "PATCH", { ...project, aiStack: setup }, ownerCookie)).status, 200);
  assert.equal((await request(path, "PATCH", project, ownerCookie)).status, 200);
  assert.deepEqual((await (await request(path)).json()).aiStack, setup);
  assert.equal((await request(path, "PATCH", { ...project, aiStack: [] }, ownerCookie)).status, 200);
  assert.deepEqual((await (await request(path)).json()).aiStack, []);
  // Legacy projects remain readable until their owner adds an image on edit.
  await app.get(Database).projectImage.deleteMany({ where: { project: { slug: built.slug } } });
  assert.deepEqual((await (await request(path)).json()).images, []);
  assert.equal((await request(path, "PATCH", project, ownerCookie)).status, 400);
  assert.equal((await request(path, "PATCH", { ...project, images }, ownerCookie)).status, 200);
  await app.get(Database).project.delete({ where: { slug: built.slug } });
  for (const stage of ["beta", "live", "growing", "open-source"]) {
    assert.equal((await request("/projects", "POST", { ...project, images, stage, website: "" }, ownerCookie)).status, 400);
  }

  const list = await (await request("/makers")).json();
  assert.equal(list.find((maker: { handle: string }) => maker.handle === owner.handle).skills, collaboration.skills);
  assert.equal((await request("/projects", "POST", { ...project, images, stage: "idea", website: "javascript:alert(1)" }, ownerCookie)).status, 400);
});
