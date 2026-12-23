// Flip to true for verbose console logging
const BLOCKAI_DEBUG = false;
function log(...args) { if (BLOCKAI_DEBUG) console.log(...args); }

// Can add translations as we go (check the aria-label in devtools with YouTube set to that language)
// in any case, unrecognized languages fall back to manual flagging
const AI_BADGE_LABELS = [
  "AI: Content was made with AI",
  "IA : contenu généré par l'IA",  // french (untested)
  "IA: contenido creado con IA",   // spanish (untested)
];

const AI_BADGE_SELECTOR = AI_BADGE_LABELS
  .map((label) => `[aria-label="${label.replace(/"/g, '\\"')}"]`)
  .join(", ");

let lastProcessedVideoId = null;
let currentShortId = null;
let currentBgImage = null;
let shortCheckAttempts = 0;
let lastShortStateWasAI = false;
let lastWatchStateWasAI = false;
let watchCheckAttempts = 0;
let watchCheckCompleted = false;
let skipLockoutUntil = 0;
let lastPostedChannelId = null;
let lastPostedChannelName = null;

// a label inside a recommendation card belongs to that card, not the video being watched
const FEED_CARD_SELECTOR = [
  'ytd-compact-video-renderer',
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-grid-video-renderer',
  'ytd-reel-item-renderer',
  'ytd-shorts-lockup-view-model',
  'yt-lockup-view-model',
  'ytm-shorts-lockup-view-model-v2'
].join(', ');

function findWatchPageAiBadge() {
  for (const badge of document.querySelectorAll(AI_BADGE_SELECTOR)) {
    if (!badge.closest(FEED_CARD_SELECTOR)) return badge;
  }
  return null;
}

// ytInitialPlayerResponse only updates on a full page load, after clicking to another video
// it still describes the old one. only trust player data that names this video
function getPlayerVideoDetails(videoId) {
  const candidates = [];
  // the live players do keep up (movie_player on watch pages, shorts-player on shorts)
  for (const playerId of ['movie_player', 'shorts-player']) {
    try {
      candidates.push(document.getElementById(playerId)?.getPlayerResponse?.()?.videoDetails);
    } catch (e) {
      // player not ready yet
    }
  }
  candidates.push(window.ytInitialPlayerResponse?.videoDetails);
  return candidates.find((details) => details && details.videoId === videoId) || null;
}

// the owner link lags after navigating too. ytd-watch-flexy has the id of the video it rendered
function watchDomIsForVideo(videoId) {
  const renderedId = document.querySelector('ytd-watch-flexy')?.getAttribute('video-id');
  return !renderedId || renderedId === videoId;
}

function getWatchChannelInfoFromDom() {
  const nameLink = document.querySelector(
    'ytd-watch-metadata ytd-channel-name a, #owner ytd-channel-name a, #upload-info ytd-channel-name a'
  );
  const channelLink = nameLink || document.querySelector('ytd-video-owner-renderer a.yt-simple-endpoint');
  const channelName = nameLink?.textContent?.trim() || null;
  const href = channelLink?.getAttribute('href') || '';
  const channelId = href ? href.replace(/^\/(channel\/|@)/, '').split('/')[0].split('?')[0] || null : null;
  return { channelName, channelId };
}

