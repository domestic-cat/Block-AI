const googleToggle = document.getElementById("googleToggle");
const youtubeToggle = document.getElementById("youtubeToggle");
const reportBtn = document.getElementById("reportBtn");
const blockBtn = document.getElementById("blockBtn");
const reportDivider = document.getElementById("reportDivider");
const actionRow = document.getElementById("actionRow");
const videoSectionLabel = document.getElementById("videoSectionLabel");

const reportCreatorBtn = document.getElementById("reportCreatorBtn");
const blockCreatorBtn = document.getElementById("blockCreatorBtn");
const creatorDivider = document.getElementById("creatorDivider");
const creatorActionRow = document.getElementById("creatorActionRow");
const creatorSectionLabel = document.getElementById("creatorSectionLabel");

const UC_ID_RE = /^UC[\w-]{22}$/;

let currentVideoId = null;
let currentVideoIsShort = false;
let currentChannelKey = null;

chrome.storage.local.get(["googleAiState", "youtubeAiState"], (res) => {
    googleToggle.checked = res.googleAiState !== "disabled";
    youtubeToggle.checked = res.youtubeAiState !== "disabled";
});

googleToggle.addEventListener("change", () => {
    chrome.storage.local.set({ googleAiState: googleToggle.checked ? "enabled" : "disabled" });
});

youtubeToggle.addEventListener("change", () => {
    chrome.storage.local.set({ youtubeAiState: youtubeToggle.checked ? "enabled" : "disabled" });
});

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs || !tabs[0] || !tabs[0].url) return;

    const tab = tabs[0];
    currentVideoId = extractVideoId(tab.url);
    currentVideoIsShort = tab.url.includes("/shorts/");

    if (currentVideoId) {
        reportDivider.style.display = "block";
        videoSectionLabel.style.display = "block";
        actionRow.style.display = "flex";

        chrome.storage.local.get(["reportedVideos", "blockedVideos"], (res) => {
            renderVideoButtons(res.reportedVideos || {}, res.blockedVideos || {});
        });
        chrome.tabs.sendMessage(tab.id, { type: "BLOCKAI_RESOLVE_CHANNEL", videoId: currentVideoId }, (res) => {
            if (chrome.runtime.lastError) return; // no content script here, or it's not ready
            if (res?.channelKey) showCreatorSection(res.channelKey, res.channelName);
        });
    } else {
        const channelKey = extractChannelKey(tab.url);
        if (channelKey) showCreatorSection(channelKey, null);
    }
});

// blocks are stored under the UC... id so resolve an @handle before showing the buttons
function showCreatorSection(channelKey, channelName) {
    const label = channelName || formatChannelLabel(channelKey);

    if (UC_ID_RE.test(channelKey)) {
        renderCreatorSection(channelKey, label);
        return;
    }

    chrome.runtime.sendMessage({ type: "BLOCKAI_RESOLVE_CHANNEL_HANDLE", handle: channelKey }, (res) => {
        const resolved = !chrome.runtime.lastError && res?.channelId;
        renderCreatorSection(resolved || channelKey, label); // falls back to the handle
    });
}

function renderCreatorSection(channelKey, label) {
    currentChannelKey = channelKey;

    creatorDivider.style.display = "block";
    creatorSectionLabel.style.display = "block";
    creatorSectionLabel.textContent = `Creator: ${label}`;
    creatorActionRow.style.display = "flex";

    chrome.storage.local.get(["reportedChannels", "blockedChannels"], (res) => {
        renderCreatorButtons(res.reportedChannels || {}, res.blockedChannels || {});
    });
}

// block comes from youtube's AI label (alone or on top of a manual block)
function isAiLabeled(entry) {
    if (!entry) return false;
    return !!entry.aiLabelText || ["badge", "badge_and_reported", "badge_and_blocked"].includes(entry.source);
}

// Reporting also blocks so the GUI should reflect that
function renderVideoButtons(reported, blocked) {
    // AI label is a hard stop, it'd get blocked again next visit anyway so no undo
    if (isAiLabeled(blocked[currentVideoId])) {
        reportBtn.disabled = true;
        reportBtn.textContent = "AI-labeled";
        reportBtn.classList.remove("is-active");
        blockBtn.disabled = true;
        blockBtn.textContent = "Blocked";
        blockBtn.classList.remove("is-active");
        return;
    }

    const isReported = !!reported[currentVideoId];
    const isBlocked = !!blocked[currentVideoId];

    reportBtn.disabled = false;
    reportBtn.textContent = isReported ? "Undo" : "Flag & Block";
    reportBtn.classList.toggle("is-active", isReported);

    if (isReported) {
        blockBtn.disabled = true;
        blockBtn.textContent = "Blocked";
        blockBtn.classList.remove("is-active");
    } else {
        blockBtn.disabled = false;
        blockBtn.textContent = isBlocked ? "Undo" : "Block";
        blockBtn.classList.toggle("is-active", isBlocked);
    }
}

