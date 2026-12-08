-- Hourly DEX vs Ingot benchmark snapshots.
CREATE TABLE IF NOT EXISTS benchmarks (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id           INTEGER NOT NULL,
  ts                 INTEGER NOT NULL,
  block_number       INTEGER NOT NULL,
  asset              TEXT NOT NULL,
  size_eth           INTEGER NOT NULL,
  cow_discount_bps   REAL,
  kyber_discount_bps REAL,
  best_dex_bps       REAL,
  dex_flagged        INTEGER NOT NULL DEFAULT 0 CHECK (dex_flagged IN (0, 1)),
  wait_days          REAL NOT NULL,
  ingot_8pct_bps     REAL NOT NULL,
  ingot_10pct_bps    REAL NOT NULL,
  ingot_12pct_bps    REAL NOT NULL,
  eth_usd            TEXT
);

CREATE INDEX IF NOT EXISTS idx_benchmarks_chain_ts
  ON benchmarks (chain_id, ts DESC, asset, size_eth);
