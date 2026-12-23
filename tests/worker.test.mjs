import test from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeD1 } from "./helpers.mjs";

const HOUR = 60 * 60 * 1000;

async function setup(envOverrides = {}) {
  const worker = await loadWorker();
  const { db, binding } = fakeD1();
  const env = { block_ai_db: binding, ADMIN_SECRET: "test-secret", ...envOverrides };
  const call = async (path, { body, raw, headers = {} } = {}) => {
    const isPost = body !== undefined || raw !== undefined;
    const init = isPost ? { method: "POST", headers, body: raw ?? JSON.stringify(body) } : {};
    const res = await worker.fetch(new Request("https://worker.test" + path, init), env);
    return { status: res.status, body: await res.json() };
  };
  return { db, call };
}

const flags = (count, prefix = "video") =>
  Array.from({ length: count }, (_, i) => ({
    targetType: "post", platform: "youtube", nativeId: prefix + i, evidenceText: "looks generated",
  }));
const override = { targetType: "post", platform: "youtube", nativeId: "abc", status: "published" };
const verdictPath = (nativeId, targetType = "post") =>
  `/verdict?targetType=${targetType}&platform=youtube&nativeId=${nativeId}`;

test("admin override is refused when ADMIN_SECRET is not set", async () => {
  const { call } = await setup({ ADMIN_SECRET: undefined });
  for (const auth of ["Bearer undefined", "Bearer ", "Bearer null", ""]) {
    const res = await call("/admin/override", { body: override, headers: { Authorization: auth } });
    assert.equal(res.status, 401, `"${auth}" must not be accepted`);
  }
  assert.equal((await call(verdictPath("abc"))).body.status, "below_quorum");
});

test("admin override needs the exact secret", async () => {
  const { call } = await setup();
  const wrong = await call("/admin/override", { body: override, headers: { Authorization: "Bearer test-secreT" } });
  assert.equal(wrong.status, 401);
  const missing = await call("/admin/override", { body: override });
  assert.equal(missing.status, 401);

  const right = await call("/admin/override", { body: override, headers: { Authorization: "Bearer test-secret" } });
  assert.equal(right.status, 200);
  const verdict = await call(verdictPath("abc"));
  assert.equal(verdict.body.status, "published");
  assert.equal(verdict.body.source, "override");
});

test("a batch bigger than the hourly allowance is taken in part instead of rejected whole", async () => {
  const { call, db } = await setup();
  const first = await call("/flags/batch", { body: { flaggerId: "flagger-a", flags: flags(30) } });
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, 20);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM flags").get().n, 20);

  const second = await call("/flags/batch", { body: { flaggerId: "flagger-a", flags: flags(5, "more") } });
  assert.equal(second.status, 429);
  assert.equal(second.body.currentCount, 20);
  assert.equal(second.body.limit, 20);
});

test("malformed flags get a 400 instead of crashing the worker", async () => {
  const { call } = await setup();
  const good = { targetType: "post", platform: "youtube", nativeId: "abc", flaggerId: "flagger-a", evidenceText: "looks generated" };

  assert.equal((await call("/flags", { body: { ...good, evidenceText: 12345 } })).status, 400);
  assert.equal((await call("/flags", { body: { ...good, nativeId: "x".repeat(301) } })).status, 400);
  assert.equal((await call("/flags", { body: { ...good, nativeId: { nested: true } } })).status, 400);
  assert.equal((await call("/flags", { raw: "null" })).status, 400);
  assert.equal((await call("/flags/batch", { raw: "null" })).status, 400);
  assert.equal((await call("/flags/batch", { body: { flaggerId: "flagger-a", flags: [{ ...good, evidenceText: 1 }] } })).status, 400);
  assert.equal((await call("/flags", { body: good })).status, 200);
});

test("a video is published once three aged flaggers on different networks have flagged it", async () => {
  const { call, db } = await setup();
  for (const n of [1, 2, 3]) {
    const res = await call("/flags", {
      body: { targetType: "post", platform: "youtube", nativeId: "abc", flaggerId: "flagger-" + n, evidenceText: "looks generated" },
      headers: { "CF-Connecting-IP": "203.0.113." + n },
    });
    assert.equal(res.status, 200);
  }

  // brand-new flags from brand-new flaggers don't count yet
  assert.equal((await call(verdictPath("abc"))).body.status, "below_quorum");

  db.exec(`UPDATE flags SET created_at = created_at - ${25 * HOUR}; UPDATE flaggers SET first_seen_at = first_seen_at - ${25 * HOUR}`);
  const verdict = await call(verdictPath("abc"));
  assert.equal(verdict.body.status, "published");
  assert.equal(verdict.body.flagCount, 3);
});

test("telemetry only takes known surfaces and is capped per hour", async () => {
  const { call, db } = await setup();
  assert.equal((await call("/telemetry/selector-miss", { body: { surface: "anything-goes" } })).status, 400);

  for (let i = 0; i < 200; i++) {
    const res = await call("/telemetry/selector-miss", { body: { surface: "google_ai_overview", detail: "en" } });
    assert.equal(res.status, 200);
  }
  assert.equal((await call("/telemetry/selector-miss", { body: { surface: "google_ai_overview" } })).status, 429);

  // an hour later there is room again
  db.exec(`UPDATE selector_misses SET created_at = created_at - ${2 * HOUR}`);
  assert.equal((await call("/telemetry/selector-miss", { body: { surface: "google_ai_overview" } })).status, 200);
});

