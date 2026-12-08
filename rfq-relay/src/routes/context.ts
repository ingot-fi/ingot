import { getMakerStatus, setMakerStatusAndPurge, type ParsedEnvConfig } from "../config.js";
import { logEvent } from "../http.js";
import { parseRpcUrls, RpcQuorumClient, type FetchLike } from "../rpc.js";
import type { Address, RelayEnv } from "../types.js";

export interface RouteContext {
  request: Request;
  url: URL;
  env: RelayEnv;
  ctx: ExecutionContext;
  cfg: ParsedEnvConfig;
  cors: Record<string, string>;
  nowSec: number;
  allowedOrigins: ReadonlySet<string>;
  createRpc: () => RpcQuorumClient;
}

export function createRpc(env: RelayEnv, quorum: number, rpcFetch?: FetchLike): RpcQuorumClient {
  const urls = parseRpcUrls(env.RPC_URLS);
  return new RpcQuorumClient(urls, quorum, rpcFetch);
}

export async function recordMakerFailure(
  env: RelayEnv,
  chainId: number,
  maker: Address,
  threshold: number,
  defaultMaxLiveBids: number,
  nowSec: number,
): Promise<void> {
  const gate = env.MAKER_GATE.getByName(maker);
  const { failScore, shouldPause } = await gate.recordSimFailure(threshold);
  if (shouldPause) {
    const info = await getMakerStatus(env, maker);
    await setMakerStatusAndPurge(
      env,
      chainId,
      maker,
      "paused",
      info?.maxLiveBids ?? defaultMaxLiveBids,
      nowSec,
      failScore,
    );
    logEvent("warn", "maker_auto_paused", { failScore, threshold });
  } else {
    await env.DB.prepare("UPDATE makers SET fail_score = ? WHERE address = ?")
      .bind(failScore, maker)
      .run();
  }
}
