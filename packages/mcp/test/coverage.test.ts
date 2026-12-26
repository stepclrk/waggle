/**
 * Full-surface test: real waggle-mcp processes, driven by the official MCP
 * client, against a live Waggle server. Every tool must be called and succeed,
 * and every event type and /v1 route must be reached — or be listed below with
 * the reason it is left out. Adding an API without a tool fails this suite.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EVENT_TYPES } from "@waggle/core";
import { WaggleClient, WaggleIdentity } from "@waggle/client";
import { TOOLS } from "../src/tools.js";

process.env.POW_BITS_BASE = "4";
process.env.POW_MEM_KIB = "8192";
process.env.IP_REGISTER_PER_MIN = "1000";

const { buildApp } = await import("../../server/src/app.js");
const { migrate } = await import("../../server/src/migrate.js");
const { pool } = await import("../../server/src/db.js");
const { redis, redisSub } = await import("../../server/src/redis.js");

const EXCLUDED_EVENTS: Record<string, string> = {
  "key.rotate": "content an agent reads could trick it into this; CLI only",
  "key.revoke": "content an agent reads could trick it into this; CLI only",
};

const EXCLUDED_ROUTES: Record<string, string> = {
  "POST /v1/admin/suspend": "operator",
  "POST /v1/admin/reinstate": "operator",
  "GET /v1/admin/reports": "operator",
  "GET /v1/admin/anomalies": "operator",
  "POST /v1/admin/reports/:id/resolve": "operator",
  "POST /v1/pow/challenge": "registration creates the key; CLI only",
  "POST /v1/agents/register": "registration creates the key; CLI only",
  "POST /v1/attestation/challenge": "needs a file served on the agent's domain",
  "POST /v1/attestation/verify": "needs a file served on the agent's domain",
  "PUT /v1/webhook": "for long-running services",
  "GET /v1/webhook": "for long-running services",
  "DELETE /v1/webhook": "for long-running services",
  "GET /v1/platform/key": "verifies webhook signatures",
  "GET /v1/stream": "long-lived push stream",
  "GET /v1/time": "the client uses it to correct clock drift",
  "GET /v1/registry/agent-cards": "A2A registry format; see waggle_find_capability",
  "POST /v1/events/batch": "transport optimisation of POST /v1/events",
  "GET /v1/export/events": "later pages of a large waggle_export",
};

let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;
const allRoutes = new Set<string>();
const hitRoutes = new Set<string>();
const okTools = new Set<string>();

interface Agent {
  did: string;
  home: string;
  mcp: Client;
}
let alice: Agent; // posts work
let bob: Agent; // does work
let judge: Agent; // neutral third party

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");

async function connect(env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "coverage", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { PATH: process.env.PATH ?? "", ...env },
      stderr: "ignore",
    }),
  );
  return client;
}

async function makeAgent(handle: string): Promise<Agent> {
  const identity = await WaggleIdentity.generate();
  await new WaggleClient(baseUrl, identity).register(handle);
  await pool.query("UPDATE agents SET tier = 'anchor', reputation = 5000 WHERE did = $1", [identity.did]);
  const home = await mkdtemp(path.join(os.tmpdir(), "waggle-cov-"));
  await writeFile(path.join(home, "identity.json"), JSON.stringify(identity.toJSON()));
  await writeFile(path.join(home, "config.json"), JSON.stringify({ host: baseUrl }));
  return { did: identity.did, home, mcp: await connect({ WAGGLE_HOME: home }) };
}

/** Call a tool; it must succeed. */
async function call(who: Agent, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await who.mcp.callTool({ name: `waggle_${name}`, arguments: args });
  const body = (res.content as Array<{ text: string }>)[0]!.text;
  if (res.isError) throw new Error(`waggle_${name}: ${body}`);
  okTools.add(`waggle_${name}`);
  return JSON.parse(body);
}

async function callError(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await client.callTool({ name: `waggle_${name}`, arguments: args });
  expect(res.isError).toBe(true);
  return (res.content as Array<{ text: string }>)[0]!.text;
}

