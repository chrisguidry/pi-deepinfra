import type { Api, Model, RefreshModelsContext, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { CATALOG_CACHE_FILE, CATALOG_TTL_MS, isFresh, readCache, writeCache } from "./catalog-cache.js";
import { EMPTY_FILTER, matchesFilter, readFilter, validateFilter } from "./model-filter.js";
import type { ModelFilter } from "./model-filter.js";

const PROVIDER_ID = "deepinfra";
const PROVIDER_NAME = "DeepInfra";
const BASE_URL = "https://api.deepinfra.com/v1/openai";
const MODELS_URL = "https://api.deepinfra.com/models/list";

// DeepInfra catalogs in cents per token; pi tracks cost in dollars per
// million tokens.
const TO_DOLLARS_PER_MILLION = 1_000_000 / 100;

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;

interface DeepInfraPricing {
  cents_per_input_token?: number | null;
  cents_per_output_token?: number | null;
  rate_per_input_token_cached?: number | null;
  discount?: number | null;
}

interface DeepInfraModel {
  model_name: string;
  type: string;
  tags: string[];
  max_tokens: number | null;
  deprecated?: number | null;
  replaced_by?: string | null;
  pricing?: DeepInfraPricing;
}

// Only serving text-generation models that can call tools are useful to pi.
// Deprecated and replaced entries are gone or broken, and pi sends tool
// definitions on every request, so a model without the "tools" tag fails
// with HTTP 405.
export function isServingTextModel(model: DeepInfraModel): boolean {
  return (
    model.type === "text-generation" &&
    !model.deprecated &&
    !model.replaced_by &&
    model.tags.includes("openai") &&
    model.tags.includes("tools")
  );
}

function perMillion(centsPerToken: number | null | undefined): number {
  return (centsPerToken ?? 0) * TO_DOLLARS_PER_MILLION;
}

// The cache rate fields are multipliers on the input price (0.2 means cache
// reads cost 0.2x the input rate), unlike the cents-per-token price fields.
// Callers pass the effective input price, because DeepInfra scales the cached
// rate with the discount rather than with the list price.
function perMillionCached(
  rate: number | null | undefined,
  inputPerMillion: number,
): number {
  return (rate ?? 0) * inputPerMillion;
}

// The cents-per-token fields are the list price and `discount` is the fraction
// off it, so 0.3 means pay 70%. DeepInfra's model pages show both figures side
// by side with the discounted one as the current price, which makes it the
// price a request actually costs and the only one worth registering.
function costFor(model: DeepInfraModel): ProviderModelConfig["cost"] {
  const multiplier = 1 - (model.pricing?.discount ?? 0);
  const input = perMillion(model.pricing?.cents_per_input_token) * multiplier;
  return {
    input,
    output: perMillion(model.pricing?.cents_per_output_token) * multiplier,
    cacheRead: perMillionCached(model.pricing?.rate_per_input_token_cached, input),
    // DeepInfra bills cache reads but not writes: a warm request reports
    // `cached_tokens` and leaves `cache_write_tokens` null, and the catalog's
    // `rate_per_input_token_cache_write` is null on every model. The TTL map it
    // publishes prices opt-in explicit caching, which this API never requests.
    cacheWrite: 0,
  };
}

// DeepInfra's OpenAI-compatible endpoint validates reasoning_effort against
// the full OpenAI-style scale and rejects anything else with HTTP 422, so
// every reasoning model can take minimal through max. The catalog's only
// per-model signal is can-disable-reasoning: on those models reasoning_effort
// "none" turns reasoning off, so the off level is real; on the others the
// model reasons no matter what is asked, so off is a lie and is hidden from
// the picker. xhigh and max must map to a non-null string or pi leaves them
// out of the thinking-level cycle, so they ride the full scale too.
const FULL_EFFORT_SCALE: Record<string, string> = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

// DeepInfra records reasoning two ways: the `reasoning` tag on models that
// reason by default, and `can-disable-reasoning` on models where
// `reasoning_effort: "none"` turns it off. Several models carry only the
// second, sometimes next to a stale `non-reasoning`. A model that accepts
// `none` has reasoning to disable, so either tag proves the capability;
// reading only `reasoning` left those models without thinking levels, and on
// the ones that default to no reasoning it left them running silently.
function isReasoningModel(tags: string[]): boolean {
  return tags.includes("reasoning") || tags.includes("can-disable-reasoning");
}

function thinkingLevelMap(tags: string[]): ThinkingLevelMap | undefined {
  if (!isReasoningModel(tags)) return undefined;
  const canDisable = tags.includes("can-disable-reasoning");
  return { ...FULL_EFFORT_SCALE, off: canDisable ? "none" : null };
}

export function toModel(model: DeepInfraModel): ProviderModelConfig {
  const tags = model.tags;
  const contextWindow =
    model.max_tokens && model.max_tokens > 0 ? model.max_tokens : DEFAULT_CONTEXT_WINDOW;
  return {
    id: model.model_name,
    name: model.model_name,
    reasoning: isReasoningModel(tags),
    thinkingLevelMap: thinkingLevelMap(tags),
    input: tags.includes("multimodal") ? ["text", "image"] : ["text"],
    cost: costFor(model),
    contextWindow,
    maxTokens: Math.min(contextWindow, DEFAULT_MAX_TOKENS),
    // DeepInfra's OpenAI-compatible endpoint accepts only the system, user,
    // assistant, and tool roles. Without this override, pi sends the system
    // prompt with the "developer" role on reasoning models, and DeepInfra
    // returns HTTP 422.
    compat: {
      supportsDeveloperRole: false,
    },
  };
}

async function fetchCatalog(signal?: AbortSignal): Promise<DeepInfraModel[]> {
  const response = await fetch(MODELS_URL, { signal });
  if (!response.ok) throw new Error(`DeepInfra catalog returned HTTP ${response.status}`);
  return (await response.json()) as DeepInfraModel[];
}

// The settings filter runs before conversion so a model that pi cannot route
// to is dropped before it reaches /model. The filter is a snapshot passed by
// the caller, so a settings change lands on the next refresh.
export function toModels(catalog: DeepInfraModel[], filter: ModelFilter = EMPTY_FILTER): ProviderModelConfig[] {
  return catalog
    .filter((model) => matchesFilter(model, filter))
    .filter(isServingTextModel)
    .map(toModel)
    .sort((a, b) => a.id.localeCompare(b.id));
}

// pi publishes the returned list in memory, but persistence is the
// provider's job: publish() writes the catalog so the next offline start
// can serve it from context.stored.
//
// An undefined filter means the settings could not be read. The stored list
// was filtered when it was written, so restoring it unchanged is right, and a
// network pass has to wait for a refresh that can see the settings: a download
// it could not narrow would persist the whole catalog over the subset the
// picker and the skill read.
export async function refreshModels(
  context: RefreshModelsContext,
  filter: ModelFilter | undefined,
  firstModels: ProviderModelConfig[] = [],
): Promise<ProviderModelConfig[]> {
  // pi calls this twice: once with the network off to restore the catalog it
  // already has, then again with the network on. The stored list belongs to the
  // offline pass, which leaves the online pass free to report a failure where pi
  // will surface it. Catching there instead meant a failed fetch put stale
  // prices in the model picker and looked like a successful refresh.
  if (context.allowNetwork && filter !== undefined) {
    const catalog = await fetchCatalog(context.signal);
    // A token that names no catalog tag is a typo, and a typo here empties the
    // picker. Failing the refresh makes pi surface it instead of silently
    // registering nothing.
    validateFilter(filter, catalog);
    // pi keeps only the converted models, and that conversion drops the tags
    // and discount fields the skill filters on. Caching the raw download is
    // what lets the skill answer without fetching the same bytes again; the
    // filter is stored alongside so the skill knows which subset the bytes
    // describe.
    await writeCache(CATALOG_CACHE_FILE, { data: catalog, filter });
    const models = toModels(catalog, filter);
    await context.publish({
      persist: {
        models: models as unknown as Model<Api>[],
        checkedAt: Date.now(),
      },
    });
    return models;
  }

  const stored = context.stored;
  if (stored?.models?.length) return stored.models as unknown as ProviderModelConfig[];
  // pi publishes this over the registered list, so an empty one would erase it.
  return firstModels;
}

// The catalog usually arrives in under a second, and now and then a download
// hangs. A short first attempt gets past a hang quickly, and a longer second
// one leaves time for a slow connection.
const FIRST_TIMEOUT_MS = 5_000;
const RETRY_TIMEOUT_MS = 15_000;

// fetch reports most network failures as "fetch failed" and keeps the reason
// in the cause.
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

// A cached catalog that does not convert is a cache miss, like one that does not
// parse.
function modelsFromCache(cached: { data?: unknown } | null): ProviderModelConfig[] | undefined {
  if (!cached) return undefined;
  try {
    return toModels(cached.data as DeepInfraModel[]);
  } catch {
    return undefined;
  }
}

// The models to register as the extension loads. pi awaits that, and nothing
// else in its startup can be relied on to wait for a download. Print and JSON
// modes never run a network refresh, and `pi update --models` does not load
// extensions, so on a fresh agent directory (a container, a CI job) the model
// store stays empty. A refresh that restores from the store cannot fill in for
// it: pi starts one for every provider an extension registers, each cancels the
// one before, and pi resolves --model as soon as the one it awaits settles,
// even when a later one cancelled it.
//
// pi cannot read the settings this early, so the list is unfiltered and stays
// in memory. The first network refresh that can read them writes the filtered
// store.
//
// This never throws, because pi drops an extension whose factory throws.
async function firstStartModels(): Promise<ProviderModelConfig[]> {
  const cached = await readCache(CATALOG_CACHE_FILE);
  const cachedModels = modelsFromCache(cached);
  if (isFresh(cached, CATALOG_TTL_MS) && cachedModels) return cachedModels;
  // pi's model runtime treats any PI_OFFLINE value as offline, and --offline
  // sets it, so the same test keeps this download out of an offline start.
  if (process.env.PI_OFFLINE !== undefined) return cachedModels ?? [];

  // An old catalog is good enough to start with, so it is not worth a second
  // wait on a network that is down.
  const timeouts = cachedModels ? [FIRST_TIMEOUT_MS] : [FIRST_TIMEOUT_MS, RETRY_TIMEOUT_MS];
  let failure: unknown;
  for (const timeout of timeouts) {
    try {
      const catalog = await fetchCatalog(AbortSignal.timeout(timeout));
      const models = toModels(catalog);
      // The skill reads the cached filter to know what the provider hides. This
      // download applied none, so the last network refresh's filter stays.
      await writeCache(CATALOG_CACHE_FILE, { data: catalog, filter: cached?.filter });
      return models;
    } catch (error) {
      failure = error;
    }
  }
  // Without this, all that pi says is that the model was not found.
  console.error(`pi-deepinfra: could not download the DeepInfra catalog: ${describeFailure(failure)}`);
  return cachedModels ?? [];
}

export default async function (pi: ExtensionAPI) {
  const firstModels = await firstStartModels();

  // pi binds its extension runtime after this factory runs, so every action
  // method, getSettings included, throws until a session exists. The restore
  // pass that runs during startup is before that point, so it cannot read the
  // settings and must not try: it only republishes the models pi already
  // stored, and those were filtered when they were written. A malformed
  // setting then fails one network refresh instead of emptying the picker.
  const settingsFilter = (): ModelFilter | undefined => {
    let settings: { deepinfra?: unknown } | undefined;
    try {
      settings = pi.getSettings?.() as { deepinfra?: unknown } | undefined;
    } catch {
      // Any reason the settings are not readable (the runtime is not bound yet,
      // or this context is stale after a session replacement) means there is no
      // filter to apply, not that there are no models. readFilter stays outside
      // the guard, so a typo in the settings still fails the refresh.
      return undefined;
    }
    return readFilter(settings?.deepinfra);
  };

  // pi resolves apiKey references from config: $ENV_VAR, ${ENV_VAR}, a
  // literal, or a leading !command (for example
  // "!op read 'op://Vault/Item/credential'"). pi only auto-discovers env
  // keys for its built-in providers, so the extension registers the
  // DEEPINFRA_API_KEY reference itself when the variable is set. An
  // extension-registered apiKey overrides a models.json entry, so the
  // registration is conditional: without the variable, models.json remains
  // the only source.
  pi.registerProvider(PROVIDER_ID, {
    name: PROVIDER_NAME,
    baseUrl: BASE_URL,
    api: "openai-completions",
    ...(process.env.DEEPINFRA_API_KEY ? { apiKey: "$DEEPINFRA_API_KEY" } : {}),
    models: firstModels,
    // The filter is read on the network pass rather than at module load, so a
    // change lands on the next refresh without a reload. getSettings is
    // optional because the test stub registers only registerProvider.
    refreshModels: (context) =>
      refreshModels(context, context.allowNetwork ? settingsFilter() : EMPTY_FILTER, firstModels),
  });
}
