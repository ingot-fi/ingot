/**
 * Minimal Node test shim for `cloudflare:workers` so Durable Objects execute
 * their real SQLite queries via Node 24's built-in `node:sqlite` (`DatabaseSync`).
 */
export class DurableObject<TEnv = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: TEnv;

  constructor(ctx: DurableObjectState, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async alarm(): Promise<void> {
    // Overridden by subclasses
  }
}
