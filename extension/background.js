// Note to self: cd extension, then: Compress-Archive -Path * -DestinationPath ../Block-AI-extension.zip

// Flip to true for verbose console logging
const BLOCKAI_DEBUG = false;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

const BLOCKAI_API_BASE = "https://block-ai-api.blockai.workers.dev";

// on a video, 3 context menu options. On a channel page, 2 options
const REPORT_VIDEO_LINK_ID = "report-ai-video-link";
const REPORT_VIDEO_PAGE_ID = "report-ai-video-page";
const REPORT_CHANNEL_LINK_ID = "report-ai-channel-link";
const REPORT_CHANNEL_PAGE_ID = "report-ai-channel-page";
const BLOCK_VIDEO_LINK_ID = "block-ai-video-link";
const BLOCK_VIDEO_PAGE_ID = "block-ai-video-page";
const BLOCK_CREATOR_LINK_ID = "block-ai-creator-link";
const BLOCK_CREATOR_PAGE_ID = "block-ai-creator-page";

const REPORT_VIDEO_TITLE = "Flag and block AI video";
const BLOCK_VIDEO_TITLE = "Block video (not AI)";
const BLOCK_CREATOR_TITLE = "Block creator (not AI)";
const REPORT_CHANNEL_TITLE = "Flag AI creator";

const VIDEO_URL_PATTERNS = [
  "*://*.youtube.com/watch?v=*",
  "*://*.youtube.com/shorts/*"
];
const CHANNEL_URL_PATTERNS = [
  "*://*.youtube.com/@*",
  "*://*.youtube.com/channel/*"
];
const ALL_URL_PATTERNS = VIDEO_URL_PATTERNS.concat(CHANNEL_URL_PATTERNS);

const FLAG_FLUSH_ALARM = "blockai-flush-flags";
const FLAG_FLUSH_PERIOD_MINUTES = 5;
const MAX_FLAGS_PER_BATCH = 20; // keep in sync with the backend's RATE_LIMIT_MAX

const PRUNE_ALARM = "blockai-prune-storage";
const PRUNE_PERIOD_MINUTES = 24 * 60; // once a day
const MAX_ENTRY_AGE_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
const MAX_BLOCKED_VIDEOS = 8000;
const MAX_BLOCKED_CHANNELS = 2000;
const MAX_PENDING_FLAGS = 200;

const MAX_ALLOWED_ENTRIES = 5000;
const MAX_HANDLE_RESOLUTIONS = 5000;
const MAX_MIGRATIONS_PER_RUN = 50; // each one is a youtube page fetch
const HANDLE_LOOKUP_TIMEOUT_MS = 8000;

const UC_ID_RE = /^UC[\w-]{22}$/;

// storage has no transactions, so overlapping get/set pairs overwrite each other.
// every write in this file goes through here one at a time (don't nest it)
let storageQueue = Promise.resolve();
function withStorageLock(task) {
  const run = storageQueue.then(task);
  storageQueue = run.catch((e) => console.warn("[Block AI] Storage update failed:", e));
  return run;
}

function setUpContextMenus() {
  chrome.contextMenus.removeAll(() => {
    // "link" contexts are filtered by targetUrlPatterns
    chrome.contextMenus.create({
      id: REPORT_VIDEO_LINK_ID,
      title: REPORT_VIDEO_TITLE,
      contexts: ["link"],
      targetUrlPatterns: VIDEO_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: BLOCK_VIDEO_LINK_ID,
      title: BLOCK_VIDEO_TITLE,
      contexts: ["link"],
      targetUrlPatterns: VIDEO_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: BLOCK_CREATOR_LINK_ID,
      title: BLOCK_CREATOR_TITLE,
      contexts: ["link"],
      targetUrlPatterns: ALL_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: REPORT_CHANNEL_LINK_ID,
      title: REPORT_CHANNEL_TITLE,
      contexts: ["link"],
      targetUrlPatterns: CHANNEL_URL_PATTERNS
    });

    // "page" contexts (right-clicking blank space i.e.. the player itself) have no target element,
    // so it doesn't use targetUrlPatterns, just documentUrlPatterns
    chrome.contextMenus.create({
      id: REPORT_VIDEO_PAGE_ID,
      title: REPORT_VIDEO_TITLE,
      contexts: ["page"],
      documentUrlPatterns: VIDEO_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: BLOCK_VIDEO_PAGE_ID,
      title: BLOCK_VIDEO_TITLE,
      contexts: ["page"],
      documentUrlPatterns: VIDEO_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: BLOCK_CREATOR_PAGE_ID,
      title: BLOCK_CREATOR_TITLE,
      contexts: ["page"],
      documentUrlPatterns: ALL_URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: REPORT_CHANNEL_PAGE_ID,
      title: REPORT_CHANNEL_TITLE,
      contexts: ["page"],
      documentUrlPatterns: CHANNEL_URL_PATTERNS
    });
  });
}

