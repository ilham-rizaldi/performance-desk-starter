import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { dateRange } from "./providers.mjs";
import { starterRequest } from "./hosted.mjs";

const origin = "https://ilham-rizaldi.github.io";
const endpoint = "https://example.test/api/starter";

test("a private bookmark is required before any read or refresh", async () => {
  const key = randomBytes(32).toString("base64url");
  const env = { STARTER_ACCESS_HASH: createHash("sha256").update(key).digest("base64url") };
  const request = (method, location, bearer) => new Request(endpoint, {
    method, headers: { Origin: location, ...(bearer && { Authorization: `Bearer ${bearer}` }) },
  });
  assert.equal((await starterRequest(request("GET", origin), env)).status, 403);
  assert.equal((await starterRequest(request("POST", "https://other.test", key), env)).status, 403);
  assert.equal((await starterRequest(request("PUT", origin, key), env)).status, 403);
  const preflight = await starterRequest(request("OPTIONS", origin), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal((await starterRequest(request("OPTIONS", "https://other.test"), env)).status, 403);
});

test("cloud report dates use Jakarta at the UTC boundary", () => {
  assert.equal(dateRange(new Date("2026-11-27T18:00:00Z"), "Asia/Jakarta").reportDate, "2026-11-28");
});

function memoryD1() {
  const sqlite = new (globalThis.process.getBuiltinModule("node:sqlite").DatabaseSync)(":memory:");
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    run: async () => sqlite.prepare(sql).run(...args),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: sql => statement(sql) };
}

test("a stale Mac snapshot no longer blocks hosted refresh", async () => {
  const bearer = randomBytes(32).toString("base64url");
  const env = {
    DB: memoryD1(),
    STARTER_ACCESS_HASH: createHash("sha256").update(bearer).digest("base64url"),
    STARTER_CACHE_KEY: randomBytes(32).toString("base64url"),
  };
  const upload = syncedAt => starterRequest(new Request(endpoint, {
    method: "PUT",
    body: JSON.stringify({ type: "provider-snapshots", sources: { garmin: { syncedAt, data: { wellness: [], activities: [] } } } }),
  }), env, { publisher: true });
  const read = () => starterRequest(new Request(endpoint, { headers: { Origin: origin, Authorization: `Bearer ${bearer}` } }), env)
    .then(response => response.json());
  const garminRow = () => env.DB.prepare("SELECT attempted_at, problem FROM starter_cache WHERE id='garmin'").first();

  assert.deepEqual(await (await upload(Date.now())).json(), { accepted: ["garmin"] });
  const fresh = await read();
  assert.equal(fresh.refreshMode, "mac");
  assert.equal((await garminRow()).problem, null, "a recent Mac snapshot still pauses hosted refresh");

  const threeHoursAgo = Date.now() - 3 * 60 * 60000;
  await env.DB.prepare("UPDATE starter_cache SET synced_at=?, attempted_at=? WHERE id='garmin'").bind(threeHoursAgo, threeHoursAgo).run();
  const stale = await read();
  assert.equal(stale.refreshMode, "hosted");
  const garmin = stale.connections.find(connection => connection.id === "garmin");
  assert.equal(garmin.error, "The private provider connection needs setup.", "hosted refresh ran and reported its problem");
  assert.equal(garmin.lastSync, new Date(threeHoursAgo).toISOString(), "the last Mac snapshot stays visible");
  assert.ok(stale.report, "the report still renders from the last snapshot");
});
