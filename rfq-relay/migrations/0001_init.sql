-- Ingot RFQ Quote Relay — D1 Schema (Audit v2 §5.2)
-- All uint256 values are stored as exact decimal strings.
-- All addresses are stored in EIP-55 checksummed format.

CREATE TABLE IF NOT EXISTS makers (
  address        TEXT PRIMARY KEY,                       -- EIP-55
  label          TEXT,
  status         TEXT NOT NULL CHECK (status IN ('active','paused','revoked')),
  max_live_bids  INTEGER NOT NULL DEFAULT 200,
  fail_score     INTEGER NOT NULL DEFAULT 0,             -- bids that failed simulation
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bids (
  bid_hash        TEXT PRIMARY KEY,                      -- EIP-712 struct hash (0x + 64 lower hex)
  chain_id        INTEGER NOT NULL,
  maker           TEXT NOT NULL REFERENCES makers(address),
  recipient       TEXT NOT NULL,
  adapter         TEXT NOT NULL,
  payout_token    TEXT NOT NULL,
  discount_cbp    INTEGER NOT NULL CHECK (discount_cbp BETWEEN 0 AND 999999),
  max_queue_pos   TEXT NOT NULL,                         -- uint256 as decimal text
  min_face        TEXT NOT NULL,
  max_face        TEXT NOT NULL,
  max_total_face  TEXT NOT NULL,
  filled_face     TEXT NOT NULL DEFAULT '0',
  deadline        INTEGER NOT NULL,
  nonce           TEXT NOT NULL,
  require_safe    INTEGER NOT NULL CHECK (require_safe IN (0, 1)),
  allow_claimable INTEGER NOT NULL CHECK (allow_claimable IN (0, 1)),
  use_callback    INTEGER NOT NULL CHECK (use_callback IN (0, 1)),
  signature       TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('live','filled','cancelled','expired','invalid')),
  received_at     INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS bids_book     ON bids (chain_id, adapter, payout_token, status, discount_cbp);
CREATE INDEX IF NOT EXISTS bids_maker    ON bids (maker, status);
CREATE INDEX IF NOT EXISTS bids_deadline ON bids (status, deadline);

CREATE TABLE IF NOT EXISTS fills (
  tx_hash          TEXT NOT NULL,
  log_index        INTEGER NOT NULL,
  block_number     INTEGER NOT NULL,
  block_hash       TEXT NOT NULL,
  bid_hash         TEXT NOT NULL,
  maker            TEXT NOT NULL,
  recipient        TEXT NOT NULL,
  seller           TEXT NOT NULL,
  payout_recipient TEXT NOT NULL,
  adapter          TEXT NOT NULL,
  ticket_id        TEXT NOT NULL,
  payout_token     TEXT NOT NULL,
  face             TEXT NOT NULL,
  gross            TEXT NOT NULL,
  seller_payout    TEXT NOT NULL,
  fee              TEXT NOT NULL,
  claimed          INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1)),
  PRIMARY KEY (tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS fills_maker     ON fills (maker, block_number);
CREATE INDEX IF NOT EXISTS fills_recipient ON fills (recipient, claimed, block_number);
CREATE INDEX IF NOT EXISTS fills_block     ON fills (block_number, block_hash);

CREATE TABLE IF NOT EXISTS cursor (
  chain_id        INTEGER PRIMARY KEY,
  last_block      INTEGER NOT NULL,
  last_block_hash TEXT NOT NULL
);

-- Ring-like table of recent indexed blocks so reorgs within the finality window
-- can be detected and reorged fills cleanly rolled back.
CREATE TABLE IF NOT EXISTS indexed_blocks (
  chain_id     INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash   TEXT NOT NULL,
  PRIMARY KEY (chain_id, block_number)
);
