import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CATALOG_CACHE_FILE, readCache } from "../catalog-cache.js";
import { refreshModels, toModels } from "../index.ts";
import { EMPTY_FILTER, describeFilter, filterIsEmpty, matchesFilter, readFilter, validateFilter } from "../model-filter.js";
import { stubFetch } from "./stub-fetch.mjs";

// Keep the refresh test's cache write out of the real cache.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-deepinfra-filter-cache-"));

// A catalog entry that passes the serving filter; tests override one field at a time.
function entry(overrides = {}) {
  return {
    model_name: "lab/model",
    type: "text-generation",
    tags: ["openai", "tools", "multimodal"],
    max_tokens: 131_072,
    ...overrides,
  };
}

test("absent settings give an empty filter", () => {
  assert.deepEqual(readFilter(undefined), { include: [], exclude: [] });
  assert.equal(filterIsEmpty(readFilter(undefined)), true);
  assert.equal(filterIsEmpty(readFilter({ include: [], exclude: [] })), true);
});

test("null settings give an empty filter", () => {
  assert.equal(readFilter(null), EMPTY_FILTER);
  assert.equal(filterIsEmpty(readFilter(null)), true);
});

test("a valid filter normalizes to string arrays", () => {
  assert.deepEqual(readFilter({ include: ["tools", "zdr"], exclude: ["fp4"] }), {
    include: ["tools", "zdr"],
    exclude: ["fp4"],
  });
});

test("a filter with only one list normalizes the other to empty", () => {
  assert.deepEqual(readFilter({ include: ["tools"] }), { include: ["tools"], exclude: [] });
  assert.deepEqual(readFilter({ exclude: ["fp4"] }), { include: [], exclude: ["fp4"] });
});

test("a non-object settings value throws naming the setting", () => {
  assert.throws(() => readFilter("tools"), /deepinfra settings/);
  assert.throws(() => readFilter(["tools"]), /deepinfra settings/);
});

test("a misspelled key throws naming it and the real keys", () => {
  assert.throws(() => readFilter({ includes: ["zdr"] }), /unknown deepinfra settings key "includes"; expected include or exclude/);
  assert.throws(() => readFilter({ exlude: ["fp4"] }), /exlude/);
  assert.throws(() => readFilter({ includes: ["zdr"] }), /include or exclude/);
});

test("a non-array list throws naming the setting", () => {
  assert.throws(() => readFilter({ include: "tools" }), /deepinfra\.include/);
  assert.throws(() => readFilter({ exclude: 3 }), /deepinfra\.exclude/);
});

test("a non-string or empty token throws naming the setting", () => {
  assert.throws(() => readFilter({ include: [42] }), /deepinfra\.include/);
  assert.throws(() => readFilter({ exclude: [""] }), /deepinfra\.exclude/);
});

test("a token with surrounding whitespace throws", () => {
  assert.throws(() => readFilter({ include: [" tools"] }), /deepinfra\.include/);
  assert.throws(() => readFilter({ exclude: ["tools "] }), /deepinfra\.exclude/);
});

test("include keeps a model with every token", () => {
  const filter = readFilter({ include: ["tools", "multimodal"], exclude: [] });

  assert.equal(matchesFilter(entry(), filter), true);
});

test("include drops a model missing one token", () => {
  const filter = readFilter({ include: ["tools", "multimodal"], exclude: [] });

  assert.equal(matchesFilter(entry({ tags: ["openai", "tools"] }), filter), false);
  assert.equal(matchesFilter(entry({ tags: ["openai", "multimodal"] }), filter), false);
});

test("exclude drops a model on any token", () => {
  const filter = readFilter({ include: [], exclude: ["tools", "fp4"] });

  assert.equal(matchesFilter(entry(), filter), false);
  assert.equal(matchesFilter(entry({ tags: ["openai", "multimodal", "fp4"] }), filter), false);
  assert.equal(matchesFilter(entry({ tags: ["openai", "multimodal"] }), filter), true);
});

