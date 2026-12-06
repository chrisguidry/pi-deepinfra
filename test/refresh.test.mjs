import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CATALOG_CACHE_FILE, readCache } from "../catalog-cache.js";
import { refreshModels } from "../index.ts";
import { EMPTY_FILTER } from "../model-filter.js";
import { stubFetch } from "./stub-fetch.mjs";

// Keep the cache out of the real one, and out of every other test file.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-deepinfra-refresh-cache-"));

function refreshContext({ allowNetwork, stored, signal } = {}) {
  const published = [];
  return {
    allowNetwork,
    stored,
    signal: signal ?? new AbortController().signal,
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
    published,
  };
}

function catalogResponse(models) {
  return {
    ok: true,
    json: async () => models,
  };
}

const SERVING_MODEL = {
  model_name: "example/model",
  type: "text-generation",
  tags: ["openai", "tools"],
  max_tokens: 131_072,
};

test("fetches the catalog and publishes it for persistence when network is allowed", async (t) => {
  stubFetch(t, async () => catalogResponse([SERVING_MODEL]));
  const context = refreshContext({ allowNetwork: true });

  const models = await refreshModels(context, EMPTY_FILTER);

  assert.equal(models.length, 1);
  assert.equal(models[0].id, "example/model");
  assert.equal(context.published.length, 1);
  assert.equal(context.published[0].persist.models.length, 1);
});

test("persists the thinking level map with a reasoning model", async (t) => {
  stubFetch(t, async () =>
    catalogResponse([{ ...SERVING_MODEL, tags: ["openai", "tools", "reasoning", "can-disable-reasoning"] }]),
  );
  const context = refreshContext({ allowNetwork: true });

  const models = await refreshModels(context, EMPTY_FILTER);

  assert.deepEqual(models[0].thinkingLevelMap, {
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
    off: "none",
  });
  assert.equal(context.published[0].persist.models[0].thinkingLevelMap.max, "max");
});

// A failed fetch must reach the caller. pi restores the stored list in an
// earlier pass, so letting the error out costs nothing and is the only way the
// model picker and `pi update --models` can say the refresh did not happen.
test("reports a failed network refresh instead of hiding it", async (t) => {
  stubFetch(t, async () => {
    throw new Error("connection refused");
  });
  const context = refreshContext({
    allowNetwork: true,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
  });

  await assert.rejects(refreshModels(context, EMPTY_FILTER), /connection refused/);
  assert.equal(context.published.length, 0);
});

test("reports a non-200 catalog response instead of hiding it", async (t) => {
  stubFetch(t, async () => ({ ok: false, status: 503 }));
  const context = refreshContext({
    allowNetwork: true,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
  });

  await assert.rejects(refreshModels(context, EMPTY_FILTER), /HTTP 503/);
});

test("reads only the stored catalog when network is not allowed", async (t) => {
  stubFetch(t, async () => {
    throw new Error("fetch must not be called");
  });
  const context = refreshContext({
    allowNetwork: false,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
  });

  const models = await refreshModels(context, EMPTY_FILTER);

  assert.equal(models[0].id, "stored/model");
});

// The offline pass is the one that keeps the provider usable when the network
// pass fails, so it must never throw on a missing catalog.
test("returns no models when nothing is stored and network is not allowed", async () => {
  const models = await refreshModels(refreshContext({ allowNetwork: false }), EMPTY_FILTER);

  assert.deepEqual(models, []);
});

test("propagates an abort instead of falling back", async (t) => {
  const controller = new AbortController();
  stubFetch(t, async () => {
    controller.abort();
    throw new Error("aborted");
  });
  const context = refreshContext({
    allowNetwork: true,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
    signal: controller.signal,
  });

  await assert.rejects(refreshModels(context, EMPTY_FILTER), /aborted/);
});

// pi keeps only the converted model list, and that conversion drops the tags and
// pricing fields the skill filters and ranks on. Caching the raw download is
// what lets a skill run avoid fetching the same bytes again.
test("caches the raw catalog for the skill to reuse", async (t) => {
  stubFetch(t, async () =>
    catalogResponse([
      {
        ...SERVING_MODEL,
        tags: ["openai", "tools", "reasoning"],
        pricing: { cents_per_input_token: 9e-6, discount: 0.5 },
        is_partner: false,
      },
    ]),
  );

  await refreshModels(refreshContext({ allowNetwork: true }), EMPTY_FILTER);

  const entry = await readCache(CATALOG_CACHE_FILE);
  assert.deepEqual(entry.data[0].tags, ["openai", "tools", "reasoning"]);
  assert.equal(entry.data[0].pricing.discount, 0.5);
  assert.equal(entry.data[0].is_partner, false);
});

// The filter is a settings snapshot, and pi cannot read settings until a
// session exists. A refresh that runs before then has no subset to apply, and
// fetching the whole catalog would replace the filtered one.
test("leaves the stored catalog alone when no filter is available", async (t) => {
  stubFetch(t, async () => {
    throw new Error("fetch must not be called");
  });
  const context = refreshContext({
    allowNetwork: true,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
  });

  const models = await refreshModels(context, undefined);

  assert.equal(models[0].id, "stored/model");
  assert.equal(context.published.length, 0);
});

test("returns no models when no filter is available and nothing is stored", async () => {
  const models = await refreshModels(refreshContext({ allowNetwork: true }), undefined);

  assert.deepEqual(models, []);
});
