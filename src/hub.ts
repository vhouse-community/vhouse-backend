import { BadRequestException, Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Auth } from './auth';
import { Database, makerSelect } from './database';
import { read } from './validation';
import { tehranDay } from './time';

const short = z.string().trim().min(2).max(160);
const bodyText = z.string().trim().min(2).max(12000);
const slug = z.string().regex(/^[a-z0-9-]{2,100}$/);
const email = z.email().max(254).transform(v => v.toLowerCase());
const httpUrl = z.string().max(2048).refine(v => { try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password; } catch { return false; } }, 'Use an HTTP(S) URL.');
export const articleInput = z.object({ slug, title: short, summary: z.string().trim().min(8).max(600), body: bodyText, kind: z.enum(['blog', 'story', 'idea', 'podcast', 'guide']), premium: z.boolean().default(false), featured: z.boolean().default(false), published: z.boolean().default(false), audioUrl: z.union([httpUrl, z.literal('')]).default(''), projectSlug: z.string().max(120).default('') });

@Controller('hub')
export class HubController {
  private digestTimer?: ReturnType<typeof setInterval>;
  onModuleInit() {
    if (process.env.NODE_ENV !== 'production') this.digestTimer = setInterval(() => { void this.runScheduledDigest().catch(error => console.error('Scheduled local newsletter failed:', error.message)); }, 60000);
  }
  onModuleDestroy() { if (this.digestTimer) clearInterval(this.digestTimer); }
  private async runScheduledDigest() {
    if (process.env.NODE_ENV === 'production') return;
    const due = await this.db.newsletterSchedule.findUnique({ where: { id: 'weekly' }, select: { enabled: true, nextRunAt: true } });
    if (!due?.enabled || due.nextRunAt > new Date()) return;
    await this.db.$transaction(async tx => {
      if (/^postgres/.test(process.env.DATABASE_URL ?? '')) await tx.$queryRaw`SELECT id FROM "NewsletterSchedule" WHERE id = 'weekly' FOR UPDATE`;
      const schedule = await tx.newsletterSchedule.findUnique({ where: { id: 'weekly' } });
      if (!schedule?.enabled || schedule.nextRunAt > new Date()) return;
      const posts = await tx.post.findMany({ where: { hidden: false, createdAt: { gte: new Date(Date.now() - 7 * 86400000) } }, orderBy: { votes: { _count: 'desc' } }, take: 10 });
      const articles = await tx.article.findMany({ where: { published: true }, orderBy: { createdAt: 'desc' }, take: 5 });
      const origin = process.env.PUBLIC_WEB_ORIGIN ?? 'http://localhost:3100';
      const body = [...posts.map(p => `${p.title}\n${origin}/community/posts/${p.id}`), ...articles.map(a => `${a.title}\n${origin}/stories/${a.slug}`)].join('\n\n') || 'No published content this week.';
      const issue = await tx.newsletterIssue.create({ data: { subject: `vhouse weekly · ${tehranDay(new Date())}`, body, sentAt: new Date() } });
      const subscribers = await tx.newsletterSubscriber.findMany({ where: { active: true } });
      if (subscribers.length) await tx.mailDelivery.createMany({ data: subscribers.map(sub => ({ issueId: issue.id, email: sub.email, body: `${body}\n\nUnsubscribe: ${origin}/newsletter?token=${sub.token}` })) });
      await tx.newsletterSchedule.update({ where: { id: 'weekly' }, data: { nextRunAt: new Date(Date.now() + 7 * 86400000), lastRunAt: new Date() } });
    });
  }
  @Get('admin/newsletter/schedule')
  async schedule(@Req() req: Request) { await this.admin(req); return this.db.newsletterSchedule.findUnique({ where: { id: 'weekly' } }); }
  @Put('admin/newsletter/schedule')
  async setSchedule(@Body() input: unknown, @Req() req: Request) { await this.admin(req); if (process.env.NODE_ENV === 'production') throw new BadRequestException('Configure email delivery before scheduling in production.'); const data = read(z.object({ enabled: z.boolean(), nextRunAt: z.iso.datetime({ offset: true }).transform(v => new Date(v)) }), input); return this.db.newsletterSchedule.upsert({ where: { id: 'weekly' }, create: { id: 'weekly', ...data }, update: data }); }

