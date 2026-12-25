import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import registerDeepInfra from "../index.ts";
import { stubFetch } from "./stub-fetch.mjs";

// The settings-filter refresh test writes the catalog cache, so keep it out of
// the real one.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-deepinfra-register-cache-"));
// Registering downloads the catalog when none is cached. first-start.test.mjs
// covers that, so these tests register offline.
process.env.PI_OFFLINE = "1";

async function registeredProvider(t, envValue, getSettings) {
  const original = process.env.DEEPINFRA_API_KEY;
  if (envValue === undefined) {
    delete process.env.DEEPINFRA_API_KEY;
  } else {
    process.env.DEEPINFRA_API_KEY = envValue;
  }
  t.after(() => {
    if (original === undefined) {
      delete process.env.DEEPINFRA_API_KEY;
    } else {
      process.env.DEEPINFRA_API_KEY = original;
    }
  });

  let registered;
  await registerDeepInfra({
    registerProvider: (id, config) => {
      registered = { id, config };
    },
    ...(getSettings ? { getSettings } : {}),
  });
  return registered;
}

test("registers the deepinfra provider", async (t) => {
  const { id, config } = await registeredProvider(t, undefined);
  assert.equal(id, "deepinfra");
  assert.equal(config.baseUrl, "https://api.deepinfra.com/v1/openai");
  assert.equal(config.api, "openai-completions");
});

test("registers the env var reference when DEEPINFRA_API_KEY is set", async (t) => {
  const { config } = await registeredProvider(t, "dik-test");
  assert.equal(config.apiKey, "$DEEPINFRA_API_KEY");
});

test("registers no apiKey when DEEPINFRA_API_KEY is not set", async (t) => {
  const { config } = await registeredProvider(t, undefined);
  assert.equal("apiKey" in config, false);
});

// The default export reads the filter from settings at refresh time rather than
// at load time, so the registered refreshModels is where a settings change
// lands. The stub calls it with a filtered setting and verifies only the
// matching model is published.
test("the registered refreshModels reads the include filter from settings", async (t) => {
  stubFetch(t, async () => ({
    ok: true,
    json: async () => [
      { model_name: "lab/plain", type: "text-generation", tags: ["openai", "tools"], max_tokens: 131072 },
      { model_name: "lab/vision", type: "text-generation", tags: ["openai", "tools", "multimodal"], max_tokens: 131072 },
    ],
  }));
  const { config } = await registeredProvider(t, undefined, () => ({
    deepinfra: { include: ["multimodal"], exclude: [] },
  }));
  const published = [];

  const models = await config.refreshModels({
    allowNetwork: true,
    signal: new AbortController().signal,
    stored: undefined,
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
  });

  assert.deepEqual(models.map((model) => model.id), ["lab/vision"]);
  assert.deepEqual(published[0].persist.models.map((model) => model.id), ["lab/vision"]);
});

// pi binds its extension runtime after the factory runs, so every action
// method, getSettings included, throws until a session exists. The restore pass
// that runs during startup is before that point, and the catalog it restores was
// filtered when it was written, so the restore has to go on without the settings
// rather than leave the picker empty.
function unreadableSettings() {
  throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
}

test("the registered refreshModels restores the stored catalog when settings are unreadable", async (t) => {
  stubFetch(t, async () => {
    throw new Error("fetch must not be called");
  });
  const { config } = await registeredProvider(t, undefined, unreadableSettings);

  const models = await config.refreshModels({
    allowNetwork: false,
    signal: new AbortController().signal,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
    publish: async () => true,
  });

  assert.deepEqual(models.map((model) => model.id), ["stored/model"]);
});

// A typo has to fail a refresh, not the restore. If the restore read the
// settings it would throw before publishing the stored list, and pi would show
// an empty provider without a word.
test("the registered refreshModels restores the stored catalog when a setting is malformed", async (t) => {
  stubFetch(t, async () => {
    throw new Error("fetch must not be called");
  });
  const { config } = await registeredProvider(t, undefined, () => ({ deepinfra: { includes: ["zdr"] } }));

  const models = await config.refreshModels({
    allowNetwork: false,
    signal: new AbortController().signal,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
    publish: async () => true,
  });

  assert.deepEqual(models.map((model) => model.id), ["stored/model"]);
});

// Without the settings there is no subset to apply, and downloading the whole
// catalog would persist it over the filtered one the picker and the skill read.
test("the registered refreshModels keeps the stored catalog when settings are unreadable during a network pass", async (t) => {
  stubFetch(t, async () => {
    throw new Error("fetch must not be called");
  });
  const { config } = await registeredProvider(t, undefined, unreadableSettings);
  const published = [];

  const models = await config.refreshModels({
    allowNetwork: true,
    signal: new AbortController().signal,
    stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
  });

  assert.deepEqual(models.map((model) => model.id), ["stored/model"]);
  assert.equal(published.length, 0);
});

// Only unavailable settings are tolerated. A typo in the settings must still
// fail the refresh instead of quietly registering every model.
test("a malformed deepinfra setting still fails the refresh", async (t) => {
  stubFetch(t, async () => ({ ok: true, json: async () => [] }));
  const { config } = await registeredProvider(t, undefined, () => ({ deepinfra: { includes: ["zdr"] } }));

  await assert.rejects(
    async () =>
      config.refreshModels({
        allowNetwork: true,
        signal: new AbortController().signal,
        stored: undefined,
        publish: async () => true,
      }),
    /unknown deepinfra settings key "includes"/,
  );
});
