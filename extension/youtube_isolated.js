// Flip to true for verbose console logging
const BLOCKAI_DEBUG = false;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

let isYoutubeAiBlockerEnabled = true;
let cachedBlockedVideos = {};
let cachedBlockedChannels = {};

const videoIdToChannel = {};
let currentWatchPageContext = null; // { videoId, channelKey, channelName }

chrome.storage.local.get(["youtubeAiState", "blockedVideos", "blockedChannels"], (res) => {
  isYoutubeAiBlockerEnabled = res.youtubeAiState !== "disabled";
  cachedBlockedVideos = res.blockedVideos || {};
  cachedBlockedChannels = res.blockedChannels || {};
  filterFeeds();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if (changes.youtubeAiState) {
      isYoutubeAiBlockerEnabled = changes.youtubeAiState.newValue !== "disabled";
      log("[Block AI] Toggle state changed:", isYoutubeAiBlockerEnabled);
      if (!isYoutubeAiBlockerEnabled) {
        document.querySelectorAll('[data-block-ai-checked="hidden"]').forEach(card => {
          card.style.display = '';
          card.style.width = '';
          card.style.minWidth = '';
          card.style.margin = '';
          card.style.padding = '';
          card.removeAttribute('data-block-ai-checked');
        });
      } else {
        filterFeeds();
      }
    }
    if (changes.blockedVideos) {
      cachedBlockedVideos = changes.blockedVideos.newValue || {};
      filterFeeds();
      trySkipIfCurrentShortIsBlocked();
    }
    if (changes.blockedChannels) {
      cachedBlockedChannels = changes.blockedChannels.newValue || {};
      filterFeeds();
      trySkipIfCurrentShortIsBlocked();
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
    entry.source === "badge_and_blocked"
  );
}

// same as the helper in background.js
function canonicalizeChannelKey(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^@/, "");
  if (/^UC[\w-]{22}$/.test(cleaned)) return cleaned;
  return cleaned.toLowerCase();
}
window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.type !== 'BLOCK_AI_PAGE_CONTEXT') return;

  const { videoId, channelId, channelName } = event.data.detail || {};
  if (!videoId || !channelId) return;

  currentWatchPageContext = {
    videoId,
    channelKey: canonicalizeChannelKey(channelId),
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

      const channelKey = canonicalizeChannelKey(data.channelId);
      if (channelKey) {
        const existingChannel = cachedBlockedChannels[channelKey] || {};
        const channelSource = existingChannel.source === "user_report"
          ? "badge_and_reported"
          : (existingChannel.source || "badge");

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

  const videoBlocked = !!cachedBlockedVideos[currentId];

  const channelKey =
    (currentWatchPageContext?.videoId === currentId && currentWatchPageContext.channelKey) ||
    videoIdToChannel[currentId]?.channelKey ||
    null;
  const channelBlocked = channelIsBlocking(cachedBlockedChannels[channelKey]);

  if (videoBlocked || channelBlocked) {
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


// --- Feed filtering ------------------------------------------------------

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

function hideElement(el) {
  if (!el) return;
  el.style.setProperty('display', 'none', 'important');
  el.dataset.blockAiChecked = 'hidden';
}

function filterFeeds() {
  if (!isYoutubeAiBlockerEnabled) return;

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
    const channelKey = channelLink ? extractChannelKeyFromHref(channelLink.getAttribute('href')) : null;

    if (videoId && channelKey) {
      videoIdToChannel[videoId] = { channelKey, channelName: channelLink?.textContent?.trim() || null };
    }

    if (channelKey) {
      if (channelIsBlocking(cachedBlockedChannels[channelKey])) {
        hideElement(targetCard);
        targetCard.dataset.blockAiChecked = 'hidden';
        log("[Block AI] Successfully hidden item from blocked channel:", channelKey);
        return;
      }
      queueVerdictCheck("creator", channelKey);
    }

    if (!videoId) return;

    if (cachedBlockedVideos[videoId]) {
      hideElement(targetCard);
      targetCard.dataset.blockAiChecked = 'hidden';
      log("[Block AI] Successfully hidden cached AI item:", videoId);
    } else {
      queueVerdictCheck("post", videoId);
    }
  });

  document.querySelectorAll('.ytGridShelfViewModelGridShelfItem, yt-grid-shelf-view-model-grid-shelf-item').forEach(gridItem => {
    if (gridItem.dataset.blockAiChecked === 'hidden' || gridItem.querySelector('[data-block-ai-checked="hidden"]')) {
      hideElement(gridItem);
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