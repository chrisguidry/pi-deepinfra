import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CATALOG_CACHE_FILE, readCache, writeCache } from "../catalog-cache.js";
import registerDeepInfra from "../index.ts";
import { stubFetch } from "./stub-fetch.mjs";

// Print and JSON modes resolve --model without ever running a network refresh,
// and pi's own startup refreshes cancel one another, so a refresh cannot be
// trusted to register the catalog in time. pi awaits the extension's factory,
// so these tests check what the factory itself registers.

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

async function registeredConfig(pi = {}) {
  let registered;
  await registerDeepInfra({
    registerProvider: (_id, config) => {
      registered = config;
    },
    ...pi,
  });
  return registered;
}

function refreshContext({ allowNetwork = false, stored, signal = new AbortController().signal } = {}) {
  const published = [];
  return {
    allowNetwork,
    stored,
    signal,
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
    published,
  };
}

function silenceErrors(t) {
  return t.mock.method(console, "error", () => {}).mock;
}

function ids(models) {
  return models.map((model) => model.id);
}

test("registers the downloaded catalog before any refresh runs", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
});

// pi prices a turn's usage from the registered model, so the first start has
// to register the same discounted prices a network refresh would.
test("registers discounted prices from the first-start download", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const { models: [model] } = await registeredConfig();

  assert.deepEqual(model.cost, { input: 0.05, output: 0.1, cacheRead: 0.025, cacheWrite: 0 });
});

test("serves a fresh cached catalog instead of downloading it again", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  await writeCache(CATALOG_CACHE_FILE, { data: [SERVING_MODEL] });
  stubFetch(t, failingFetch);

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
});

test("downloads again when the cached catalog is stale", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  await writeCache(CATALOG_CACHE_FILE, { data: [], fetchedAt: 0 });
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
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

  await registeredConfig();

  const entry = await readCache(CATALOG_CACHE_FILE);
  assert.deepEqual(entry.filter, filter);
  assert.deepEqual(entry.data.map((model) => model.model_name), ["example/model"]);
});

test("does not download on a first start under PI_OFFLINE", async (t) => {
  freshCache(t);
  setOffline(t, "1");
  stubFetch(t, failingFetch);

  const config = await registeredConfig();

  assert.deepEqual(config.models, []);
});

test("serves a stale cached catalog under PI_OFFLINE", async (t) => {
  freshCache(t);
  setOffline(t, "1");
  await writeCache(CATALOG_CACHE_FILE, { data: [SERVING_MODEL], fetchedAt: 0 });
  stubFetch(t, failingFetch);

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
});

test("downloads again when the first download fails", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  const errors = silenceErrors(t);
  const responses = [{ ok: false, status: 503 }, catalogResponse([SERVING_MODEL])];
  stubFetch(t, async () => responses.shift());

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
  assert.equal(errors.callCount(), 0);
});

test("serves the stale cached catalog and says why when the download fails", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  const errors = silenceErrors(t);
  await writeCache(CATALOG_CACHE_FILE, { data: [SERVING_MODEL], fetchedAt: 0 });
  stubFetch(t, async () => ({ ok: false, status: 503 }));

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
  assert.match(errors.calls[0].arguments[0], /HTTP 503/);
});

// pi drops an extension whose factory throws, and its network refresh with it,
// so a failed first start still has to register the provider.
test("registers no models and says why when every download fails", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  const errors = silenceErrors(t);
  stubFetch(t, async () => {
    throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.deepinfra.com") });
  });

  const config = await registeredConfig();

  assert.deepEqual(config.models, []);
  assert.match(errors.calls[0].arguments[0], /fetch failed: getaddrinfo ENOTFOUND/);
});

test("registers no models when the catalog is not a list", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  silenceErrors(t);
  stubFetch(t, async () => catalogResponse({ detail: "unavailable" }));

  const config = await registeredConfig();

  assert.deepEqual(config.models, []);
});

test("downloads the catalog when the cached one is malformed", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  await writeCache(CATALOG_CACHE_FILE, { data: { detail: "unavailable" } });
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));

  const config = await registeredConfig();

  assert.deepEqual(ids(config.models), ["example/model"]);
});

// pi publishes whatever a refresh returns over the registered list, so with
// nothing stored a refresh has to repeat that list, not empty it.
test("a restore with nothing stored keeps the first-start catalog without downloading", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  const responses = [catalogResponse([SERVING_MODEL])];
  stubFetch(t, async () => responses.shift() ?? failingFetch());
  const config = await registeredConfig();
  const context = refreshContext({ signal: AbortSignal.abort() });

  const models = await config.refreshModels(context);

  assert.deepEqual(ids(models), ["example/model"]);
  // The list is unfiltered, and the store is where the next start expects the
  // filtered subset.
  assert.equal(context.published.length, 0);
});

test("a restore prefers the stored catalog to the first-start one", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  const config = await registeredConfig();

  const models = await config.refreshModels(
    refreshContext({ stored: { models: [{ id: "stored/model" }], checkedAt: 1 } }),
  );

  assert.deepEqual(ids(models), ["stored/model"]);
});

test("a network pass that cannot read the settings keeps the first-start catalog", async (t) => {
  freshCache(t);
  setOffline(t, undefined);
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  const config = await registeredConfig({
    getSettings: () => {
      throw new Error("Extension runtime not initialized.");
    },
  });
  const context = refreshContext({ allowNetwork: true });

  const models = await config.refreshModels(context);

  assert.deepEqual(ids(models), ["example/model"]);
  assert.equal(context.published.length, 0);
});
