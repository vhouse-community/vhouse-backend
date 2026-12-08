import { Controller, Get, Inject, Injectable } from "@nestjs/common";
import { snapshotHarnesses, snapshotModels } from "./catalog-snapshot";

export type CatalogTool = { id: string; name: string; provider?: string };

// Free, keyless catalogs: models.dev for AI models and the Hugging Face Hub for
// agent harnesses. Both are fetched in the background and cached for a day.
const MODELS_URL = "https://models.dev/api.json";
const HARNESSES_URL = "https://huggingface.co/api/agent-harnesses";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE = 10 * 60 * 1000;
const MAX_MODELS = 300;

// Keep the picker readable: recognisable providers without their duplicate
// reseller entries (the full catalog carries 10k+ model ids).
const modelProviders = new Set([
  "anthropic", "openai", "google", "deepseek", "xai", "meta", "mistral",
  "moonshotai", "zhipuai", "qwen", "alibaba",
]);

// Seeded from a checked-in snapshot so every option is available even when the
// API host cannot reach the upstream feeds; the background refresh replaces it.
export const fallbackModels: CatalogTool[] = snapshotModels;
export const fallbackHarnesses: CatalogTool[] = snapshotHarnesses;

export function normalizeModelCatalog(raw: unknown): CatalogTool[] {
  if (!raw || typeof raw !== "object") return [];
  const items: (CatalogTool & { released: string })[] = [];
  const seen = new Set<string>();
  for (const [providerId, providerValue] of Object.entries(raw as Record<string, unknown>)) {
    if (!modelProviders.has(providerId)) continue;
    const provider = providerValue as { name?: unknown; models?: unknown };
    if (!provider?.models || typeof provider.models !== "object") continue;
    const providerName = typeof provider.name === "string" ? provider.name : providerId;
    for (const [modelId, modelValue] of Object.entries(provider.models as Record<string, unknown>)) {
      const model = modelValue as { name?: unknown; release_date?: unknown };
      if (typeof model?.name !== "string" || !model.name.trim()) continue;
      const id = `${providerId}/${modelId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({ id, name: model.name.trim(), provider: providerName, released: typeof model.release_date === "string" ? model.release_date : "" });
    }
  }
  return items
    .sort((a, b) => b.released.localeCompare(a.released) || a.name.localeCompare(b.name))
    .slice(0, MAX_MODELS)
    .map(({ released: _released, ...tool }) => tool);
}

export function normalizeHarnessCatalog(raw: unknown): CatalogTool[] {
  const harnesses = (raw as { harnesses?: unknown } | null)?.harnesses;
  if (!harnesses || typeof harnesses !== "object") return [];
  return Object.entries(harnesses as Record<string, unknown>)
    .flatMap(([id, value]) => {
      const name = (value as { prettyLabel?: unknown })?.prettyLabel;
      return typeof name === "string" && name.trim() ? [{ id: `harness/${id}`, name: name.trim() }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchJson(url: string, timeout: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${url} responded with ${response.status}`);
  return response.json();
}

@Injectable()
export class AiCatalog {
  private models = fallbackModels;
  private harnesses = fallbackHarnesses;
  private fetchedAt: Date | null = null;
  private refreshedAt = 0;
  private pending: Promise<void> | null = null;

  private refresh() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      try {
        const [models, harnesses] = await Promise.allSettled([
          fetchJson(MODELS_URL, 60_000),
          fetchJson(HARNESSES_URL, 15_000),
        ]);
        if (models.status === "fulfilled") {
          const normalized = normalizeModelCatalog(models.value);
          if (normalized.length) this.models = normalized;
        }
        if (harnesses.status === "fulfilled") {
          const normalized = normalizeHarnessCatalog(harnesses.value);
          if (normalized.length) this.harnesses = normalized;
        }
        if (models.status === "fulfilled" || harnesses.status === "fulfilled") this.fetchedAt = new Date();
      } finally {
        this.refreshedAt = Date.now();
        this.pending = null;
      }
    })();
    return this.pending;
  }

  snapshot() {
    const ttl = this.fetchedAt ? CACHE_TTL : RETRY_AFTER_FAILURE;
    if (Date.now() - this.refreshedAt > ttl) void this.refresh().catch(() => {});
    return {
      models: this.models,
      harnesses: this.harnesses,
      fetchedAt: this.fetchedAt,
      live: this.fetchedAt !== null,
    };
  }
}

@Controller("catalog")
export class CatalogController {
  constructor(@Inject(AiCatalog) private readonly aiCatalog: AiCatalog) {}

  @Get("ai-tools")
  tools() {
    return this.aiCatalog.snapshot();
  }
}
