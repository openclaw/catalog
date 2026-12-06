// Pure diff of two catalog snapshots. No filesystem, no process exit.
// Rates are compared as Math.round(rate * PRICE_SCALE) so a binary dust
// value such as 0.024999999999999994 is exactly 10x 0.25, not a jump.
import { generationProblems } from "./generations.mjs";

export const PRICE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"];
export const PRICE_SCALE = 1_000_000_000;
export const MAX_PRICE_RATIO = 10;
export const LIST_CAP = 200;
export const JUMP_SAMPLE_CAP = 20;
export const MAX_REPORT_BYTES = 512 * 1024;

const FEEDS = ["v1", "v2", "v3"];
const MAP_KEYS = ["v1Pricing", "v2Upstream", "v2Provider", "v3Upstream", "v3Provider"];

export class PriceShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = "PriceShapeError";
  }
}

const cmp = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

const scale = (rate) => Math.round(rate * PRICE_SCALE);

function requireRate(value, where) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PriceShapeError(`${where} is not a finite nonnegative number`);
  }
  const scaled = scale(value);
  if (!Number.isSafeInteger(scaled) || !Number.isSafeInteger(scaled * MAX_PRICE_RATIO)) {
    throw new PriceShapeError(`${where} is outside the price scale`);
  }
  return value;
}

function movement(before, after) {
  const beforeEmpty = before === undefined || before === 0;
  const afterEmpty = after === undefined || after === 0;
  if (beforeEmpty && afterEmpty) return { kind: "same" };
  if (beforeEmpty) return { kind: "first" };
  if (afterEmpty) return { kind: "wipe" };
  const b = scale(before);
  const a = scale(after);
  if (a === b) return { kind: "same" };
  if (a > b * MAX_PRICE_RATIO || b > a * MAX_PRICE_RATIO) {
    return { kind: "jump", ratio: Math.max(a, b) / Math.min(a, b) };
  }
  return { kind: "ok" };
}

function readRates(obj, where) {
  const rates = {};
  if (!obj || typeof obj !== "object") return rates;
  for (const field of PRICE_FIELDS) {
    if (!Object.hasOwn(obj, field)) continue;
    rates[field] = requireRate(obj[field], `${where} field=${field}`);
  }
  return rates;
}

function readTiers(obj, where) {
  const tiers = new Map();
  if (!obj || !Object.hasOwn(obj, "tieredPricing")) return tiers;
  const list = obj.tieredPricing;
  if (!Array.isArray(list)) {
    throw new PriceShapeError(`${where} tieredPricing is not an array`);
  }
  for (const tier of list) {
    if (!tier || typeof tier !== "object" || !Array.isArray(tier.range)) {
      throw new PriceShapeError(`${where} tier is missing a range array`);
    }
    const key = JSON.stringify(tier.range);
    if (tiers.has(key)) throw new PriceShapeError(`${where} has two tiers with the same range`);
    tiers.set(key, { range: tier.range, rates: readRates(tier, `${where} tier`) });
  }
  return tiers;
}

function readEntry(obj, where) {
  return { rates: readRates(obj, where), tiers: readTiers(obj, where), alternatives: readAlternatives(obj, where) };
}

function readAlternatives(obj, where) {
  const alternatives = new Map();
  if (!obj || !Object.hasOwn(obj, "alternatives") || obj.alternatives == null) return alternatives;
  if (!Array.isArray(obj.alternatives)) {
    throw new PriceShapeError(`${where} alternatives is not an array`);
  }
  for (const alt of obj.alternatives) {
    const source = alt?.source;
    if (typeof source !== "string" || source === "") {
      throw new PriceShapeError(`${where} alternative is missing a source`);
    }
    if (alternatives.has(source)) {
      throw new PriceShapeError(`${where} has two alternatives with source=${source}`);
    }
    alternatives.set(source, { rates: readRates(alt, where), tiers: readTiers(alt, where) });
  }
  return alternatives;
}