function ensureAlarm(name, options) {
  chrome.alarms.get(name, (existing) => {
    if (!existing) chrome.alarms.create(name, options);
  });
}

function setUpAlarms() {
  ensureAlarm(FLAG_FLUSH_ALARM, { periodInMinutes: FLAG_FLUSH_PERIOD_MINUTES });
  ensureAlarm(PRUNE_ALARM, { periodInMinutes: PRUNE_PERIOD_MINUTES });
}

chrome.runtime.onInstalled.addListener(() => {
  setUpContextMenus();
  setUpAlarms();
  migrateHandleKeyedChannels();
});

// Service workers, unloaded and restarted constantly
setUpAlarms();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const isVideoClick = info.menuItemId === REPORT_VIDEO_LINK_ID || info.menuItemId === REPORT_VIDEO_PAGE_ID;
  const isChannelClick = info.menuItemId === REPORT_CHANNEL_LINK_ID || info.menuItemId === REPORT_CHANNEL_PAGE_ID;
  const isBlockVideoClick = info.menuItemId === BLOCK_VIDEO_LINK_ID || info.menuItemId === BLOCK_VIDEO_PAGE_ID;
  const isBlockCreatorClick = info.menuItemId === BLOCK_CREATOR_LINK_ID || info.menuItemId === BLOCK_CREATOR_PAGE_ID;

  if (isVideoClick) {
    log("[Block AI] Context menu clicked. linkUrl:", info.linkUrl, "| pageUrl:", info.pageUrl);

    const targetUrl = info.linkUrl || info.pageUrl || "";
    const videoId = extractVideoId(targetUrl);

    log("[Block AI] Resolved targetUrl:", targetUrl, "-> videoId:", videoId);

    if (videoId) {
      handleManualReport(videoId, targetUrl);
    } else {
      console.warn(
        "[Block AI] No videoId extracted from this click. info.linkUrl was" +
        (info.linkUrl ? " present but didn't parse as a video URL." : " empty, and info.pageUrl didn't parse either.")
      );
    }
  } else if (isChannelClick) {
    const targetUrl = info.linkUrl || info.pageUrl || "";
    const channelKey = await toCanonicalChannelKey(extractChannelKey(targetUrl));

    log("[Block AI] Resolved targetUrl:", targetUrl, "-> channelKey:", channelKey);

    if (channelKey) {
      handleManualChannelReport(channelKey, targetUrl);
    } else {
      console.warn("[Block AI] No channel key extracted from this click.");
    }
  } else if (isBlockVideoClick) {
    await handleBlockVideoClick(info);
  } else if (isBlockCreatorClick) {
    await handleBlockCreatorClick(info, tab);
  }
});

// "Block (don't report)" handlers
async function handleBlockVideoClick(info) {
  const targetUrl = info.linkUrl || info.pageUrl || "";
  const videoId = extractVideoId(targetUrl);

  if (videoId) {
    blockVideoLocally(videoId, targetUrl);
  } else {
    // Most likely this click was on a channel link/page without a single video
    console.warn("[Block AI] 'Block this Video' clicked but no videoId could be resolved from this click.");
  }
}

