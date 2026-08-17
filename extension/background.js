// Note to self: cd extension, then: Compress-Archive -Path * -DestinationPath ../Block-AI-extension.zip

// Flip to true for verbose console logging
const BLOCKAI_DEBUG = false;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

const BLOCKAI_API_BASE = "https://block-ai-api.blockai.workers.dev";

// on a video, 3 context menu options. On a channel page, 2 options
REPORT_VIDEO_LINK_ID = "report-ai-video-link";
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
const MAX_FLAGS_PER_BATCH = 50; // keep in sync with the backend's own cap

const PRUNE_ALARM = "blockai-prune-storage";
const PRUNE_PERIOD_MINUTES = 24 * 60; // once a day
const MAX_ENTRY_AGE_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
const MAX_BLOCKED_VIDEOS = 8000;
const MAX_BLOCKED_CHANNELS = 2000;
const MAX_PENDING_FLAGS = 200;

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
    const channelKey = extractChannelKey(targetUrl);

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

  if (channelKey) {
    blockCreatorLocally(channelKey, channelName);
    // Blocking a creator from a video's own page also blocks that video
    if (videoId) blockVideoLocally(videoId, targetUrl);
  } else {
    console.warn("[Block AI] 'Block this Creator' clicked but no creator could be resolved from this click.");
  }
}

function blockVideoLocally(videoId, targetUrl) {
  chrome.storage.local.get(["blockedVideos"], (res) => {
    const blocked = res.blockedVideos || {};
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

    chrome.storage.local.set({ blockedVideos: blocked }, () => {
      log(`[Block AI Service Worker] Locally blocked video (not reported): ${videoId}`);
    });
  });
  // no flag, only block
}

function blockCreatorLocally(channelKey, channelName) {
  chrome.storage.local.get(["blockedChannels"], (res) => {
    const blocked = res.blockedChannels || {};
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

    chrome.storage.local.set({ blockedChannels: blocked }, () => {
      log(`[Block AI Service Worker] Locally blocked creator (not reported): ${channelKey}`);
    });
  });
  // no flag, only block
}

function handleManualReport(videoId, targetUrl) {
  chrome.storage.local.get(["reportedVideos", "blockedVideos"], (res) => {
    const reported = res.reportedVideos || {};
    const blocked = res.blockedVideos || {};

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

    chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked }, () => {
      log(`[Block AI Service Worker] Context menu reported video: ${videoId}`);
    });
  });
  queueFlagForBackend("post", "youtube", videoId, "Reported via right-click context menu");
}

function handleManualChannelReport(channelKey, targetUrl) {
  chrome.storage.local.get(["blockedChannels", "reportedChannels"], (res) => {
    const blocked = res.blockedChannels || {};
    const reported = res.reportedChannels || {};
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

    chrome.storage.local.set({ blockedChannels: blocked, reportedChannels: reported }, () => {
      log(`[Block AI Service Worker] Context menu reported channel: ${channelKey}`);
    });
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
  const cleaned = raw.replace(/^@/, "");
  if (/^UC[\w-]{22}$/.test(cleaned)) return cleaned; // stable id so keep case
  return cleaned.toLowerCase(); // handles seem to be case-insensitive
}

// flaggerId is locally-generated and pseudonymous
function getFlaggerId() {
  return new Promise((resolve) => {
    chrome.storage.local.get("flaggerId", ({ flaggerId }) => {
      if (flaggerId) return resolve(flaggerId);
      const id = crypto.randomUUID();
      chrome.storage.local.set({ flaggerId: id }, () => resolve(id));
    });
  });
}

// Queues a flag locally instead of sending it immediately, then flushes it out in batches
function queueFlagForBackend(targetType, platform, nativeId, evidenceText) {
  return new Promise((resolve) => {
    chrome.storage.local.get({ pendingFlags: [] }, ({ pendingFlags }) => {
      pendingFlags.push({ id: crypto.randomUUID(), targetType, platform, nativeId, evidenceText, queuedAt: Date.now() });
      chrome.storage.local.set({ pendingFlags }, () => resolve());
    });
  });
}

async function flushPendingFlags() {
  const { pendingFlags = [] } = await chrome.storage.local.get({ pendingFlags: [] });
  if (pendingFlags.length === 0) return;

  const batch = pendingFlags.slice(0, MAX_FLAGS_PER_BATCH);
  const sentIds = new Set(batch.map((f) => f.id));
  const flaggerId = await getFlaggerId();

  try {
    const res = await fetch(`${BLOCKAI_API_BASE}/flags/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flaggerId, flags: batch }),
    });

    if (res.ok) {
      const { pendingFlags: latest = [] } = await chrome.storage.local.get({ pendingFlags: [] });
      await chrome.storage.local.set({ pendingFlags: latest.filter((f) => !sentIds.has(f.id)) });
      log(`[Block AI] Flushed ${batch.length} queued flag(s) to the backend.`);
    } else {
      console.warn("[Block AI] Batch flag flush rejected by backend, status:", res.status);
    }
  } catch (e) {
    console.warn("[Block AI] Batch flag flush failed (backend unreachable?). will retry next alarm.", e);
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
const CHANNEL_ID_RE = /"channelId":"(UC[\w-]{22})"/;

async function resolveChannelHandle(handle) {
  const { channelHandleResolutions = {} } = await chrome.storage.local.get({ channelHandleResolutions: {} });
  if (channelHandleResolutions[handle]) return channelHandleResolutions[handle];

  try {
    const res = await fetch(`https://www.youtube.com/@${encodeURIComponent(handle)}`);
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(CHANNEL_ID_RE);
    if (!match) return null;

    const channelId = match[1];
    const { channelHandleResolutions: latest = {} } = await chrome.storage.local.get({ channelHandleResolutions: {} });
    latest[handle] = channelId;
    await chrome.storage.local.set({ channelHandleResolutions: latest });
    log("[Block AI] Resolved handle to canonical channel id:", handle, "->", channelId);
    return channelId;
  } catch (e) {
    log("[Block AI] Failed to resolve handle:", handle, e);
    return null;
  }
}

async function checkVerdict(targetType, platform, nativeId) {
  try {
    const params = new URLSearchParams({ targetType, platform, nativeId });
    const res = await fetch(`${BLOCKAI_API_BASE}/verdict?${params}`);
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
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

async function pruneStorage() {
  const now = Date.now();
  const { blockedVideos = {}, blockedChannels = {}, reportedVideos = {}, reportedChannels = {}, pendingFlags = [] } =
    await chrome.storage.local.get(["blockedVideos", "blockedChannels", "reportedVideos", "reportedChannels", "pendingFlags"]);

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

  await chrome.storage.local.set({
    blockedVideos: prunedVideos,
    blockedChannels: prunedChannels,
    reportedVideos: prunedReported,
    reportedChannels: prunedReportedChannels,
    pendingFlags: prunedPending,
  });

  log(
    `[Block AI] Storage pruned - videos ${Object.keys(blockedVideos).length}->${Object.keys(prunedVideos).length}, ` +
    `channels ${Object.keys(blockedChannels).length}->${Object.keys(prunedChannels).length}`
  );
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLAG_FLUSH_ALARM) flushPendingFlags();
  if (alarm.name === PRUNE_ALARM) pruneStorage();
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

  if (message?.type === "BLOCKAI_CHECK_VERDICT") {
    checkVerdict(message.targetType, message.platform, message.nativeId).then(
      (verdict) => sendResponse({ verdict })
    );
    return true;
  }

  if (message?.type === "BLOCKAI_REPORT_SELECTOR_MISS") {
    reportSelectorMiss(message.surface, message.detail);
    return false;
  }
});