function rowRates(version, model, provider, id) {
  const where = `${version} row provider=${provider} id=${id}`;
  if (version === "v1") {
    const cost = model.cost;
    if (cost == null) return { rates: {}, tiers: new Map(), status: null };
    if (typeof cost !== "object") throw new PriceShapeError(`${where} cost is not an object`);
    return { rates: readRates(cost, where), tiers: readTiers(cost, where), status: null };
  }
  const pricing = model.pricing;
  if (pricing == null || pricing.status === "unknown" || pricing.status === "unavailable") {
    if (pricing && (PRICE_FIELDS.some((field) => pricing[field] != null) || pricing.tieredPricing != null)) {
      throw new PriceShapeError(`${where} has numeric rates while status is not known`);
    }
    return { rates: {}, tiers: new Map(), status: pricing?.status ?? null };
  }
  if (pricing.status !== "known") {
    throw new PriceShapeError(`${where} has pricing status ${JSON.stringify(pricing.status)}`);
  }
  return { rates: readRates(pricing, where), tiers: readTiers(pricing, where), status: "known" };
}

function readMap(obj, where) {
  const map = new Map();
  if (obj == null) return map;
  if (typeof obj !== "object" || Array.isArray(obj)) {
    throw new PriceShapeError(`${where} is not an object`);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value == null || typeof value !== "object" || Array.isArray(value)) {
      throw new PriceShapeError(`${where} key=${key} is not an object`);
    }
    map.set(key, readEntry(value, `${where} key=${key}`));
  }
  return map;
}

export function indexFeed(bundle, version) {
  if (!bundle || typeof bundle !== "object") throw new PriceShapeError(`${version} catalog is not an object`);
  const rows = new Map();
  if (version === "v1") {
    if (bundle.providers == null || typeof bundle.providers !== "object" || Array.isArray(bundle.providers)) {
      throw new PriceShapeError("v1 providers is not an object");
    }
    for (const [provider, entry] of Object.entries(bundle.providers)) {
      for (const model of entry?.models ?? []) {
        const id = model?.id;
        if (typeof id !== "string" || id === "") throw new PriceShapeError(`v1 row provider=${provider} is missing an id`);
        const key = `${provider}\0${id}`;
        if (rows.has(key)) throw new PriceShapeError(`duplicate v1 row provider=${provider} id=${id}`);
        const priced = rowRates("v1", model, provider, id);
        rows.set(key, { provider, id, ...priced });
      }
    }
  } else {
    if (!Array.isArray(bundle.models)) throw new PriceShapeError(`${version} models is not an array`);
    for (const model of bundle.models) {
      const provider = model?.provider;
      const id = model?.id;
      if (typeof provider !== "string" || provider === "" || typeof id !== "string" || id === "") {
        throw new PriceShapeError(`${version} row is missing provider or id`);
      }
      const key = `${provider}\0${id}`;
      if (rows.has(key)) throw new PriceShapeError(`duplicate ${version} row provider=${provider} id=${id}`);
      const priced = rowRates(version, model, provider, id);
      rows.set(key, { provider, id, status: priced.status ?? null, rates: priced.rates, tiers: priced.tiers });
    }
  }
  const maps = version === "v1"
    ? { pricing: readMap(bundle.pricing, "v1 pricing") }
    : {
      upstream: readMap(bundle.upstreamPricing, `${version} upstreamPricing`),
      provider: readMap(bundle.providerPricing, `${version} providerPricing`),
    };
  return {
    rows,
    maps,
    generatedAt: bundle.generatedAt,
    sourceCommit: bundle.sourceCommit,
  };
}

function fieldMoves(beforeRates, afterRates) {
  const moves = [];
  for (const field of PRICE_FIELDS) {
    const hasBefore = Object.hasOwn(beforeRates, field);
    const hasAfter = Object.hasOwn(afterRates, field);
    if (!hasBefore && !hasAfter) continue;
    const before = hasBefore ? beforeRates[field] : undefined;
    const after = hasAfter ? afterRates[field] : undefined;
    const move = movement(before, after);
    if (move.kind === "same") continue;
    moves.push({ field, before, after, ...move });
  }
  return moves;
}

function tierField(range, field) {
  return `tier:${range.join(":")}:${field}`;
}

