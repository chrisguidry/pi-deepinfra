// The settings-driven lists that narrow the model picker and the skill.
//
// A user sets `deepinfra.include` and `deepinfra.exclude` in pi's settings to
// keep the /model list manageable. The provider filters the catalog before
// registering it, and the skill filters the same catalog so it never
// recommends a model pi cannot route to.
//
// Plain JavaScript on purpose. pi loads the extension through jiti and the
// skill runs this file with plain node, and a `.js` specifier resolves under
// both without extra tooling or a build step.

// `zdr` is the only token that is not a literal catalog tag. DeepInfra's
// catalog lists it as a boolean field on recent entries and as the absence of
// `is_partner` on older ones, so a filter token has to resolve both ways.
export const FILTER_QUASI_TAGS = ["zdr"];

// Consumers treat the empty filter as a shared constant, so it must never be
// mutated. The type annotation keeps the frozen empty arrays readable as the
// mutable ModelFilter the rest of the code passes around.
/**
 * @typedef {{ include: string[], exclude: string[] }} ModelFilter
 */
/** @type {ModelFilter} */
export const EMPTY_FILTER = Object.freeze({
  include: Object.freeze([]),
  exclude: Object.freeze([]),
});

/**
 * @typedef {Object} FilterEntry
 * @property {string[]} [tags]
 * @property {boolean} [zdr]
 * @property {boolean} [is_partner]
 */

function describeValue(value) {
  if (typeof value === "string") return `"${value}"`;
  return JSON.stringify(value);
}

function normalizeList(list, setting) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    throw new Error(`${setting} must be an array, got ${describeValue(list)}`);
  }
  return list.map((token) => {
    if (typeof token !== "string" || token.trim() === "") {
      throw new Error(`${setting} must be a list of non-empty strings, got ${describeValue(token)}`);
    }
    if (token !== token.trim()) {
      throw new Error(`${setting} token "${token}" has surrounding whitespace`);
    }
    return token;
  });
}

// Absent or empty means no constraint, and a malformed value is a typo the
// user cannot see once the picker is empty, so it fails loudly here rather
// than silently registering nothing.
export function readFilter(raw) {
  if (raw === undefined || raw === null) return EMPTY_FILTER;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`deepinfra settings must be an object, got ${describeValue(raw)}`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "include" && key !== "exclude") {
      throw new Error(`unknown deepinfra settings key "${key}"; expected include or exclude`);
    }
  }
  return {
    include: normalizeList(raw.include, "deepinfra.include"),
    exclude: normalizeList(raw.exclude, "deepinfra.exclude"),
  };
}

export function filterIsEmpty(filter) {
  return filter.include.length === 0 && filter.exclude.length === 0;
}

function hasTag(entry, tags, token) {
  if (token === "zdr") {
    // A retention claim has to come from the catalog; a missing field is no
    // proof of zero retention, so an entry that carries neither field is not
    // ZDR. For a privacy filter the unknown case fails closed.
    if (entry.zdr !== undefined) return entry.zdr;
    if (entry.is_partner !== undefined) return !entry.is_partner;
    return false;
  }
  return tags.includes(token);
}

// `include` is a conjunction and `exclude` is a disjunction. A model that
// fails either test is dropped before registration, so it never reaches /model.
export function matchesFilter(entry, filter) {
  const tags = entry.tags ?? [];
  if (filter.include.some((token) => !hasTag(entry, tags, token))) return false;
  if (filter.exclude.some((token) => hasTag(entry, tags, token))) return false;
  return true;
}

// A token that names no tag on any entry is a typo, and a typo here empties
// the picker. Checking against the catalog in hand rather than a hard-coded
// list means a tag DeepInfra adds tomorrow works without a release.
export function validateFilter(filter, catalog) {
  if (filterIsEmpty(filter)) return;
  const known = new Set();
  for (const entry of catalog) {
    for (const tag of entry.tags ?? []) known.add(tag);
  }
  for (const token of [...filter.include, ...filter.exclude]) {
    if (!known.has(token) && !FILTER_QUASI_TAGS.includes(token)) {
      const setting = filter.include.includes(token) ? "deepinfra.include" : "deepinfra.exclude";
      throw new Error(`${setting} token "${token}" matches no catalog tag`);
    }
  }
}

// A short human string for footers, so a run says it only shows a subset
// instead of passing a filtered list off as the whole catalog.
export function describeFilter(filter) {
  const parts = [];
  if (filter.include.length > 0) parts.push(`include ${filter.include.join(", ")}`);
  if (filter.exclude.length > 0) parts.push(`exclude ${filter.exclude.join(", ")}`);
  return parts.join("; ");
}