const flag = (nativeId, flaggerId, targetType = "post") =>
  ({ targetType, platform: "youtube", nativeId, flaggerId, evidenceText: "looks generated" });
const age = (db, hours) =>
  db.exec(`UPDATE flags SET created_at = created_at - ${hours * HOUR}; UPDATE flaggers SET first_seen_at = first_seen_at - ${hours * HOUR}`);

test("many verdicts can be fetched in one request, in the order asked", async () => {
  const { call, db } = await setup();
  for (const n of [1, 2, 3]) {
    await call("/flags", { body: flag("flagged", "flagger-" + n), headers: { "CF-Connecting-IP": "203.0.113." + n } });
  }
  age(db, 25);
  await call("/admin/override", { body: { ...override, nativeId: "cleared-one", status: "cleared" }, headers: { Authorization: "Bearer test-secret" } });
  await call("/admin/override", { body: { ...override, targetType: "creator", nativeId: "UCsomeone" }, headers: { Authorization: "Bearer test-secret" } });

  const targets = [
    { targetType: "post", nativeId: "untouched" },
    { targetType: "post", nativeId: "flagged" },
    { targetType: "post", nativeId: "cleared-one" },
    { targetType: "creator", nativeId: "UCsomeone" },
    { targetType: "post", nativeId: "UCsomeone" }, // same id, different kind, shouldn't get the creator's verdict
  ];
  const res = await call("/verdicts", { body: { platform: "youtube", targets } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.verdicts.map((v) => `${v.targetType}:${v.nativeId}=${v.status}`), [
    "post:untouched=below_quorum", "post:flagged=published", "post:cleared-one=cleared",
    "creator:UCsomeone=published", "post:UCsomeone=below_quorum",
  ]);

  // single endpoint agrees and keeps its old shape
  const single = await call(verdictPath("flagged"));
  assert.deepEqual(single.body, { status: "published", source: "community", flagCount: 3, quorum: 3 });
});

test("the many-verdicts endpoint rejects malformed and oversized requests", async () => {
  const { call } = await setup();
  const target = { targetType: "post", nativeId: "abc" };
  assert.equal((await call("/verdicts", { raw: "null" })).status, 400);
  assert.equal((await call("/verdicts", { body: { platform: "youtube", targets: [] } })).status, 400);
  assert.equal((await call("/verdicts", { body: { platform: "youtube", targets: [{ targetType: "nope", nativeId: "abc" }] } })).status, 400);
  assert.equal((await call("/verdicts", { body: { platform: "youtube", targets: Array(31).fill(target) } })).status, 400);
  assert.equal((await call("/verdicts", { body: { platform: "youtube", targets: Array(30).fill(target) } })).status, 200);
});

test("addresses inside one IPv6 /64 count as a single sender", async () => {
  const { call, db } = await setup();
  for (const n of [1, 2, 3, 4, 5]) {
    await call("/flags", { body: flag("UCvictim", "sock-" + n, "creator"), headers: { "CF-Connecting-IP": "2001:db8:1:1::" + n } });
  }
  age(db, 25);
  const sameNetwork = await call(verdictPath("UCvictim", "creator"));
  assert.equal(sameNetwork.body.status, "below_quorum");
  assert.equal(sameNetwork.body.flagCount, 1);

  // five different networks do reach the creator quorum of 5
  const other = await setup();
  for (const n of [1, 2, 3, 4, 5]) {
    await other.call("/flags", { body: flag("UCvictim", "person-" + n, "creator"), headers: { "CF-Connecting-IP": `2001:db8:${n}:1::1` } });
  }
  age(other.db, 25);
  assert.equal((await other.call(verdictPath("UCvictim", "creator"))).body.status, "published");
});

test("one network inventing flaggers can't raise the quorum for everyone", async () => {
  const { call, db } = await setup();
  for (let i = 0; i < 90; i++) {
    await call("/flags", { body: flag("junk", "invented-" + i), headers: { "CF-Connecting-IP": "198.51.100.9" } });
  }
  const verdict = await call(verdictPath("UCvictim", "creator"));
  assert.equal(verdict.body.quorum, 5);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM flags").get().n, 90);
});

test("one network is capped per hour across all the flaggerIds it uses", async () => {
  const { call, db } = await setup();
  const headers = { "CF-Connecting-IP": "198.51.100.9" };
  let accepted = 0;
  for (let i = 0; i < 110; i++) {
    const res = await call("/flags", { body: flag("video-" + i, "invented-" + i), headers });
    if (res.status === 200) accepted++; else assert.equal(res.status, 429);
  }
  assert.equal(accepted, 100);

  // a batch from the same network is refused too
  const batch = await call("/flags/batch", { body: { flaggerId: "another-id", flags: flags(3) }, headers });
  assert.equal(batch.status, 429);
  assert.equal(batch.body.limit - batch.body.currentCount, 0);

  // someone on another network is unaffected
  const elsewhere = await call("/flags", { body: flag("video-x", "honest"), headers: { "CF-Connecting-IP": "203.0.113.50" } });
  assert.equal(elsewhere.status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM flags").get().n, 101);
});