function compareTiers(beforeTiers, afterTiers) {
  let tierChangeCount = 0;
  const jumps = [];
  const keys = [...new Set([...beforeTiers.keys(), ...afterTiers.keys()])].sort(cmp);
  for (const key of keys) {
    const before = beforeTiers.get(key);
    const after = afterTiers.get(key);
    if (!before || !after) {
      tierChangeCount += 1;
      continue;
    }
    const moves = fieldMoves(before.rates, after.rates);
    if (moves.length > 0) tierChangeCount += 1;
    for (const move of moves) {
      if (move.kind === "wipe" || move.kind === "jump") {
        jumps.push({ ...move, field: tierField(before.range, move.field) });
      }
    }
  }
  return { tierChangeCount, jumps };
}

function jumpRecord(feed, scope, identity, move) {
  const record = {
    feed,
    scope,
    field: move.field,
    from: move.before === undefined ? null : move.before,
    to: move.after === undefined ? null : move.after,
    ...identity,
  };
  if (move.kind === "wipe") record.wipe = true;
  else record.ratio = Math.round(move.ratio * 100) / 100;
  return record;
}

function compareEntry(before, after) {
  const changes = [];
  const jumpMoves = [];
  for (const move of fieldMoves(before.rates, after.rates)) {
    changes.push({
      field: move.field,
      from: move.before === undefined ? null : move.before,
      to: move.after === undefined ? null : move.after,
    });
    if (move.kind === "wipe" || move.kind === "jump") jumpMoves.push(move);
  }
  const tiers = compareTiers(before.tiers, after.tiers);
  return { changes, tierChangeCount: tiers.tierChangeCount, jumpMoves, tierJumps: tiers.jumps };
}

function byProviderId(left, right) {
  return cmp(left.provider, right.provider) || cmp(left.id, right.id);
}

function emptyMapCounts() {
  return { addedCount: 0, removedCount: 0, priceChangeCount: 0 };
}

function diffRows(previous, next, version) {
  const added = [];
  const removed = [];
  const priceChanges = [];
  const jumps = [];
  const keys = [...new Set([...previous.keys(), ...next.keys()])].sort(cmp);
  for (const key of keys) {
    const before = previous.get(key);
    const after = next.get(key);
    if (!before) {
      added.push({ provider: after.provider, id: after.id });
      continue;
    }
    if (!after) {
      removed.push({ provider: before.provider, id: before.id });
      continue;
    }
    const compared = compareEntry(before, after);
    if (compared.changes.length > 0 || compared.tierChangeCount > 0) {
      priceChanges.push({
        provider: after.provider,
        id: after.id,
        tierChangeCount: compared.tierChangeCount,
        changes: compared.changes,
      });
    }
    const identity = { provider: after.provider, id: after.id };
    // The publisher drops rates when a row becomes unknown or unavailable.
    // That is not a 10x jump. A known row that goes to 0 or loses a field still is.
    const authoritativeDrop = after.status === "unknown" || after.status === "unavailable";
    for (const move of compared.jumpMoves) {
      if (authoritativeDrop && move.kind === "wipe") continue;
      jumps.push(jumpRecord(version, "row", identity, move));
    }
    for (const move of compared.tierJumps) {
      if (authoritativeDrop && move.kind === "wipe") continue;
      jumps.push(jumpRecord(version, "row", identity, move));
    }
  }
  added.sort(byProviderId);
  removed.sort(byProviderId);
  priceChanges.sort(byProviderId);
  return { added, removed, priceChanges, jumps };
}