function renderCreatorButtons(reported, blocked) {
    const isReported = !!reported[currentChannelKey];
    const isBlocked = !!blocked[currentChannelKey];

    reportCreatorBtn.disabled = false;
    reportCreatorBtn.textContent = isReported ? "Undo" : "Flag & Block";
    reportCreatorBtn.classList.toggle("is-active", isReported);

    if (isReported) {
        blockCreatorBtn.disabled = true;
        blockCreatorBtn.textContent = "Blocked";
        blockCreatorBtn.classList.remove("is-active");
    } else {
        blockCreatorBtn.disabled = false;
        blockCreatorBtn.textContent = isBlocked ? "Undo" : "Block";
        blockCreatorBtn.classList.toggle("is-active", isBlocked);
    }
}

reportBtn.addEventListener("click", () => {
    if (!currentVideoId || reportBtn.disabled) return;

    chrome.storage.local.get(["reportedVideos", "blockedVideos"], (res) => {
        const reported = res.reportedVideos || {};
        const blocked = res.blockedVideos || {};

        if (reported[currentVideoId]) {
            // Undo. We can't retract a flag already sent to the backend, but this clears
            // your personal report/block state so the video shows again for you.
            delete reported[currentVideoId];
            delete blocked[currentVideoId];
            setAllowed("allowedVideos", currentVideoId, true);
            cancelPendingFlag("post", currentVideoId); // drop it if it's still queued
            chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked }, () => {
                renderVideoButtons(reported, blocked);
            });
            return;
        }

        setAllowed("allowedVideos", currentVideoId, false);
        reported[currentVideoId] = true;

        const existing = blocked[currentVideoId] || {};
        let source = "user_report";
        if (existing.source === "badge" || existing.aiLabelText) {
            source = "badge_and_reported";
        }

        blocked[currentVideoId] = {
            ...existing,
            isShort: currentVideoIsShort,
            source: source,
            reportedAt: Date.now(),
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked }, () => {
            renderVideoButtons(reported, blocked);
        });
        chrome.runtime.sendMessage({
            type: "BLOCKAI_SUBMIT_FLAG",
            targetType: "post",
            platform: "youtube",
            nativeId: currentVideoId,
            evidenceText: "Reported via popup while viewing the video",
        });
    });
});

blockBtn.addEventListener("click", () => {
    if (!currentVideoId || blockBtn.disabled) return;

    chrome.storage.local.get(["blockedVideos", "reportedVideos"], (res) => {
        const blocked = res.blockedVideos || {};
        const reported = res.reportedVideos || {};

        if (blocked[currentVideoId]) {
            delete blocked[currentVideoId];
            setAllowed("allowedVideos", currentVideoId, true);
            chrome.storage.local.set({ blockedVideos: blocked }, () => {
                renderVideoButtons(reported, blocked);
            });
            return;
        }

        setAllowed("allowedVideos", currentVideoId, false);
        blocked[currentVideoId] = {
            isShort: currentVideoIsShort,
            source: "user_block",
            flaggedAt: Date.now()
        };

        chrome.storage.local.set({ blockedVideos: blocked }, () => {
            renderVideoButtons(reported, blocked);
        });
    });
    // no flag, only block
});

// Flagging/blocking a creator by nature also flags/blocks the video 
function reportCurrentVideoAsSideEffect() {
    if (!currentVideoId) return;
    chrome.storage.local.get(["reportedVideos", "blockedVideos"], (res) => {
        const reported = res.reportedVideos || {};
        const blocked = res.blockedVideos || {};
        if (reported[currentVideoId]) return;

        setAllowed("allowedVideos", currentVideoId, false);
        reported[currentVideoId] = true;
        const existing = blocked[currentVideoId] || {};
        let source = "user_report";
        if (existing.source === "badge" || existing.aiLabelText) {
            source = "badge_and_reported";
        }
        blocked[currentVideoId] = {
            ...existing,
            isShort: currentVideoIsShort,
            source,
            reportedAt: Date.now(),
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked }, () => {
            renderVideoButtons(reported, blocked);
        });
        chrome.runtime.sendMessage({
            type: "BLOCKAI_SUBMIT_FLAG",
            targetType: "post",
            platform: "youtube",
            nativeId: currentVideoId,
            evidenceText: "Reported via popup (creator flagged)",
        });
    });
}

