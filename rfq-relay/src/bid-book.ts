/**
 * `BidBook` Durable Object — one single-threaded SQLite-backed instance per
 * `{chainId}:{adapter}:{payoutToken}` market (Audit v2 §5.4).
 *
 * - Strong consistency for bid insertion, matching, budget tracking, and cancellation.
 * - Rebuilds live state from D1 on cold start (when SQLite has not yet been hydrated).
 * - Uses DO alarms to expire bids at the next deadline without polling.
 */
import { DurableObject } from "cloudflare:workers";
import type {
  Address,
  BidHash,
  MatchQuery,
  MatchResult,
  NonceEvent,
  PauseEntry,
  PauseReason,
  QueueBidInput,
  RelayEnv,
  StoredBid,
} from "./types.js";

interface LiveRow {
  [key: string]: SqlStorageValue;
  bid_hash: string;
  maker: string;
  discount_cbp: number;
  deadline: number;
  max_queue_pos: string;
  min_face: string;
  max_face: string;
  max_total_face: string;
  filled_face: string;
  last_sync_block: number;
  nonce: string;
  require_safe: number;
  allow_claimable: number;
  use_callback: number;
  payload: string;
}

interface PausedRow {
  [key: string]: SqlStorageValue;
  reason: string;
  until_ms: number;
}

interface D1BidRow {
  bid_hash: string;
  chain_id: number;
  maker: string;
  recipient: string;
  adapter: string;
  payout_token: string;
  discount_cbp: number;
  max_queue_pos: string;
  min_face: string;
  max_face: string;
  max_total_face: string;
  filled_face: string;
  deadline: number;
  nonce: string;
  require_safe: number;
  allow_claimable: number;
  use_callback: number;
  signature: string;
  status: string;
  received_at: number;
  updated_at: number;
}

export function bidBookKey(chainId: number, adapter: Address, payoutToken: Address): string {
  return `${chainId}:${adapter.toLowerCase()}:${payoutToken.toLowerCase()}`;
}

export function evaluateBidConstraints(
  bid: StoredBid,
  claim: MatchQuery["claim"],
  nowSec: number,
): string | null {
  if (bid.bid.deadline <= nowSec) return "bid_expired";
  if (claim.isClaimed) return "ticket_already_claimed";
  if (claim.payoutToken.toLowerCase() !== bid.bid.payoutToken.toLowerCase()) {
    return "payout_token_mismatch";
  }
  if (claim.owner.toLowerCase() === bid.bid.maker.toLowerCase()) {
    return "self_payout_forbidden";
  }
  if (bid.bid.requireSafe && !claim.isSafe) return "unsafe_queue_state";
  if (!bid.bid.allowClaimable && claim.isClaimable) return "already_claimable";

  const qPos = BigInt(claim.queuePosition);
  const maxPos = BigInt(bid.bid.maxQueuePos);
  if (qPos > maxPos) return "queue_position_too_far";

  const face = BigInt(claim.faceValue);
  if (face < BigInt(bid.bid.minFaceValue) || face > BigInt(bid.bid.maxFaceValue)) {
    return "face_value_out_of_bounds";
  }
  const filled = BigInt(bid.filledFace);
  const maxTotal = BigInt(bid.bid.maxTotalFace);
  if (filled + face > maxTotal) return "budget_exceeded";

  return null;
}