  constructor(@Inject(Database) private readonly db: Database, @Inject(Auth) private readonly auth: Auth) {}
  private isAdmin(handle: string) {
    const handles = process.env.COMMUNITY_ADMIN_HANDLES ?? (process.env.NODE_ENV === 'production' ? '' : 'community-editor');
    return handles.split(',').map(s => s.trim()).includes(handle);
  }
  private async admin(req: Request) { const user = await this.auth.require(req); if (!this.isAdmin(user.handle)) throw new ForbiddenException('Community editor access is required.'); return user; }
  private async notify(userId: string, text: string, href: string) { return this.db.notification.create({ data: { userId, text, href } }); }
  private async visiblePost(id: string) { const p = await this.db.post.findFirst({ where: { id, hidden: false } }); if (!p) throw new NotFoundException('Post not found.'); return p; }

  @Get('me')
  async me(@Req() req: Request, @Res() response: Response) { const user = await this.auth.current(req); if (!user) return response.json(null); return response.json({ ...user, editor: this.isAdmin(user.handle), subscription: await this.db.subscription.findUnique({ where: { userId: user.id } }) }); }

  @Get('feed')
  async feed(@Query() q: Record<string, string>, @Req() req: Request) {
    const user = await this.auth.current(req);
    if (['following', 'saved'].includes(q.mode) && !user) throw new ForbiddenException('Sign in to see this feed.');
    const board = q.mode === 'board';
    const kind = q.kind ? read(z.enum(['discussion', 'help', 'update']), q.kind) : undefined;
    const project = q.project ? read(z.string().min(1).max(120), q.project) : undefined;
    const date = q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : tehranDay(new Date());
    const start = board ? new Date(`${date}T00:00:00+03:30`) : q.period === 'today' ? new Date(`${tehranDay(new Date())}T00:00:00+03:30`) : q.period === 'week' ? new Date(Date.now() - 7 * 86400000) : q.period === 'month' ? new Date(Date.now() - 30 * 86400000) : undefined;
    if (start && !Number.isFinite(start.getTime())) throw new BadRequestException('Invalid date.');
    const end = board && start ? new Date(start.getTime() + 86400000) : undefined;
    const posts = await this.db.post.findMany({ where: {
      hidden: false,
      ...(board ? { kind: 'update' } : kind === 'help' ? { OR: [{ kind: 'help' }, { kind: 'discussion', topic: 'help' }] } : kind ? { kind } : {}),
      ...(project ? { project: { slug: project } } : {}),
      ...(q.group ? { group: { slug: q.group } } : {}),
      ...(q.featured === 'true' ? { featured: true } : {}),
      ...(start ? { createdAt: { gte: start, ...(end ? { lt: end } : {}) } } : {}),
      ...(q.mode === 'following' ? { maker: { followers: { some: { followerId: user!.id } } } } : {}),
      ...(q.mode === 'saved' ? { bookmarks: { some: { userId: user!.id } } } : {}),
    }, include: { maker: { select: makerSelect }, group: { select: { name: true, slug: true } }, project: { select: { name: true, slug: true } }, _count: { select: { votes: true, replies: true } }, votes: { where: { userId: user?.id ?? '' }, select: { userId: true } }, bookmarks: { where: { userId: user?.id ?? '' }, select: { userId: true } } }, orderBy: board || q.sort === 'top' ? [{ votes: { _count: 'desc' } }, { createdAt: 'desc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }], take: 200 });
    return { items: posts.map(({ votes, bookmarks, _count, ...post }) => ({ ...post, votes: _count.votes, replyCount: _count.replies, voted: !!votes.length, saved: !!bookmarks.length })), date, closesAt: end, timezone: 'Asia/Tehran' };
  }

  @Get('posts/:id/state')
  async state(@Param('id') id: string, @Req() req: Request) { await this.visiblePost(id); const u = await this.auth.current(req); return { votes: await this.db.postVote.count({ where: { postId: id } }), voted: u ? !!await this.db.postVote.findUnique({ where: { postId_userId: { postId: id, userId: u.id } } }) : false, saved: u ? !!await this.db.bookmark.findUnique({ where: { postId_userId: { postId: id, userId: u.id } } }) : false }; }
  @Put('posts/:id/vote')
  async votePost(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) {
    const u = await this.auth.require(req); const p = await this.visiblePost(id); const { active } = read(z.object({ active: z.boolean() }), input);
    if (p.kind === 'update' && tehranDay(p.createdAt) !== tehranDay(new Date())) throw new BadRequestException('Build Board voting closes at midnight Tehran time.');
    if (active) await this.db.postVote.upsert({ where: { postId_userId: { postId: id, userId: u.id } }, create: { postId: id, userId: u.id }, update: {} });
    else await this.db.postVote.deleteMany({ where: { postId: id, userId: u.id } });
    return this.state(id, req);
  }
  @Put('posts/:id/bookmark')
  async bookmark(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); await this.visiblePost(id); const { active } = read(z.object({ active: z.boolean() }), input); if (active) await this.db.bookmark.upsert({ where: { postId_userId: { postId: id, userId: u.id } }, create: { postId: id, userId: u.id }, update: {} }); else await this.db.bookmark.deleteMany({ where: { postId: id, userId: u.id } }); return { saved: active }; }

  @Get('posts/:id/thread')
  async thread(@Param('id') id: string, @Req() req: Request) { await this.visiblePost(id); const u = await this.auth.current(req); const rows = await this.db.reply.findMany({ where: { postId: id }, include: { maker: { select: makerSelect }, _count: { select: { votes: true } }, votes: { where: { userId: u?.id ?? '' } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }); return rows.map(({ votes, _count, ...r }) => ({ ...r, votes: _count.votes, voted: !!votes.length })); }
  @Post('posts/:id/thread')
  async reply(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) {
    const u = await this.auth.require(req); const p = await this.visiblePost(id); const data = read(z.object({ body: z.string().trim().min(2).max(2000), parentId: z.string().max(64).nullable().optional() }), input);
    let target = p.makerId;
    if (data.parentId) { const parent = await this.db.reply.findUnique({ where: { id: data.parentId } }); if (!parent || parent.postId !== id) throw new BadRequestException('Parent must belong to this discussion.'); let node = parent; let depth = 1; while (node.parentId) { depth++; if (depth >= 30) throw new BadRequestException('Start a new reply thread at this depth.'); const previous = await this.db.reply.findUnique({ where: { id: node.parentId } }); if (!previous) break; node = previous; } target = parent.makerId; }
    const result = await this.db.reply.create({ data: { ...data, postId: id, makerId: u.id } });
    if (target !== u.id) await this.notify(target, `${u.name} replied to your discussion`, `/community/posts/${id}#replies`);
    return result;
  }
  @Put('replies/:id/vote')
  async voteReply(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const reply = await this.db.reply.findUnique({ where: { id } }); if (!reply) throw new NotFoundException(); await this.visiblePost(reply.postId); const { active } = read(z.object({ active: z.boolean() }), input); if (active) await this.db.replyVote.upsert({ where: { replyId_userId: { replyId: id, userId: u.id } }, create: { replyId: id, userId: u.id }, update: {} }); else await this.db.replyVote.deleteMany({ where: { replyId: id, userId: u.id } }); return { voted: active }; }

  @Get('makers/:handle/social')
  async social(@Param('handle') handle: string, @Req() req: Request) { const maker = await this.db.user.findUnique({ where: { handle } }); if (!maker) throw new NotFoundException(); const u = await this.auth.current(req); const following = await this.db.follow.findMany({ where: { followerId: maker.id }, include: { followed: { select: makerSelect } } }); const followers = await this.db.follow.findMany({ where: { followedId: maker.id }, include: { follower: { select: makerSelect } } }); return { following: following.map(x => x.followed), followers: followers.map(x => x.follower), followed: u ? followers.some(x => x.followerId === u.id) : false, self: u?.id === maker.id }; }
  @Put('makers/:handle/follow')
  async follow(@Param('handle') handle: string, @Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const other = await this.db.user.findUnique({ where: { handle } }); if (!other) throw new NotFoundException(); if (u.id === other.id) throw new BadRequestException('You cannot follow yourself.'); const { active } = read(z.object({ active: z.boolean() }), input); const where = { followerId: u.id, followedId: other.id }; if (active) { const existed = await this.db.follow.findUnique({ where: { followerId_followedId: where } }); await this.db.follow.upsert({ where: { followerId_followedId: where }, create: where, update: {} }); if (!existed) await this.notify(other.id, `${u.name} followed you`, `/makers/${u.handle}`); } else await this.db.follow.deleteMany({ where }); return { followed: active }; }

  @Get('notifications')
  async notifications(@Req() req: Request) { const u = await this.auth.require(req); return this.db.notification.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 100 }); }
  @Patch('notifications/:id')
  async markRead(@Param('id') id: string, @Req() req: Request) { const u = await this.auth.require(req); await this.db.notification.updateMany({ where: { userId: u.id, ...(id === 'all' ? {} : { id }) }, data: { read: true } }); return { ok: true }; }
  @Get('messages')
  async messages(@Req() req: Request) { const u = await this.auth.require(req); return this.db.message.findMany({ where: { OR: [{ senderId: u.id }, { recipientId: u.id }] }, include: { sender: { select: makerSelect }, recipient: { select: makerSelect } }, orderBy: { createdAt: 'desc' }, take: 200 }); }
  @Post('messages')
  async sendMessage(@Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const data = read(z.object({ handle: z.string().min(3).max(32), body: z.string().trim().min(2).max(4000) }), input); const recipient = await this.db.user.findUnique({ where: { handle: data.handle } }); if (!recipient) throw new NotFoundException('Recipient not found.'); if (recipient.id === u.id) throw new BadRequestException('Choose another member.'); const message = await this.db.message.create({ data: { senderId: u.id, recipientId: recipient.id, body: data.body } }); await this.notify(recipient.id, `New message from ${u.name}`, '/messages'); return message; }
  @Patch('messages/:id')
  async readMessage(@Param('id') id: string, @Req() req: Request) { const u = await this.auth.require(req); await this.db.message.updateMany({ where: { id, recipientId: u.id }, data: { read: true } }); return { ok: true }; }

  @Get('groups')
  async groups(@Query('kind') kind: string, @Req() req: Request) { const u = await this.auth.current(req); const rows = await this.db.communityGroup.findMany({ where: kind === 'peer' ? { kind } : {}, include: { owner: { select: makerSelect }, _count: { select: { members: true, posts: true } }, members: { where: { userId: u?.id ?? '' }, select: { userId: true } } }, orderBy: { createdAt: 'desc' } }); return rows.map(({ members, ...g }) => ({ ...g, joined: !!members.length })); }
  @Get('groups/:slug')
  async group(@Param('slug') slug: string, @Req() req: Request) { const u = await this.auth.current(req); const g = await this.db.communityGroup.findUnique({ where: { slug }, include: { owner: { select: makerSelect }, members: { include: { user: { select: makerSelect } } } } }); if (!g) throw new NotFoundException(); return { ...g, joined: g.members.some(m => m.userId === u?.id), members: g.members.map(m => m.user) }; }
  @Post('groups')
  async createGroup(@Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const data = read(z.object({ slug, name: short, description: z.string().trim().min(8).max(1000), kind: z.enum(['topic', 'peer']), capacity: z.number().int().min(2).max(200).default(50) }), input); if (await this.db.communityGroup.findUnique({ where: { slug: data.slug } })) throw new BadRequestException('This group address is taken.'); return this.db.communityGroup.create({ data: { ...data, ownerId: u.id, members: { create: { userId: u.id } } } }); }
  @Put('groups/:slug/membership')
  async membership(@Param('slug') slug: string, @Body() input: unknown, @Req() req: Request) {
    const u = await this.auth.require(req); const { active } = read(z.object({ active: z.boolean() }), input);
    // Serialize capacity checks per group on PostgreSQL; SQLite serializes writes itself.
    return this.db.$transaction(async tx => {
      const g = await tx.communityGroup.findUnique({ where: { slug } }); if (!g) throw new NotFoundException();
      if (/^postgres/.test(process.env.DATABASE_URL ?? '')) await tx.$queryRaw`SELECT id FROM "CommunityGroup" WHERE id = ${g.id} FOR UPDATE`;
      if (active) { const exists = await tx.groupMember.findUnique({ where: { groupId_userId: { groupId: g.id, userId: u.id } } }); if (!exists && await tx.groupMember.count({ where: { groupId: g.id } }) >= g.capacity) throw new BadRequestException('This group is full.'); await tx.groupMember.upsert({ where: { groupId_userId: { groupId: g.id, userId: u.id } }, create: { groupId: g.id, userId: u.id }, update: {} }); }
      else { if (g.ownerId === u.id) throw new BadRequestException('The facilitator must stay in their group.'); await tx.groupMember.deleteMany({ where: { groupId: g.id, userId: u.id } }); }
      return { joined: active };
    });
  }
  @Post('groups/:slug/posts')
  async groupPost(@Param('slug') slug: string, @Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const g = await this.db.communityGroup.findUnique({ where: { slug } }); if (!g || !await this.db.groupMember.findUnique({ where: { groupId_userId: { groupId: g.id, userId: u.id } } })) throw new ForbiddenException('Join the group before posting.'); const data = read(z.object({ title: short, body: bodyText }), input); return this.db.post.create({ data: { ...data, makerId: u.id, groupId: g.id, kind: 'discussion' } }); }

  @Get('articles')
  async articles(@Query('kind') kind: string) { return this.db.article.findMany({ where: { published: true, ...(kind ? { kind } : {}) }, select: { id: true, slug: true, title: true, summary: true, kind: true, featured: true, premium: true, createdAt: true, projectSlug: true, author: { select: makerSelect } }, orderBy: [{ featured: 'desc' }, { createdAt: 'desc' }] }); }
  @Get('articles/:slug')
  async article(@Param('slug') slug: string, @Req() req: Request) { const user = await this.auth.current(req); const article = await this.db.article.findUnique({ where: { slug }, include: { author: { select: makerSelect } } }); if (!article || (!article.published && !this.isAdmin(user?.handle ?? ''))) throw new NotFoundException(); const subscription = user && await this.db.subscription.findUnique({ where: { userId: user.id } }); const locked = article.premium && !this.isAdmin(user?.handle ?? '') && !(subscription && subscription.status === 'trial' && subscription.expiresAt > new Date()); return { ...article, body: locked ? '' : article.body, audioUrl: locked ? '' : article.audioUrl, locked }; }
  @Get('admin/articles')
  async adminArticles(@Req() req: Request) { await this.admin(req); return this.db.article.findMany({ orderBy: { updatedAt: 'desc' } }); }
  @Post('admin/articles')
  async saveArticle(@Body() input: unknown, @Req() req: Request) { const u = await this.admin(req); const data = read(articleInput, input); if (data.projectSlug && !await this.db.project.findUnique({ where: { slug: data.projectSlug } })) throw new BadRequestException('Linked product not found.'); return this.db.article.upsert({ where: { slug: data.slug }, create: { ...data, authorId: u.id }, update: data }); }
  @Get('admin/posts')
  async adminPosts(@Req() req: Request) { await this.admin(req); const rows = await this.db.post.findMany({ include: { maker: { select: makerSelect }, _count: { select: { votes: true, replies: true } } }, orderBy: { createdAt: 'desc' }, take: 200 }); return { items: rows.map(({ _count, ...p }) => ({ ...p, votes: _count.votes, replyCount: _count.replies })) }; }
  @Patch('admin/posts/:id')
  async moderate(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) { await this.admin(req); return this.db.post.update({ where: { id }, data: read(z.object({ featured: z.boolean().optional(), hidden: z.boolean().optional() }), input) }); }
  @Post('reports')
  async report(@Body() input: unknown, @Req() req: Request) { const u = await this.auth.require(req); const data = read(z.object({ postId: z.string().max(64), reason: z.string().trim().min(4).max(1000) }), input); await this.visiblePost(data.postId); return this.db.report.create({ data: { ...data, userId: u.id } }); }
  @Get('admin/reports')
  async reports(@Req() req: Request) { await this.admin(req); return this.db.report.findMany({ orderBy: { createdAt: 'desc' } }); }
  @Patch('admin/reports/:id')
  async resolveReport(@Param('id') id: string, @Req() req: Request) { await this.admin(req); return this.db.report.update({ where: { id }, data: { resolved: true } }); }

  @Post('newsletter/subscribe')
  async subscribe(@Body() input: unknown) { const data = read(z.object({ email }), input); await this.db.newsletterSubscriber.upsert({ where: { email: data.email }, create: { email: data.email, token: randomBytes(32).toString('hex') }, update: { active: true } }); return { ok: true }; }
  @Post('newsletter/unsubscribe')
  async unsubscribe(@Body() input: unknown) { const { token } = read(z.object({ token: z.string().length(64) }), input); await this.db.newsletterSubscriber.updateMany({ where: { token }, data: { active: false } }); return { ok: true }; }
  @Get('newsletter/issues')
  async issues() { return this.db.newsletterIssue.findMany({ where: { sentAt: { not: null } }, orderBy: { createdAt: 'desc' }, take: 50 }); }
  @Get('admin/newsletter')
  async newsletterAdmin(@Req() req: Request) { await this.admin(req); return { subscribers: await this.db.newsletterSubscriber.count({ where: { active: true } }), issues: await this.db.newsletterIssue.findMany({ orderBy: { createdAt: 'desc' } }), outbox: await this.db.mailDelivery.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }) }; }
  @Post('admin/newsletter')
  async draftDigest(@Req() req: Request) { await this.admin(req); const [posts, articles] = await Promise.all([this.db.post.findMany({ where: { hidden: false, createdAt: { gte: new Date(Date.now() - 7 * 86400000) } }, orderBy: { votes: { _count: 'desc' } }, take: 10 }), this.db.article.findMany({ where: { published: true }, orderBy: { createdAt: 'desc' }, take: 5 })]); const origin = process.env.PUBLIC_WEB_ORIGIN ?? 'http://localhost:3100'; return this.db.newsletterIssue.create({ data: { subject: `vhouse weekly · ${tehranDay(new Date())}`, body: [...posts.map(p => `${p.title}\n${origin}/community/posts/${p.id}`), ...articles.map(a => `${a.title}\n${origin}/stories/${a.slug}`)].join('\n\n') || 'No published content this week.' } }); }
  @Patch('admin/newsletter/:id')
  async editDigest(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) { await this.admin(req); const issue = await this.db.newsletterIssue.findUnique({ where: { id } }); if (!issue || issue.sentAt) throw new BadRequestException('Only drafts can be edited.'); return this.db.newsletterIssue.update({ where: { id }, data: read(z.object({ subject: short, body: bodyText }), input) }); }
  @Post('admin/newsletter/:id/send')
  async dispatch(@Param('id') id: string, @Req() req: Request) { await this.admin(req); if (process.env.NODE_ENV === 'production') throw new BadRequestException('Configure an email delivery provider before sending in production.'); const issue = await this.db.newsletterIssue.findUnique({ where: { id } }); if (!issue) throw new NotFoundException(); const subs = await this.db.newsletterSubscriber.findMany({ where: { active: true } }); await this.db.$transaction([...subs.map(s => this.db.mailDelivery.upsert({ where: { issueId_email: { issueId: id, email: s.email } }, create: { issueId: id, email: s.email, body: `${issue.body}\n\nUnsubscribe: ${process.env.PUBLIC_WEB_ORIGIN ?? 'http://localhost:3100'}/newsletter?token=${s.token}` }, update: {} })), this.db.newsletterIssue.update({ where: { id }, data: { sentAt: new Date() } })]); return { mode: 'local-outbox', deliveries: subs.length }; }

  @Post('advertising')
  async advertise(@Body() input: unknown) { const data = read(z.object({ name: short, email, website: httpUrl, message: z.string().trim().min(10).max(4000) }), input); await this.db.advertisingRequest.create({ data }); return { ok: true }; }
  @Get('admin/advertising')
  async adRequests(@Req() req: Request) { await this.admin(req); return this.db.advertisingRequest.findMany({ orderBy: { createdAt: 'desc' } }); }
  @Patch('admin/advertising/:id')
  async adStatus(@Param('id') id: string, @Body() input: unknown, @Req() req: Request) { await this.admin(req); const data = read(z.object({ status: z.enum(['new', 'contacted', 'accepted', 'declined']) }), input); return this.db.advertisingRequest.update({ where: { id }, data }); }
  @Post('subscription/trial')
  async trial(@Req() req: Request) { const u = await this.auth.require(req); if (process.env.NODE_ENV === 'production') throw new BadRequestException('Local trial checkout is disabled in production.'); const existing = await this.db.subscription.findUnique({ where: { userId: u.id } }); if (existing) throw new BadRequestException('Your local trial has already been used.'); return this.db.subscription.create({ data: { userId: u.id, status: 'trial', expiresAt: new Date(Date.now() + 30 * 86400000) } }); }
  @Post('subscription/cancel')
  async cancel(@Req() req: Request) { const u = await this.auth.require(req); await this.db.subscription.updateMany({ where: { userId: u.id }, data: { status: 'cancelled', expiresAt: new Date() } }); return { ok: true }; }
}
