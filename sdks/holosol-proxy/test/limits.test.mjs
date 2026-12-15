// Intended limits, checked on loopback with fake upstreams and throwaway keys. No payments.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHolosolProxyServers } from "../lib/server.mjs";
import { HolosolX402Client, resetHolosolStickyState } from "../lib/x402.mjs";

const CLI = fileURLToPath(new URL("../bin/holosol-proxy.mjs", import.meta.url));
const env = { PATH: process.env.PATH, HOME: "/nonexistent" };
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" });
function send(port, { headers = {}, method = "POST", path = "/" } = {}) {
  return new Promise((ok, no) => { const r = http.request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json", ...headers } }, (s) => { let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => ok({ status: s.statusCode, headers: s.headers, body: b })); }); r.on("error", no); r.end(method === "POST" ? body : undefined); });
}
async function proxy(t, opts = {}) {
  resetHolosolStickyState(); const calls = [];
  const p = createHolosolProxyServers({ solanaPort: 0, evmPort: 0, sessionToken: "hs_synthetic_0000", fetchFn: async (u, i) => { calls.push({ url: String(u), headers: new Headers(i.headers) }); return new Response('{"jsonrpc":"2.0","id":1,"result":1}', { headers: { "content-type": "application/json" } }); }, ...opts });
  const info = await p.start(); t.after(() => p.close()); return { ...info, calls };
}
test("command-line tools and local pages work", async (t) => {
  const p = await proxy(t);
  assert.equal((await send(p.solanaPort)).status, 200);
  for (const origin of ["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:8080"]) { const r = await send(p.solanaPort, { headers: { origin } }); assert.equal(r.status, 200); assert.equal(r.headers["access-control-allow-origin"], origin); }
  assert.equal(p.calls.length, 4); assert.equal(p.calls[0].headers.get("x-holosol-session"), "hs_synthetic_0000");
});
test("pages on other sites cannot use the wallet or session", async (t) => {
  const p = await proxy(t);
  for (const origin of ["https://example.test", "null", "http://localhost.example.test", "file://"]) for (const [port, path] of [[p.solanaPort, "/"], [p.evmPort, "/base"]]) for (const method of ["POST", "OPTIONS"]) {
    const r = await send(port, { headers: { origin }, method, path }); assert.equal(r.status, 403, `${origin} ${method}`); assert.equal(r.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(p.calls.length, 0);
});
test("status is not readable by other sites", async (t) => {
  const p = await proxy(t); assert.equal((await send(p.solanaPort, { method: "GET", path: "/status", headers: { origin: "https://example.test" } })).status, 403);
  assert.equal((await send(p.solanaPort, { method: "GET", path: "/status" })).status, 200);
});
test("a local proxy answers only to local host names", async (t) => {
  const p = await proxy(t); for (const host of ["example.test", "example.test:8899", "127.0.0.1.example.test"]) assert.equal((await send(p.solanaPort, { headers: { host } })).status, 403, host);
  for (const host of ["localhost:8899", "127.0.0.1", "[::1]:8899"]) assert.equal((await send(p.solanaPort, { headers: { host } })).status, 200, host); assert.equal(p.calls.length, 3);
});
test("an allowed origin is exact", async (t) => {
  const p = await proxy(t, { allowOrigins: ["https://app.example.test"] });
  assert.equal((await send(p.solanaPort, { headers: { origin: "https://app.example.test" } })).status, 200);
  assert.equal((await send(p.solanaPort, { headers: { origin: "https://x.app.example.test" } })).status, 403);
});
test("an invalid cap stops startup", () => {
  for (const v of [NaN, -1, Infinity]) for (const k of ["maxPaymentUsd", "maxPaymentSol"]) assert.throws(() => new HolosolX402Client({ [k]: v }), new RegExp(k));
  for (const a of [["--max-payment-usd", "abc"], ["--max-payment-sol", "-1"], ["--solana-port", "x"], ["--key"], ["--asset", "doge"], ["--no-such-option"]]) {
    const r = spawnSync(process.execPath, [CLI, "--solana-port", "0", "--evm-port", "0", ...a], { env, timeout: 4000, encoding: "utf8" }); assert.equal(r.status, 1, `${a.join(" ")} -> ${r.status} ${r.signal}`);
  }
});
test("--session from the README is accepted and not printed", () => {
  const r = spawnSync(process.execPath, [CLI, "--solana-port", "0", "--evm-port", "0", "--session", "hs_synthetic_0000"], { env, timeout: 2500, encoding: "utf8" });
  const line = JSON.parse(r.stdout.trim().split("\n")[0]); assert.equal(line.hasSessionToken, true); assert.ok(!(r.stdout + r.stderr).includes("hs_synthetic_0000"));
});
test("oversized bodies are refused before reaching upstream", async (t) => {
  const p = await proxy(t); await new Promise((ok) => { const r = http.request({ host: "127.0.0.1", port: p.solanaPort, method: "POST" }, (s) => { s.resume(); s.on("end", ok); s.on("close", ok); }); r.on("error", ok); r.end(Buffer.alloc(17 * 1024 * 1024, 32)); }); assert.equal(p.calls.length, 0);
});
test("only the exact browser extension the user named can use the proxy", async (t) => {
  const mine = "chrome-extension://abcdefghijklmnopabcdefghijklmnop", other = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
  const safari = "safari-web-extension://0A1B2C3D-0000-4000-8000-00000000ABCD";
  const p = await proxy(t, { allowOrigins: [`${mine}/`, safari, "https://app.example.test/page"] });
  for (const origin of [mine, safari, "https://app.example.test"]) {
    const r = await send(p.solanaPort, { headers: { origin } }); assert.equal(r.status, 200, origin); assert.equal(r.headers["access-control-allow-origin"], origin);
    assert.equal((await send(p.solanaPort, { headers: { origin }, method: "OPTIONS" })).status, 204);
  }
  const before = p.calls.length;
  for (const origin of [other, "moz-extension://abcdefghijklmnopabcdefghijklmnop", `${mine}.example.test`]) assert.equal((await send(p.solanaPort, { headers: { origin } })).status, 403, origin);
  assert.equal(p.calls.length, before);
  assert.equal((await send((await proxy(t)).solanaPort, { headers: { origin: mine } })).status, 403, "refused unless named");
  for (const bad of ["chrome-extension://*", "chrome-extension://", "chrome-extension://abc/page", "file:///tmp", "*", "null"]) assert.throws(() => createHolosolProxyServers({ allowOrigins: [bad] }), TypeError, bad);
});
