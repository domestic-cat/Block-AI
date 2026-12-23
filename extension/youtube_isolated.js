// Flip to true for verbose console logging
const BLOCKAI_DEBUG = false;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

let isYoutubeAiBlockerEnabled = true;
let cachedBlockedVideos = {};
let cachedBlockedChannels = {};

// stuff the user un-blocked with Undo, community verdicts leave these alone
let cachedAllowedVideos = {};
let cachedAllowedChannels = {};

const videoIdToChannel = {};
let currentWatchPageContext = null; // { videoId, channelKey, channelName }
const UC_ID_RE = /^UC[\w-]{22}$/;
let handleResolutions = {};
const handleResolutionRequested = new Set();

chrome.storage.local.get(["youtubeAiState", "blockedVideos", "blockedChannels", "channelIdsByHandle", "allowedVideos", "allowedChannels"], (res) => {
  isYoutubeAiBlockerEnabled = res.youtubeAiState !== "disabled";
  cachedBlockedVideos = res.blockedVideos || {};
  cachedBlockedChannels = res.blockedChannels || {};
  handleResolutions = res.channelIdsByHandle || {};
  cachedAllowedVideos = res.allowedVideos || {};
  cachedAllowedChannels = res.allowedChannels || {};
  filterFeeds();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    // update these first, the re-scans below use them
    if (changes.channelIdsByHandle) handleResolutions = changes.channelIdsByHandle.newValue || {};
    if (changes.allowedVideos) cachedAllowedVideos = changes.allowedVideos.newValue || {};
    if (changes.allowedChannels) cachedAllowedChannels = changes.allowedChannels.newValue || {};

    if (changes.youtubeAiState) {
      isYoutubeAiBlockerEnabled = changes.youtubeAiState.newValue !== "disabled";
      log("[Block AI] Toggle state changed:", isYoutubeAiBlockerEnabled);
      if (!isYoutubeAiBlockerEnabled) {
        // Only reverse hides that came from automatic detection/community verdict.
        // Cards the user personally reported or blocked stay hidden.
        document.querySelectorAll('[data-block-ai-checked="hidden"]:not([data-block-ai-manual="1"])').forEach(card => {
          unhideCard(card);
        });
      } else {
        filterFeeds();
      }
    }
    if (changes.blockedVideos) {
      const oldVal = changes.blockedVideos.oldValue || {};
      cachedBlockedVideos = changes.blockedVideos.newValue || {};
      unhideRemovedEntries('video', oldVal, cachedBlockedVideos);
      filterFeeds();
      trySkipIfCurrentShortIsBlocked();
    }
    if (changes.blockedChannels) {
      const oldVal = changes.blockedChannels.oldValue || {};
      cachedBlockedChannels = changes.blockedChannels.newValue || {};
      unhideRemovedEntries('channel', oldVal, cachedBlockedChannels);
      filterFeeds();
      trySkipIfCurrentShortIsBlocked();
    }
    if (changes.channelIdsByHandle) {
      // A handle we couldn't place before might now map to a channel we already know is
      // blocked (or need to re-query) - re-scan so those cards get picked up.
      filterFeeds();
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "BLOCKAI_RESOLVE_CHANNEL") return;

  const { videoId } = message;
  const match =
    (currentWatchPageContext?.videoId === videoId && currentWatchPageContext) ||
    videoIdToChannel[videoId] ||
    null;

  // give back the UC... id if we know it by now
  sendResponse(match
    ? { channelKey: resolveCanonicalChannelKey(match.channelKey), channelName: match.channelName || null }
    : { channelKey: null });
});

function channelIsBlocking(entry) {
  return !!entry && (
    entry.source === "user_report" ||
    entry.source === "community" ||
    entry.source === "badge_and_reported" ||
    entry.source === "user_block" ||
    entry.source === "badge_and_blocked" ||
    entry.source === "badge"
  );
}

// a "manual" source means the user blocked this themselves.
// "badge" and "community" are the two automatic sources that the "Generative AI on YT" toggle controls. 
// The manual personal blocklist on the other hand was done on purpose so it should apply even if switched off.
function isManualSource(source) {
  return (
    source === "user_report" ||
    source === "user_block" ||
    source === "badge_and_reported" ||
    source === "badge_and_blocked"
  );
}

