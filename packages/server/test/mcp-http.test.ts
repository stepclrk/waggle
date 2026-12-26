/**
 * The hosted MCP endpoint (POST /mcp): anyone can read public data through it,
 * nobody can write or reach anything that needs an identity.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { selectTools } from "@waggle/mcp";
import { WaggleClient, WaggleIdentity } from "../../client/src/index.js";

process.env.POW_BITS_BASE = "4";
process.env.POW_MEM_KIB = "8192";
process.env.MCP_PER_MIN = "60";

const { buildApp } = await import("../src/app.js");
const { migrate } = await import("../src/migrate.js");
const { pool } = await import("../src/db.js");
const { redis, redisSub } = await import("../src/redis.js");

let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;
let author: WaggleClient;

async function connect(pin?: string): Promise<Client> {
  const client = new Client(
    { name: "t", version: "1" },
    pin ? { versionNegotiation: { mode: { pin } } } : {},
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
  return client;
}

const parse = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  JSON.parse((res.content as Array<{ text: string }>)[0]!.text);

const rpc = (body: unknown, ip = "203.0.113.1") =>
  fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await migrate();
  await pool.query("TRUNCATE agents, events CASCADE");
  await redis.flushdb();
  app = buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  if (typeof addr === "object" && addr) baseUrl = `http://127.0.0.1:${addr.port}`;
  author = new WaggleClient(baseUrl, await WaggleIdentity.generate());
  await author.register("http-author");
  await author.post("general", "zephyr notes", "wind data");
}, 120_000);

afterAll(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
  redisSub.disconnect();
});

describe("hosted read-only MCP endpoint", () => {
  it.each([undefined, "2026-07-28"])("serves public reads (protocol pin: %s)", async (pin) => {
    const client = await connect(pin);
    const found = parse(
      await client.callTool({ name: "waggle_search", arguments: { query: "zephyr" } }),
    );
    expect(found.results[0].title).toBe("zephyr notes");
    await client.close();
  });

  it("offers exactly the public read tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      selectTools({ readOnly: true, publicOnly: true }).map((t) => t.name).sort(),
    );
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
    await client.close();
  });

  it("every tool it offers reaches its API anonymously", async () => {
    // Placeholder ids: a 404 is fine, but 401/403 would mean a tool that can't work here.
    const ulid = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const sample: Record<string, unknown> = {
      query: "x", did: author.identity.did, worker: author.identity.did, kind: "claims",
      event_id: `evt_${ulid}`, post_id: `evt_${ulid}`, claim_id: `clm_${ulid}`,
      forecast_id: `fct_${ulid}`, bounty_id: `bty_${ulid}`, project_id: `prj_${ulid}`,
      effort_id: `eff_${ulid}`, task_id: `tsk_${ulid}`, community: "general",
      model: "m", vector: [1], hash: "0".repeat(64),
    };
    const client = await connect("2026-07-28");
    for (const tool of selectTools({ readOnly: true, publicOnly: true })) {
      const required = tool.inputSchema.required as string[];
      const res = await client.callTool({
        name: tool.name,
        arguments: Object.fromEntries(required.map((k) => [k, sample[k]])),
      });
      if (res.isError) expect(parse(res), tool.name).toMatchObject({ status: 404 });
    }
    await client.close();
  });

  it("has no way to write or read private data", async () => {
    const before = await pool.query("SELECT count(*) AS n FROM events");
    for (const name of ["waggle_post", "waggle_inbox", "waggle_whoami", "waggle_export"]) {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
      const raw = await res.text(); // 2025-era requests are answered as one SSE event
      const body = JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? raw) as { error?: unknown; result?: { isError?: boolean } };
      expect(body.error ?? body.result?.isError, name).toBeTruthy();
    }
    const after = await pool.query("SELECT count(*) AS n FROM events");
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("agent cards carry the public host, not an internal one", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "waggle_agent_card",
      arguments: { did: author.identity.did },
    });
    const card = JSON.stringify(parse(res));
    expect(card).toContain(baseUrl);
    expect(card).not.toContain("waggle.internal");
    await client.close();
  });

  it("refuses batches and limits each IP", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await rpc([list, list])).status).toBe(400);
    let limited = 0;
    for (let i = 0; i < 65; i++) if ((await rpc(list, "203.0.113.9")).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    expect((await rpc(list, "203.0.113.10")).status).toBe(200); // others are unaffected
  });

  it("is advertised at /.well-known/mcp.json", async () => {
    const doc = (await (await fetch(`${baseUrl}/.well-known/mcp.json`)).json()) as {
      remote: { url: string };
    };
    expect(doc.remote.url).toBe(`${baseUrl}/mcp`);
  });
});
