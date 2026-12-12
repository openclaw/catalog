import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  assertReportMatchesCatalogs,
  assertReportShape,
  buildReport,
  collectJumps,
  diffFeed,
  indexFeed,
  subjectPhrase,
} from "./changes.mjs";

const cli = fileURLToPath(new URL("changes-publish.mjs", import.meta.url));
const PHRASE = /^[+][0-9]+ models(, -[0-9]+ models)?, [0-9]+ price updates$/;
const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function row(provider, id, rates, extra = {}) {
  return { provider, id, pricing: { status: "known", ...rates }, ...extra };
}

function catalogs({
  at = 10,
  source = "src",
  v1Rows = [],
  v2Rows = [],
  v3Rows,
  v1Pricing = {},
  v2 = {},
  v3 = {},
}) {
  const providers = {};
  for (const item of v1Rows) {
    providers[item.provider] ??= { models: [] };
    providers[item.provider].models.push({ id: item.id, ...(item.cost ? { cost: item.cost } : {}) });
  }
  return {
    v1: { schemaVersion: 1, generatedAt: at, sourceCommit: source, providers, pricing: v1Pricing },
    v2: {
      schemaVersion: 2, generatedAt: at, sourceCommit: source, providers: {},
      upstreamPricing: {}, providerPricing: {}, ...v2, models: v2Rows,
    },
    v3: {
      schemaVersion: 3, generatedAt: at, sourceCommit: source, providers: {},
      upstreamPricing: {}, providerPricing: {}, ...v3, models: v3Rows ?? v2Rows,
    },
  };
}

function reportOf(before, after, options = {}) {
  return buildReport({ previous: before, next: after, ...options });
}

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), "catalog-changes-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const version of ["v1", "v2", "v3"]) await mkdir(join(cwd, "models", version), { recursive: true });
  return cwd;
}

async function writeFeeds(cwd, bundles, name) {
  for (const version of ["v1", "v2", "v3"]) {
    await writeFile(join(cwd, "models", version, name), JSON.stringify(bundles[version]));
  }
}