async function handleBlockCreatorClick(info, tab) {
  const targetUrl = info.linkUrl || info.pageUrl || "";
  let channelKey = extractChannelKey(targetUrl);
  let channelName = null;
  const videoId = extractVideoId(targetUrl);

  if (!channelKey) {
    // This was a video link/page, not a channel one so the URL alone doesn't expose the creator
    // so it asks the content script
    if (videoId && tab?.id != null) {
      try {
        const res = await chrome.tabs.sendMessage(tab.id, { type: "BLOCKAI_RESOLVE_CHANNEL", videoId });
        channelKey = res?.channelKey || null;
        channelName = res?.channelName || null;
      } catch (e) {
        console.warn("[Block AI] Could not reach content script to resolve the creator for video:", videoId, e);
      }
    }
  }

  // feed looks creators up by UC... id so store that
  channelKey = await toCanonicalChannelKey(channelKey);

  if (channelKey) {
    blockCreatorLocally(channelKey, channelName);
    // Blocking a creator from a video's own page also blocks that video
    if (videoId) blockVideoLocally(videoId, targetUrl);
  } else {
    console.warn("[Block AI] 'Block this Creator' clicked but no creator could be resolved from this click.");
  }
}

function blockVideoLocally(videoId, targetUrl) {
  // no flag, only block
  return withStorageLock(async () => {
    const res = await chrome.storage.local.get(["blockedVideos", "allowedVideos"]);
    const blocked = res.blockedVideos || {};
    const allowed = res.allowedVideos || {};
    const existing = blocked[videoId] || {};

    // similar to handleManualReport()
    let source = "user_block";
    if (existing.source === "badge" || existing.aiLabelText) {
      source = "badge_and_blocked";
    } else if (["user_report", "community", "badge_and_reported"].includes(existing.source)) {
      source = existing.source;
    }

    blocked[videoId] = {
      ...existing,
      isShort: targetIsShort(videoId, targetUrl),
      source,
      flaggedAt: existing.flaggedAt || Date.now()
    };
    delete allowed[videoId]; // cancels an earlier undo

    await chrome.storage.local.set({ blockedVideos: blocked, allowedVideos: allowed });
    log(`[Block AI Service Worker] Locally blocked video (not reported): ${videoId}`);
  });
}

function blockCreatorLocally(channelKey, channelName) {
  // no flag, only block
  return withStorageLock(async () => {
    const res = await chrome.storage.local.get(["blockedChannels", "allowedChannels"]);
    const blocked = res.blockedChannels || {};
    const allowed = res.allowedChannels || {};
    const existing = blocked[channelKey] || {};

    // No aiLabelText check here since it's a creator not a video
    let source = "user_block";
    if (existing.source === "badge") {
      source = "badge_and_blocked";
    } else if (["user_report", "community", "badge_and_reported"].includes(existing.source)) {
      source = existing.source;
    }

    blocked[channelKey] = {
      ...existing,
      name: channelName || existing.name || null,
      source,
      flaggedAt: existing.flaggedAt || Date.now()
    };
    delete allowed[channelKey]; // cancels an earlier undo

    await chrome.storage.local.set({ blockedChannels: blocked, allowedChannels: allowed });
    log(`[Block AI Service Worker] Locally blocked creator (not reported): ${channelKey}`);
  });
}

function handleManualReport(videoId, targetUrl) {
  withStorageLock(async () => {
    const res = await chrome.storage.local.get(["reportedVideos", "blockedVideos", "allowedVideos"]);
    const reported = res.reportedVideos || {};
    const blocked = res.blockedVideos || {};
    const allowed = res.allowedVideos || {};

    reported[videoId] = true;
    const existing = blocked[videoId] || {};

    let source = "user_report";
    if (existing.source === "badge" || existing.aiLabelText) {
      source = "badge_and_reported";
    }

    blocked[videoId] = {
      ...existing,
      isShort: targetIsShort(videoId, targetUrl),
      source: source,
      reportedAt: Date.now(),
      flaggedAt: existing.flaggedAt || Date.now()
    };
    delete allowed[videoId]; // cancels an earlier undo

    await chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked, allowedVideos: allowed });
    log(`[Block AI Service Worker] Context menu reported video: ${videoId}`);
  });
  queueFlagForBackend("post", "youtube", videoId, "Reported via right-click context menu");
}

