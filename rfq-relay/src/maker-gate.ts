/**
 * `MakerGate` Durable Object — one SQLite-backed instance per maker address (Audit v2 §5.4).
 *
 * Tracks:
 *  - Idempotent set of live bid hashes (with deadline auto-pruning so caps never drift).
 *  - Single-use cancel signature replay window (60 s TTL).
 *  - Simulation failure score triggering automatic maker pause.
 */
import { DurableObject } from "cloudflare:workers";
import type { BidHash, RelayEnv } from "./types.js";

export class MakerGate extends DurableObject<RelayEnv> {
  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS live_bids (
          bid_hash TEXT PRIMARY KEY,
          deadline INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS live_bids_deadline ON live_bids (deadline ASC);

        CREATE TABLE IF NOT EXISTS used_cancels (
          sig_key    TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS used_cancels_exp ON used_cancels (expires_at ASC);

        CREATE TABLE IF NOT EXISTS counters (
          key   TEXT PRIMARY KEY,
          value INTEGER NOT NULL
        );
      `);
    });
  }

  async reserveBidSlot(
    bidHash: BidHash,
    deadline: number,
    maxLiveBids: number,
    nowSec: number,
  ): Promise<
    | { allowed: true; liveCount: number }
    | { allowed: false; reason: "duplicate" | "cap_exceeded"; liveCount: number }
  > {
    this.ctx.storage.sql.exec("DELETE FROM live_bids WHERE deadline <= ?", nowSec);
    const key = bidHash.toLowerCase();
    const existing = this.ctx.storage.sql
      .exec<{ bid_hash: string }>("SELECT bid_hash FROM live_bids WHERE bid_hash = ?", key)
      .toArray();
    const current = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM live_bids")
      .one().c;

    if (existing.length > 0) {
      return { allowed: false, reason: "duplicate", liveCount: current };
    }
    if (current >= maxLiveBids) {
      return { allowed: false, reason: "cap_exceeded", liveCount: current };
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO live_bids (bid_hash, deadline) VALUES (?, ?)",
      key,
      deadline,
    );
    return { allowed: true, liveCount: current + 1 };
  }

  async releaseBidSlots(bidHashes: readonly BidHash[]): Promise<number> {
    for (const h of bidHashes) {
      this.ctx.storage.sql.exec("DELETE FROM live_bids WHERE bid_hash = ?", h.toLowerCase());
    }
    return this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM live_bids")
      .one().c;
  }

  async clearAllLiveBids(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM live_bids");
  }

  /** Returns true on first use; false if the cancel signature was already consumed. */
  async consumeCancelSignature(
    sigKey: string,
    expiresAtSec: number,
    nowSec: number,
  ): Promise<boolean> {
    this.ctx.storage.sql.exec("DELETE FROM used_cancels WHERE expires_at <= ?", nowSec);
    const existing = this.ctx.storage.sql
      .exec<{ sig_key: string }>("SELECT sig_key FROM used_cancels WHERE sig_key = ?", sigKey)
      .toArray();
    if (existing.length > 0) return false;
    this.ctx.storage.sql.exec(
      "INSERT INTO used_cancels (sig_key, expires_at) VALUES (?, ?)",
      sigKey,
      expiresAtSec,
    );
    return true;
  }

  async recordSimFailure(threshold: number): Promise<{ failScore: number; shouldPause: boolean }> {
    const rows = this.ctx.storage.sql
      .exec<{ value: number }>("SELECT value FROM counters WHERE key = 'fail_score'")
      .toArray();
    const next = (rows[0]?.value ?? 0) + 1;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO counters (key, value) VALUES ('fail_score', ?)",
      next,
    );
    return { failScore: next, shouldPause: next >= threshold };
  }

  async resetFailScore(): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO counters (key, value) VALUES ('fail_score', 0)",
    );
  }

  async getStats(nowSec: number): Promise<{ liveCount: number; failScore: number }> {
    this.ctx.storage.sql.exec("DELETE FROM live_bids WHERE deadline <= ?", nowSec);
    const liveCount = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM live_bids")
      .one().c;
    const rows = this.ctx.storage.sql
      .exec<{ value: number }>("SELECT value FROM counters WHERE key = 'fail_score'")
      .toArray();
    return { liveCount, failScore: rows[0]?.value ?? 0 };
  }
}