function blockCurrentVideoAsSideEffect() {
    if (!currentVideoId) return;
    chrome.storage.local.get(["blockedVideos", "reportedVideos"], (res) => {
        const blocked = res.blockedVideos || {};
        const reported = res.reportedVideos || {};
        if (blocked[currentVideoId] || reported[currentVideoId]) return;

        setAllowed("allowedVideos", currentVideoId, false);
        blocked[currentVideoId] = {
            isShort: currentVideoIsShort,
            source: "user_block",
            flaggedAt: Date.now()
        };

        chrome.storage.local.set({ blockedVideos: blocked }, () => {
            renderVideoButtons(reported, blocked);
        });
    });
    // no flag, only block
}

reportCreatorBtn.addEventListener("click", () => {
    if (!currentChannelKey || reportCreatorBtn.disabled) return;

    chrome.storage.local.get(["reportedChannels", "blockedChannels"], (res) => {
        const reported = res.reportedChannels || {};
        const blocked = res.blockedChannels || {};

        if (reported[currentChannelKey]) {
            delete reported[currentChannelKey];
            delete blocked[currentChannelKey];
            setAllowed("allowedChannels", currentChannelKey, true);
            cancelPendingFlag("creator", currentChannelKey); // drop it if it's still queued
            chrome.storage.local.set({ reportedChannels: reported, blockedChannels: blocked }, () => {
                renderCreatorButtons(reported, blocked);
            });
            return;
        }

        const existing = blocked[currentChannelKey] || {};
        let source = "user_report";
        if (existing.source === "badge") {
            source = "badge_and_reported";
        }

        setAllowed("allowedChannels", currentChannelKey, false);
        reported[currentChannelKey] = true;
        blocked[currentChannelKey] = {
            ...existing,
            source,
            reportedAt: Date.now(),
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ reportedChannels: reported, blockedChannels: blocked }, () => {
            renderCreatorButtons(reported, blocked);
        });
        chrome.runtime.sendMessage({
            type: "BLOCKAI_SUBMIT_FLAG",
            targetType: "creator",
            platform: "youtube",
            nativeId: currentChannelKey,
            evidenceText: "Reported via popup",
        });
        reportCurrentVideoAsSideEffect();
    });
});

blockCreatorBtn.addEventListener("click", () => {
    if (!currentChannelKey || blockCreatorBtn.disabled) return;

    chrome.storage.local.get(["blockedChannels", "reportedChannels"], (res) => {
        const blocked = res.blockedChannels || {};
        const reported = res.reportedChannels || {};

        if (blocked[currentChannelKey]) {
            delete blocked[currentChannelKey];
            setAllowed("allowedChannels", currentChannelKey, true);
            chrome.storage.local.set({ blockedChannels: blocked }, () => {
                renderCreatorButtons(reported, blocked);
            });
            return;
        }

        setAllowed("allowedChannels", currentChannelKey, false);
        blocked[currentChannelKey] = {
            source: "user_block",
            flaggedAt: Date.now()
        };

        chrome.storage.local.set({ blockedChannels: blocked }, () => {
            renderCreatorButtons(reported, blocked);
        });
        blockCurrentVideoAsSideEffect();
    });
    // no flag, only block
});

// Undo = show me this again. remember it so a community verdict doesn't re-hide it
// (an AI label still blocks it)
function setAllowed(mapName, id, isAllowed) {
    chrome.storage.local.get([mapName], (res) => {
        const map = res[mapName] || {};
        if (isAllowed) {
            map[id] = Date.now();
        } else if (Object.hasOwn(map, id)) {
            delete map[id];
        } else {
            return; // nothing to change
        }
        chrome.storage.local.set({ [mapName]: map });
    });
}

function cancelPendingFlag(targetType, nativeId) {
    chrome.runtime.sendMessage({ type: "BLOCKAI_CANCEL_FLAG", targetType, platform: "youtube", nativeId });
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
// same helper in background.js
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
    if (UC_ID_RE.test(cleaned)) return cleaned; // stable id - keep case
    // non-Latin handles come percent-encoded, decode so they don't get encoded twice
    try {
        cleaned = decodeURIComponent(cleaned);
    } catch (e) {
        // leave it
    }
    return cleaned.toLowerCase(); // handle - case-insensitive
}

function formatChannelLabel(channelKey) {
    return /^UC[\w-]{22}$/.test(channelKey) ? channelKey : `@${channelKey}`;
}