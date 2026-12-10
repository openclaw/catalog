import assert from "node:assert/strict";
import test from "node:test";
import { freshnessBytes, freshnessReport } from "./freshness.mjs";

const v1 = {
  schemaVersion: 1,
  generatedAt: 1,
  sourceCommit: "old",
  providers: {
    example: { models: [{ id: "kept" }, { id: "stale" }] },
    zeta: { models: [{ id: "a" }] },
  },
};
const v2 = {
  schemaVersion: 2,
  generatedAt: 2,
  sourceCommit: "new",
  providers: { example: { defaultModel: "kept" } },
  models: [
    { id: "added", provider: "example" },
    { id: "kept", provider: "example" },
    { id: "kept", provider: "example" },
  ],
};
const v3 = {
  ...v2,
  schemaVersion: 3,
  sourceCommit: "new",
  models: [
    ...v2.models,
    { id: "decision-only", provider: "example", inference: { chat: false } },
  ],
};

test("v1 lag names provider and id, and ignores v3-only decision rows", () => {
  const report = freshnessReport(v1, v2, v3);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.alias.feed, "v1");
  assert.equal(report.alias.path, "/models/catalog.json");
  assert.equal(report.v1SameSourceAsV2, false);
  assert.equal(report.feeds.v1.rows, 3);
  assert.equal(report.feeds.v2.rows, 2);
  assert.equal(report.feeds.v3.rows, 3);
  assert.deepEqual(report.rowsOnlyOnV2, [{ provider: "example", id: "added" }]);
  assert.deepEqual(report.rowsOnlyOnV1, [
    { provider: "example", id: "stale" },
    { provider: "zeta", id: "a" },
  ]);
  const parsed = JSON.parse(freshnessBytes(v1, v2, v3).toString("utf8"));
  assert.ok(freshnessBytes(v1, v2, v3).toString("utf8").endsWith("\n"));
  for (const [name, bundle, rows] of [["v1", v1, 3], ["v2", v2, 2], ["v3", v3, 3]]) {
    assert.equal(parsed.feeds[name].schemaVersion, bundle.schemaVersion);
    assert.equal(parsed.feeds[name].generatedAt, bundle.generatedAt);
    assert.equal(parsed.feeds[name].sourceCommit, bundle.sourceCommit);
    assert.equal(parsed.feeds[name].rows, rows);
  }
});

test("a shared source commit still lists rows that v2 has and v1 does not", () => {
  const current = freshnessReport(
    { ...v1, sourceCommit: "new", providers: { example: { models: [{ id: "kept" }] } } },
    v2,
    v3,
  );
  assert.equal(current.v1SameSourceAsV2, true);
  assert.deepEqual(current.rowsOnlyOnV1, []);
  assert.deepEqual(current.rowsOnlyOnV2, [{ provider: "example", id: "added" }]);
  const unpublished = freshnessReport({ providers: [] }, { models: [], providers: {} }, { models: [], providers: {} });
  assert.equal(unpublished.v1SameSourceAsV2, false);
  assert.equal(unpublished.feeds.v1.rows, 0);
  assert.deepEqual(unpublished.rowsOnlyOnV2, []);
});
