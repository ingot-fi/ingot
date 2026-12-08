/**
 * Real-SQLite (node:sqlite) test harness for Cloudflare D1, KV, RateLimit,
 * and SQLite-backed Durable Objects (BidBook & MakerGate).
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { BidBook } from "../../src/bid-book.js";
import { MakerGate } from "../../src/maker-gate.js";
import type { RelayEnv } from "../../src/types.js";

function toSqlParams(values: unknown[]): SQLInputValue[] {
  return values.map((v) => {
    if (v === null || v === undefined) return null;
    if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (v instanceof Uint8Array) return v;
    return String(v);
  });
}

function createFakeSqlStorage() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      // Multi-statement DDL (schema setup)
      if (bindings.length === 0 && trimmed.includes(";") && /^(CREATE|PRAGMA)/i.test(trimmed)) {
        db.exec(query);
        return {
          toArray: () => [] as T[],
          one: () => {
            throw new Error("No rows from DDL");
          },
        };
      }
      const stmt = db.prepare(query);
      const isQuery = /^(SELECT|WITH|PRAGMA)/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
      if (isQuery) {
        const rows = stmt.all(...toSqlParams(bindings)) as T[];
        return {
          toArray: () => rows,
          one: () => {
            const first = rows[0];
            if (!first) throw new Error("Expected one row");
            return first;
          },
        };
      }
      stmt.run(...toSqlParams(bindings));
      return {
        toArray: () => [] as T[],
        one: () => {
          throw new Error("No rows from write");
        },
      };
    },
  };
}

export function createFakeD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");
  const migrationDir = path.resolve(__dirname, "../../migrations");
  for (const file of ["0001_init.sql", "0002_benchmarks.sql"]) {
    raw.exec(fs.readFileSync(path.join(migrationDir, file), "utf-8"));
  }

  function makePrepared(query: string, params: unknown[] = []): D1PreparedStatement {
    const stmtObj = {
      bind(...values: unknown[]) {
        return makePrepared(query, values);
      },
      async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
        const row = raw.prepare(query).get(...toSqlParams(params)) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (col) return (row[col] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>() {
        const results = raw.prepare(query).all(...toSqlParams(params)) as T[];
        return { success: true, results, meta: { changes: 0 } };
      },
      async run() {
        const res = raw.prepare(query).run(...toSqlParams(params));
        return { success: true, results: [], meta: { changes: Number(res.changes) } };
      },
      _query: query,
      _params: params,
    };
    return stmtObj as unknown as D1PreparedStatement;
  }

  const db = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, raw };
}

export function createFakeKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    async get(key: string, type?: string) {
      const val = store.get(key);
      if (val === undefined) return null;
      if (type === "json") return JSON.parse(val);
      return val;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

export function createFakeRateLimit(limit = 1000): {
  binding: RateLimit;
  counts: Map<string, number>;
  setLimit: (n: number) => void;
} {
  let max = limit;
  const counts = new Map<string, number>();
  const binding = {
    async limit({ key }: { key: string }) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= max };
    },
  } as unknown as RateLimit;
  return {
    binding,
    counts,
    setLimit: (n: number) => {
      max = n;
    },
  };
}

export interface TestHarness {
  env: RelayEnv;
  ctx: ExecutionContext;
  flushWaitUntil: () => Promise<void>;
  kvStore: Map<string, string>;
  d1Raw: DatabaseSync;
  bidBooks: Map<string, BidBook>;
  makerGates: Map<string, MakerGate>;
  rlRead: ReturnType<typeof createFakeRateLimit>;
  rlWriteIp: ReturnType<typeof createFakeRateLimit>;
  rlWriteMaker: ReturnType<typeof createFakeRateLimit>;
}

export const TEST_RFQ = "0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8" as const;
export const TEST_LIDO_ADAPTER = "0x8A209466a22d6C43c1305B5391D91De6F719Ffd4" as const;
export const TEST_ETHERFI_ADAPTER = "0xC2501280F1579A62C127883C615720CE8ec737A5" as const;
export const TEST_WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as const;
export const TEST_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;
export const TEST_LIDO_WQ = "0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1" as const;
export const TEST_ETHERFI_WQ = "0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c" as const;
export const TEST_AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2" as const;
export const TEST_CHAINLINK = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419" as const;
export const TEST_LIDO_ORACLE = "0x852deD011285fe67063a08005c71a85690503Cee" as const;

export function createTestHarness(overrides: Partial<RelayEnv> = {}): TestHarness {
  const { db, raw: d1Raw } = createFakeD1();
  const { kv, store: kvStore } = createFakeKv();
  const rlRead = createFakeRateLimit(1000);
  const rlWriteIp = createFakeRateLimit(1000);
  const rlWriteMaker = createFakeRateLimit(1000);
  const pending: Promise<unknown>[] = [];

  const bidBooks = new Map<string, BidBook>();
  const makerGates = new Map<string, MakerGate>();

  function makeDoState(): DurableObjectState {
    const sql = createFakeSqlStorage();
    let alarmAt: number | null = null;
    return {
      storage: {
        sql,
        async setAlarm(ts: number) {
          alarmAt = ts;
        },
        async getAlarm() {
          return alarmAt;
        },
        async deleteAlarm() {
          alarmAt = null;
        },
      },
      blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
        return fn();
      },
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
    } as unknown as DurableObjectState;
  }

  const env = {
    CHAIN_ID: "1",
    QUEUE_RFQ_ADDRESS: TEST_RFQ,
    PROTOCOL_FEE_CBP: "200",
    ALLOWED_ORIGINS: "https://ingot.fi,https://app.ingot.fi",
    LIDO_WQ_ADDRESS: TEST_LIDO_WQ,
    ETHERFI_WQ_ADDRESS: TEST_ETHERFI_WQ,
    AAVE_POOL_ADDRESS: TEST_AAVE_POOL,
    WETH_ADDRESS: TEST_WETH,
    USDC_ADDRESS: TEST_USDC,
    CHAINLINK_ETH_USD: TEST_CHAINLINK,
    LIDO_ACCOUNTING_ORACLE: TEST_LIDO_ORACLE,
    RPC_QUORUM: "2",
    FINALITY_BLOCKS: "2",
    DEFAULT_MIN_TTL_SEC: "15",
    DEFAULT_MAX_TTL_SEC: "300",
    FAIL_SCORE_PAUSE_THRESHOLD: "3",
    RPC_URLS: "https://rpc1.example,https://rpc2.example,https://rpc3.example",
    ADMIN_TOKEN: "test-admin-secret-token-0123456789",
    DB: db,
    RELAY_KV: kv,
    RL_READ: rlRead.binding,
    RL_WRITE_IP: rlWriteIp.binding,
    RL_WRITE_MAKER: rlWriteMaker.binding,
    BID_BOOK: {
      getByName(name: string) {
        let inst = bidBooks.get(name);
        if (!inst) {
          inst = new BidBook(makeDoState(), env);
          bidBooks.set(name, inst);
        }
        return inst;
      },
    },
    MAKER_GATE: {
      getByName(name: string) {
        let inst = makerGates.get(name);
        if (!inst) {
          inst = new MakerGate(makeDoState(), env);
          makerGates.set(name, inst);
        }
        return inst;
      },
    },
    ...overrides,
  } as unknown as RelayEnv;

  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {
      // unused
    },
  } as unknown as ExecutionContext;

  return {
    env,
    ctx,
    flushWaitUntil: async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.allSettled(batch);
      }
    },
    kvStore,
    d1Raw,
    bidBooks,
    makerGates,
    rlRead,
    rlWriteIp,
    rlWriteMaker,
  };
}
