// Quorum is how many votes needed to get a post/creator blocked.
const SHADOW_PERIOD_MS = 5 * 60 * 1000; // flags don't count toward quorum until they're 5 minutes old
const QUORUM = { post: 3, creator: 5 };        // quorum minimum
const MAX_QUORUM = { post: 25, creator: 50 }; // quorum max
const QUORUM_RATIO = 0.02;                     // quorum grows to 2% of # of active flaggers
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // "active" = flagged something in the last 30 days
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX = 20; // per flaggerId, per window
const MIN_FLAGGER_AGE_MS = 24 * 60 * 60 * 1000; // flaggerIds should be at least 24 hours old
const NETWORK_RATE_LIMIT_MAX = 100; // per network, per window (high because a whole campus can share one address)
const ACTIVE_CACHE_MS = 60 * 1000; // how long the active flagger count gets reused
const MAX_VERDICTS_PER_REQUEST = 30; // D1 allows 100 bound values per query, each target uses 3

const MAX_ID_LENGTH = 300; // longest platform / nativeId / flaggerId accepted
const TELEMETRY_SURFACES = ["google_ai_overview"];
const TELEMETRY_MAX_PER_HOUR = 200; // across all users

// Quorum grows with the size of the active userbase
function scaledQuorum(targetType, activeFlaggers) {
  const base = QUORUM[targetType] || 3;
  const cap = MAX_QUORUM[targetType] || 100;
  const scaled = Math.ceil(activeFlaggers * QUORUM_RATIO);
  return Math.min(Math.max(base, scaled), cap);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function badRequest(message) {
  return json({ error: message }, 400);
}

function isShortString(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

// constant-time compare so response time doesn't leak the secret
function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i % (y.length || 1)];
  return diff === 0;
}

// one connection gets a whole IPv6 /64, so everything inside it counts as the same sender
function networkOf(ip) {
  if (!ip.includes(":")) return ip; // IPv4

  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1]; // IPv4 written as IPv6

  const [head, tail = ""] = ip.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const missing = ip.includes("::") ? Math.max(0, 8 - headGroups.length - tailGroups.length) : 0;
  const groups = [...headGroups, ...Array(missing).fill("0"), ...tailGroups];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

