import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// portfolioUtils.ts imports firebase, so it cannot be imported here. Read the
// CRYPTO_SYMBOLS literal from the source and mirror inferAssetClass on it.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(repoRoot, "src/lib/portfolioUtils.ts"), "utf8");
const literal = source.match(/const CRYPTO_SYMBOLS = new Set\(\[([\s\S]*?)\]\)/);
assert.ok(literal, "portfolioUtils.ts must define CRYPTO_SYMBOLS as a Set literal");
const CRYPTO_SYMBOLS = new Set([...literal[1].matchAll(/'([A-Z0-9]+)'/g)].map((m) => m[1]));

const inferAssetClass = (symbol) =>
  CRYPTO_SYMBOLS.has((symbol || "").trim().toUpperCase()) ? "crypto" : "equities";

test("inferAssetClass still reads the source's own rule", () => {
  assert.ok(source.includes("if (CRYPTO_SYMBOLS.has(upper)) return 'crypto';"));
});

test("well-known coins are classified as crypto", () => {
  for (const symbol of ["BTC", "ETH", "LTC", "DOGE", "XNO", " xno "]) {
    assert.equal(inferAssetClass(symbol), "crypto", symbol);
  }
});

test("stock tickers stay equities", () => {
  for (const symbol of ["AAPL", "MSFT", "NANO", ""]) {
    assert.equal(inferAssetClass(symbol), "equities", symbol);
  }
});