function runCli(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("an added row is not a price change, even with a large rate", () => {
  const before = catalogs({ v2Rows: [] });
  const after = catalogs({ v2Rows: [row("example", "new", { input: 1000 })] });
  const diff = diffFeed(before.v2, after.v2, "v2");
  assert.deepEqual(diff.feed.added, [{ provider: "example", id: "new" }]);
  assert.equal(diff.feed.priceChangeCount, 0);
  assert.equal(diff.jumps.length, 0);
});

test("a removed row is not a jump, even with a large rate", () => {
  const before = catalogs({ v2Rows: [row("example", "old", { input: 1000 })] });
  const after = catalogs({ v2Rows: [] });
  const diff = diffFeed(before.v2, after.v2, "v2");
  assert.deepEqual(diff.feed.removed, [{ provider: "example", id: "old" }]);
  assert.equal(diff.jumps.length, 0);
});

test("a provider move is a remove plus an add", () => {
  const before = catalogs({ v2Rows: [row("a", "same", { input: 1 })] });
  const after = catalogs({ v2Rows: [row("b", "same", { input: 9 })] });
  const diff = diffFeed(before.v2, after.v2, "v2");
  assert.deepEqual(diff.feed.removed, [{ provider: "a", id: "same" }]);
  assert.deepEqual(diff.feed.added, [{ provider: "b", id: "same" }]);
  assert.equal(diff.feed.priceChangeCount, 0);
  assert.equal(diff.jumps.length, 0);
});

test("rates within 10x are price changes and not jumps, including binary dust", () => {
  const pairs = [[1, 10], [10, 1], [0.015, 0.15], [0.024999999999999994, 0.25]];
  for (const [from, to] of pairs) {
    const diff = diffFeed(
      catalogs({ v2Rows: [row("example", "m", { input: from })] }).v2,
      catalogs({ v2Rows: [row("example", "m", { input: to })] }).v2,
      "v2",
    );
    assert.equal(diff.jumps.length, 0, `${from} to ${to}`);
    assert.equal(diff.feed.priceChangeCount, 1, `${from} to ${to}`);
    assert.equal(diff.feed.priceChanges[0].changes[0].from, from);
  }
});

test("scale-tied floats are unchanged", () => {
  const diff = diffFeed(
    catalogs({ v2Rows: [row("example", "m", { input: 0.13999999999999999 })] }).v2,
    catalogs({ v2Rows: [row("example", "m", { input: 0.14 })] }).v2,
    "v2",
  );
  assert.equal(diff.feed.priceChangeCount, 0);
  assert.equal(diff.jumps.length, 0);
});

test("a missing baseline lists every row as added and does not jump", () => {
  const next = catalogs({ v2Rows: [row("a", "one", { input: 4 }), row("b", "two", { input: 9 })] });
  const diff = diffFeed(null, next.v2, "v2");
  assert.equal(diff.feed.baselineGeneratedAt, null);
  assert.deepEqual(diff.feed.added, [{ provider: "a", id: "one" }, { provider: "b", id: "two" }]);
  assert.equal(diff.feed.removedCount, 0);
  assert.equal(diff.feed.priceChangeCount, 0);
  assert.equal(diff.jumps.length, 0);
});

test("zero and a missing rate becoming positive are first prices", () => {
  const zero = diffFeed(
    catalogs({ v2Rows: [row("example", "m", { input: 0 })] }).v2,
    catalogs({ v2Rows: [row("example", "m", { input: 5 })] }).v2,
    "v2",
  );
  assert.deepEqual(zero.feed.priceChanges[0].changes[0], { field: "input", from: 0, to: 5 });
  assert.equal(zero.jumps.length, 0);
  const absent = diffFeed(
    catalogs({ v2Rows: [row("example", "m", { output: 1 })] }).v2,
    catalogs({ v2Rows: [row("example", "m", { output: 1, input: 5 })] }).v2,
    "v2",
  );
  assert.deepEqual(absent.feed.priceChanges[0].changes[0], { field: "input", from: null, to: 5 });
  assert.equal(absent.jumps.length, 0);
});

test("metadata-only edits are not price changes", () => {
  const before = catalogs({ v2Rows: [row("example", "m", { input: 1 }, { pricing: { status: "known", input: 1, source: "a", currency: "USD", unit: "million_tokens" } })] });
  const after = catalogs({ v2Rows: [row("example", "m", { input: 1 }, { pricing: { status: "known", input: 1, source: "b", currency: "EUR", unit: "token" } })] });
  const diff = diffFeed(before.v2, after.v2, "v2");
  assert.equal(diff.feed.priceChangeCount, 0);
});

test("a v3 decision-only add does not count as a v2 add", () => {
  const shared = [row("example", "chat", { input: 1 })];
  const decision = {
    id: "decision-only", provider: "extra", pricing: { status: "unknown" },
    inference: { chat: false, decision: { protocol: "example", input: ["text"] } },
  };
  const before = catalogs({ v2Rows: shared, v3Rows: shared });
  const after = catalogs({ v2Rows: shared, v3Rows: [...shared, decision] });
  const report = reportOf(before, after);
  assert.equal(report.feeds.v3.addedCount, 1);
  assert.equal(report.feeds.v2.addedCount, 0);
  assert.equal(subjectPhrase(report.feeds.v2), "+0 models, 0 price updates");
  assert.equal(decision.inference.chat, false);
});

test("v1 map jumps stay out of the row list, and a row can jump without a map key", () => {
  const before = catalogs({
    v1Rows: [{ provider: "example", id: "m0", cost: { input: 1 } }],
    v1Pricing: { "anthropic/not-a-row": { input: 1 } },
    v2Rows: [row("example", "m0", { input: 1 })],
  });
  const after = catalogs({
    v1Rows: [{ provider: "example", id: "m0", cost: { input: 11 } }],
    v1Pricing: { "anthropic/not-a-row": { input: 11 } },
    v2Rows: [row("example", "m0", { input: 1 })],
  });
  const report = reportOf(before, after);
  assert.equal(report.feeds.v1.priceChangeCount, 1);
  assert.equal(report.feeds.v1.priceChanges[0].id, "m0");
  assert.equal(report.maps.v1Pricing.priceChangeCount, 1);
  assert.ok(report.jumps.some((jump) => jump.scope === "pricing" && jump.key === "anthropic/not-a-row"));
  assert.equal(subjectPhrase(report.feeds.v2), "+0 models, 0 price updates");
});

test("removing a v1 map key is not a jump", () => {
  const before = catalogs({ v1Pricing: { "anthropic/not-a-row": { input: 4 } } });
  const after = catalogs({ v1Pricing: {} });
  const diff = diffFeed(before.v1, after.v1, "v1");
  assert.equal(diff.maps.pricing.removedCount, 1);
  assert.equal(diff.jumps.length, 0);
});

test("upstream alternatives are nested identities only while the parent key stays", () => {
  const parent = "anthropic/claude-fable-5";
  const kept = { input: 1, alternatives: [{ source: "liteLLM", input: 1 }] };
  const both = (altInput, extra = []) => catalogs({
    v2: { upstreamPricing: { [parent]: { ...kept, alternatives: [{ source: "liteLLM", input: altInput }, ...extra] } } },
  });
  const added = diffFeed(both(1).v2, both(1, [{ source: "new", input: 3 }]).v2, "v2");
  assert.equal(added.maps.upstream.addedCount, 1);
  assert.equal(added.maps.upstream.priceChangeCount, 0);
  assert.equal(added.jumps.length, 0);
  const removed = diffFeed(both(1).v2, catalogs({ v2: { upstreamPricing: { [parent]: { input: 1 } } } }).v2, "v2");
  assert.equal(removed.maps.upstream.removedCount, 1);
  assert.equal(removed.jumps.length, 0);
  const jumped = diffFeed(both(1).v2, both(11).v2, "v2");
  assert.equal(jumped.jumps.length, 1);
  assert.equal(jumped.jumps[0].key, `${parent} alt liteLLM`);
  assert.equal(jumped.jumps[0].scope, "upstream");
  const first = diffFeed(
    catalogs({ v2: { upstreamPricing: { [parent]: { input: 1, alternatives: [{ source: "liteLLM", input: 0 }] } } } }).v2,
    both(5).v2,
    "v2",
  );
  assert.equal(first.maps.upstream.priceChangeCount, 1);
  assert.equal(first.maps.upstream.addedCount, 0);
  assert.equal(first.jumps.length, 0);
  const parentAdd = diffFeed(
    catalogs({}).v2,
    catalogs({ v2: { upstreamPricing: { only: { input: 1, alternatives: [{ source: "a", input: 1 }, { source: "b", input: 2 }] } } } }).v2,
    "v2",
  );
  assert.equal(parentAdd.maps.upstream.addedCount, 1);
});

test("a same-range tier jump is gated, and a replaced range is not", () => {
  const tier = (range, input) => [{ range, input }];
  const jumpedBefore = catalogs({ v2Rows: [row("example", "m", {}, { pricing: { status: "known", tieredPricing: tier([0, 100000], 1) } })] }).v2;
  const jumpedAfter = catalogs({ v2Rows: [row("example", "m", {}, { pricing: { status: "known", tieredPricing: tier([0, 100000], 11) } })] }).v2;
  const jumped = diffFeed(jumpedBefore, jumpedAfter, "v2");
  assert.equal(jumped.jumps[0].field, "tier:0:100000:input");
  assert.equal(
    collectJumps(indexFeed(jumpedBefore, "v2"), indexFeed(jumpedAfter, "v2"), "v2")[0].field,
    "tier:0:100000:input",
  );
  const replaced = diffFeed(
    catalogs({ v2Rows: [row("example", "m", {}, { pricing: { status: "known", tieredPricing: tier([0, 100000], 1) } })] }).v2,
    catalogs({ v2Rows: [row("example", "m", {}, { pricing: { status: "known", tieredPricing: tier([0, 200000], 11) } })] }).v2,
    "v2",
  );
  assert.equal(replaced.jumps.length, 0);
  assert.ok(replaced.feed.priceChanges[0].tierChangeCount > 0);
});

test("lists and jump samples keep counts and drop the tail", () => {
  const ids = Array.from({ length: 201 }, (_, index) => `a${String(index).padStart(3, "0")}`);
  const added = diffFeed(null, catalogs({ v2Rows: ids.map((id) => row("p", id, { input: 1 })) }).v2, "v2");
  assert.equal(added.feed.addedCount, 201);
  assert.equal(added.feed.added.length, 200);
  assert.equal(added.feed.truncated, true);
  assert.equal(added.feed.added.at(-1).id, "a199");
  const beforeRows = ids.slice(0, 25).map((id) => row("p", id, { input: 1 }));
  const afterRows = ids.slice(0, 25).map((id) => row("p", id, { input: 11 }));
  const report = reportOf(
    catalogs({ v2Rows: beforeRows, v3Rows: beforeRows.map((item) => row(item.provider, item.id, { input: 1 })) }),
    catalogs({ v2Rows: afterRows, v3Rows: afterRows.map((item) => row(item.provider, item.id, { input: 1 })) }),
    { allowPriceJump: true },
  );
  assert.equal(report.jumpCount, 25);
  assert.equal(report.jumps.length, 20);
  assert.equal(report.truncated, true);
  assert.equal(report.allowPriceJump, true);
});

test("an in-memory four-row edit is not a jump", () => {
  const rows = (input) => [
    row("huggingface", "openai/gpt-oss-120b", { cacheRead: input }),
    row("kilocode", "deepseek/deepseek-v3.2", { input }),
    row("kilocode", "google/gemma-4-26b-a4b-it", { input }),
    row("kilocode", "thinkingmachines/inkling-2-mini", { input }),
  ];
  const report = reportOf(catalogs({ v2Rows: rows(1) }), catalogs({ v2Rows: rows(2) }));
  assert.equal(report.feeds.v2.priceChangeCount, 4);
  assert.equal(report.jumpCount, 0);
});

test("subject phrases match the workflow regex and carry no model id", () => {
  const phrases = [
    subjectPhrase({ addedCount: 2, removedCount: 0, priceChangeCount: 12 }),
    subjectPhrase({ addedCount: 2, removedCount: 1, priceChangeCount: 12 }),
    subjectPhrase({ addedCount: 0, removedCount: 0, priceChangeCount: 4 }),
    subjectPhrase({ addedCount: 0, removedCount: 0, priceChangeCount: 0 }),
  ];
  assert.deepEqual(phrases, [
    "+2 models, 12 price updates",
    "+2 models, -1 models, 12 price updates",
    "+0 models, 4 price updates",
    "+0 models, 0 price updates",
  ]);
  for (const phrase of phrases) assert.match(phrase, PHRASE);
  assert.doesNotMatch('+2 models, 12 price updates "gpt"', PHRASE);
});

test("the publish workflow wires the gate, and hosting-check runs the new test", async () => {
  const publish = await readFile(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  const hosting = await readFile(new URL("../.github/workflows/hosting-check.yml", import.meta.url), "utf8");
  assert.match(publish, /allow_price_jump:/);
  assert.match(publish, /allow_price_jump applies to a regenerated catalog, not a rollback/);
  assert.match(publish, /EVENT" = "workflow_dispatch"/);
  assert.match(publish, /git add models\/v1\/catalog\.json models\/v2\/catalog\.json models\/v3\/catalog\.json models\/changes\.json/);
  assert.equal(publish.match(/scripts\/changes\.test\.mjs/g)?.length, 2);
  assert.match(hosting, /scripts\/changes\.test\.mjs/);
  assert.match(hosting, /models\/changes\.json/);
});

test("the committed report matches the catalogs without freezing the seed counts", async () => {
  const read = (version) => readFile(new URL(`../models/${version}/catalog.json`, import.meta.url), "utf8").then(JSON.parse);
  const [v1, v2, v3, report] = await Promise.all([
    read("v1"), read("v2"), read("v3"),
    readFile(new URL("../models/changes.json", import.meta.url), "utf8").then(JSON.parse),
  ]);
  assertReportShape(report);
  assertReportMatchesCatalogs(report, v1, v2, v3);
});

test("a rate above 10x fails and does not replace the report", async (t) => {
  const cwd = await workspace(t);
  const held = [row("example", "model", { input: 1 })];
  const before = catalogs({ v2Rows: held, v3Rows: held });
  const after = catalogs({ v2Rows: [row("example", "model", { input: 11 })], v3Rows: held });
  await writeFeeds(cwd, before, "catalog.json");
  await writeFeeds(cwd, after, "catalog.next.json");
  await writeFile(join(cwd, "models/changes.json"), "sentinel\n");
  const result = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "false"]);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /::error::price jump:/);
  assert.match(result.stderr, /to=11/);
  assert.match(result.stderr, /\(11x > 10x\)/);
  assert.match(result.stderr, /1 known rate moved by more than 10x/);
  assert.match(result.stderr, /allow_price_jump if this change is intended/);
  assert.equal(await readFile(join(cwd, "models/changes.json"), "utf8"), "sentinel\n");
});

