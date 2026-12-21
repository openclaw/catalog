// Derived at deploy from the three catalog files. It is not a catalog feed:
// released v1/v2 clients reject an unknown field and stop refreshing, so this
// report lives at its own URL.

const rowKey = (provider, id) => `${provider}\0${id}`;

function addRow(keys, provider, id) {
  if (typeof provider !== "string" || provider === "" || typeof id !== "string" || id === "") return;
  keys.add(rowKey(provider, id));
}

// v2/v3 list models at the top. v1 nests them on provider objects. An array
// `providers` value has no provider name to pair with an id, so it adds no rows.
export function rowKeys(bundle) {
  const keys = new Set();
  if (Array.isArray(bundle?.models)) {
    for (const model of bundle.models) addRow(keys, model?.provider, model?.id);
    return keys;
  }
  const providers = bundle?.providers;
  if (providers && typeof providers === "object" && !Array.isArray(providers)) {
    for (const [provider, entry] of Object.entries(providers)) {
      for (const model of entry?.models ?? []) addRow(keys, provider, model?.id);
    }
  }
  return keys;
}

function feedSummary(bundle, keys) {
  return {
    schemaVersion: bundle?.schemaVersion ?? null,
    generatedAt: bundle?.generatedAt ?? null,
    sourceCommit: bundle?.sourceCommit ?? null,
    rows: keys.size,
  };
}

function rowsOnly(left, right) {
  return [...left]
    .filter((key) => !right.has(key))
    .map((key) => {
      const splitAt = key.indexOf("\0");
      return { provider: key.slice(0, splitAt), id: key.slice(splitAt + 1) };
    })
    .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function freshnessReport(v1, v2, v3) {
  const v1Keys = rowKeys(v1);
  const v2Keys = rowKeys(v2);
  const v3Keys = rowKeys(v3);
  const v1Source = v1?.sourceCommit ?? null;
  const v2Source = v2?.sourceCommit ?? null;
  return {
    schemaVersion: 1,
    feeds: {
      v1: feedSummary(v1, v1Keys),
      v2: feedSummary(v2, v2Keys),
      v3: feedSummary(v3, v3Keys),
    },
    alias: { path: "/models/catalog.json", feed: "v1" },
    // Rollback stamps every feed with one generatedAt, so that field cannot show
    // that a skipped oversized v1 kept an older sourceCommit. Row skew stays in
    // rowsOnlyOnV1 and rowsOnlyOnV2 either way.
    v1SameSourceAsV2: v1Source !== null && v1Source === v2Source,
    rowsOnlyOnV2: rowsOnly(v2Keys, v1Keys),
    rowsOnlyOnV1: rowsOnly(v1Keys, v2Keys),
  };
}

export function freshnessBytes(v1, v2, v3) {
  return Buffer.from(`${JSON.stringify(freshnessReport(v1, v2, v3))}\n`);
}