function handleManualChannelReport(channelKey, targetUrl) {
  withStorageLock(async () => {
    const res = await chrome.storage.local.get(["blockedChannels", "reportedChannels", "allowedChannels"]);
    const blocked = res.blockedChannels || {};
    const reported = res.reportedChannels || {};
    const allowed = res.allowedChannels || {};
    const existing = blocked[channelKey] || {};

    let source = "user_report";
    if (existing.source === "badge") {
      source = "badge_and_reported";
    } else if (existing.source === "community" || existing.source === "badge_and_reported") {
      source = existing.source;
    }

    reported[channelKey] = true;
    blocked[channelKey] = {
      ...existing,
      source,
      reportedAt: Date.now(),
      flaggedAt: existing.flaggedAt || Date.now()
    };
    delete allowed[channelKey]; // cancels an earlier undo

    await chrome.storage.local.set({ blockedChannels: blocked, reportedChannels: reported, allowedChannels: allowed });
    log(`[Block AI Service Worker] Context menu reported channel: ${channelKey}`);
  });

  queueFlagForBackend("creator", "youtube", channelKey, "Reported via right-click context menu");
}

function targetIsShort(videoId, url) {
  return Boolean(url && url.includes(`/shorts/${videoId}`));
}

function extractVideoId(urlStr) {
  try {
    const url = new URL(urlStr);
    if (!url.hostname.includes("youtube.com")) return null;
    if (url.pathname === "/watch") return url.searchParams.get("v");
    if (url.pathname.startsWith("/shorts/")) return url.pathname.split("/shorts/")[1]?.split("?")[0]?.split("#")[0];
    return null;
  } catch (e) {
    return null;
  }
}

// A channel is identified either by its "UC..." id or @handle
function extractChannelKey(urlStr) {
  try {
    const url = new URL(urlStr);
    if (!url.hostname.includes("youtube.com")) return null;
    if (url.pathname.startsWith("/channel/")) {
      const id = url.pathname.split("/channel/")[1]?.split("/")[0];
      return canonicalizeChannelKey(id);
    }
    const atMatch = url.pathname.match(/^\/@([^/]+)/);
    if (atMatch) return canonicalizeChannelKey(atMatch[1]);
    return null;
  } catch (e) {
    return null;
  }
}

function canonicalizeChannelKey(raw) {
  if (!raw) return null;
  let cleaned = raw.replace(/^@/, "");
  if (UC_ID_RE.test(cleaned)) return cleaned; // stable id so keep case
  // non-Latin handles come percent-encoded, decode or they get encoded twice later
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch (e) {
    // leave it
  }
  return cleaned.toLowerCase(); // handles seem to be case-insensitive
}

// @handle -> UC... id when possible, falls back to the handle
async function toCanonicalChannelKey(key) {
  if (!key) return null;
  if (UC_ID_RE.test(key)) return key;
  return (await resolveChannelHandle(key)) || key;
}

// flaggerId is locally-generated and pseudonymous
function getFlaggerId() {
  return withStorageLock(async () => {
    const { flaggerId } = await chrome.storage.local.get("flaggerId");
    if (flaggerId) return flaggerId;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ flaggerId: id });
    return id;
  });
}

// Queues a flag locally instead of sending it immediately, then flushes it out in batches
async function queueFlagForBackend(targetType, platform, nativeId, evidenceText) {
  // everyone has to flag a creator under the same key or the flags don't add up
  if (targetType === "creator" && platform === "youtube") {
    nativeId = await toCanonicalChannelKey(nativeId);
  }
  if (!nativeId) return;

  return withStorageLock(async () => {
    const { pendingFlags = [] } = await chrome.storage.local.get({ pendingFlags: [] });
    const alreadyQueued = pendingFlags.some(
      (f) => f.targetType === targetType && f.platform === platform && f.nativeId === nativeId
    );
    if (alreadyQueued) return;

    pendingFlags.push({ id: crypto.randomUUID(), targetType, platform, nativeId, evidenceText, queuedAt: Date.now() });
    await chrome.storage.local.set({ pendingFlags });
  });
}

