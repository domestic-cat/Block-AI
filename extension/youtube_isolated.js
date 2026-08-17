// Flip to true for verbose console logging
const BLOCKAI_DEBUG = true;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

let isYoutubeAiBlockerEnabled = true;
let cachedBlockedVideos = {};
let cachedBlockedChannels = {};

const videoIdToChannel = {};
let currentWatchPageContext = null; // { videoId, channelKey, channelName }
const UC_ID_RE = /^UC[\w-]{22}$/;
let handleResolutions = {};
const handleResolutionRequested = new Set();

chrome.storage.local.get(["youtubeAiState", "blockedVideos", "blockedChannels", "channelHandleResolutions"], (res) => {
  isYoutubeAiBlockerEnabled = res.youtubeAiState !== "disabled";
  cachedBlockedVideos = res.blockedVideos || {};
  cachedBlockedChannels = res.blockedChannels || {};
  handleResolutions = res.channelHandleResolutions || {};
  filterFeeds();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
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
    if (changes.channelHandleResolutions) {
      handleResolutions = changes.channelHandleResolutions.newValue || {};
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

  sendResponse(match ? { channelKey: match.channelKey, channelName: match.channelName || null } : { channelKey: null });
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
  const cleaned = raw.replace(/^@/, "");
  if (/^UC[\w-]{22}$/.test(cleaned)) return cleaned;
  return cleaned.toLowerCase();
}

// Given a raw key from a link/handle, return the canonical UC id if we already know it
// (either it's already a UC id, or we've previously resolved it), otherwise kick off a
// background resolution (once per handle) and return the raw key as an interim fallback.
function resolveCanonicalChannelKey(rawKey) {
  if (!rawKey) return rawKey;
  if (UC_ID_RE.test(rawKey)) return rawKey;

  const resolved = handleResolutions[rawKey];
  if (resolved) return resolved;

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

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.type !== 'BLOCK_AI_PAGE_CONTEXT') return;

  const { videoId, channelId, channelName } = event.data.detail || {};
  if (!videoId || !channelId) return;

  currentWatchPageContext = {
    videoId,
    channelKey: resolveCanonicalChannelKey(canonicalizeChannelKey(channelId)),
    channelName: channelName || null
  };
});

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.type !== 'BLOCK_AI_INSPECTION_RESULT') {
    if(event.source !== window) log("event source != window was cause");
    return;
  };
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

      const channelKey = resolveCanonicalChannelKey(canonicalizeChannelKey(data.channelId));
      let channelNewlyBadged = false;
      if (channelKey) {
        const existingChannel = cachedBlockedChannels[channelKey] || {};
        const channelSource = existingChannel.source === "user_report"
          ? "badge_and_reported"
          : (existingChannel.source || "badge");
        channelNewlyBadged = channelSource === "badge" && existingChannel.source !== "badge";

        cachedBlockedChannels[channelKey] = {
          ...existingChannel,
          name: data.channelName || existingChannel.name || null,
          source: channelSource,
          flaggedAt: existingChannel.flaggedAt || Date.now()
        };
      }

      chrome.storage.local.set({
        blockedVideos: cachedBlockedVideos,
        blockedChannels: cachedBlockedChannels
      }, () => {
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
      // meant to only fire once per channel (channelNewlyBadged)
      if (channelKey && channelNewlyBadged) {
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
  const channelEntry = cachedBlockedChannels[channelKey];
  const channelShouldSkip = channelIsBlocking(channelEntry) && (isManualSource(channelEntry?.source) || isYoutubeAiBlockerEnabled);

  if (videoShouldSkip || channelShouldSkip) {
    log("[Block AI] Currently-playing Short was just flagged, skipping:", currentId);
    skipActiveShort();
  }
}

const queriedIds = { post: new Set(), creator: new Set() };
const verdictQueue = [];
let inFlightVerdictChecks = 0;
const MAX_CONCURRENT_VERDICT_CHECKS = 4;

function queueVerdictCheck(kind, nativeId) {
  if (!nativeId) return;
  if (kind === "post" && cachedBlockedVideos[nativeId]) return;
  if (kind === "creator" && channelIsBlocking(cachedBlockedChannels[nativeId])) return;
  if (queriedIds[kind].has(nativeId)) return;

  queriedIds[kind].add(nativeId);
  verdictQueue.push({ kind, nativeId });
  pumpVerdictQueue();
}

function pumpVerdictQueue() {
  while (inFlightVerdictChecks < MAX_CONCURRENT_VERDICT_CHECKS && verdictQueue.length > 0) {
    const { kind, nativeId } = verdictQueue.shift();
    inFlightVerdictChecks++;
    const targetType = kind === "creator" ? "creator" : "post";

    chrome.runtime.sendMessage(
      { type: "BLOCKAI_CHECK_VERDICT", targetType, platform: "youtube", nativeId },
      (response) => {
        inFlightVerdictChecks--;

        const verdict = response?.verdict;
        if (verdict?.status === "published") {
          if (kind === "post") {
            log("[Block AI] Community verdict published for video:", nativeId, verdict);
            cachedBlockedVideos[nativeId] = {
              ...(cachedBlockedVideos[nativeId] || {}),
              source: "community",
              flaggedAt: cachedBlockedVideos[nativeId]?.flaggedAt || Date.now(),
            };
            chrome.storage.local.set({ blockedVideos: cachedBlockedVideos }, filterFeeds);
          } else {
            log("[Block AI] Community verdict published for creator:", nativeId, verdict);
            cachedBlockedChannels[nativeId] = {
              ...(cachedBlockedChannels[nativeId] || {}),
              source: "community",
              flaggedAt: cachedBlockedChannels[nativeId]?.flaggedAt || Date.now(),
            };
            chrome.storage.local.set({ blockedChannels: cachedBlockedChannels }, filterFeeds);
          }
        }

        pumpVerdictQueue();
      }
    );
  }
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