// Makes use of ADMIN_SECRET (already in use) rather than adding a second one just for this
// Lets computeVerdict() distinguish 5 flaggerIds from 1 person apart from 5 flaggerIds from 5 people
async function hashIp(ip, env) {
  if (!ip) return null;

  if (!env.ADMIN_SECRET) {
    throw new Error(
      "ADMIN_SECRET is required. Create a secrets.txt file in the worker directory " +
      "with ADMIN_SECRET=<any random string of characters>. Do not commit secrets.txt."
    );
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.ADMIN_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(networkOf(ip)));

  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Records the first time we ever see a given flaggerId
// INSERT OR IGNORE means later calls for the same id are no-ops so it's safe to call on every submission rather than checking if it exists
async function ensureFlaggerSeen(env, flaggerId, now) {
  await env.block_ai_db
    .prepare(`INSERT OR IGNORE INTO flaggers (flagger_id, first_seen_at) VALUES (?, ?)`)
    .bind(flaggerId, now)
    .run();
}

// flags this sender can still submit this hour: whichever is lower of what's left
// for the flaggerId and for its network
async function roomThisHour(env, flaggerId, ipHash, now) {
  const since = now - RATE_LIMIT_WINDOW_MS;

  const byFlagger = await env.block_ai_db.prepare(
    `SELECT COUNT(*) AS n FROM flags WHERE flagger_id = ? AND created_at > ?`
  ).bind(flaggerId, since).first();
  let room = RATE_LIMIT_MAX - byFlagger.n;

  if (ipHash) {
    const byNetwork = await env.block_ai_db.prepare(
      `SELECT COUNT(*) AS n FROM flags WHERE created_at > ? AND ip_hash = ?`
    ).bind(since, ipHash).first();
    room = Math.min(room, NETWORK_RATE_LIMIT_MAX - byNetwork.n);
  }

  return room;
}

async function handleSubmitFlag(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { targetType, platform, nativeId, evidenceText, flaggerId } = body || {};
  if (!["post", "creator"].includes(targetType)) return badRequest("bad targetType");
  if (!isShortString(platform) || !isShortString(nativeId) || !isShortString(flaggerId)) {
    return badRequest("missing or invalid fields");
  }
  if (typeof evidenceText !== "string" || evidenceText.trim().length < 5) {
    return badRequest("evidenceText is required, bare flag not accepted");
  }

  const now = Date.now();
  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"), env);

  if ((await roomThisHour(env, flaggerId, ipHash, now)) <= 0) {
    return json({ error: "rate limited" }, 429);
  }

  await ensureFlaggerSeen(env, flaggerId, now);

  await env.block_ai_db.prepare(
    `INSERT OR IGNORE INTO flags (target_type, platform, native_id, flagger_id, evidence_text, created_at, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(targetType, platform, nativeId, flaggerId, evidenceText.trim().slice(0, 500), now, ipHash).run();

  return json({ ok: true });
}

async function handleSubmitFlagsBatch(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { flaggerId, flags } = body || {};
  if (!isShortString(flaggerId)) return badRequest("missing flaggerId");
  if (!Array.isArray(flags) || flags.length === 0) return badRequest("flags must be a non-empty array");
  if (flags.length > 50) return badRequest("too many flags in one batch (max 50)");

  for (const f of flags) {
    if (!f || !["post", "creator"].includes(f.targetType)) return badRequest("bad targetType in batch");
    if (!isShortString(f.platform) || !isShortString(f.nativeId)) {
      return badRequest("missing or invalid fields in batch item");
    }
    if (typeof f.evidenceText !== "string" || f.evidenceText.trim().length < 5) {
      return badRequest("evidenceText is required for every flag in the batch");
    }
  }

  const now = Date.now();
  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"), env);

  // take what fits in this hour's allowance and say how many ("accepted" counts from the
  // start of the batch), the extension keeps the rest queued
  const room = await roomThisHour(env, flaggerId, ipHash, now);
  if (room <= 0) {
    // so "limit - currentCount" is the room left
    return json({ error: "rate limited", currentCount: RATE_LIMIT_MAX, attempted: flags.length, limit: RATE_LIMIT_MAX }, 429);
  }
  const accepted = flags.slice(0, room);

  await ensureFlaggerSeen(env, flaggerId, now);

  const statements = accepted.map((f) =>
    env.block_ai_db.prepare(
      `INSERT OR IGNORE INTO flags (target_type, platform, native_id, flagger_id, evidence_text, created_at, ip_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(f.targetType, f.platform, f.nativeId, flaggerId, f.evidenceText.trim().slice(0, 500), now, ipHash)
  );

  const results = await env.block_ai_db.batch(statements);
  const actuallyInserted = results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0);

  return json({ ok: true, inserted: actuallyInserted, submitted: flags.length, accepted: accepted.length });
}

// active flaggers set the quorum. counting 30 days of flags on every verdict is expensive and
// the number barely moves, so reuse it for a minute.
// counted per network so one address inventing flaggerIds can't raise the quorum
let activeFlaggersCache = { value: 0, expires: 0 };

async function countActiveFlaggers(env, now) {
  if (now < activeFlaggersCache.expires) return activeFlaggersCache.value;

  const row = await env.block_ai_db.prepare(
    `SELECT COUNT(DISTINCT COALESCE(ip_hash, flagger_id)) AS n FROM flags WHERE created_at > ?`
  ).bind(now - ACTIVE_WINDOW_MS).first();

  activeFlaggersCache = { value: row?.n || 0, expires: now + ACTIVE_CACHE_MS };
  return activeFlaggersCache.value;
}

// verdicts for up to MAX_VERDICTS_PER_REQUEST targets in three queries, same order as asked
async function computeVerdicts(env, platform, targets) {
  const now = Date.now();
  const keyOf = (targetType, nativeId) => `${targetType}\n${nativeId}`;
  const values = targets.flatMap((t) => [t.targetType, platform, t.nativeId]);
  const anyTarget = (prefix) => targets
    .map(() => `(${prefix}target_type = ? AND ${prefix}platform = ? AND ${prefix}native_id = ?)`)
    .join(" OR ");

  const overrides = await env.block_ai_db.prepare(
    `SELECT target_type, native_id, status, note FROM overrides WHERE ${anyTarget("")}`
  ).bind(...values).all();

  const counts = await env.block_ai_db.prepare(
    `SELECT f.target_type, f.native_id,
            COUNT(DISTINCT f.flagger_id) AS byFlagger, COUNT(DISTINCT f.ip_hash) AS byIp
     FROM flags f
     JOIN flaggers g ON g.flagger_id = f.flagger_id
     WHERE (${anyTarget("f.")})
       AND f.created_at <= ?
       AND g.first_seen_at <= ?
     GROUP BY f.target_type, f.native_id`
  ).bind(...values, now - SHADOW_PERIOD_MS, now - MIN_FLAGGER_AGE_MS).all();

  const activeFlaggers = await countActiveFlaggers(env, now);

  const overrideFor = new Map((overrides.results || []).map((r) => [keyOf(r.target_type, r.native_id), r]));
  const countsFor = new Map((counts.results || []).map((r) => [keyOf(r.target_type, r.native_id), r]));

  return targets.map(({ targetType, nativeId }) => {
    const override = overrideFor.get(keyOf(targetType, nativeId));
    if (override) {
      return {
        status: override.status === "cleared" ? "cleared" : "published",
        source: "override",
        note: override.note || null,
      };
    }

    const row = countsFor.get(keyOf(targetType, nativeId));
    const byFlagger = row?.byFlagger || 0;
    const byIp = row?.byIp || 0;
    const flagCount = byIp > 0 ? Math.min(byFlagger, byIp) : byFlagger;
    const quorum = scaledQuorum(targetType, activeFlaggers);

    return {
      status: flagCount >= quorum ? "published" : "below_quorum",
      source: "community",
      flagCount,
      quorum,
    };
  });
}

async function handleGetVerdict(request, env) {
  const url = new URL(request.url);
  const targetType = url.searchParams.get("targetType");
  const platform = url.searchParams.get("platform");
  const nativeId = url.searchParams.get("nativeId");

  if (!["post", "creator"].includes(targetType) || !isShortString(platform) || !isShortString(nativeId)) {
    return badRequest("targetType, platform, nativeId are required");
  }

  const [verdict] = await computeVerdicts(env, platform, [{ targetType, nativeId }]);
  return json(verdict);
}

// many verdicts in one request so a page of videos is one request instead of dozens
async function handleGetVerdicts(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { platform, targets } = body || {};
  if (!isShortString(platform)) return badRequest("missing platform");
  if (!Array.isArray(targets) || targets.length === 0) return badRequest("targets must be a non-empty array");
  if (targets.length > MAX_VERDICTS_PER_REQUEST) {
    return badRequest(`too many targets in one request (max ${MAX_VERDICTS_PER_REQUEST})`);
  }
  for (const t of targets) {
    if (!t || !["post", "creator"].includes(t.targetType) || !isShortString(t.nativeId)) {
      return badRequest("each target needs a targetType and a nativeId");
    }
  }

  const verdicts = await computeVerdicts(env, platform, targets);
  return json({
    verdicts: targets.map((t, i) => ({ targetType: t.targetType, nativeId: t.nativeId, ...verdicts[i] })),
  });
}

async function handleSelectorMiss(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { surface, detail } = body || {};
  if (!surface || typeof surface !== "string") return badRequest("missing surface");
  if (!TELEMETRY_SURFACES.includes(surface)) return badRequest("unknown surface");

  // no identity here so cap the total: if the Nth newest row is under an hour old, this hour is full
  const now = Date.now();
  const nthNewest = await env.block_ai_db.prepare(
    `SELECT created_at FROM selector_misses ORDER BY id DESC LIMIT 1 OFFSET ?`
  ).bind(TELEMETRY_MAX_PER_HOUR - 1).first();
  if (nthNewest && nthNewest.created_at > now - RATE_LIMIT_WINDOW_MS) {
    return json({ error: "rate limited" }, 429);
  }

  const detailStr = detail != null ? String(detail).slice(0, 200) : null;

  await env.block_ai_db.prepare(
    `INSERT INTO selector_misses (surface, detail, created_at) VALUES (?, ?, ?)`
  ).bind(surface, detailStr, now).run();

  return json({ ok: true });
}

async function handleAdminOverride(request, env) {
  // unset secret would make "Bearer undefined" a valid login
  if (!env.ADMIN_SECRET) {
    return json({ error: "unauthorized" }, 401);
  }

  const authHeader = request.headers.get("Authorization") || "";
  if (!constantTimeEqual(authHeader, `Bearer ${env.ADMIN_SECRET}`)) {
    return json({ error: "unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { targetType, platform, nativeId, status, note } = body || {};
  if (!["post", "creator"].includes(targetType)) return badRequest("bad targetType");
  if (!["cleared", "published"].includes(status)) return badRequest("bad status");
  if (!isShortString(platform) || !isShortString(nativeId)) return badRequest("missing or invalid fields");

  await env.block_ai_db.prepare(
    `INSERT INTO overrides (target_type, platform, native_id, status, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (target_type, platform, native_id)
     DO UPDATE SET status = excluded.status, note = excluded.note, created_at = excluded.created_at`
  ).bind(targetType, platform, nativeId, status, typeof note === "string" ? note.slice(0, 500) : null, Date.now()).run();

  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "content-type,authorization",
        },
      });
    }

    let response;
    try {
      if (request.method === "POST" && url.pathname === "/flags") {
        response = await handleSubmitFlag(request, env);
      } else if (request.method === "POST" && url.pathname === "/flags/batch") {
        response = await handleSubmitFlagsBatch(request, env);
      } else if (request.method === "GET" && url.pathname === "/verdict") {
        response = await handleGetVerdict(request, env);
      } else if (request.method === "POST" && url.pathname === "/verdicts") {
        response = await handleGetVerdicts(request, env);
      } else if (request.method === "POST" && url.pathname === "/telemetry/selector-miss") {
        response = await handleSelectorMiss(request, env);
      } else if (request.method === "POST" && url.pathname === "/admin/override") {
        response = await handleAdminOverride(request, env);
      } else {
        response = json({ error: "not found" }, 404);
      }
    } catch (e) {
      console.error("[Block AI] Unhandled error:", e);
      response = json({ error: "internal error" }, 500);
    }

    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  },
};