// popup undo: drop the flag if it hasn't been sent yet
function cancelPendingFlag(targetType, platform, nativeId) {
  return withStorageLock(async () => {
    const { pendingFlags = [] } = await chrome.storage.local.get({ pendingFlags: [] });
    const kept = pendingFlags.filter(
      (f) => !(f.targetType === targetType && f.platform === platform && f.nativeId === nativeId)
    );
    if (kept.length !== pendingFlags.length) await chrome.storage.local.set({ pendingFlags: kept });
  });
}

function removePendingFlags(flags) {
  const ids = new Set(flags.map((f) => f?.id));
  return withStorageLock(async () => {
    const { pendingFlags = [] } = await chrome.storage.local.get({ pendingFlags: [] });
    await chrome.storage.local.set({ pendingFlags: pendingFlags.filter((f) => !ids.has(f?.id)) });
  });
}

// same checks as the backend, one bad flag gets the whole batch rejected
function isSendableFlag(f) {
  return !!f &&
    (f.targetType === "post" || f.targetType === "creator") &&
    typeof f.platform === "string" && f.platform.length > 0 &&
    typeof f.nativeId === "string" && f.nativeId.length > 0 &&
    typeof f.evidenceText === "string" && f.evidenceText.trim().length >= 5;
}

let flushInProgress = false;

async function flushPendingFlags() {
  if (flushInProgress) return; // previous flush still running
  flushInProgress = true;

  try {
    let batchSize = MAX_FLAGS_PER_BATCH;

    // 2nd pass only if the backend says part of this hour's allowance is used up
    for (let attempt = 0; attempt < 2; attempt++) {
      const { pendingFlags = [] } = await chrome.storage.local.get({ pendingFlags: [] });

      const unsendable = pendingFlags.filter((f) => !isSendableFlag(f));
      if (unsendable.length > 0) await removePendingFlags(unsendable);

      const queued = pendingFlags.filter(isSendableFlag).slice(0, batchSize);
      if (queued.length === 0) return;

      // old queued flags might still use the @handle
      const batch = [];
      for (const f of queued) {
        const isYoutubeCreator = f.targetType === "creator" && f.platform === "youtube";
        batch.push(isYoutubeCreator ? { ...f, nativeId: await toCanonicalChannelKey(f.nativeId) } : f);
      }

      const flaggerId = await getFlaggerId();
      const res = await fetch(`${BLOCKAI_API_BASE}/flags/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flaggerId, flags: batch }),
      });

      if (res.ok) {
        // backend only takes what fits this hour and says how many
        const body = await res.json().catch(() => ({}));
        const acceptedCount = Number.isInteger(body?.accepted) ? body.accepted : batch.length;
        await removePendingFlags(batch.slice(0, acceptedCount));
        log(`[Block AI] Flushed ${acceptedCount} queued flag(s) to the backend.`);
        return;
      }

      if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        const room = Number.isInteger(body?.limit) && Number.isInteger(body?.currentCount)
          ? body.limit - body.currentCount
          : 0;
        if (room > 0 && room < batch.length) {
          batchSize = room; // only what still fits
          continue;
        }
        log("[Block AI] Hourly flag allowance used up, will retry on a later alarm.");
        return;
      }

      if (res.status === 400) {
        // will never be accepted, drop it so it doesn't block the queue
        await removePendingFlags(batch);
        console.warn("[Block AI] Backend rejected a batch of flags as invalid. Dropped them so the queue keeps moving.");
        return;
      }

      console.warn("[Block AI] Batch flag flush rejected by backend, status:", res.status);
      return;
    }
  } catch (e) {
    console.warn("[Block AI] Batch flag flush failed (backend unreachable?). will retry next alarm.", e);
  } finally {
    flushInProgress = false;
  }
}

async function reportSelectorMiss(surface, detail) {
  try {
    await fetch(`${BLOCKAI_API_BASE}/telemetry/selector-miss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface, detail }),
    });
  } catch (e) {
    // Best-effort only.
  }
}

// @handles aren't a reliable key so we depend upon the UC... id
// the channel page has its own id in the canonical link and in "externalId".
// don't use the first "channelId" on the page, it's often some other channel
const CHANNEL_CANONICAL_RE = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/;
const CHANNEL_EXTERNAL_ID_RE = /"externalId":"(UC[\w-]{22})"/;