function inspectWatchPage() {
  if (!window.location.pathname.includes('/watch')) return;

  const videoId = new URLSearchParams(window.location.search).get('v');
  if (!videoId) return;

  // Reset state if video changed
  if (videoId !== lastProcessedVideoId) {
    lastProcessedVideoId = videoId;
    lastWatchStateWasAI = false;
    watchCheckAttempts = 0;
    watchCheckCompleted = false;
    lastPostedChannelId = null;
    lastPostedChannelName = null;
    log("[Block AI] Switched to new watch page, resetting inspection:", videoId);
  }

  const playerDetails = getPlayerVideoDetails(videoId);
  const domIsCurrent = watchDomIsForVideo(videoId);
  const domChannel = domIsCurrent
    ? getWatchChannelInfoFromDom()
    : { channelName: null, channelId: null };
  const currentChannelId = playerDetails?.channelId || domChannel.channelId || null;
  const currentChannelName = playerDetails?.author || domChannel.channelName || null;

  if (currentChannelId && (currentChannelId !== lastPostedChannelId || currentChannelName !== lastPostedChannelName)) {
    lastPostedChannelId = currentChannelId;
    lastPostedChannelName = currentChannelName;
    window.postMessage({
      type: 'BLOCK_AI_PAGE_CONTEXT',
      detail: {
        videoId,
        channelId: currentChannelId,
        channelName: currentChannelName
      }
    }, '*');
  }

  // If a poll has already completed for this video, stop polling until the video changes
  if (watchCheckCompleted) return;

  // after clicking to another video the page still shows the old video's details (AI label included)
  // for a second or two, so wait until it catches up
  if (!domIsCurrent) return;

  watchCheckAttempts++;

  // Ignore the first few cycles to prevent false positives from stale DOM
  if (watchCheckAttempts < 3) return;

  const aiBadge = findWatchPageAiBadge();
  if (aiBadge) {
    watchCheckCompleted = true;
    lastWatchStateWasAI = true;

    log("[Block AI] Confirmed AI Watch Page via aria-label match:", videoId);

    window.postMessage({
      type: 'BLOCK_AI_INSPECTION_RESULT',
      detail: {
        videoId,
        channelId: currentChannelId,
        channelName: currentChannelName,
        isAI: true,
        aiLabelText: aiBadge.getAttribute('aria-label'),
        isShort: false
      }
    }, '*');
  } else if (watchCheckAttempts > 25) {
    // finish after ~10 seconds if no AI badge is found (assume clean video)
    watchCheckCompleted = true;
    log("[Block AI] Watch page check completed: No AI badge found for video:", videoId);
  }
}
function getChannelInfo(shortElement) {
  const channelLink = shortElement.querySelector('ytd-channel-name a, #channel-name a, a.yt-lockup-metadata-view-model-wiz__author-link');
  const channelName = channelLink?.textContent?.trim() || null;
  const rawHref = channelLink?.getAttribute('href') || shortElement.querySelector('a[href*="/@"]')?.getAttribute('href') || '';
  const channelId = rawHref.replace(/^\/(channel\/|@)/, '').split('/')[0].split('?')[0] || null;
  return { channelName, channelId };
}
// the shorts player has the creator's UC... id, the page link only has the @handle
function getShortChannelInfo(shortElement, videoId) {
  const fromDom = getChannelInfo(shortElement);
  const player = getPlayerVideoDetails(videoId);
  return {
    channelName: fromDom.channelName || player?.author || null,
    channelId: player?.channelId || fromDom.channelId
  };
}
function inspectShortsFeed() {
  if (!window.location.pathname.includes('/shorts/')) return;

  if (Date.now() < skipLockoutUntil) return;

  const activeContainer = document.querySelector('div.reel-video-in-sequence-new:has(#reel-overlay-container ytd-reel-video-renderer)');
  if (!activeContainer) return;

  const thumbnailEl = activeContainer.querySelector('div.reel-video-in-sequence-thumbnail');
  if (!thumbnailEl) return;

  const bgImageStyle = window.getComputedStyle(thumbnailEl).backgroundImage;
  const videoIdMatch = activeContainer.querySelector('a[href*="/shorts/"]')?.getAttribute('href')?.split('/shorts/')[1]?.split('?')[0];

  if (!videoIdMatch || !bgImageStyle || bgImageStyle === 'none') return;

  // Check if we have transitioned to a completely new short based on background-image or video ID
  if (videoIdMatch !== currentShortId || bgImageStyle !== currentBgImage) {
    currentShortId = videoIdMatch;
    currentBgImage = bgImageStyle;
    shortCheckAttempts = 0;
    lastShortStateWasAI = false; 
    // Give the DOM a strict grace period to so DOM updates from previous short (doesn't keep spam scrolling to next short)
    skipLockoutUntil = Date.now() + 700; 
    log("[Block AI] Scroll complete (bg-image confirmed). Swiped to new Short, inspecting:", videoIdMatch);

    // post even without a creator so the other script can ask for this short's verdict
    const { channelName, channelId } = getShortChannelInfo(activeContainer, videoIdMatch);
    window.postMessage({
      type: 'BLOCK_AI_PAGE_CONTEXT',
      detail: { videoId: videoIdMatch, channelId, channelName }
    }, '*');
    return;
  }

  if (lastShortStateWasAI) return;

  shortCheckAttempts++;

  if (shortCheckAttempts < 2) return;

  const aiBadge = activeContainer.querySelector(AI_BADGE_SELECTOR);
  
  if (aiBadge) {// multiple ways to correctly grab the badge
const badgeContainerLink = aiBadge.closest('ytd-reel-video-renderer, ytd-shorts-lockup-view-model, yt-lockup-view-model')?.querySelector('a[href*="/shorts/"]');
const badgeHref = badgeContainerLink?.getAttribute('href') || activeContainer.querySelector('a[href*="/shorts/"]')?.getAttribute('href') || '';
const badgeVideoId = badgeHref.split('/shorts/')[1]?.split('?')[0] || videoIdMatch;
    // make sure the badge belongs to the active container's current video 
    if (badgeVideoId && badgeVideoId === videoIdMatch) {
      lastShortStateWasAI = true; 
      skipLockoutUntil = Date.now() + 3000; 
      
      const { channelName, channelId } = getShortChannelInfo(activeContainer, videoIdMatch);
      log("[Block AI] Confirmed AI Short via verified bg-image/badge match:", videoIdMatch);

      window.postMessage({
        type: 'BLOCK_AI_INSPECTION_RESULT',
        detail: {
          videoId: videoIdMatch,
          channelId,
          channelName,
          isAI: true,
          aiLabelText: aiBadge.getAttribute('aria-label'),
          isShort: true
        }
      }, '*');
      return;
    }
  }

  const descriptionLoaded = activeContainer.querySelector('#description, ytd-engagement-panel-section-list-renderer, #comments-button');
  if (descriptionLoaded && shortCheckAttempts > 10) {
    lastShortStateWasAI = false; 
  }
}

document.addEventListener('yt-navigate-finish', () => {
  lastProcessedVideoId = null;
  currentShortId = null;
  currentBgImage = null;
  shortCheckAttempts = 0;
  lastShortStateWasAI = false;
  lastWatchStateWasAI = false;
  skipLockoutUntil = 0;
  inspectWatchPage();
});

setInterval(() => {
  if (window.location.pathname.includes('/shorts/')) {
    inspectShortsFeed();
  } else if (window.location.pathname.includes('/watch')) {
    inspectWatchPage();
  }
}, 400);

window.addEventListener('load', () => {
  inspectWatchPage();
});