function diffOneMap(previous, next, version, scope) {
  const counts = emptyMapCounts();
  const jumps = [];
  const keys = [...new Set([...previous.keys(), ...next.keys()])].sort(cmp);
  for (const key of keys) {
    const before = previous.get(key);
    const after = next.get(key);
    if (!before) {
      counts.addedCount += 1;
      continue;
    }
    if (!after) {
      counts.removedCount += 1;
      continue;
    }
    const compared = compareEntry(
      { rates: before.rates, tiers: before.tiers },
      { rates: after.rates, tiers: after.tiers },
    );
    if (compared.changes.length > 0 || compared.tierChangeCount > 0) counts.priceChangeCount += 1;
    for (const move of compared.jumpMoves) jumps.push(jumpRecord(version, scope, { key }, move));
    for (const move of compared.tierJumps) jumps.push(jumpRecord(version, scope, { key }, move));
    const altKeys = [...new Set([...before.alternatives.keys(), ...after.alternatives.keys()])].sort(cmp);
    for (const source of altKeys) {
      const altBefore = before.alternatives.get(source);
      const altAfter = after.alternatives.get(source);
      const altKey = `${key} alt ${source}`;
      if (!altBefore) {
        counts.addedCount += 1;
        continue;
      }
      if (!altAfter) {
        counts.removedCount += 1;
        continue;
      }
      const altCompared = compareEntry(altBefore, altAfter);
      if (altCompared.changes.length > 0 || altCompared.tierChangeCount > 0) counts.priceChangeCount += 1;
      for (const move of altCompared.jumpMoves) jumps.push(jumpRecord(version, scope, { key: altKey }, move));
      for (const move of altCompared.tierJumps) jumps.push(jumpRecord(version, scope, { key: altKey }, move));
    }
  }
  return { counts, jumps };
}

function mapAddsOnly(map) {
  return { addedCount: map.size, removedCount: 0, priceChangeCount: 0 };
}

function capFeed(feed) {
  const truncated = feed.addedCount > LIST_CAP || feed.removedCount > LIST_CAP || feed.priceChangeCount > LIST_CAP;
  return {
    ...feed,
    truncated,
    added: feed.added.slice(0, LIST_CAP),
    removed: feed.removed.slice(0, LIST_CAP),
    priceChanges: feed.priceChanges.slice(0, LIST_CAP),
  };
}

export function diffFeed(previous, next, version) {
  const nextIndex = indexFeed(next, version);
  if (previous == null) {
    const added = [...nextIndex.rows.values()].map(({ provider, id }) => ({ provider, id })).sort(byProviderId);
    const maps = version === "v1"
      ? { pricing: mapAddsOnly(nextIndex.maps.pricing) }
      : { upstream: mapAddsOnly(nextIndex.maps.upstream), provider: mapAddsOnly(nextIndex.maps.provider) };
    return {
      feed: capFeed({
        generatedAt: next.generatedAt,
        sourceCommit: next.sourceCommit,
        baselineGeneratedAt: null,
        rows: nextIndex.rows.size,
        addedCount: added.length,
        removedCount: 0,
        priceChangeCount: 0,
        added,
        removed: [],
        priceChanges: [],
      }),
      jumps: [],
      maps,
    };
  }
  const previousIndex = indexFeed(previous, version);
  const rows = diffRows(previousIndex.rows, nextIndex.rows, version);
  const maps = {};
  const jumps = [...rows.jumps];
  if (version === "v1") {
    const pricing = diffOneMap(previousIndex.maps.pricing, nextIndex.maps.pricing, version, "pricing");
    maps.pricing = pricing.counts;
    jumps.push(...pricing.jumps);
  } else {
    const upstream = diffOneMap(previousIndex.maps.upstream, nextIndex.maps.upstream, version, "upstream");
    const provider = diffOneMap(previousIndex.maps.provider, nextIndex.maps.provider, version, "provider");
    maps.upstream = upstream.counts;
    maps.provider = provider.counts;
    jumps.push(...upstream.jumps, ...provider.jumps);
  }
  return {
    feed: capFeed({
      generatedAt: next.generatedAt,
      sourceCommit: next.sourceCommit,
      baselineGeneratedAt: previous.generatedAt ?? null,
      rows: nextIndex.rows.size,
      addedCount: rows.added.length,
      removedCount: rows.removed.length,
      priceChangeCount: rows.priceChanges.length,
      added: rows.added,
      removed: rows.removed,
      priceChanges: rows.priceChanges,
    }),
    jumps,
    maps,
  };
}

function jumpOrder(left, right) {
  const leftId = left.scope === "row" ? `${left.provider}\0${left.id}` : left.key;
  const rightId = right.scope === "row" ? `${right.provider}\0${right.id}` : right.key;
  return cmp(left.feed, right.feed) || cmp(left.scope, right.scope) || cmp(leftId, rightId) || cmp(left.field, right.field);
}

