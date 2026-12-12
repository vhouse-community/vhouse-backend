import { BadRequestException } from "@nestjs/common";
import { z } from "zod";

z.config(z.locales.fa());

export function read<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new BadRequestException(result.error.issues[0]?.message ?? "اطلاعات واردشده درست نیست.");
  }
  return result.data;
}

const text = (min: number, max: number, message: string) =>
  z.string({ error: message }).trim().min(min, { error: message }).max(max, { error: message });

const email = z.string().trim().toLowerCase().pipe(z.email({ error: "نشانی ایمیل معتبر نیست." }).max(254));
const password = z.string().min(8, { error: "گذرواژه باید دست‌کم ۸ نویسه باشد." }).max(128);
const handle = z.string().trim().toLowerCase().regex(/^[a-z0-9_-]{3,32}$/, {
  error: "نام کاربری باید ۳ تا ۳۲ حرف لاتین، عدد، خط تیره یا زیرخط داشته باشد.",
});

export const registration = z.object({
  name: text(2, 80, "نام باید ۲ تا ۸۰ نویسه داشته باشد."),
  handle,
  email,
  password,
});

export const credentials = z.object({ email, password });
export const category = z.enum(["dev", "productivity", "design", "ai", "other"]);
export const stage = z.enum(["idea", "building", "beta", "live", "growing", "open-source"]);