export class BidBook extends DurableObject<RelayEnv> {
  private hydrated = false;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS live (
          bid_hash        TEXT PRIMARY KEY,
          maker           TEXT NOT NULL,
          discount_cbp    INTEGER NOT NULL,
          deadline        INTEGER NOT NULL,
          max_queue_pos   TEXT NOT NULL,
          min_face        TEXT NOT NULL,
          max_face        TEXT NOT NULL,
          max_total_face  TEXT NOT NULL,
          filled_face     TEXT NOT NULL,
          last_sync_block INTEGER NOT NULL DEFAULT -1,
          nonce           TEXT NOT NULL,
          require_safe    INTEGER NOT NULL,
          allow_claimable INTEGER NOT NULL,
          use_callback    INTEGER NOT NULL,
          payload         TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS live_sort ON live (discount_cbp ASC, deadline DESC);
        CREATE INDEX IF NOT EXISTS live_maker ON live (maker);
        CREATE INDEX IF NOT EXISTS live_deadline ON live (deadline ASC);

        CREATE TABLE IF NOT EXISTS paused (
          reason   TEXT PRIMARY KEY,
          until_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      const cols = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(live)")
        .toArray();
      if (!cols.some((c) => c.name === "last_sync_block")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE live ADD COLUMN last_sync_block INTEGER NOT NULL DEFAULT -1",
        );
      }
    });
  }

  private async ensureHydrated(
    scope?: { chainId: number; adapter: Address; payoutToken: Address },
  ): Promise<void> {
    if (this.hydrated) return;
    const marker = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'hydrated'")
      .toArray();
    if (marker.length > 0) {
      this.hydrated = true;
      return;
    }
    if (!scope) {
      this.hydrated = true;
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const res = await this.env.DB.prepare(
      `SELECT bid_hash, chain_id, maker, recipient, adapter, payout_token, discount_cbp,
              max_queue_pos, min_face, max_face, max_total_face, filled_face, deadline,
              nonce, require_safe, allow_claimable, use_callback, signature, status,
              received_at, updated_at
       FROM bids
       WHERE chain_id = ? AND lower(adapter) = lower(?) AND lower(payout_token) = lower(?)
         AND status = 'live' AND deadline > ?`,
    )
      .bind(scope.chainId, scope.adapter, scope.payoutToken, nowSec)
      .all<D1BidRow>();

    for (const row of res.results) {
      if (BigInt(row.filled_face) >= BigInt(row.max_total_face)) continue;
      const bid: QueueBidInput = {
        maker: row.maker as Address,
        recipient: row.recipient as Address,
        adapter: row.adapter as Address,
        payoutToken: row.payout_token as Address,
        discountCbp: row.discount_cbp,
        maxQueuePos: row.max_queue_pos,
        minFaceValue: row.min_face,
        maxFaceValue: row.max_face,
        maxTotalFace: row.max_total_face,
        deadline: row.deadline,
        nonce: row.nonce,
        requireSafe: row.require_safe === 1,
        allowClaimable: row.allow_claimable === 1,
        useCallback: row.use_callback === 1,
      };
      const stored: StoredBid = {
        bidHash: row.bid_hash.toLowerCase() as BidHash,
        chainId: row.chain_id,
        bid,
        signature: row.signature as StoredBid["signature"],
        filledFace: row.filled_face,
        status: "live",
        receivedAt: row.received_at,
        updatedAt: row.updated_at,
      };
      this.upsertLiveRow(stored);
    }

    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('hydrated', '1')",
    );
    this.hydrated = true;
    await this.scheduleNextAlarm();
  }

  private upsertLiveRow(stored: StoredBid, lastSyncBlock = -1): void {
    const b = stored.bid;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO live (
         bid_hash, maker, discount_cbp, deadline, max_queue_pos, min_face, max_face,
         max_total_face, filled_face, last_sync_block, nonce, require_safe, allow_claimable, use_callback, payload
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      stored.bidHash.toLowerCase(),
      b.maker.toLowerCase(),
      b.discountCbp,
      b.deadline,
      b.maxQueuePos,
      b.minFaceValue,
      b.maxFaceValue,
      b.maxTotalFace,
      stored.filledFace,
      lastSyncBlock,
      b.nonce,
      b.requireSafe ? 1 : 0,
      b.allowClaimable ? 1 : 0,
      b.useCallback ? 1 : 0,
      JSON.stringify(stored),
    );
  }

  private pruneExpiredRows(nowSec: number): Array<{ bidHash: BidHash; maker: Address }> {
    const expired = this.ctx.storage.sql
      .exec<{ bid_hash: string; payload: string }>(
        "SELECT bid_hash, payload FROM live WHERE deadline <= ?",
        nowSec,
      )
      .toArray();
    if (expired.length === 0) return [];
    this.ctx.storage.sql.exec("DELETE FROM live WHERE deadline <= ?", nowSec);
    return expired.map((r) => {
      const parsed = JSON.parse(r.payload) as StoredBid;
      return { bidHash: r.bid_hash as BidHash, maker: parsed.bid.maker };
    });
  }

  private getActivePause(nowMs: number): PauseEntry | null {
    this.ctx.storage.sql.exec("DELETE FROM paused WHERE until_ms <= ?", nowMs);
    const rows = this.ctx.storage.sql
      .exec<PausedRow>("SELECT reason, until_ms FROM paused ORDER BY until_ms DESC LIMIT 1")
      .toArray();
    const first = rows[0];
    if (!first) return null;
    return { reason: first.reason as PauseReason, untilMs: first.until_ms };
  }

  private async scheduleNextAlarm(): Promise<void> {
    const minBid = this.ctx.storage.sql
      .exec<{ m: number | null }>("SELECT MIN(deadline) AS m FROM live")
      .one();
    const minPause = this.ctx.storage.sql
      .exec<{ m: number | null }>("SELECT MIN(until_ms) AS m FROM paused")
      .one();

    const times: number[] = [];
    if (minBid.m !== null) times.push(minBid.m * 1000);
    if (minPause.m !== null) times.push(minPause.m);

    if (times.length > 0) {
      const next = Math.max(Date.now() + 500, Math.min(...times));
      await this.ctx.storage.setAlarm(next);
    }
  }

  async put(
    bid: StoredBid,
    nowSec = Math.floor(Date.now() / 1000),
  ): Promise<{ status: "live" | "duplicate" | "rejected"; reason?: string }> {
    await this.ensureHydrated({
      chainId: bid.chainId,
      adapter: bid.bid.adapter,
      payoutToken: bid.bid.payoutToken,
    });
    if (bid.bid.deadline <= nowSec) {
      return { status: "rejected", reason: "bid_expired" };
    }
    if (BigInt(bid.filledFace) >= BigInt(bid.bid.maxTotalFace)) {
      return { status: "rejected", reason: "budget_exhausted" };
    }
    const key = bid.bidHash.toLowerCase();
    const exists = this.ctx.storage.sql
      .exec<{ bid_hash: string }>("SELECT bid_hash FROM live WHERE bid_hash = ?", key)
      .toArray();
    if (exists.length > 0) {
      return { status: "duplicate" };
    }

    this.upsertLiveRow({ ...bid, bidHash: key as BidHash, status: "live" });
    await this.scheduleNextAlarm();
    return { status: "live" };
  }

  async restoreBid(bid: StoredBid, nowSec: number): Promise<boolean> {
    await this.ensureHydrated({
      chainId: bid.chainId,
      adapter: bid.bid.adapter,
      payoutToken: bid.bid.payoutToken,
    });
    if (bid.bid.deadline <= nowSec) return false;
    if (BigInt(bid.filledFace) >= BigInt(bid.bid.maxTotalFace)) return false;
    this.upsertLiveRow({ ...bid, status: "live" });
    await this.scheduleNextAlarm();
    return true;
  }

  async cancel(
    bidHash: BidHash,
    by: Address,
    scope?: { chainId: number; adapter: Address; payoutToken: Address },
  ): Promise<boolean> {
    await this.ensureHydrated(scope);
    const key = bidHash.toLowerCase();
    const rows = this.ctx.storage.sql
      .exec<{ maker: string }>("SELECT maker FROM live WHERE bid_hash = ?", key)
      .toArray();
    const row = rows[0];
    if (!row || row.maker !== by.toLowerCase()) return false;
    this.ctx.storage.sql.exec("DELETE FROM live WHERE bid_hash = ?", key);
    await this.scheduleNextAlarm();
    return true;
  }

  async match(
    q: MatchQuery,
    scope: { chainId: number; adapter: Address; payoutToken: Address },
  ): Promise<MatchResult> {
    await this.ensureHydrated(scope);
    const expired = this.pruneExpiredRows(q.nowSec);
    if (expired.length > 0) {
      this.ctx.waitUntil(this.syncExpiredOutside(expired, q.nowSec));
    }

    const paused = this.getActivePause(q.nowSec * 1000);
    if (paused) {
      return { paused, candidates: [], bestRejectionReason: `book_paused_${paused.reason}` };
    }

    const rows = this.ctx.storage.sql
      .exec<LiveRow>("SELECT * FROM live ORDER BY discount_cbp ASC, deadline DESC")
      .toArray();

    const candidates: StoredBid[] = [];
    let bestRejectionReason: string | null = null;
    for (const row of rows) {
      const stored = JSON.parse(row.payload) as StoredBid;
      stored.filledFace = row.filled_face;
      const reject = evaluateBidConstraints(stored, q.claim, q.nowSec);
      if (reject === null) {
        candidates.push(stored);
        if (candidates.length >= q.limit) break;
      } else if (bestRejectionReason === null) {
        bestRejectionReason = reject;
      }
    }

    return {
      paused: null,
      candidates,
      bestRejectionReason: candidates.length === 0 ? bestRejectionReason ?? "no_live_bids" : null,
    };
  }

  /** Return all non-expired live bids sorted `discount_cbp ASC, deadline DESC` for multi-bid splits. */
  async listLive(
    nowSec: number,
    limit: number,
    scope?: { chainId: number; adapter: Address; payoutToken: Address },
  ): Promise<{ paused: PauseEntry | null; bids: StoredBid[] }> {
    await this.ensureHydrated(scope);
    const pause = this.getActivePause(nowSec * 1000);
    if (pause) {
      return { paused: pause, bids: [] };
    }
    this.pruneExpiredRows(nowSec);
    const cap = Math.max(1, Math.min(limit, 128));
    const rows = this.ctx.storage.sql
      .exec<LiveRow>(
        "SELECT * FROM live WHERE deadline > ? ORDER BY discount_cbp ASC, deadline DESC LIMIT ?",
        nowSec,
        cap,
      )
      .toArray();
    const bids: StoredBid[] = [];
    for (const row of rows) {
      const stored = JSON.parse(row.payload) as StoredBid;
      stored.filledFace = row.filled_face;
      bids.push(stored);
    }
    return { paused: null, bids };
  }

  async setFilledFace(
    bidHash: BidHash,
    filledFace: string,
    blockNumber: number,
  ): Promise<{
    updated: boolean;
    exhausted: boolean;
    filledFace: string | null;
    maker: Address | null;
  }> {
    const key = bidHash.toLowerCase();
    const rows = this.ctx.storage.sql
      .exec<{
        filled_face: string;
        max_total_face: string;
        last_sync_block: number;
        payload: string;
      }>(
        "SELECT filled_face, max_total_face, last_sync_block, payload FROM live WHERE bid_hash = ?",
        key,
      )
      .toArray();
    const row = rows[0];
    if (!row) return { updated: false, exhausted: false, filledFace: null, maker: null };

    const stored = JSON.parse(row.payload) as StoredBid;
    const current = BigInt(row.filled_face);
    const next = BigInt(filledFace);
    if (next <= current) {
      return {
        updated: false,
        exhausted: false,
        filledFace: row.filled_face,
        maker: stored.bid.maker,
      };
    }

    const maxTotal = BigInt(row.max_total_face);
    if (next >= maxTotal) {
      this.ctx.storage.sql.exec("DELETE FROM live WHERE bid_hash = ?", key);
      await this.scheduleNextAlarm();
      return {
        updated: true,
        exhausted: true,
        filledFace: next.toString(),
        maker: stored.bid.maker,
      };
    }

    const nextSyncBlock = Math.max(row.last_sync_block, blockNumber);
    stored.filledFace = next.toString();
    stored.updatedAt = Math.floor(Date.now() / 1000);
    this.ctx.storage.sql.exec(
      "UPDATE live SET filled_face = ?, last_sync_block = ?, payload = ? WHERE bid_hash = ?",
      stored.filledFace,
      nextSyncBlock,
      JSON.stringify(stored),
      key,
    );
    return {
      updated: true,
      exhausted: false,
      filledFace: stored.filledFace,
      maker: stored.bid.maker,
    };
  }

  async onFill(
    bidHash: BidHash,
    faceDelta: string,
    blockNumber: number,
  ): Promise<{ exhausted: boolean; newFilledFace: string | null; maker: Address | null }> {
    const key = bidHash.toLowerCase();
    const rows = this.ctx.storage.sql
      .exec<{
        filled_face: string;
        max_total_face: string;
        last_sync_block: number;
        payload: string;
      }>(
        "SELECT filled_face, max_total_face, last_sync_block, payload FROM live WHERE bid_hash = ?",
        key,
      )
      .toArray();
    const row = rows[0];
    if (!row) return { exhausted: false, newFilledFace: null, maker: null };

    const stored = JSON.parse(row.payload) as StoredBid;
    // Skip logs at or before the last full on-chain filledFaceValue snapshot to avoid double-counting.
    if (blockNumber <= row.last_sync_block) {
      return { exhausted: false, newFilledFace: row.filled_face, maker: stored.bid.maker };
    }

    const nextFilled = BigInt(row.filled_face) + BigInt(faceDelta);
    const maxTotal = BigInt(row.max_total_face);
    if (nextFilled >= maxTotal) {
      this.ctx.storage.sql.exec("DELETE FROM live WHERE bid_hash = ?", key);
      await this.scheduleNextAlarm();
      return { exhausted: true, newFilledFace: nextFilled.toString(), maker: stored.bid.maker };
    }

    stored.filledFace = nextFilled.toString();
    stored.updatedAt = Math.floor(Date.now() / 1000);
    this.ctx.storage.sql.exec(
      "UPDATE live SET filled_face = ?, payload = ? WHERE bid_hash = ?",
      stored.filledFace,
      JSON.stringify(stored),
      key,
    );
    return { exhausted: false, newFilledFace: stored.filledFace, maker: stored.bid.maker };
  }

  async onNonce(maker: Address, event: NonceEvent): Promise<BidHash[]> {
    const makerKey = maker.toLowerCase();
    const rows = this.ctx.storage.sql
      .exec<{ bid_hash: string; nonce: string }>(
        "SELECT bid_hash, nonce FROM live WHERE maker = ?",
        makerKey,
      )
      .toArray();
    const removed: BidHash[] = [];
    for (const r of rows) {
      const hit =
        event.kind === "cancel"
          ? BigInt(r.nonce) === BigInt(event.nonce)
          : BigInt(r.nonce) < BigInt(event.value);
      if (hit) {
        this.ctx.storage.sql.exec("DELETE FROM live WHERE bid_hash = ?", r.bid_hash);
        removed.push(r.bid_hash as BidHash);
      }
    }
    if (removed.length > 0) await this.scheduleNextAlarm();
    return removed;
  }

  async removeMakerBids(maker: Address): Promise<BidHash[]> {
    const makerKey = maker.toLowerCase();
    const rows = this.ctx.storage.sql
      .exec<{ bid_hash: string }>("SELECT bid_hash FROM live WHERE maker = ?", makerKey)
      .toArray();
    if (rows.length === 0) return [];
    this.ctx.storage.sql.exec("DELETE FROM live WHERE maker = ?", makerKey);
    await this.scheduleNextAlarm();
    return rows.map((r) => r.bid_hash as BidHash);
  }

  async pause(reason: PauseReason, untilMs: number): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO paused (reason, until_ms) VALUES (?, ?)",
      reason,
      untilMs,
    );
    await this.scheduleNextAlarm();
  }

  async unpause(reason: PauseReason): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM paused WHERE reason = ?", reason);
    await this.scheduleNextAlarm();
  }

  async getStatus(): Promise<{ liveCount: number; paused: PauseEntry | null }> {
    const nowMs = Date.now();
    const paused = this.getActivePause(nowMs);
    const cnt = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM live WHERE deadline > ?", Math.floor(nowMs / 1000))
      .one();
    return { liveCount: cnt.c, paused };
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const expired = this.pruneExpiredRows(nowSec);
    this.ctx.storage.sql.exec("DELETE FROM paused WHERE until_ms <= ?", nowMs);
    if (expired.length > 0) {
      await this.syncExpiredOutside(expired, nowSec);
    }
    await this.scheduleNextAlarm();
  }

  private async syncExpiredOutside(
    expired: Array<{ bidHash: BidHash; maker: Address }>,
    nowSec: number,
  ): Promise<void> {
    const byMaker = new Map<Address, BidHash[]>();
    const stmts: D1PreparedStatement[] = [];
    for (const item of expired) {
      stmts.push(
        this.env.DB.prepare(
          "UPDATE bids SET status = 'expired', updated_at = ? WHERE bid_hash = ? AND status = 'live'",
        ).bind(nowSec, item.bidHash),
      );
      const list = byMaker.get(item.maker);
      if (list) list.push(item.bidHash);
      else byMaker.set(item.maker, [item.bidHash]);
    }
    if (stmts.length > 0) {
      await this.env.DB.batch(stmts);
    }
    await Promise.allSettled(
      Array.from(byMaker.entries()).map(([maker, hashes]) =>
        this.env.MAKER_GATE.getByName(maker).releaseBidSlots(hashes),
      ),
    );
  }
}