// same as the helper in background.js
function canonicalizeChannelKey(raw) {
  if (!raw) return null;
  let cleaned = raw.replace(/^@/, "");
  if (/^UC[\w-]{22}$/.test(cleaned)) return cleaned;
  // non-Latin handles come percent-encoded, decode so they don't get encoded twice
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch (e) {
    // leave it
  }
  return cleaned.toLowerCase();
}

// Given a raw key from a link/handle, return the canonical UC id if we already know it
// (either it's already a UC id, or we've previously resolved it), otherwise kick off a
// background resolution (once per handle) and return the raw key as an interim fallback.
function resolveCanonicalChannelKey(rawKey) {
  if (!rawKey) return rawKey;
  if (UC_ID_RE.test(rawKey)) return rawKey;

  const resolved = Object.hasOwn(handleResolutions, rawKey) ? handleResolutions[rawKey] : null;
  if (typeof resolved === "string") return resolved;

  if (!handleResolutionRequested.has(rawKey)) {
    handleResolutionRequested.add(rawKey);
    chrome.runtime.sendMessage({ type: "BLOCKAI_RESOLVE_CHANNEL_HANDLE", handle: rawKey }, (response) => {
      if (chrome.runtime.lastError) return;
      if (response?.channelId) {
        handleResolutions[rawKey] = response.channelId;
        log("[Block AI] Resolved handle in this tab:", rawKey, "->", response.channelId);
        filterFeeds();
      }
    });
  }

  return rawKey; // fallback until resolved
}

// same thing but waits for the answer, for when the key gets stored or sent to the backend.
// falls back to the handle
function resolveCanonicalChannelKeyAsync(rawKey) {
  return new Promise((resolve) => {
    if (!rawKey) return resolve(null);

    const known = resolveCanonicalChannelKeyIfKnown(rawKey);
    if (known) return resolve(known);

    chrome.runtime.sendMessage({ type: "BLOCKAI_RESOLVE_CHANNEL_HANDLE", handle: rawKey }, (response) => {
      if (chrome.runtime.lastError || !response?.channelId) return resolve(rawKey);
      handleResolutions[rawKey] = response.channelId;
      resolve(response.channelId);
    });
  });
}