const website = text(1, 2048, "نشانی پروژه را وارد کنید.").refine((value) => {
  try {
    const url = new URL(value);
    return /^(https?):\/\//i.test(value) && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}, { error: "نشانی پروژه باید با https:// یا http:// آغاز شود." });

export function isGitHubRepository(value: string) {
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && !url.username && !url.password && !url.search && !url.hash
      && /^\/[a-z\d-]+\/[a-z\d_.-]+\/?$/i.test(url.pathname);
  } catch {
    return false;
  }
}

export function projectRepository(repositoryUrl: string | null, website: string) {
  return repositoryUrl ?? (isGitHubRepository(website) ? website : null);
}

const maxProjectImageBytes = 512 * 1024;
const maxAvatarBytes = 256 * 1024;
const imageError = "تصویر باید WebP یا JPEG معتبر و حداکثر ۵۱۲ کیلوبایت باشد.";
const avatarError = "عکس پروفایل باید WebP یا JPEG معتبر و حداکثر ۲۵۶ کیلوبایت باشد.";

function uploadedImageBytes(maxBytes: number, error: string) {
  return z.base64({ error }).max(Math.ceil(maxBytes / 3) * 4, error).transform((data, context) => {
    const bytes = Buffer.from(data, "base64");
    const webp = bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF"
      && bytes.toString("latin1", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8;
    const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8
      && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    if (bytes.length > maxBytes || (!webp && !jpeg)) {
      context.addIssue({ code: "custom", message: error });
      return z.NEVER;
    }
    return { data: bytes, mimeType: webp ? "image/webp" : "image/jpeg" };
  });
}

export const avatarImage = z.object({ data: uploadedImageBytes(maxAvatarBytes, avatarError) }).transform(({ data }) => data);

const projectImageKind = z.enum(["mobile", "web", "tablet", "cover", "icon"]).nullable().optional();
export const newProjectImage = z.object({
  data: uploadedImageBytes(maxProjectImageBytes, imageError).describe("Raw base64 of a JPEG or WebP file, up to 512 KiB before encoding."),
  kind: projectImageKind,
});
const projectImage = z.union([
  z.strictObject({ id: z.cuid(), kind: projectImageKind }),
  newProjectImage.transform(({ data, kind }) => ({ ...data, kind })),
]);
const estimateValue = z.number().int().min(0).max(2000000000);
const revenueCurrency = z.enum(["USD", "IRR", "EUR"]);
const monthlyEstimate = z.object({
  month: z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/),
  users: estimateValue.nullable().default(null),
  revenue: estimateValue.nullable().default(null),
  currency: revenueCurrency.default("USD"),
}).refine(({ users, revenue }) => users !== null || revenue !== null, "Enter estimated users or revenue for this month.");
const monthlyEstimates = z.array(monthlyEstimate).max(24)
  .refine((estimates) => new Set(estimates.map(({ month }) => month)).size === estimates.length, "Use each month once.")
  .transform((estimates) => estimates.sort((a, b) => b.month.localeCompare(a.month)));

export const aiToolKind = z.enum(["model", "harness", "other"]);
export const aiToolInput = z.object({
  id: z.string().trim().min(1, { error: "شناسهٔ ابزار را وارد کنید." }).max(120),
  name: text(1, 80, "نام ابزار باید ۱ تا ۸۰ نویسه باشد."),
  kind: aiToolKind,
});
export const aiStack = z.array(aiToolInput).max(12, "حداکثر ۱۲ مدل یا ایجنت اضافه کنید.")
  .transform((items) => items.filter((item, index) => items.findIndex((other) => other.id === item.id) === index));

const projectTool = aiToolInput.extend({
  kind: aiToolKind.or(z.literal("skill")),
  primary: z.boolean().optional(),
  notes: z.string().trim().max(600).optional(),
}).refine((item) => item.primary === undefined || item.kind === "model", "فقط مدل را می‌توانید به‌عنوان مدل اصلی انتخاب کنید.")
  .refine((item) => item.notes === undefined || item.kind === "skill", "توضیحات را برای مهارت وارد کنید.");

const projectStack = z.array(projectTool).max(12)
  .refine((items) => items.filter((item) => item.primary).length <= 1, "فقط یک مدل اصلی انتخاب کنید.")
  .transform((items) => items.filter((item, index) => items.findIndex((other) => other.id === item.id) === index));

export const projectInput = z.object({
  name: text(2, 80, "نام پروژه باید ۲ تا ۸۰ نویسه داشته باشد."),
  tagline: text(5, 160, "معرفی کوتاه باید ۵ تا ۱۶۰ نویسه داشته باشد."),
  description: text(10, 4000, "توضیحات باید ۱۰ تا ۴۰۰۰ نویسه داشته باشد."),
  category: category.default("other"),
  businessModel: z.enum(["free", "advertising", "affiliate", "transactional", "subscription"]).default("free"),
  monthlyRevenue: estimateValue.nullable().optional(),
  revenueCurrency: revenueCurrency.optional(),
  monthlyEstimates: monthlyEstimates.optional(),
  businessCategory: z.enum(["software", "marketing", "education", "finance", "health", "ecommerce", "media", "community", "games", "design", "productivity", "developer-tools", "other"]).default("software"),
  kind: z.enum(["web", "mobile", "game"]).nullish(),
  stage,
  website: z.union([website, z.literal("")]).optional().default(""),
  repositoryUrl: z.string().trim().max(2048).refine(isGitHubRepository, { error: "لینک کامل مخزن GitHub رو وارد کن." }).nullish(),
  links: z.array(z.object({
    url: website,
    label: z.string().trim().max(60).default(""),
  })).max(8, { error: "حداکثر ۸ لینک اضافه کن." })
    .refine((links) => new Set(links.map(({ url }) => url)).size === links.length, { error: "هر لینک را فقط یک بار اضافه کن." })
    .optional().describe(
      "Up to 8 more places to find the project besides website: store listings (Google Play, App Store, Cafe Bazaar, Myket), a Telegram channel or bot, docs, a demo or anything else. Each entry is {url, label}; label is optional and the platform is recognised from the URL. Omit links to keep the current list; send [] to clear it.",
    ),
  images: z.array(projectImage)
    .refine((images) => images.filter(({ kind }) => kind !== "icon").length <= 5, { error: "حداکثر ۵ تصویر اضافه کن." })
    .refine((images) => images.filter(({ kind }) => kind === "icon").length <= 1, { error: "فقط یک آیکون برای پروژه اضافه کن." })
    .optional().describe(
      "Ordered project screenshots (up to 5) plus an optional app icon. Put a website (web) or mobile app (mobile) screenshot first: it leads the gallery and the project card. For a new image send {data, kind}: raw base64 of a JPEG or WebP file, at most 512 KiB before encoding, with kind web, mobile, tablet, cover, or icon. Send at most one icon: a square app logo shown next to the project name, never in the gallery. When editing images, include {id, kind} entries for existing project images you want to keep. Omit images to keep the gallery unchanged.",
    ),
  coOwnerHandles: z.array(handle).transform((items) => [...new Set(items)]).optional(),
  aiStack: projectStack.optional().describe(
    "Provide up to 12 project entries with unique id, name, and kind (model, harness, other, or skill). Only set primary to true on one explicitly chosen most-used model. Skills may include notes (up to 600 characters). Omit this field to let vhouse suggest the connected harness and any reported model on a new draft. An explicit list, including an empty list, overrides the suggestion.",
  ),
  tags: z.array(text(1, 32, "طول هر برچسب باید ۱ تا ۳۲ نویسه باشد.")).max(8)
    .transform((items) => [...new Set(items)]),
}).refine((value) => ["idea", "building"].includes(value.stage) || Boolean(value.website), {
  error: "Add a product link for beta, live, growing or open-source projects.",
  path: ["website"],
});

export const availability = z.enum(["not_looking", "open", "cofounder", "feedback"]);
export const publicContact = z.union([website, z.literal("")]);

export const voteInput = z.object({ voted: z.boolean() });
export const eventInput = z.object({ kind: z.enum(["view", "click"]) });
export const postKind = z.enum(["discussion", "help", "update"]);

export const postInput = z.object({
  kind: postKind,
  topic: z.enum(["help", "feedback", "idea"]).optional(),
  title: text(4, 140, "عنوان باید ۴ تا ۱۴۰ نویسه داشته باشد."),
  body: text(8, 4000, "متن باید ۸ تا ۴۰۰۰ نویسه داشته باشد."),
  projectSlug: z.string().trim().min(1).max(120).optional(),
}).refine((value) => value.kind !== "update" || Boolean(value.projectSlug), {
  error: "برای ثبت پیشرفت یک پروژه انتخاب کنید.",
}).refine(({ kind, topic }) => kind === "discussion" || topic === undefined, {
  error: "Choose a topic for discussion posts only.",
});

export const replyInput = z.object({
  body: text(2, 2000, "پاسخ باید ۲ تا ۲۰۰۰ نویسه داشته باشد."),
});

export const replyCursor = z.string().min(1).max(64);