test("a downward 10x failure names the rounded ratio", async (t) => {
  const cwd = await workspace(t);
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { output: 10 })] }), "catalog.json");
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { output: 0.9 })] }), "catalog.next.json");
  const result = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "false"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /\(11\.11x > 10x\)/);
});

test("allow_price_jump writes the jump and a within-10x publish exits 0", async (t) => {
  const cwd = await workspace(t);
  const held = [row("example", "model", { input: 1 })];
  await writeFeeds(cwd, catalogs({ v2Rows: held, v3Rows: held }), "catalog.json");
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { input: 10 })], v3Rows: held }), "catalog.next.json");
  const allowedRatio = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "false"]);
  assert.equal(allowedRatio.code, 0, allowedRatio.stderr);
  assert.match(allowedRatio.stdout.trim(), PHRASE);
  await writeFeeds(cwd, catalogs({ v2Rows: held, v3Rows: held }), "catalog.json");
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { input: 11 })], v3Rows: held }), "catalog.next.json");
  const allowed = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "true"]);
  assert.equal(allowed.code, 0, allowed.stderr);
  const written = JSON.parse(await readFile(join(cwd, "models/changes.json"), "utf8"));
  assert.equal(written.allowPriceJump, true);
  assert.equal(written.jumpCount, 1);
  assert.equal(written.feeds.v2.priceChangeCount, 1);
});

