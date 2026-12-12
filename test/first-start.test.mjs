import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CATALOG_CACHE_FILE, readCache, writeCache } from "../catalog-cache.js";
import registerDeepInfra, { refreshModels } from "../index.ts";
import { EMPTY_FILTER } from "../model-filter.js";
import { stubFetch } from "./stub-fetch.mjs";

// A first start has an empty model store: print mode, JSON mode, and a fresh
// agent directory in a container never run pi's network refresh before pi
// resolves --model, so the restore pass is the only one that can register the
// catalog in time.

const SERVING_MODEL = {
  model_name: "example/model",
  type: "text-generation",
  tags: ["openai", "tools"],
  max_tokens: 131_072,
  pricing: {
    cents_per_input_token: 1e-5,
    cents_per_output_token: 2e-5,
    rate_per_input_token_cached: 0.5,
    discount: 0.5,
  },
};

function catalogResponse(models) {
  return { ok: true, json: async () => models };
}

function refreshContext({ allowNetwork = false, stored } = {}) {
  const published = [];
  return {
    allowNetwork,
    stored,
    signal: new AbortController().signal,
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
    published,
  };
}

// Each test gets its own cache, so one test's download is never another's
// cache hit.
function freshCache(t) {
  const original = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-deepinfra-first-start-"));
  t.after(() => {
    process.env.XDG_CACHE_HOME = original;
  });
}

function setOffline(t, value) {
  const original = process.env.PI_OFFLINE;
  if (value === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = value;
  t.after(() => {
    if (original === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = original;
  });
}

function failingFetch() {
  throw new Error("fetch must not be called");
}

test("downloads the catalog on the restore pass when nothing is stored", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const models = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(models.map((model) => model.id), ["example/model"]);
});

// pi prices a turn's usage from the registered model, so the first start has
// to register the same discounted prices a network refresh would.
test("registers discounted prices from the first-start download", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const [model] = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(model.cost, { input: 0.05, output: 0.1, cacheRead: 0.025, cacheWrite: 0 });
});

// The restore pass cannot read the settings, so its download is unfiltered.
// Persisting it would put the whole catalog where the next start expects the
// filtered subset; the first network refresh that can read the settings
// writes the store instead.
test("does not persist the first-start download", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  const context = refreshContext();

  await refreshModels(context, EMPTY_FILTER);

  assert.equal(context.published.length, 0);
});

test("restores the stored catalog without downloading", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, failingFetch);

  const models = await refreshModels(
    refreshContext({ stored: { models: [{ id: "stored/model" }], checkedAt: 1 } }),
    EMPTY_FILTER,
  );

  assert.deepEqual(models.map((model) => model.id), ["stored/model"]);
});

test("serves a fresh cached catalog instead of downloading it again", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  await writeCache(CATALOG_CACHE_FILE, { data: [SERVING_MODEL] });
  stubFetch(t, failingFetch);

  const models = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(models.map((model) => model.id), ["example/model"]);
});

test("downloads again when the cached catalog is stale", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  await writeCache(CATALOG_CACHE_FILE, { data: [], fetchedAt: 0 });
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const models = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(models.map((model) => model.id), ["example/model"]);
});

// The skill reads the cached filter to know which models the provider hides.
// The first-start download did not apply one, so it must not erase the one
// the last network refresh recorded.
test("keeps the cached filter when it caches the first-start download", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  const filter = { include: ["multimodal"], exclude: [] };
  await writeCache(CATALOG_CACHE_FILE, { data: [], fetchedAt: 0, filter });
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  await refreshModels(refreshContext(), EMPTY_FILTER);

  const entry = await readCache(CATALOG_CACHE_FILE);
  assert.deepEqual(entry.filter, filter);
  assert.deepEqual(entry.data.map((model) => model.model_name), ["example/model"]);
});

test("does not download on a first start under PI_OFFLINE", async (t) => {
  freshCache(t);
  setOffline(t, "1");
  stubFetch(t, failingFetch);

  const models = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(models, []);
});

// A throw from the restore pass makes pi skip the network pass for this
// provider, so a failed first-start download has to end as an empty list.
test("returns no models when the first-start download fails", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => ({ ok: false, status: 503 }));

  const models = await refreshModels(refreshContext(), EMPTY_FILTER);

  assert.deepEqual(models, []);
});

// pi publishes whatever a network pass returns over the list the restore pass
// registered, so a network pass that cannot read the settings must not wipe
// the first-start list with an empty one.
test("serves the first-start catalog from a network pass that cannot read the settings", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  const context = refreshContext({ allowNetwork: true });

  const models = await refreshModels(context, undefined);

  assert.deepEqual(models.map((model) => model.id), ["example/model"]);
  assert.equal(context.published.length, 0);
});

// The registered hook is what pi calls during startup, before the extension
// runtime is bound and while getSettings still throws.
test("the registered refreshModels downloads on a first start while settings are unreadable", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  let registered;
  registerDeepInfra({
    registerProvider: (_id, config) => {
      registered = config;
    },
    getSettings: () => {
      throw new Error("Extension runtime not initialized.");
    },
  });

  const models = await registered.refreshModels(refreshContext());

  assert.deepEqual(models.map((model) => model.id), ["example/model"]);
});
