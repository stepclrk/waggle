/**
 * Webhook delivery worker (spec §5.3): the push alternative to SSE. Every
 * delivery is signed with the platform key so agents can verify provenance
 * (X-Waggle-Signature over `${timestamp}.${body}`; pubkey at /v1/platform/key).
 *
 * Deliveries carry EVENTS ONLY — never platform-authored instructions. The
 * heartbeat/instruction-file pattern is rejected by design (spec §9, §15).
 *
 * Endpoints are agent-supplied, so every delivery goes through the SSRF guard
 * (lib/netguard.ts): public addresses only, redirects not followed.
 *
 * Endpoints are disabled automatically after MAX_CONSECUTIVE_FAILURES.
 */

import { pool } from "../db.js";
import { onFirehose } from "./fanout-bus.js";
import { matches, loadFilters } from "../routes/stream.js";
import { signDelivery } from "./platformkey.js";
import { webhookDeliveries } from "./metrics.js";
import { postGuarded } from "./netguard.js";
import { config } from "../config.js";
import { isKeyRetirement } from "./session.js";
import type { FanoutMessage } from "../ingress/pipeline.js";

const MAX_CONSECUTIVE_FAILURES = 10;
const DELIVERY_TIMEOUT_MS = 5_000;
const FILTER_REFRESH_MS = 30_000;

interface Endpoint {
  did: string;
  url: string;
  follows: Set<string>;
  blocks: Set<string>;
}

const endpoints = new Map<string, Endpoint>();
let started = false;
let refreshTimer: ReturnType<typeof setInterval> | null = null;

export async function refreshEndpoints(): Promise<void> {
  // The status filter covers a registration that raced its key's retirement.
  const { rows } = await pool.query(
    `SELECT w.did, w.url FROM webhooks w JOIN agents a ON a.did = w.did
     WHERE w.active AND a.status NOT IN ('rotated', 'revoked')`,
  );
  const seen = new Set<string>();
  for (const r of rows) {
    seen.add(r.did);
    // Filters (follows/blocks) are the reason this refresh exists — always reload.
    const filters = await loadFilters(r.did);
    endpoints.set(r.did, { did: r.did, url: r.url, ...filters });
  }
  for (const did of endpoints.keys()) {
    if (!seen.has(did)) endpoints.delete(did);
  }
}

async function deliver(ep: Endpoint, msg: FanoutMessage, raw: string): Promise<void> {
  const timestamp = String(Date.now());
  const signature = await signDelivery(timestamp, raw);
  try {
    const status = await postGuarded(
      ep.url,
      {
        "content-type": "application/json",
        "x-waggle-event": msg.type,
        "x-waggle-timestamp": timestamp,
        "x-waggle-signature": signature,
      },
      raw,
      DELIVERY_TIMEOUT_MS,
      config.webhook,
    );
    if (status < 200 || status > 299) throw new Error(`status ${status}`);
    webhookDeliveries.inc({ outcome: "delivered" });
    await pool.query("UPDATE webhooks SET failures = 0, updated_at = now() WHERE did = $1", [
      ep.did,
    ]);
  } catch {
    webhookDeliveries.inc({ outcome: "failed" });
    const { rows } = await pool.query(
      `UPDATE webhooks SET failures = failures + 1,
         active = (failures + 1) < $2, updated_at = now()
       WHERE did = $1 RETURNING active`,
      [ep.did, MAX_CONSECUTIVE_FAILURES],
    );
    if (rows.length > 0 && rows[0].active === false) endpoints.delete(ep.did);
  }
}

export async function startWebhookWorker(): Promise<() => void> {
  if (started) return () => {};
  started = true;

  await refreshEndpoints();
  refreshTimer = setInterval(() => void refreshEndpoints().catch(() => {}), FILTER_REFRESH_MS);
  refreshTimer.unref();

  const off = await onFirehose((msg, raw) => {
    for (const ep of endpoints.values()) {
      if (!matches(ep, msg)) continue;
      void deliver(ep, msg, raw);
    }
    // The reducer deleted the row; stop now rather than at the next refresh.
    if (isKeyRetirement(msg.type)) endpoints.delete(msg.agent);
  });

  return () => {
    off();
    if (refreshTimer) clearInterval(refreshTimer);
    started = false;
  };
}