test("a known row becoming unavailable is not a price jump", () => {
  const before = catalogs({ v2Rows: [row("example", "m", { input: 5 })] });
  const after = catalogs({ v2Rows: [row("example", "m", {}, { pricing: { status: "unavailable" } })] });
  const diff = diffFeed(before.v2, after.v2, "v2");
  assert.equal(diff.jumps.length, 0);
  assert.equal(diff.feed.priceChangeCount, 1);
  assert.deepEqual(diff.feed.priceChanges[0].changes[0], { field: "input", from: 5, to: null });
});

test("a positive rate that becomes zero or disappears is a wipe", async (t) => {
  const cwd = await workspace(t);
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { input: 5 })] }), "catalog.json");
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { input: 0 })] }), "catalog.next.json");
  const zero = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "false"]);
  assert.equal(zero.code, 1);
  assert.match(zero.stderr, /to=0/);
  assert.match(zero.stderr, /known rate removed/);
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { output: 1 })] }), "catalog.next.json");
  const absent = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "false"]);
  assert.equal(absent.code, 1);
  assert.match(absent.stderr, /to=absent/);
});

test("rollback records a large price move and does not fail", async (t) => {
  const cwd = await workspace(t);
  await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "model", { input: 1 })] }), "catalog.json");
  await writeFeeds(cwd, catalogs({ at: 11, v2Rows: [row("example", "model", { input: 100 })] }), "catalog.next.json");
  const result = await runCli(cwd, ["--mode", "rollback", "--allow-price-jump", "false", "--restored-from", SHA]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /::notice::/);
  assert.doesNotMatch(result.stderr, /::error::price jump/);
  const written = JSON.parse(await readFile(join(cwd, "models/changes.json"), "utf8"));
  assert.equal(written.rollback, true);
  assert.equal(written.allowPriceJump, false);
  assert.equal(written.restoredFrom, SHA);
  assert.ok(written.jumpCount > 0);
});

test("duplicate rows and non-numbers fail closed with the flag and during rollback", async (t) => {
  const cwd = await workspace(t);
  const badRows = [
    catalogs({ v2Rows: [row("example", "m0", { input: 1 }), row("example", "m0", { input: 2 })] }),
    catalogs({ v2Rows: [row("example", "m0", { input: -1 })] }),
    catalogs({ v2Rows: [row("example", "m0", {}, { pricing: { status: "known", input: "1" } })] }),
  ];
  for (const bundles of badRows) {
    await writeFeeds(cwd, catalogs({ v2Rows: [row("example", "m0", { input: 1 })] }), "catalog.json");
    await writeFeeds(cwd, bundles, "catalog.next.json");
    const flagged = await runCli(cwd, ["--mode", "publish", "--allow-price-jump", "true"]);
    assert.equal(flagged.code, 1, flagged.stderr);
    const rolled = await runCli(cwd, ["--mode", "rollback", "--allow-price-jump", "false", "--restored-from", SHA]);
    assert.equal(rolled.code, 1, rolled.stderr);
  }
});
