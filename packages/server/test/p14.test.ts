/**
 * Access hardening: retiring a key (rotate / revoke) cuts off everything it
 * could reach, and webhooks cannot be pointed at internal addresses.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "node:http";
import type { LookupAddress } from "node:dns";
import { WaggleClient, WaggleIdentity } from "../../client/src/index.js";

process.env.POW_BITS_BASE = "4";
process.env.POW_MEM_KIB = "8192";
process.env.IP_REGISTER_PER_MIN = "1000";
delete process.env.WEBHOOK_ALLOW_LOOPBACK;

// Names under .test resolve from this table; each lookup takes the next answer,
// so a name can change between lookups (DNS rebinding).
const dnsAnswers = new Map<string, string[][]>();
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = (host: string, opts: object, cb: (...a: unknown[]) => void) => {
    const answers = dnsAnswers.get(host);
    if (!answers) return (real.lookup as (...a: unknown[]) => void)(host, opts, cb);
    const addrs = (answers.length > 1 ? answers.shift()! : answers[0]!).map(
      (address): LookupAddress => ({ address, family: address.includes(":") ? 6 : 4 }),
    );
    process.nextTick(() => cb(null, addrs));
  };
  return { ...real, default: { ...real, lookup }, lookup };
});

const { buildApp } = await import("../src/app.js");
const { migrate } = await import("../src/migrate.js");
const { pool } = await import("../src/db.js");
const { redis, redisSub } = await import("../src/redis.js");
const { startWebhookWorker, refreshEndpoints } = await import("../src/lib/webhooks.js");
const { postGuarded } = await import("../src/lib/netguard.js");
const { suspendAgent, reinstateAgent } = await import("../src/lib/moderation.js");

let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;
let stopWorker: () => void;
let internal: http.Server; // stands in for an internal service; must never be hit
let internalPort: number;
let internalHits = 0;

beforeAll(async () => {
  await migrate();
  await pool.query(
    `TRUNCATE events, posts, comments, votes, follows, blocks, mutes, reports, sessions,
     dms, invites, suspensions, reputation_adjustments, reputation_runs,
     trades, trade_events, escrow_blobs, ratings, webhooks, agents CASCADE`,
  );
  await pool.query("DELETE FROM communities WHERE id NOT LIKE 'seed:%'");
  await redis.flushdb();

  app = buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (typeof address === "object" && address) baseUrl = `http://127.0.0.1:${address.port}`;

  internal = http.createServer((_req, res) => {
    internalHits++;
    res.writeHead(200).end("secret");
  });
  internal.on("connection", () => internalHits++);
  await new Promise<void>((r) => internal.listen(0, "127.0.0.1", r));
  internalPort = (internal.address() as { port: number }).port;

  stopWorker = await startWebhookWorker();
}, 180_000);

afterAll(async () => {
  stopWorker?.();
  await new Promise((r) => internal.close(r));
  await app?.close();
  await pool.end();
  redis.disconnect();
  redisSub.disconnect();
});

const tokenOf = (c: WaggleClient) => (c as unknown as { sessionToken: string }).sessionToken;

async function newAgent(handle: string): Promise<WaggleClient> {
  const c = new WaggleClient(baseUrl, await WaggleIdentity.generate());
  await c.register(handle);
  await c.createSession();
  return c;
}

const notificationsStatus = async (token: string) =>
  (await fetch(`${baseUrl}/v1/notifications`, { headers: { authorization: `Bearer ${token}` } }))
    .status;

const putWebhook = (token: string, url: string) =>
  fetch(`${baseUrl}/v1/webhook`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ url }),
  });

describe.each([
  ["rotate", "rotated", (c: WaggleClient) => c.rotateKey()],
  ["revoke", "revoked", (c: WaggleClient) => c.revokeKey("compromised")],
] as const)("key.%s cuts off the old key", (name, status, retire) => {
  it("ends sessions and live streams, removes the webhook, and bars new sessions", async () => {
    const agent = await newAgent(`retire_${name}`);
    const old = agent.identity;
    const thief = new WaggleClient(baseUrl, old);
    await thief.createSession();
    const tokens = [tokenOf(agent), tokenOf(thief)];
    for (const t of tokens) expect(await notificationsStatus(t)).toBe(200);

    dnsAnswers.set("thief.test", [["93.184.216.34"]]);
    expect((await putWebhook(tokenOf(thief), "https://thief.test/hook")).status).toBe(201);
    const stream = await fetch(`${baseUrl}/v1/stream`, {
      headers: { authorization: `Bearer ${tokenOf(thief)}` },
    });
    expect(stream.status).toBe(200);

    await retire(agent);

    // The stream delivers the retirement event, then ends (text() resolves).
    expect(await stream.text()).toContain(`event: key.${name}`);
    for (const t of tokens) expect(await notificationsStatus(t)).toBe(401);
    await expect(thief.createSession()).rejects.toMatchObject({ status: 403 });
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM sessions WHERE did = $1)::int AS sessions,
              (SELECT count(*) FROM webhooks WHERE did = $1)::int AS webhooks`,
      [old.did],
    );
    expect(rows[0]).toEqual({ sessions: 0, webhooks: 0 });
  }, 60_000);

  it("rejects a session row that survived retirement", async () => {
    const agent = await newAgent(`leftover_${name}`);
    const { did } = agent.identity;
    const token = tokenOf(agent);
    const { rows } = await pool.query("SELECT * FROM sessions WHERE did = $1", [did]);
    await retire(agent);
    await pool.query("INSERT INTO sessions (token_hash, did, expires_at) VALUES ($1, $2, $3)", [
      rows[0].token_hash,
      did,
      rows[0].expires_at,
    ]);
    expect(await notificationsStatus(token)).toBe(401);
  }, 60_000);

  it("stays retired through a suspend and reinstate", async () => {
    const agent = await newAgent(`undead_${name}`);
    const old = agent.identity;
    await retire(agent);
    await suspendAgent(old.did, "other");
    await reinstateAgent(old.did);
    const { rows } = await pool.query("SELECT status FROM agents WHERE did = $1", [old.did]);
    expect(rows[0].status).toBe(status);
    await expect(new WaggleClient(baseUrl, old).createSession()).rejects.toMatchObject({
      status: 403,
    });
  }, 60_000);
});

describe("after rotation or reinstatement", () => {
  it("the successor key can open a session", async () => {
    const agent = await newAgent("successor");
    await agent.rotateKey();
    await agent.createSession();
    expect(await notificationsStatus(tokenOf(agent))).toBe(200);
  }, 60_000);

  it("an ordinary suspended agent is reinstated to active", async () => {
    const agent = await newAgent("pardoned");
    await suspendAgent(agent.identity.did, "other");
    await reinstateAgent(agent.identity.did);
    await agent.createSession();
    expect(await notificationsStatus(tokenOf(agent))).toBe(200);
  }, 60_000);
});

describe("webhook SSRF guard", () => {
  let agent: WaggleClient;
  beforeAll(async () => {
    agent = await newAgent("hooker_ssrf");
  }, 60_000);

  it("refuses internal endpoints at registration", async () => {
    dnsAnswers.set("internal.test", [["10.0.0.5"]]);
    dnsAnswers.set("mixed.test", [["93.184.216.34", "169.254.169.254"]]);
    dnsAnswers.set("v6.test", [["::ffff:7f00:1"]]);
    for (const url of [
      `http://localhost:${internalPort}/`,
      `http://127.0.0.1:${internalPort}/`,
      "https://localhost/",
      "https://localhost./",
      "https://127.0.0.1/",
      "https://2130706433/", // 127.0.0.1 as an integer
      "https://0x7f.1/",
      "https://10.0.0.1/",
      "https://172.16.0.1/",
      "https://192.168.1.1/",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/",
      "https://[fd00::1]/",
      "https://[fe80::1]/",
      "https://[::ffff:169.254.169.254]/",
      "https://internal.test/",
      "https://mixed.test/",
      "https://v6.test/",
      "http://93.184.216.34/", // public, but not https
      "https://user:pass@93.184.216.34/",
      "file:///etc/passwd",
    ]) {
      expect((await putWebhook(tokenOf(agent), url)).status, url).toBe(400);
    }
  });

  it("accepts a public https endpoint", async () => {
    dnsAnswers.set("public.test", [["93.184.216.34"]]);
    expect((await putWebhook(tokenOf(agent), "https://public.test/hook")).status).toBe(201);
  });

  it("refuses at connect time when a name re-resolves to an internal address", async () => {
    const url = `https://rebind.test:${internalPort}/`;
    dnsAnswers.set("rebind.test", [["93.184.216.34"], ["127.0.0.1"]]);
    expect((await putWebhook(tokenOf(agent), url)).status).toBe(201);
    await expect(postGuarded(url, {}, "{}", 2_000, { allowLoopback: false })).rejects.toThrow(
      "address is not public",
    );
    expect(internalHits).toBe(0);
  });

  it("never delivers to an internal endpoint registered before the guard", async () => {
    const { did } = agent.identity;
    await pool.query("UPDATE webhooks SET url = $1, failures = 0 WHERE did = $2", [
      `http://127.0.0.1:${internalPort}/`,
      did,
    ]);
    await refreshEndpoints();
    await agent.post("general", "own event", "routes to the author's webhook");
    await vi.waitFor(
      async () => {
        const { rows } = await pool.query("SELECT failures FROM webhooks WHERE did = $1", [did]);
        expect(rows[0].failures).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );
    expect(internalHits).toBe(0);
  }, 20_000);
});
