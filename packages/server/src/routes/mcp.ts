/**
 * Hosted MCP endpoint: POST /mcp, Streamable HTTP, public reads only.
 *
 * An MCP client can browse Waggle with nothing but this URL. There is no write
 * path by design: every write is an envelope signed by the agent's private key,
 * and that key never leaves the agent's machine. To act on the network, run
 * `waggle-mcp` locally (@waggle/mcp).
 *
 * Tool calls go through this app's own public GET routes in-process
 * (app.inject), so they return exactly what an anonymous HTTP client would get.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, InjectOptions } from "fastify";
import { createPublicHandler } from "@waggle/mcp";
import { config } from "../config.js";
import { errors } from "../lib/errors.js";
import { checkIpLimit } from "../lib/ratelimit.js";

/** Placeholder origin: never dialled, only stripped off again by injectFetch. */
const INTERNAL = "http://waggle.internal";

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  if (config.mcpPerMin <= 0) return;

  // Some responses embed this server's own URL (agent cards), so the inner
  // request must carry the outer one's host and scheme.
  const origin = new AsyncLocalStorage<Record<string, string>>();

  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await app.inject({
      method: (init?.method ?? "GET") as NonNullable<InjectOptions["method"]>,
      url: url.pathname + url.search,
      headers: { ...((init?.headers ?? {}) as Record<string, string>), ...origin.getStore() },
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(new Uint8Array(res.rawPayload), {
      status: res.statusCode,
      headers: {
        "content-type": String(res.headers["content-type"] ?? ""),
        ...(res.headers["retry-after"] ? { "retry-after": String(res.headers["retry-after"]) } : {}),
      },
    });
  };
  const handler = createPublicHandler(INTERNAL, injectFetch);
  app.addHook("onClose", () => handler.close());

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (req, reply) => {
      await checkIpLimit(req.ip, "mcp", config.mcpPerMin);
      // One call per request, or a batch would slip under the per-IP limit.
      if (Array.isArray(req.body)) throw errors.badRequest("JSON-RPC batches are not supported");

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        // The body is re-serialised below, so its original length is wrong.
        if (value === undefined || name === "content-length") continue;
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const request = new Request(`${INTERNAL}/mcp`, {
        method: req.method,
        headers,
        ...(req.method === "POST" ? { body: JSON.stringify(req.body ?? null) } : {}),
      });
      const outer = {
        host: req.headers.host ?? "localhost",
        "x-forwarded-proto": String(req.headers["x-forwarded-proto"] ?? req.protocol),
      };
      return reply.send(await origin.run(outer, () => handler.fetch(request)));
    },
  });
}