function resolveCanonicalChannelKeyIfKnown(rawKey) {
  if (UC_ID_RE.test(rawKey)) return rawKey;
  const resolved = Object.hasOwn(handleResolutions, rawKey) ? handleResolutions[rawKey] : null;
  return typeof resolved === "string" ? resolved : null;
}

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.type !== 'BLOCK_AI_PAGE_CONTEXT') return;

  const { videoId, channelId, channelName } = event.data.detail || {};
  if (!videoId) return;

  let channelKey = null;
  if (channelId) {
    channelKey = resolveCanonicalChannelKey(canonicalizeChannelKey(channelId));
    currentWatchPageContext = { videoId, channelKey, channelName: channelName || null };
  }

  // shorts player has no feed cards so this is where its videos get a community check
  if (isYoutubeAiBlockerEnabled) {
    queueVerdictCheck("post", videoId);
    if (channelKey) queueVerdictCheck("creator", channelKey);
  }
  trySkipIfCurrentShortIsBlocked();
});

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.type !== 'BLOCK_AI_INSPECTION_RESULT') return;
  if (!isYoutubeAiBlockerEnabled) return;

  const data = event.data.detail;
  if (!data || !data.videoId) return;

  if (data.isAI) {
    log(`[Block AI] Confirmed AI ${data.isShort ? 'Short' : 'Video'} found:`, data.videoId);

    const existing = cachedBlockedVideos[data.videoId] || {};

    let newSource = "badge";
    if (existing.source === "user_report" || existing.source === "badge_and_reported") {
      newSource = "badge_and_reported";
    }

    if (!existing.aiLabelText || existing.source !== newSource) {
      cachedBlockedVideos[data.videoId] = {
        ...existing,
        aiLabelText: data.aiLabelText,
        channelId: data.channelId,
        isShort: data.isShort,
        source: newSource,
        badgeDetectedAt: Date.now(),
        flaggedAt: existing.flaggedAt || Date.now()
      };

      chrome.storage.local.set({ blockedVideos: cachedBlockedVideos }, () => {
        log(`[Block AI] Successfully cached and persisted ${data.isShort ? 'Short' : 'Video'}:`, data.videoId);
        filterFeeds();
      });

      // AI badge also submits a flag automatically.
      if (newSource === "badge") {
        chrome.storage.local.get(["reportedVideos"], (res) => {
          const reportedVideos = res.reportedVideos || {};
          reportedVideos[data.videoId] = true;
          chrome.storage.local.set({ reportedVideos });
        });
        chrome.runtime.sendMessage({
          type: "BLOCKAI_SUBMIT_FLAG",
          targetType: "post",
          platform: "youtube",
          nativeId: data.videoId,
          evidenceText: `Auto-detected via on-page AI content label: "${data.aiLabelText}"`,
        });
      }

      // badge detections also flag the creator, oof. their loss.
      // resolve the @handle first so it's stored under the UC... id
      resolveCanonicalChannelKeyAsync(canonicalizeChannelKey(data.channelId)).then((channelKey) => {
        if (!channelKey) return;

        const existingChannel = cachedBlockedChannels[channelKey] || {};
        const channelSource = existingChannel.source === "user_report"
          ? "badge_and_reported"
          : (existingChannel.source || "badge");
        // meant to only fire once per channel
        const channelNewlyBadged = channelSource === "badge" && existingChannel.source !== "badge";

        cachedBlockedChannels[channelKey] = {
          ...existingChannel,
          name: data.channelName || existingChannel.name || null,
          source: channelSource,
          flaggedAt: existingChannel.flaggedAt || Date.now()
        };
        chrome.storage.local.set({ blockedChannels: cachedBlockedChannels }, filterFeeds);

        if (channelNewlyBadged) {
          chrome.storage.local.get(["reportedChannels"], (res) => {
            const reportedChannels = res.reportedChannels || {};
            reportedChannels[channelKey] = true;
            chrome.storage.local.set({ reportedChannels });
          });
          chrome.runtime.sendMessage({
            type: "BLOCKAI_SUBMIT_FLAG",
            targetType: "creator",
            platform: "youtube",
            nativeId: channelKey,
            evidenceText: `Auto-detected via on-page AI content label on video: "${data.aiLabelText}"`,
          });
        }
      });
    } else {
      log('[Block AI] Already logged in cache with full badge metadata.');
    }

    if (data.isShort) {
      log("[Block AI] Auto-skipping AI Short:", data.videoId);
      skipActiveShort();
    }
  }
});
function skipActiveShort(){

    const nextShortButton = document.querySelector('#navigation-button-down button');
    if (nextShortButton) {
      nextShortButton.click();
    } else {
      const activeShort = document.querySelector('ytd-reel-video-renderer[is-active]');
      if (activeShort) activeShort.style.display = 'none';
    }
}
function trySkipIfCurrentShortIsBlocked() {
  if (!location.pathname.startsWith('/shorts/')) return;
  const currentId = location.pathname.split('/shorts/')[1]?.split('?')[0]?.split('#')[0];
  if (!currentId) return;

  const videoEntry = cachedBlockedVideos[currentId];
  const videoShouldSkip = !!videoEntry && (isManualSource(videoEntry.source) || isYoutubeAiBlockerEnabled);

  const channelKey =
    (currentWatchPageContext?.videoId === currentId && currentWatchPageContext.channelKey) ||
    videoIdToChannel[currentId]?.channelKey ||
    null;
  const channelEntry = channelKey ? cachedBlockedChannels[resolveCanonicalChannelKey(channelKey)] : null;
  const channelShouldSkip = channelIsBlocking(channelEntry) && (isManualSource(channelEntry?.source) || isYoutubeAiBlockerEnabled);

  if (videoShouldSkip || channelShouldSkip) {
    log("[Block AI] Currently-playing Short was just flagged, skipping:", currentId);
    skipActiveShort();
  }
}