// lots of cards ask about the same handle at once, share one lookup
const handleLookupsInFlight = new Map();

function resolveChannelHandle(handle) {
  if (!handle) return Promise.resolve(null);
  if (!handleLookupsInFlight.has(handle)) {
    const lookup = lookUpChannelHandle(handle).finally(() => handleLookupsInFlight.delete(handle));
    handleLookupsInFlight.set(handle, lookup);
  }
  return handleLookupsInFlight.get(handle);
}

async function lookUpChannelHandle(handle) {
  const { channelIdsByHandle = {} } = await chrome.storage.local.get({ channelIdsByHandle: {} });
  const known = Object.hasOwn(channelIdsByHandle, handle) ? channelIdsByHandle[handle] : null;
  if (typeof known === "string") return known;

  try {
    // blocking/flagging wait on this, so time out instead of hanging
    const res = await fetch(`https://www.youtube.com/@${encodeURIComponent(handle)}`, {
      signal: AbortSignal.timeout(HANDLE_LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(CHANNEL_CANONICAL_RE) || html.match(CHANNEL_EXTERNAL_ID_RE);
    if (!match) return null;

    const channelId = match[1];
    await withStorageLock(() => recordChannelResolution(handle, channelId));
    log("[Block AI] Resolved handle to canonical channel id:", handle, "->", channelId);
    return channelId;
  } catch (e) {
    log("[Block AI] Failed to resolve handle:", handle, e);
    return null;
  }
}

// saves handle -> UC id and moves anything stored under the handle over to the UC id.
// call inside withStorageLock
async function recordChannelResolution(handle, channelId, otherOldKeys = []) {
  const res = await chrome.storage.local.get(
    ["channelIdsByHandle", "blockedChannels", "reportedChannels", "allowedChannels"]
  );
  const update = {};

  const resolutions = res.channelIdsByHandle || {};
  if (!Object.hasOwn(resolutions, handle) || resolutions[handle] !== channelId) {
    resolutions[handle] = channelId;
    update.channelIdsByHandle = resolutions;
  }

  for (const mapName of ["blockedChannels", "reportedChannels", "allowedChannels"]) {
    const map = res[mapName] || {};
    let changed = false;

    for (const oldKey of new Set([handle, ...otherOldKeys])) {
      if (oldKey === channelId || !Object.hasOwn(map, oldKey)) continue;

      const moved = map[oldKey];
      const current = Object.hasOwn(map, channelId) ? map[channelId] : undefined;
      const bothAreEntries = current && typeof current === "object" && moved && typeof moved === "object";
      map[channelId] = bothAreEntries ? { ...moved, ...current } : (current ?? moved);
      delete map[oldKey];
      changed = true;
    }

    if (changed) update[mapName] = map;
  }

  if (Object.keys(update).length > 0) await chrome.storage.local.set(update);
}

// older versions stored some creators under their @handle, move them to the UC id
async function migrateHandleKeyedChannels() {
  try {
    // old handle cache had wrong channels in it, not used anymore
    await chrome.storage.local.remove("channelHandleResolutions");

    const { blockedChannels = {}, reportedChannels = {} } =
      await chrome.storage.local.get(["blockedChannels", "reportedChannels"]);

    const handleKeys = [...new Set([...Object.keys(blockedChannels), ...Object.keys(reportedChannels)])]
      .filter((key) => !UC_ID_RE.test(key))
      .slice(0, MAX_MIGRATIONS_PER_RUN);

    for (const key of handleKeys) {
      const handle = canonicalizeChannelKey(key);
      const channelId = await resolveChannelHandle(handle);
      if (channelId) await withStorageLock(() => recordChannelResolution(handle, channelId, [key]));
    }
  } catch (e) {
    console.warn("[Block AI] Could not migrate handle-keyed creators:", e);
  }
}

const VERDICT_REQUEST_TIMEOUT_MS = 10000;
const VERDICT_CACHE_MS = 15 * 60 * 1000;
const MAX_CACHED_VERDICTS = 5000;
const VERDICT_FALLBACK_CONCURRENCY = 4;

// "not blocked" answers are kept for a few minutes so reloads and other tabs don't re-ask.
// memory only, gone when the service worker sleeps
const verdictCache = new Map(); // "targetType platform nativeId" -> { verdict, expires }
let batchVerdictsUnsupported = false; // backend has no POST /verdicts (older self-hosted one)

async function checkVerdict(targetType, platform, nativeId) {
  try {
    const params = new URLSearchParams({ targetType, platform, nativeId });
    const res = await fetch(`${BLOCKAI_API_BASE}/verdict?${params}`, {
      signal: AbortSignal.timeout(VERDICT_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

// one verdict per target in the same order, null = couldn't find out
async function checkVerdicts(platform, targets) {
  const now = Date.now();
  const keyOf = (t) => `${t.targetType} ${platform} ${t.nativeId}`;
  const verdicts = targets.map((t) => {
    const cached = verdictCache.get(keyOf(t));
    return cached && cached.expires > now ? cached.verdict : null;
  });

  const missing = targets.filter((t, i) => verdicts[i] === null);
  if (missing.length > 0) {
    const fetched = await fetchVerdicts(platform, missing);
    if (verdictCache.size + missing.length > MAX_CACHED_VERDICTS) verdictCache.clear();

    let next = 0;
    targets.forEach((t, i) => {
      if (verdicts[i] !== null) return;
      const verdict = fetched[next++] ?? null;
      verdicts[i] = verdict;
      // never cache "published", a re-check has to see right away if it got withdrawn
      if (verdict && verdict.status !== "published") {
        verdictCache.set(keyOf(t), { verdict, expires: now + VERDICT_CACHE_MS });
      }
    });
  }

  return verdicts;
}

async function fetchVerdicts(platform, targets) {
  if (!batchVerdictsUnsupported) {
    try {
      const res = await fetch(`${BLOCKAI_API_BASE}/verdicts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ platform, targets }),
        signal: AbortSignal.timeout(VERDICT_REQUEST_TIMEOUT_MS),
      });

      if (res.ok) {
        const body = await res.json();
        const returned = Array.isArray(body?.verdicts) ? body.verdicts : [];
        // match by id, not by position in the reply
        const find = (t) => returned.find((v) => v && v.targetType === t.targetType && v.nativeId === t.nativeId);
        return targets.map((t) => find(t) ?? null);
      }
      if (res.status !== 404 && res.status !== 405) return targets.map(() => null);
      batchVerdictsUnsupported = true;
    } catch (e) {
      return targets.map(() => null);
    }
  }

  // older backend: one at a time, a few in parallel
  const verdicts = new Array(targets.length).fill(null);
  for (let start = 0; start < targets.length; start += VERDICT_FALLBACK_CONCURRENCY) {
    const group = targets.slice(start, start + VERDICT_FALLBACK_CONCURRENCY);
    const answers = await Promise.all(group.map((t) => checkVerdict(t.targetType, platform, t.nativeId)));
    answers.forEach((verdict, i) => { verdicts[start + i] = verdict; });
  }
  return verdicts;
}

// blockedVideos/blockedChannels otherwise grow forever (chrome.storage.local has a 10MB quota)
// we don't need to request unlimitedStorage since we prune entries by age, then by a hard count cap.
function pruneMapByAgeAndCount(map, maxAgeMs, maxCount, now) {
  const cutoff = now - maxAgeMs;
  let entries = Object.entries(map).filter(([, v]) => (v.flaggedAt || 0) >= cutoff);

  if (entries.length > maxCount) {
    entries.sort((a, b) => (b[1].flaggedAt || 0) - (a[1].flaggedAt || 0)); // newest first
    entries = entries.slice(0, maxCount);
  }

  return Object.fromEntries(entries);
}

// keeps the newest maxCount entries of an { id: timestamp } map
function pruneTimestampMap(map, maxCount) {
  const entries = Object.entries(map);
  if (entries.length <= maxCount) return map;
  entries.sort((a, b) => (b[1] || 0) - (a[1] || 0)); // newest first
  return Object.fromEntries(entries.slice(0, maxCount));
}

function pruneStorage() {
  return withStorageLock(async () => {
    const now = Date.now();
    const {
      blockedVideos = {}, blockedChannels = {}, reportedVideos = {}, reportedChannels = {}, pendingFlags = [],
      allowedVideos = {}, allowedChannels = {}, channelIdsByHandle = {}
    } = await chrome.storage.local.get([
      "blockedVideos", "blockedChannels", "reportedVideos", "reportedChannels", "pendingFlags",
      "allowedVideos", "allowedChannels", "channelIdsByHandle"
    ]);

    const prunedVideos = pruneMapByAgeAndCount(blockedVideos, MAX_ENTRY_AGE_MS, MAX_BLOCKED_VIDEOS, now);
    const prunedChannels = pruneMapByAgeAndCount(blockedChannels, MAX_ENTRY_AGE_MS, MAX_BLOCKED_CHANNELS, now);

    // reportedVideos/reportedChannels only ever exist alongside a matching blockedVideos/blockedChannels entry
    // so we don't track a second age per map.
    const prunedReported = {};
    for (const id of Object.keys(reportedVideos)) {
      if (prunedVideos[id]) prunedReported[id] = true;
    }
    const prunedReportedChannels = {};
    for (const id of Object.keys(reportedChannels)) {
      if (prunedChannels[id]) prunedReportedChannels[id] = true;
    }

    const pendingCutoff = now - MAX_ENTRY_AGE_MS;
    let prunedPending = pendingFlags.filter((f) => (f.queuedAt || 0) >= pendingCutoff);
    if (prunedPending.length > MAX_PENDING_FLAGS) {
      prunedPending = prunedPending.slice(prunedPending.length - MAX_PENDING_FLAGS);
    }

    // every handle seen in a feed gets cached so cap it (newest are last)
    const resolutionEntries = Object.entries(channelIdsByHandle);
    const prunedResolutions = resolutionEntries.length > MAX_HANDLE_RESOLUTIONS
      ? Object.fromEntries(resolutionEntries.slice(-MAX_HANDLE_RESOLUTIONS))
      : channelIdsByHandle;

    await chrome.storage.local.set({
      blockedVideos: prunedVideos,
      blockedChannels: prunedChannels,
      reportedVideos: prunedReported,
      reportedChannels: prunedReportedChannels,
      pendingFlags: prunedPending,
      allowedVideos: pruneTimestampMap(allowedVideos, MAX_ALLOWED_ENTRIES),
      allowedChannels: pruneTimestampMap(allowedChannels, MAX_ALLOWED_ENTRIES),
      channelIdsByHandle: prunedResolutions,
    });

    log(
      `[Block AI] Storage pruned - videos ${Object.keys(blockedVideos).length}->${Object.keys(prunedVideos).length}, ` +
      `channels ${Object.keys(blockedChannels).length}->${Object.keys(prunedChannels).length}`
    );
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLAG_FLUSH_ALARM) flushPendingFlags();
  if (alarm.name === PRUNE_ALARM) {
    pruneStorage();
    migrateHandleKeyedChannels();
  }
});

// content scripts route ALL network calls through here
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "BLOCKAI_SUBMIT_FLAG") {
    queueFlagForBackend(message.targetType, message.platform, message.nativeId, message.evidenceText)
      .then(() => sendResponse({ ok: true, queued: true }));
    return true;
  }

  if (message?.type === "BLOCKAI_RESOLVE_CHANNEL_HANDLE") {
    resolveChannelHandle(message.handle).then((channelId) => sendResponse({ channelId }));
    return true;
  }

  if (message?.type === "BLOCKAI_CHECK_VERDICTS") {
    const targets = Array.isArray(message.targets) ? message.targets : [];
    checkVerdicts(message.platform, targets).then((verdicts) => sendResponse({ verdicts }));
    return true;
  }

  if (message?.type === "BLOCKAI_CHECK_VERDICT") {
    checkVerdicts(message.platform, [{ targetType: message.targetType, nativeId: message.nativeId }]).then(
      ([verdict]) => sendResponse({ verdict })
    );
    return true;
  }

  if (message?.type === "BLOCKAI_CANCEL_FLAG") {
    cancelPendingFlag(message.targetType, message.platform, message.nativeId)
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === "BLOCKAI_REPORT_SELECTOR_MISS") {
    reportSelectorMiss(message.surface, message.detail);
    return false;
  }
});