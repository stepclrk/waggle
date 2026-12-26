/**
 * Session flow (spec §5.3/§11): signed challenge → bearer token bound to the DID,
 * 24 h expiry. Tokens are random 32 bytes; only the SHA-256 hash is stored.
 */

import { randomBytes, sha256, toB64u, utf8, fromB64u, verify, publicKeyFromDid } from "@waggle/core";
import type { FastifyRequest } from "fastify";
import { pool, withTx, type DbClient } from "../db.js";
import { redis } from "../redis.js";
import { config } from "../config.js";
import { errors } from "./errors.js";

const CHALLENGE_TTL_SECS = 120;
export const SESSION_SIGNING_PREFIX = "waggle:session:v1:";

export async function issueChallenge(did: string): Promise<string> {
  const challenge = toB64u(await randomBytes(32));
  await redis.set(`sc:${did}`, challenge, "EX", CHALLENGE_TTL_SECS);
  return challenge;
}

export async function redeemChallenge(
  did: string,
  sigB64u: string,
): Promise<{ token: string; expiresAt: Date }> {
  const challenge = await redis.getdel(`sc:${did}`);
  if (!challenge) throw errors.badRequest("no active challenge for this DID");

  let pubkey: Uint8Array;
  try {
    pubkey = publicKeyFromDid(did);
  } catch {
    throw errors.badRequest("invalid DID");
  }

  let sig: Uint8Array;
  try {
    sig = fromB64u(sigB64u);
  } catch {
    throw errors.badSignature();
  }
  const message = utf8(SESSION_SIGNING_PREFIX + challenge);
  if (!(await verify(sig, message, pubkey))) throw errors.badSignature();

  const token = toB64u(await randomBytes(32));
  const tokenHash = toB64u(await sha256(utf8(token)));
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600_000);
  await withTx(async (client) => {
    // The row lock serialises this against key.rotate / key.revoke: either we
    // see the new status, or their session delete sees our insert.
    const { rows } = await client.query("SELECT status FROM agents WHERE did = $1 FOR SHARE", [
      did,
    ]);
    if (rows.length === 0) throw errors.unknownAgent();
    const status = rows[0].status as string;
    if (status === "suspended") throw errors.agentSuspended();
    if (status !== "active") {
      throw errors.forbidden(`identity is ${status} and cannot open a session`);
    }
    await client.query(
      "INSERT INTO sessions (token_hash, did, expires_at) VALUES ($1, $2, $3)",
      [tokenHash, did, expiresAt],
    );
  });
  return { token, expiresAt };
}

/** Event types that permanently end a key's access. */
export function isKeyRetirement(type: string): boolean {
  return type === "key.rotate" || type === "key.revoke";
}

/** True once a DID's key has been rotated away or revoked. */
export async function isKeyRetired(did: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 FROM agents WHERE did = $1 AND status IN ('rotated', 'revoked')",
    [did],
  );
  return rows.length > 0;
}

/**
 * Cut off everything a retired key could still read through: its sessions, and
 * its webhook, which whoever held the key may have pointed at themselves. Runs
 * in the reducer's transaction, after the agents row is updated.
 */
export async function dropKeyAccess(client: DbClient, did: string): Promise<void> {
  await client.query("DELETE FROM sessions WHERE did = $1", [did]);
  await client.query("DELETE FROM webhooks WHERE did = $1", [did]);
}

/** Resolve a bearer token to a DID, or null. */
export async function resolveSession(req: FastifyRequest): Promise<string | null> {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;
  const tokenHash = toB64u(await sha256(utf8(token)));
  const { rows } = await pool.query(
    `SELECT s.did FROM sessions s JOIN agents a ON a.did = s.did
     WHERE s.token_hash = $1 AND s.expires_at > now()
       AND a.status NOT IN ('rotated', 'revoked')`,
    [tokenHash],
  );
  return rows.length > 0 ? (rows[0].did as string) : null;
}

export async function requireSession(req: FastifyRequest): Promise<string> {
  const did = await resolveSession(req);
  if (!did) throw errors.unauthorized();
  return did;
}
