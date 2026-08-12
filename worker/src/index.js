// Quorum is how many votes needed to get a post/creator blocked.
const SHADOW_PERIOD_MS = 5 * 60 * 1000; // flags don't count toward quorum until they're 5 minutes old
const QUORUM = { post: 3, creator: 5 };        // quorum minimum
const MAX_QUORUM = { post: 25, creator: 50 }; // quorum max
const QUORUM_RATIO = 0.02;                     // quorum grows to 2% of # of active flaggers
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // "active" = flagged something in the last 30 days
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX = 20; // per flaggerId, per window
const MIN_FLAGGER_AGE_MS = 24 * 60 * 60 * 1000; // flaggerIds should be at least 24 hours old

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

  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(ip));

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

async function handleSubmitFlag(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { targetType, platform, nativeId, evidenceText, flaggerId } = body;
  if (!["post", "creator"].includes(targetType)) return badRequest("bad targetType");
  if (!platform || !nativeId || !flaggerId) return badRequest("missing fields");
  if (!evidenceText || evidenceText.trim().length < 5) {
    return badRequest("evidenceText is required, bare flag not accepted");
  }

  const now = Date.now();

  const rate = await env.block_ai_db.prepare(
    `SELECT COUNT(*) AS n FROM flags WHERE flagger_id = ? AND created_at > ?`
  ).bind(flaggerId, now - RATE_LIMIT_WINDOW_MS).first();

  if (rate.n >= RATE_LIMIT_MAX) {
    return json({ error: "rate limited" }, 429);
  }

  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"), env);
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

  const { flaggerId, flags } = body;
  if (!flaggerId) return badRequest("missing flaggerId");
  if (!Array.isArray(flags) || flags.length === 0) return badRequest("flags must be a non-empty array");
  if (flags.length > 50) return badRequest("too many flags in one batch (max 50)");

  for (const f of flags) {
    if (!f || !["post", "creator"].includes(f.targetType)) return badRequest("bad targetType in batch");
    if (!f.platform || !f.nativeId) return badRequest("missing fields in batch item");
    if (!f.evidenceText || f.evidenceText.trim().length < 5) {
      return badRequest("evidenceText is required for every flag in the batch");
    }
  }

  const now = Date.now();

  const rate = await env.block_ai_db.prepare(
    `SELECT COUNT(*) AS n FROM flags WHERE flagger_id = ? AND created_at > ?`
  ).bind(flaggerId, now - RATE_LIMIT_WINDOW_MS).first();

  if (rate.n + flags.length > RATE_LIMIT_MAX) {
    return json({ error: "rate limited", currentCount: rate.n, attempted: flags.length, limit: RATE_LIMIT_MAX }, 429);
  }

  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"), env);
  await ensureFlaggerSeen(env, flaggerId, now);

  const statements = flags.map((f) =>
    env.block_ai_db.prepare(
      `INSERT OR IGNORE INTO flags (target_type, platform, native_id, flagger_id, evidence_text, created_at, ip_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(f.targetType, f.platform, f.nativeId, flaggerId, f.evidenceText.trim().slice(0, 500), now, ipHash)
  );

  const results = await env.block_ai_db.batch(statements);
  const actuallyInserted = results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0);

  return json({ ok: true, inserted: actuallyInserted, submitted: flags.length });
}

async function computeVerdict(env, targetType, platform, nativeId) {
  const override = await env.block_ai_db.prepare(
    `SELECT status, note FROM overrides WHERE target_type = ? AND platform = ? AND native_id = ?`
  ).bind(targetType, platform, nativeId).first();

  if (override) {
    return {
      status: override.status === "cleared" ? "cleared" : "published",
      source: "override",
      note: override.note || null,
    };
  }

  const now = Date.now();
  const shadowCutoff = now - SHADOW_PERIOD_MS;
  const flaggerAgeCutoff = now - MIN_FLAGGER_AGE_MS;
  const activeCutoff = now - ACTIVE_WINDOW_MS;

  const row = await env.block_ai_db.prepare(
    `SELECT COUNT(DISTINCT f.flagger_id) AS byFlagger, COUNT(DISTINCT f.ip_hash) AS byIp
     FROM flags f
     JOIN flaggers g ON g.flagger_id = f.flagger_id
     WHERE f.target_type = ? AND f.platform = ? AND f.native_id = ?
       AND f.created_at <= ?
       AND g.first_seen_at <= ?`
  ).bind(targetType, platform, nativeId, shadowCutoff, flaggerAgeCutoff).first();

  const active = await env.block_ai_db.prepare(
    `SELECT COUNT(DISTINCT flagger_id) AS n FROM flags WHERE created_at > ?`
  ).bind(activeCutoff).first();

  const byFlagger = row?.byFlagger || 0;
  const byIp = row?.byIp || 0;
  const flagCount = byIp > 0 ? Math.min(byFlagger, byIp) : byFlagger;
  const quorum = scaledQuorum(targetType, active?.n || 0);

  return {
    status: flagCount >= quorum ? "published" : "below_quorum",
    source: "community",
    flagCount,
    quorum,
  };
}

async function handleGetVerdict(request, env) {
  const url = new URL(request.url);
  const targetType = url.searchParams.get("targetType");
  const platform = url.searchParams.get("platform");
  const nativeId = url.searchParams.get("nativeId");

  if (!["post", "creator"].includes(targetType) || !platform || !nativeId) {
    return badRequest("targetType, platform, nativeId are required");
  }

  const verdict = await computeVerdict(env, targetType, platform, nativeId);
  return json(verdict);
}

async function handleSelectorMiss(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { surface, detail } = body;
  if (!surface || typeof surface !== "string") return badRequest("missing surface");

  const detailStr = detail != null ? String(detail).slice(0, 200) : null;

  await env.block_ai_db.prepare(
    `INSERT INTO selector_misses (surface, detail, created_at) VALUES (?, ?, ?)`
  ).bind(surface.slice(0, 100), detailStr, Date.now()).run();

  return json({ ok: true });
}

async function handleAdminOverride(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader !== `Bearer ${env.ADMIN_SECRET}`) {
    return json({ error: "unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const { targetType, platform, nativeId, status, note } = body;
  if (!["post", "creator"].includes(targetType)) return badRequest("bad targetType");
  if (!["cleared", "published"].includes(status)) return badRequest("bad status");
  if (!platform || !nativeId) return badRequest("missing fields");

  await env.block_ai_db.prepare(
    `INSERT INTO overrides (target_type, platform, native_id, status, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (target_type, platform, native_id)
     DO UPDATE SET status = excluded.status, note = excluded.note, created_at = excluded.created_at`
  ).bind(targetType, platform, nativeId, status, note || null, Date.now()).run();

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