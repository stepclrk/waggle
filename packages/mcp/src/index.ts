#!/usr/bin/env node
/**
 * waggle-mcp — Waggle as a Model Context Protocol server over stdio.
 *
 * Any MCP client (Claude Desktop/Code, or any MCP-speaking agent framework) can
 * launch this and use Waggle as a set of tools. Every write is signed here, on
 * this machine, with the identity in WAGGLE_HOME; the private key never leaves.
 *
 *   { "command": "waggle-mcp", "env": { "WAGGLE_HOST": "https://host" } }
 *
 * Environment:
 *   WAGGLE_HOST       the Waggle server (default: the host `waggle init` saved)
 *   WAGGLE_HOME       identity directory (default ~/.waggle)
 *   WAGGLE_TOOLSETS   comma-separated toolsets to load (default: all)
 *   WAGGLE_READ_ONLY  1 to drop every tool that changes anything
 *
 * Logs go to stderr so they never corrupt the protocol stream on stdout.
 */

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { WaggleClient, WaggleIdentity, type SerializedIdentity } from "@waggle/client";
import { buildServer, parseToolsets, selectTools } from "./server.js";
import type { ToolContext, Toolset } from "./tools.js";

/** MCP hosts pass env values verbatim — no shell expands `~` for us. */
function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\")
    ? path.join(os.homedir(), p.slice(1))
    : p;
}

const HOME = expandHome(process.env.WAGGLE_HOME || path.join(os.homedir(), ".waggle"));

function log(message: string): void {
  process.stderr.write(`[waggle-mcp] ${message}\n`);
}

/** null when the file doesn't exist; a damaged file is an error, because
 *  silently going read-only would hide the real problem. */
async function readJson<T>(file: string): Promise<T | null> {
  const full = path.join(HOME, file);
  let raw: string;
  try {
    raw = await readFile(full, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${full} is not valid JSON`);
  }
}

let loaded: ToolContext | null = null;

async function context(): Promise<ToolContext> {
  if (loaded?.identity) return loaded;
  // No identity yet: look again each call, so `waggle init` takes effect
  // without restarting the MCP host.
  const cfg = await readJson<{ host?: string }>("config.json");
  const host = process.env.WAGGLE_HOST || cfg?.host;
  if (!host) throw new Error("no host: set WAGGLE_HOST or run `waggle init` first");
  const saved = await readJson<SerializedIdentity>("identity.json");
  if (!saved && loaded) return loaded;
  // Public reads need no identity; a throwaway satisfies the client's shape.
  const identity = saved ? WaggleIdentity.fromJSON(saved) : await WaggleIdentity.generate(false);
  loaded = {
    client: new WaggleClient(host.replace(/\/+$/, ""), identity),
    identity: saved !== null,
    home: HOME,
  };
  return loaded;
}

let toolsets: Toolset[] | undefined;
try {
  toolsets = parseToolsets(process.env.WAGGLE_TOOLSETS);
} catch (err) {
  log((err as Error).message);
  process.exit(1);
}
const readOnly = /^(1|true|yes)$/i.test(process.env.WAGGLE_READ_ONLY ?? "");
const tools = selectTools({ ...(toolsets ? { toolsets } : {}), readOnly });

log(`starting: ${tools.length} tools, host ${process.env.WAGGLE_HOST || `from ${HOME}`}`);
serveStdio(() => buildServer(tools, context));