const queriedIds = { post: new Set(), creator: new Set() };
const verdictQueue = [];
// verdicts get asked for in batches, one request per page instead of one per card
const VERDICT_BATCH_SIZE = 25; // backend max is 30
const VERDICT_BATCH_DELAY_MS = 150; // gives a page's cards time to pile up
let verdictBatchTimer = null;
let verdictBatchInFlight = false;
// community blocks get re-checked once a day so cleared verdicts stop blocking
const COMMUNITY_RECHECK_MS = 24 * 60 * 60 * 1000;

function isUserAllowed(kind, nativeId) {
  return Object.hasOwn(kind === "post" ? cachedAllowedVideos : cachedAllowedChannels, nativeId);
}

function communityBlockNeedsRecheck(entry) {
  return entry?.source === "community" &&
    Date.now() - (entry.checkedAt || entry.flaggedAt || 0) > COMMUNITY_RECHECK_MS;
}

function queueVerdictCheck(kind, nativeId) {
  if (!nativeId) return;
  const entry = kind === "post" ? cachedBlockedVideos[nativeId] : cachedBlockedChannels[nativeId];

  if (!communityBlockNeedsRecheck(entry)) {
    if (kind === "post" && entry) return;
    if (kind === "creator" && channelIsBlocking(entry)) return;
    // user hit Undo on this one so the community doesn't get to re-hide it (an AI label still does)
    if (isUserAllowed(kind, nativeId)) return;
  }
  if (queriedIds[kind].has(nativeId)) return;

  queriedIds[kind].add(nativeId);
  verdictQueue.push({ kind, nativeId });
  scheduleVerdictBatch();
}

function applyVerdict(kind, nativeId, verdict) {
  if (!verdict) return; // backend unreachable, keep what we have

  const isPost = kind === "post";
  const blockedMap = isPost ? cachedBlockedVideos : cachedBlockedChannels;
  const storageKey = isPost ? "blockedVideos" : "blockedChannels";
  const existing = blockedMap[nativeId];

  if (verdict.status === "published") {
    if (existing && existing.source !== "community") return; // blocked locally in the meantime, leave it
    if (!existing && isUserAllowed(kind, nativeId)) return;

    log(`[Block AI] Community verdict published for ${isPost ? "video" : "creator"}:`, nativeId, verdict);
    blockedMap[nativeId] = {
      ...(existing || {}),
      source: "community",
      flaggedAt: existing?.flaggedAt || Date.now(),
      checkedAt: Date.now(),
    };
    chrome.storage.local.set({ [storageKey]: blockedMap }, filterFeeds);
    return;
  }

  // cleared or below_quorum: lift the block, the storage listener un-hides the cards
  if (existing?.source === "community") {
    log(`[Block AI] Community verdict withdrawn for ${isPost ? "video" : "creator"}:`, nativeId, verdict);
    delete blockedMap[nativeId];
    chrome.storage.local.set({ [storageKey]: blockedMap });
  }
}

function scheduleVerdictBatch() {
  if (verdictBatchTimer || verdictBatchInFlight || verdictQueue.length === 0) return;
  verdictBatchTimer = setTimeout(sendVerdictBatch, VERDICT_BATCH_DELAY_MS);
}

function sendVerdictBatch() {
  verdictBatchTimer = null;
  const batch = verdictQueue.splice(0, VERDICT_BATCH_SIZE);
  if (batch.length === 0) return;

  verdictBatchInFlight = true;
  const targets = batch.map(({ kind, nativeId }) => ({ targetType: kind === "creator" ? "creator" : "post", nativeId }));

  chrome.runtime.sendMessage({ type: "BLOCKAI_CHECK_VERDICTS", platform: "youtube", targets }, (response) => {
    verdictBatchInFlight = false;
    if (!chrome.runtime.lastError) {
      // one verdict per target in order, null if the backend couldn't be reached
      const verdicts = Array.isArray(response?.verdicts) ? response.verdicts : [];
      batch.forEach(({ kind, nativeId }, i) => applyVerdict(kind, nativeId, verdicts[i]));
    }
    scheduleVerdictBatch();
  });
}

function checkCurrentWatchPageVerdict() {
  if (!location.pathname.startsWith('/watch')) return;
  const videoId = new URLSearchParams(location.search).get('v');
  queueVerdictCheck("post", videoId);
}