export function collectJumps(indexedPrevious, indexedNext, version) {
  if (!indexedPrevious || !indexedNext) return [];
  const rows = diffRows(indexedPrevious.rows, indexedNext.rows, version);
  const jumps = [...rows.jumps];
  if (version === "v1") {
    jumps.push(...diffOneMap(indexedPrevious.maps.pricing, indexedNext.maps.pricing, version, "pricing").jumps);
  } else {
    jumps.push(...diffOneMap(indexedPrevious.maps.upstream, indexedNext.maps.upstream, version, "upstream").jumps);
    jumps.push(...diffOneMap(indexedPrevious.maps.provider, indexedNext.maps.provider, version, "provider").jumps);
  }
  jumps.sort(jumpOrder);
  return jumps;
}

export function subjectPhrase(v2Feed) {
  const parts = [`+${v2Feed.addedCount} models`];
  if (v2Feed.removedCount > 0) parts.push(`-${v2Feed.removedCount} models`);
  parts.push(`${v2Feed.priceChangeCount} price updates`);
  return parts.join(", ");
}

export function gateShouldFail({ mode, allowPriceJump, jumps, shapeError }) {
  if (shapeError) return true;
  if (mode === "rollback") return false;
  if (allowPriceJump) return false;
  return jumps.length > 0;
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort(cmp).map((key) => [key, sortValue(value[key])]));
  }
  return value;
}

export function reportBytes(report) {
  return `${JSON.stringify(sortValue(report), null, 2)}\n`;
}