test("zdr resolves from the entry field", () => {
  const filter = readFilter({ include: ["zdr"], exclude: [] });

  assert.equal(matchesFilter(entry({ zdr: true }), filter), true);
  assert.equal(matchesFilter(entry({ zdr: false }), filter), false);
});

test("zdr falls back to the partner flag when the field is absent", () => {
  const filter = readFilter({ include: ["zdr"], exclude: [] });

  assert.equal(matchesFilter(entry({ is_partner: false }), filter), true);
  assert.equal(matchesFilter(entry({ is_partner: true }), filter), false);
});

test("zdr fails closed when the entry carries neither field", () => {
  const filter = readFilter({ include: ["zdr"], exclude: [] });

  assert.equal(matchesFilter(entry(), filter), false);
});

test("validateFilter accepts a real tag", () => {
  assert.doesNotThrow(() => validateFilter(readFilter({ include: ["multimodal"] }), [entry()]));
  assert.doesNotThrow(() => validateFilter(readFilter({ exclude: ["fp4"] }), [entry({ tags: ["openai", "tools", "multimodal", "fp4"] })]));
});

test("validateFilter accepts zdr without a catalog tag", () => {
  assert.doesNotThrow(() => validateFilter(readFilter({ include: ["zdr"] }), [entry()]));
});

test("validateFilter throws on a typo, naming the token", () => {
  assert.throws(() => validateFilter(readFilter({ include: ["mutlimodal"] }), [entry()]), /mutlimodal/);
  assert.throws(() => validateFilter(readFilter({ exclude: ["f4p"] }), [entry()]), /f4p/);
});

test("toModels applies the filter before converting", () => {
  const catalog = [
    entry({ model_name: "lab/plain", tags: ["openai", "tools"] }),
    entry({ model_name: "lab/vision", tags: ["openai", "tools", "multimodal"] }),
  ];

  const models = toModels(catalog, readFilter({ include: ["multimodal"], exclude: [] }));

  assert.deepEqual(models.map((model) => model.id), ["lab/vision"]);
});

test("describeFilter renders a footer string", () => {
  assert.equal(describeFilter(EMPTY_FILTER), "");
  assert.equal(describeFilter(readFilter({ include: ["zdr", "multimodal"] })), "include zdr, multimodal");
  assert.equal(describeFilter(readFilter({ exclude: ["fp4"] })), "exclude fp4");
  assert.equal(describeFilter(readFilter({ include: ["zdr"], exclude: ["fp4"] })), "include zdr; exclude fp4");
});

test("a filtered refresh publishes only matching models and caches the filter", async (t) => {
  stubFetch(t, async () => ({
    ok: true,
    json: async () => [
      entry({ model_name: "lab/plain", tags: ["openai", "tools"] }),
      entry({ model_name: "lab/vision", tags: ["openai", "tools", "multimodal"] }),
    ],
  }));
  const published = [];

  const models = await refreshModels(
    {
      allowNetwork: true,
      signal: new AbortController().signal,
      stored: undefined,
      publish: async (publication) => {
        published.push(publication);
        return true;
      },
    },
    readFilter({ include: ["multimodal"], exclude: [] }),
  );

  assert.deepEqual(models.map((model) => model.id), ["lab/vision"]);
  assert.deepEqual(published[0].persist.models.map((model) => model.id), ["lab/vision"]);
  const cached = await readCache(CATALOG_CACHE_FILE);
  assert.deepEqual(cached.filter, { include: ["multimodal"], exclude: [] });
});

// What was persisted is already filtered, and there are no tags to re-filter
// with offline, so the offline pass must not second-guess the stored list.
test("the offline pass returns the stored models regardless of filter", async () => {
  const models = await refreshModels(
    {
      allowNetwork: false,
      stored: { models: [{ id: "stored/model" }], checkedAt: 1 },
      publish: async () => true,
    },
    readFilter({ include: ["multimodal"], exclude: [] }),
  );

  assert.deepEqual(models.map((model) => model.id), ["stored/model"]);
});