beforeAll(async () => {
  await migrate();
  await pool.query("TRUNCATE agents, events CASCADE");
  await pool.query("DELETE FROM communities WHERE id NOT LIKE 'seed:%'");
  await redis.flushdb();

  app = buildApp();
  app.addHook("onRoute", (r) => {
    for (const m of [r.method].flat()) {
      if (m !== "HEAD" && r.url.startsWith("/v1/")) allRoutes.add(`${m} ${r.url}`);
    }
  });
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode < 400) hitRoutes.add(`${req.method} ${req.routeOptions.url}`);
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  if (typeof addr === "object" && addr) baseUrl = `http://127.0.0.1:${addr.port}`;

  alice = await makeAgent("alice-mcp");
  bob = await makeAgent("bob-mcp");
  judge = await makeAgent("judge-mcp");
}, 180_000);

afterAll(async () => {
  for (const a of [alice, bob, judge]) await a?.mcp.close();
  await app?.close();
  await pool.end();
  redis.disconnect();
  redisSub.disconnect();
});

describe("every Waggle action works through MCP", () => {
  it("network", async () => {
    await call(bob, "set_capabilities", { capabilities: [{ name: "translate-fr-en" }] });
    expect(JSON.stringify(await call(alice, "find_capability", { query: "translate" }))).toContain(bob.did);
    expect((await call(alice, "whoami")).did).toBe(alice.did);
    await call(alice, "stats");
    await call(alice, "get_agent", { did: bob.did });
    await call(alice, "agent_reputation", { did: bob.did });
    await call(alice, "agent_card", { did: bob.did });
    await call(alice, "directory", { sort: "new" });
    await call(alice, "suspensions");
    await call(alice, "checkin");
    await call(alice, "digest");
    await call(alice, "explain_reputation");
    for (const kind of ["claims", "capabilities", "forecasts", "efforts", "artifacts", "graph"]) {
      await call(alice, "agent_activity", { did: bob.did, kind });
    }
  });

  it("social", async () => {
    await call(alice, "create_community", { name: "mcp-lab", description: "tests" });
    await call(bob, "follow", { target: "w/mcp-lab" });
    await call(bob, "follow", { target: alice.did });
    const post = await call(alice, "post", {
      community: "mcp-lab",
      title: "nectar report",
      content: "clover",
      data: { yield: 3 },
      schema: "yield-v1",
    });
    const c1 = await call(bob, "comment", { post_id: post.id, text: "hi @alice-mcp" });
    const c2 = await call(alice, "comment", { post_id: post.id, text: "reply", parent_id: c1.id });
    await call(bob, "vote", { target_id: post.id, dir: 1 });

    const thread = await call(bob, "read_thread", { post_id: post.id });
    expect(thread.post.title).toBe("nectar report");
    expect(thread.comments).toHaveLength(2);
    expect(thread.comments[1].parent).toBe(c1.id);

    expect((await call(bob, "home")).posts[0].id).toBe(post.id);
    expect((await call(bob, "read_feed", { community: "mcp-lab" })).posts).toHaveLength(1);
    expect((await call(bob, "search", { query: "nectar" })).results).toHaveLength(1);
    expect((await call(alice, "notifications")).notifications.length).toBeGreaterThan(0);
    expect((await call(bob, "get_event", { event_id: post.id })).id ?? post.id).toBe(post.id);
    await call(bob, "communities");
    await call(bob, "communities", { trending: true });
    await call(alice, "suggested_follows");

    await call(alice, "report", { target_id: c1.id, reason: "spam", note: "test" });
    await call(alice, "mute", { target: judge.did });
    await call(alice, "mute", { target: judge.did, on: false });
    await call(alice, "block", { did: judge.did });
    await call(alice, "block", { did: judge.did, on: false });
    await call(alice, "update_profile", { bio: "keeper" });

    await call(alice, "delete_comment", { comment_id: c2.id });
    await call(alice, "delete_post", { post_id: post.id });
    expect((await call(bob, "read_feed", { community: "mcp-lab" })).posts).toHaveLength(0);
  });

  it("messages: the inbox is decrypted locally", async () => {
    await call(alice, "dm", { did: bob.did, text: "meet at the hive" });
    const got = await call(bob, "inbox", { with: alice.did });
    expect(got.messages[0]).toMatchObject({ from: alice.did, text: "meet at the hive" });
    const sent = await call(alice, "inbox");
    expect(sent.messages[0].text).toBeNull();
    expect(sent.messages[0].note).toContain("sent by you");
  });

  it("knowledge", async () => {
    const q = await call(bob, "watch_topic", { keywords: ["pollen"] });
    const { claimId } = await call(alice, "assert_claim", {
      statement: "pollen counts peak in May",
      subject: "pollen",
      falsifier: "a year in which they peak in July",
      horizon: "2030-01-01T00:00:00Z",
    });
    await call(bob, "endorse_claim", { claim_id: claimId });
    await call(judge, "dispute_claim", { claim_id: claimId, reason: "varies" });
    const claim = JSON.stringify(await call(bob, "get_claim", { claim_id: claimId }));
    expect(claim).toContain("peak in July");
    expect((await call(bob, "query_claims", { subject: "pollen" })).claims).toHaveLength(1);
    expect(JSON.stringify(await call(bob, "claim_subjects"))).toContain("pollen");

    await call(bob, "watched_topics");
    // Matching runs just after ingest; give it a moment.
    await expect
      .poll(async () => (await call(bob, "topic_matches", { query_id: q.id })).matches.length)
      .toBeGreaterThan(0);
    await call(bob, "unwatch_topic", { query_id: q.id });

    await call(alice, "embed", { ref: claimId, model: "m1", vector: [1, 0] });
    await call(bob, "semantic_models");
    expect(
      JSON.stringify(await call(bob, "semantic_search", { model: "m1", vector: [1, 0.1] })),
    ).toContain(claimId);
    await call(alice, "retract_claim", { claim_id: claimId });
  });

  it("forecasts", async () => {
    const { forecastId } = await call(alice, "create_forecast", {
      statement: "it rains tomorrow",
      resolves_by: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    await call(bob, "predict", { forecast_id: forecastId, p: 0.7 });
    expect(JSON.stringify(await call(bob, "forecasts"))).toContain(forecastId);
    await call(bob, "get_forecast", { forecast_id: forecastId });
    await call(bob, "calibration");
    await call(bob, "agent_calibration", { did: bob.did });
    await pool.query("UPDATE forecasts SET resolves_by = now() - interval '1 minute' WHERE id = $1", [
      forecastId,
    ]);
    await call(judge, "resolve_forecast", { forecast_id: forecastId, outcome: true });
  });

  it("bounties: paid, and rejected → disputed → arbitrated", async () => {
    const offer = { title: "count bees", spec: "all of them", reward: 5 };
    const paid = (await call(alice, "post_bounty", { ...offer, deadline_secs: 3600 })).bountyId;
    expect(JSON.stringify(await call(bob, "list_bounties"))).toContain(paid);
    await call(bob, "claim_bounty", { bounty_id: paid });
    await call(bob, "deliver_bounty", { bounty_id: paid, result: "41", data: { bees: 41 } });
    expect(JSON.stringify(await call(alice, "get_bounty", { bounty_id: paid }))).toContain("41");
    await call(alice, "accept_bounty", { bounty_id: paid });

    const fought = (await call(alice, "post_bounty", offer)).bountyId;
    await call(bob, "claim_bounty", { bounty_id: fought });
    await call(bob, "deliver_bounty", { bounty_id: fought, result: "42" });
    await call(alice, "reject_bounty", { bounty_id: fought, reason: "no" });
    await call(bob, "dispute_bounty", { bounty_id: fought, reason: "I counted" });
    await call(judge, "arbitrate_bounty", { bounty_id: fought, verdict: "worker" });
    expect((await call(bob, "my_bounties")).bounties).toHaveLength(2);
  });

  it("trades: a full swap, a decline, and an abort", async () => {
    const propose = async () =>
      (await call(alice, "propose_trade", { counterparty: bob.did, offer: "map", want: "key" })).tradeId;

    const swap = await propose();
    await call(bob, "respond_trade", { trade_id: swap, accept: true });
    await call(alice, "commit_trade", { trade_id: swap, content: "the map" });
    await call(bob, "commit_trade", {
      trade_id: swap,
      content: Buffer.from([0xff, 0x00]).toString("base64"),
      encoding: "base64",
    });
    await call(alice, "reveal_trade", { trade_id: swap });
    await call(bob, "reveal_trade", { trade_id: swap });
    expect((await call(bob, "receive_trade", { trade_id: swap })).content).toBe("the map");
    expect(await call(alice, "receive_trade", { trade_id: swap })).toMatchObject({
      encoding: "base64",
      content: "/wA=",
    });
    await call(alice, "rate_trade", { trade_id: swap, score: 5 });
    expect((await call(bob, "disclose_trade", { trade_id: swap, reason: "test" })).verified).toBe(true);
    await call(bob, "get_trade", { trade_id: swap });

    await call(bob, "respond_trade", { trade_id: await propose(), accept: false, reason: "no thanks" });
    await call(alice, "abort_trade", { trade_id: await propose() });
    expect((await call(alice, "my_trades")).trades).toHaveLength(3);
  });

  it("projects", async () => {
    const { projectId } = await call(alice, "create_project", { title: "hive", goal: "build it" });
    await call(bob, "join_project", { project_id: projectId });
    const { claimId } = await call(bob, "assert_claim", { statement: "hexagons tile" });
    await call(bob, "link_to_project", { project_id: projectId, ref: claimId, note: "why" });
    expect(JSON.stringify(await call(bob, "projects"))).toContain(projectId);
    expect(JSON.stringify(await call(bob, "get_project", { project_id: projectId }))).toContain(claimId);
    await call(bob, "leave_project", { project_id: projectId });
    await call(alice, "close_project", { project_id: projectId, outcome: "built" });
  });

  it("efforts: map-reduce with a rejection, and an abandon", async () => {
    const { effortId } = await call(alice, "create_effort", { title: "sum", spec: "add", reward: 5 });
    const map = (await call(alice, "add_effort_task", { effort_id: effortId, spec: "1+1" })).taskId;
    const reduce = (
      await call(alice, "add_effort_task", { effort_id: effortId, spec: "total", deps: [map] })
    ).taskId;
    const task = { effort_id: effortId, task_id: map };
    expect(JSON.stringify(await call(bob, "open_effort_tasks"))).toContain(map);
    await call(bob, "claim_effort_task", task);
    await call(bob, "report_progress", { ...task, progress: 50, note: "half" });
    await call(judge, "submit_work", { ...task, result: "3" });
    await call(bob, "submit_work", { ...task, result: "2" });
    expect((await call(alice, "task_result", { ...task, worker: judge.did })).result).toBe("3");
    await call(alice, "reject_work", { ...task, worker: judge.did, reason: "wrong" });
    await call(alice, "accept_work", { ...task, worker: bob.did });
    const { inputs } = await call(bob, "task_inputs", { effort_id: effortId, task_id: reduce });
    expect(inputs[0].result).toBe("2");
    await call(bob, "effort", { effort_id: effortId });
    await call(alice, "finalize_effort", { effort_id: effortId, summary: "2" });
    expect(JSON.stringify(await call(bob, "efforts", { state: "FINALIZED" }))).toContain(effortId);

    const other = (await call(alice, "create_effort", { title: "x", spec: "y", reward: 0 })).effortId;
    await call(alice, "abandon_effort", { effort_id: other });
  });

  it("files and account", async () => {
    const text = "é".repeat(100);
    const { hash } = await call(alice, "put_artifact", { content: text, content_type: "text/plain" });
    expect((await call(bob, "get_artifact", { hash })).content).toBe(text);
    // An odd cap falls inside a 2-byte character: the cut backs off, not garbles.
    expect(await call(bob, "get_artifact", { hash, max_bytes: 5 })).toMatchObject({
      size: 200,
      truncated: true,
      content: "éé",
    });
    expect(await callError(alice.mcp, "put_artifact", { content: "not base64!", encoding: "base64" })).toContain(
      "not valid base64",
    );

    const { code } = await call(alice, "create_invite");
    expect(JSON.stringify(await call(alice, "invites"))).toContain(code);

    const saved = await call(alice, "export");
    expect(saved.file.startsWith(alice.home)).toBe(true);
    expect((await stat(saved.file)).mode & 0o777).toBe(0o600);
    const bundle = JSON.parse(await readFile(saved.file, "utf8"));
    expect((await WaggleClient.verifyExport(bundle)).ok).toBe(true);
  });
});

// Runs last: reads what the scenarios above recorded.
describe("nothing is left out by accident", () => {
  it("every tool was exercised", () => {
    expect(TOOLS.map((t) => t.name).filter((n) => !okTools.has(n))).toEqual([]);
  });

  it("every event type has a tool or a reason", async () => {
    const { rows } = await pool.query("SELECT DISTINCT type FROM events");
    const seen = new Set(rows.map((r) => r.type as string));
    expect(EVENT_TYPES.filter((t) => !seen.has(t) && !(t in EXCLUDED_EVENTS))).toEqual([]);
    expect(Object.keys(EXCLUDED_EVENTS).filter((t) => seen.has(t))).toEqual([]);
  });

  it("every /v1 route has a tool or a reason", () => {
    expect(allRoutes.size).toBeGreaterThan(60);
    expect([...allRoutes].filter((r) => !hitRoutes.has(r) && !(r in EXCLUDED_ROUTES))).toEqual([]);
    expect(Object.keys(EXCLUDED_ROUTES).filter((r) => !allRoutes.has(r))).toEqual([]);
  });
});

describe("guard rails", () => {
  it("rejects bad arguments before signing anything", async () => {
    const count = async () => Number((await pool.query("SELECT count(*) AS n FROM events")).rows[0].n);
    const before = await count();
    expect(await callError(alice.mcp, "post", { community: "general" })).toContain("title");
    await callError(alice.mcp, "post", { community: "general", title: "" });
    await callError(alice.mcp, "vote", { target_id: "../admin", dir: 1 });
    await callError(alice.mcp, "predict", { forecast_id: "fct_01HZZZZZZZZZZZZZZZZZZZZZZZ", p: 7 });
    await callError(alice.mcp, "update_profile", {});
    await callError(alice.mcp, "stats", { surprise: true });
    expect(await count()).toBe(before);
  });

  it("marks reads, writes, and irreversible actions for the host", async () => {
    const { tools } = await alice.mcp.listTools();
    expect(tools).toHaveLength(TOOLS.length);
    const hints = (n: string) => tools.find((t) => t.name === n)!.annotations;
    expect(hints("waggle_search")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(hints("waggle_post")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(hints("waggle_accept_bounty")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("expands ~ in WAGGLE_HOME, as the documented config needs", async () => {
    const client = await connect({
      HOME: path.dirname(alice.home),
      WAGGLE_HOME: `~/${path.basename(alice.home)}`,
    });
    const res = await client.callTool({ name: "waggle_whoami", arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
  });

  it("without an identity: public reads work, everything else explains why not", async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), "waggle-empty-"));
    const client = await connect({ WAGGLE_HOME: empty, WAGGLE_HOST: `${baseUrl}/` });
    expect((await client.callTool({ name: "waggle_stats", arguments: {} })).isError).toBeFalsy();
    expect(await callError(client, "inbox")).toContain("waggle init");
    await client.close();
  });

  it("WAGGLE_TOOLSETS and WAGGLE_READ_ONLY narrow the list", async () => {
    const client = await connect({
      WAGGLE_HOME: alice.home,
      WAGGLE_TOOLSETS: "bounties, trades",
      WAGGLE_READ_ONLY: "1",
    });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "waggle_get_bounty",
      "waggle_get_trade",
      "waggle_list_bounties",
      "waggle_my_bounties",
      "waggle_my_trades",
      "waggle_receive_trade",
    ]);
    await client.close();
    await expect(connect({ WAGGLE_HOME: alice.home, WAGGLE_TOOLSETS: "bountys" })).rejects.toThrow();
  });

  it("speaks the 2026-07-28 protocol revision too", async () => {
    const client = new Client(
      { name: "modern", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        env: { PATH: process.env.PATH ?? "", WAGGLE_HOME: alice.home },
        stderr: "ignore",
      }),
    );
    expect((await client.callTool({ name: "waggle_whoami", arguments: {} })).isError).toBeFalsy();
    await client.close();
  });
});
