// Publish-step writer for models/changes.json. Stdout is one subject phrase.
// Diagnostics go to stderr. A failing gate does not replace the report.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  MAX_REPORT_BYTES,
  PriceShapeError,
  buildReport,
  gateShouldFail,
  reportBytes,
  subjectPhrase,
} from "./changes.mjs";

const VERSIONS = ["v1", "v2", "v3"];

const { values } = parseArgs({
  options: {
    models: { type: "string", default: "models" },
    mode: { type: "string", default: "publish" },
    "allow-price-jump": { type: "string", default: "false" },
    "restored-from": { type: "string", default: "" },
    "seed-from": { type: "string", default: "" },
    out: { type: "string", default: "" },
  },
});

function fail(code, message) {
  console.error(message);
  process.exit(code);
}

const seedFrom = values["seed-from"].trim();
const mode = seedFrom ? "publish" : values.mode;
const allowPriceJump = values["allow-price-jump"] === "true";
const restoredFrom = values["restored-from"].trim();
if (!["publish", "rollback"].includes(mode) || !["true", "false"].includes(values["allow-price-jump"])) {
  fail(2, "::error::changes: mode must be publish or rollback, and allow-price-jump must be true or false");
}
if (seedFrom && values.mode === "rollback") fail(2, "::error::changes: --seed-from cannot be combined with rollback");
if (allowPriceJump && mode === "rollback") fail(2, "::error::changes: allow_price_jump applies to a regenerated catalog, not a rollback");
if (mode === "rollback" && !/^[0-9a-f]{40}$/.test(restoredFrom)) {
  fail(2, "::error::changes: rollback requires --restored-from with a 40 character sha");
}

function readBundle(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const previous = {};
const next = {};
if (seedFrom) {
  for (const version of VERSIONS) {
    const spec = `${seedFrom}:models/${version}/catalog.json`;
    let text;
    try {
      text = execFileSync("git", ["show", spec], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch {
      fail(1, `::error::changes: ${spec} is not in this checkout`);
    }
    previous[version] = JSON.parse(text);
    const current = join(values.models, version, "catalog.json");
    if (!existsSync(current)) fail(1, `::error::changes: ${current} is missing`);
    next[version] = readBundle(current);
  }
} else {
  for (const version of VERSIONS) {
    const nextPath = join(values.models, version, "catalog.next.json");
    const currentPath = join(values.models, version, "catalog.json");
    if ((version === "v2" || version === "v3") && !existsSync(nextPath)) {
      fail(1, `::error::changes: ${version} next file is missing`);
    }
    if (!existsSync(nextPath) && !existsSync(currentPath)) fail(1, `::error::changes: ${version} catalog is missing`);
    next[version] = readBundle(existsSync(nextPath) ? nextPath : currentPath);
    previous[version] = existsSync(currentPath) ? readBundle(currentPath) : null;
  }
}

let report;
try {
  report = buildReport({
    previous,
    next,
    rollback: mode === "rollback",
    restoredFrom: mode === "rollback" ? restoredFrom : null,
    allowPriceJump,
  });
} catch (error) {
  if (error instanceof PriceShapeError) fail(1, `::error::changes: ${error.message}`);
  throw error;
}

const phrase = subjectPhrase(report.feeds.v2);
const failGate = gateShouldFail({
  mode,
  allowPriceJump,
  jumps: { length: report.jumpCount },
  shapeError: false,
});
if (failGate) {
  for (const jump of report.jumps) console.error(formatJump(jump));
  const shown = report.jumpCount > report.jumps.length ? ` showing ${report.jumps.length} of ${report.jumpCount}.` : "";
  const noun = report.jumpCount === 1 ? "rate" : "rates";
  console.error(`::error::price jump: ${report.jumpCount} known ${noun} moved by more than 10x.${shown} Correct the upstream price, or rerun the manual publish with allow_price_jump if this change is intended.`);
  process.exit(1);
}

const bytes = reportBytes(report);
if (Buffer.byteLength(bytes) > MAX_REPORT_BYTES) {
  fail(1, `::error::changes: report is ${Buffer.byteLength(bytes)} bytes, over ${MAX_REPORT_BYTES}`);
}
const destination = values.out || join(values.models, "changes.json");
const temporary = `${destination}.next`;
writeFileSync(temporary, bytes);
try {
  renameSync(temporary, destination);
} catch (error) {
  if (existsSync(temporary)) unlinkSync(temporary);
  throw error;
}
if (mode === "rollback" && report.jumpCount > 0) {
  console.error(`::notice::changes: rollback, ${report.jumpCount} rates differ by more than 10x; price gate skipped`);
} else {
  console.error(`::notice::changes: ${phrase}`);
}
console.log(phrase);

function formatJump(jump) {
  const where = jump.scope === "row" ? `provider=${jump.provider} id=${jump.id}` : `key=${jump.key}`;
  const from = jump.from === null ? "absent" : String(jump.from);
  const to = jump.to === null ? "absent" : String(jump.to);
  const head = `::error::price jump: feed=${jump.feed} scope=${jump.scope} ${where} field=${jump.field} from=${from} to=${to}`;
  if (jump.wipe) return `${head} (known rate removed)`;
  return `${head} (${jump.ratio}x > 10x)`;
}