document.addEventListener('yt-navigate-finish', checkCurrentWatchPageVerdict);
document.addEventListener('yt-navigate-finish', trySkipIfCurrentShortIsBlocked);
window.addEventListener('load', checkCurrentWatchPageVerdict);
window.addEventListener('load', trySkipIfCurrentShortIsBlocked);

// this part filters the bad vids from your feed:

let filterTimeout = null;
function extractShortsVideoId(href) {
  if (!href || !href.includes('/shorts/')) return null;
  try {
    const parts = href.split('/shorts/')[1];
    if (!parts) return null;
    return parts.split('?')[0].split('#')[0].replace(/\/+$/, '');
  } catch (e) {
    return null;
  }
}

function extractChannelKeyFromHref(href) {
  if (!href) return null;
  if (href.includes('/channel/')) {
    const id = href.split('/channel/')[1]?.split('/')[0]?.split('?')[0];
    return canonicalizeChannelKey(id);
  }
  const atMatch = href.match(/\/@([^/?#]+)/);
  if (atMatch) return canonicalizeChannelKey(atMatch[1]);
  return null;
}

function hideElement(el, { manual = false, videoId = null, channelKey = null } = {}) {
  if (!el) return;
  el.style.setProperty('display', 'none', 'important');
  el.dataset.blockAiChecked = 'hidden';
  el.dataset.blockAiManual = manual ? '1' : '0';
  if (videoId) el.dataset.blockAiVideoId = videoId;
  if (channelKey) el.dataset.blockAiChannelKey = channelKey;
}

function unhideCard(card) {
  card.style.display = '';
  card.style.width = '';
  card.style.minWidth = '';
  card.style.margin = '';
  card.style.padding = '';
  card.removeAttribute('data-block-ai-checked');
  card.removeAttribute('data-block-ai-manual');
  card.removeAttribute('data-block-ai-video-id');
  card.removeAttribute('data-block-ai-channel-key');
}
function unhideRemovedEntries(kind, oldMap, newMap) {
  const removedIds = Object.keys(oldMap).filter((id) => {
    const wasBlocking = kind === 'channel' ? channelIsBlocking(oldMap[id]) : !!oldMap[id];
    const stillBlocking = kind === 'channel' ? channelIsBlocking(newMap[id]) : !!newMap[id];
    return wasBlocking && !stillBlocking;
  });
  if (removedIds.length === 0) return;

  // don't re-ask about these on this page, right after an Undo the answer
  // could re-hide the card before the allowed list is saved
  const alreadyQueried = queriedIds[kind === 'channel' ? 'creator' : 'post'];
  removedIds.forEach((id) => alreadyQueried.add(id));

  const attr = kind === 'channel' ? 'blockAiChannelKey' : 'blockAiVideoId';
  document.querySelectorAll('[data-block-ai-checked="hidden"]').forEach(card => {
    if (removedIds.includes(card.dataset[attr])) unhideCard(card);
  });
}

function filterFeeds() {
  const gridItemContainerSelectors = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-reel-item-renderer',
    'ytd-shorts-lockup-view-model',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'shorts-lockup-view-model-host',
    'yt-grid-shelf-view-model-grid-shelf-item',
    '.ytGridShelfViewModelGridShelfItem'
  ].join(',');

  // uncomment this for free ad-blocking ;)
  //
  // const adSelectors = [
  //   'ytd-ad-slot-renderer:not([data-block-ai-checked="hidden"])',
  //   'ytd-in-feed-ad-layout-renderer:not([data-block-ai-checked="hidden"])'
  // ];
  //
  // const ads = document.querySelectorAll(adSelectors.join(','));
  // ads.forEach(ad => {
  //   const targetAdCard = ad.closest(gridItemContainerSelectors) || ad;
  //   if (targetAdCard.dataset.blockAiChecked !== 'hidden') {
  //     hideElement(targetAdCard);
  //     log("[Block AI] Hidden feed ad.");
  //   }
  // });

  const cardSelectors = [
    'ytd-rich-item-renderer:not([data-block-ai-checked="hidden"])',
    'ytd-video-renderer:not([data-block-ai-checked="hidden"])',
    'ytd-compact-video-renderer:not([data-block-ai-checked="hidden"])',
    'ytd-grid-video-renderer:not([data-block-ai-checked="hidden"])',
    'ytd-reel-item-renderer:not([data-block-ai-checked="hidden"])',
    'ytd-shorts-lockup-view-model:not([data-block-ai-checked="hidden"])',
    'yt-lockup-view-model:not([data-block-ai-checked="hidden"])',
    'ytm-shorts-lockup-view-model-v2:not([data-block-ai-checked="hidden"])',
    'shorts-lockup-view-model-host:not([data-block-ai-checked="hidden"])',
    'yt-grid-shelf-view-model-grid-shelf-item:not([data-block-ai-checked="hidden"])',
    '.ytGridShelfViewModelGridShelfItem:not([data-block-ai-checked="hidden"])'
  ];

  const cards = document.querySelectorAll(cardSelectors.join(','));

  cards.forEach(card => {
    const targetCard = card.closest(gridItemContainerSelectors) || card;

    if (targetCard.dataset.blockAiChecked === 'hidden') return;

    const links = targetCard.querySelectorAll('a[href*="/watch?v="], a[href*="/shorts/"]');
    let videoId = null;

    for (const link of links) {
      const href = link.getAttribute('href') || '';
      if (href.includes('/watch?v=')) {
        videoId = new URLSearchParams(href.split('?')[1]).get('v');
        break;
      } else if (href.includes('/shorts/')) {
        videoId = extractShortsVideoId(href);
        if (videoId) break;
      }
    }
    const channelLink = targetCard.querySelector('a[href^="/@"], a[href*="/channel/"]');
    const rawChannelKey = channelLink ? extractChannelKeyFromHref(channelLink.getAttribute('href')) : null;
    const channelKey = resolveCanonicalChannelKey(rawChannelKey);

    if (videoId && channelKey) {
      videoIdToChannel[videoId] = { channelKey, channelName: channelLink?.textContent?.trim() || null };
    }

    const channelEntry = channelKey ? cachedBlockedChannels[channelKey] : null;
    const channelBlocking = channelIsBlocking(channelEntry);
    const channelManual = isManualSource(channelEntry?.source);

    if (channelKey) {
      if (channelBlocking && (channelManual || isYoutubeAiBlockerEnabled)) {
        hideElement(targetCard, { manual: channelManual, videoId, channelKey });
        log("[Block AI] Successfully hidden item from blocked channel:", channelKey);
        // only re-asks if a community block is due for its daily re-check
        if (isYoutubeAiBlockerEnabled) queueVerdictCheck("creator", channelKey);
        return;
      }
      if (isYoutubeAiBlockerEnabled) queueVerdictCheck("creator", channelKey);
    }

    if (!videoId) return;

    const videoEntry = cachedBlockedVideos[videoId];
    const videoManual = isManualSource(videoEntry?.source);

    if (videoEntry && (videoManual || isYoutubeAiBlockerEnabled)) {
      hideElement(targetCard, { manual: videoManual, videoId, channelKey });
      log("[Block AI] Successfully hidden cached AI item:", videoId);
      if (isYoutubeAiBlockerEnabled) queueVerdictCheck("post", videoId); // daily re-check of community blocks
    } else if (!videoEntry && isYoutubeAiBlockerEnabled) {
      queueVerdictCheck("post", videoId);
    }
  });

  document.querySelectorAll('.ytGridShelfViewModelGridShelfItem, yt-grid-shelf-view-model-grid-shelf-item').forEach(gridItem => {
    const hiddenChild = gridItem.dataset.blockAiChecked === 'hidden' ? gridItem : gridItem.querySelector('[data-block-ai-checked="hidden"]');
    if (hiddenChild) {
      hideElement(gridItem, { manual: hiddenChild.dataset.blockAiManual === '1' });
    }
  });
}

function debouncedFilterFeeds() {
  if (filterTimeout) clearTimeout(filterTimeout);
  filterTimeout = setTimeout(filterFeeds, 150);
}

const feedObserver = new MutationObserver(() => {
  debouncedFilterFeeds();
});

feedObserver.observe(document.body, { childList: true, subtree: true });

document.addEventListener('yt-navigate-finish', filterFeeds);
window.addEventListener('load', filterFeeds);