export function buildReport({ previous, next, rollback = false, restoredFrom = null, allowPriceJump = false }) {
  const problems = generationProblems(next.v1, next.v2, next.v3);
  if (problems.length > 0) throw new PriceShapeError(`generation: ${problems.join("; ")}`);
  const feeds = {};
  const jumps = [];
  const mapCounts = {
    v1Pricing: emptyMapCounts(),
    v2Upstream: emptyMapCounts(),
    v2Provider: emptyMapCounts(),
    v3Upstream: emptyMapCounts(),
    v3Provider: emptyMapCounts(),
  };
  for (const version of FEEDS) {
    const diff = diffFeed(previous[version], next[version], version);
    feeds[version] = diff.feed;
    jumps.push(...diff.jumps);
    if (version === "v1") mapCounts.v1Pricing = diff.maps.pricing;
    if (version === "v2") {
      mapCounts.v2Upstream = diff.maps.upstream;
      mapCounts.v2Provider = diff.maps.provider;
    }
    if (version === "v3") {
      mapCounts.v3Upstream = diff.maps.upstream;
      mapCounts.v3Provider = diff.maps.provider;
    }
  }
  jumps.sort(jumpOrder);
  const jumpCount = jumps.length;
  const truncated = FEEDS.some((version) => feeds[version].truncated) || jumpCount > JUMP_SAMPLE_CAP;
  const report = {
    schemaVersion: 1,
    kind: "catalog-changes",
    generatedAt: next.v2.generatedAt,
    sourceCommit: next.v2.sourceCommit,
    rollback,
    restoredFrom,
    allowPriceJump: rollback ? false : allowPriceJump,
    truncated,
    jumpCount,
    jumps: jumps.slice(0, JUMP_SAMPLE_CAP),
    maps: mapCounts,
    feeds,
  };
  return report;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function assertReportShape(report) {
  if (!report || report.schemaVersion !== 1 || report.kind !== "catalog-changes") {
    throw new PriceShapeError("changes report schema is not catalog-changes v1");
  }
  if (typeof report.rollback !== "boolean" || typeof report.allowPriceJump !== "boolean" || typeof report.truncated !== "boolean") {
    throw new PriceShapeError("changes report flags are not booleans");
  }
  if (report.restoredFrom !== null && typeof report.restoredFrom !== "string") {
    throw new PriceShapeError("changes report restoredFrom is not a string or null");
  }
  if (!isCount(report.jumpCount) || !Array.isArray(report.jumps)) {
    throw new PriceShapeError("changes report jumps are invalid");
  }
  if (report.jumps.length !== Math.min(report.jumpCount, JUMP_SAMPLE_CAP)) {
    throw new PriceShapeError("changes report jump sample length does not match jumpCount");
  }
  if (!report.feeds || FEEDS.some((version) => !report.feeds[version])) {
    throw new PriceShapeError("changes report is missing a feed");
  }
  let feedTruncated = false;
  for (const version of FEEDS) {
    const feed = report.feeds[version];
    for (const name of ["addedCount", "removedCount", "priceChangeCount", "rows"]) {
      if (!isCount(feed[name])) throw new PriceShapeError(`${version} ${name} is not a count`);
    }
    if (!Array.isArray(feed.added) || !Array.isArray(feed.removed) || !Array.isArray(feed.priceChanges)) {
      throw new PriceShapeError(`${version} change lists are not arrays`);
    }
    if (feed.added.length !== Math.min(feed.addedCount, LIST_CAP)) {
      throw new PriceShapeError(`${version} added length does not match addedCount`);
    }
    if (feed.removed.length !== Math.min(feed.removedCount, LIST_CAP)) {
      throw new PriceShapeError(`${version} removed length does not match removedCount`);
    }
    if (feed.priceChanges.length !== Math.min(feed.priceChangeCount, LIST_CAP)) {
      throw new PriceShapeError(`${version} priceChanges length does not match priceChangeCount`);
    }
    const truncated = feed.addedCount > LIST_CAP || feed.removedCount > LIST_CAP || feed.priceChangeCount > LIST_CAP;
    if (feed.truncated !== truncated) throw new PriceShapeError(`${version} truncated flag does not match its counts`);
    feedTruncated ||= truncated;
  }
  const truncated = feedTruncated || report.jumpCount > JUMP_SAMPLE_CAP;
  if (report.truncated !== truncated) throw new PriceShapeError("truncated flag does not match the caps");
  if (!report.maps) throw new PriceShapeError("changes report is missing maps");
  for (const key of MAP_KEYS) {
    const counts = report.maps[key];
    if (!counts || !isCount(counts.addedCount) || !isCount(counts.removedCount) || !isCount(counts.priceChangeCount)) {
      throw new PriceShapeError(`map ${key} counts are invalid`);
    }
  }
}

function v1RowCount(bundle) {
  return Object.values(bundle.providers).reduce((sum, provider) => sum + (provider.models?.length ?? 0), 0);
}

export function assertReportMatchesCatalogs(report, v1, v2, v3) {
  assertReportShape(report);
  const problems = generationProblems(v1, v2, v3);
  if (problems.length > 0) throw new PriceShapeError(`generation: ${problems.join("; ")}`);
  if (report.generatedAt !== v2.generatedAt || report.generatedAt !== v3.generatedAt) {
    throw new PriceShapeError("report generatedAt does not match v2 and v3");
  }
  if (report.sourceCommit !== v2.sourceCommit || report.sourceCommit !== v3.sourceCommit) {
    throw new PriceShapeError("report sourceCommit does not match v2 and v3");
  }
  if (report.feeds.v1.generatedAt !== v1.generatedAt || report.feeds.v1.sourceCommit !== v1.sourceCommit) {
    throw new PriceShapeError("v1 feed stamp does not match the v1 catalog");
  }
  if (report.feeds.v2.generatedAt !== v2.generatedAt || report.feeds.v2.sourceCommit !== v2.sourceCommit) {
    throw new PriceShapeError("v2 feed stamp does not match the v2 catalog");
  }
  if (report.feeds.v3.generatedAt !== v3.generatedAt || report.feeds.v3.sourceCommit !== v3.sourceCommit) {
    throw new PriceShapeError("v3 feed stamp does not match the v3 catalog");
  }
  if (report.feeds.v1.rows !== v1RowCount(v1) || report.feeds.v2.rows !== v2.models.length || report.feeds.v3.rows !== v3.models.length) {
    throw new PriceShapeError("report row counts do not match the catalogs");
  }
}
