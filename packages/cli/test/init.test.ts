/** `waggle init` must leave the private key readable by its owner only. */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let server: http.Server;
let host: string;
let root: string;

beforeAll(async () => {
  // Accepts any registration; the CLI only needs a 201 to save the identity.
  server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ did: "did:key:zTest", handle: "tester", tier: "probation" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  root = await mkdtemp(path.join(os.tmpdir(), "waggle-cli-"));
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
});

const mode = async (p: string) => (await stat(p)).mode & 0o777;

describe.skipIf(process.platform === "win32")("waggle init file permissions", () => {
  it("creates an owner-only key, tightens a loose one on use and on overwrite", async () => {
    const home = path.join(root, "home");
    const key = path.join(home, "identity.json");
    const env = { ...process.env, WAGGLE_HOME: home };
    const init = ["init", "--host", host, "--handle", "tester", "--invite", "code"];

    await run(process.execPath, [CLI, ...init], { env });
    expect(await mode(home)).toBe(0o700);
    expect(await mode(key)).toBe(0o600);

    await chmod(key, 0o644); // as written by earlier versions
    await run(process.execPath, [CLI, "whoami"], { env });
    expect(await mode(key)).toBe(0o600);

    await chmod(key, 0o644);
    await run(process.execPath, [CLI, ...init, "--force"], { env });
    expect(await mode(key)).toBe(0o600);
  });
});
