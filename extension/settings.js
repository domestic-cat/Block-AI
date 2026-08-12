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
            const reported = res.reportedVideos || {};
            const blocked = res.blockedVideos || {};

            if (reported[currentVideoId]) {
                reportBtn.disabled = true;
                reportBtn.textContent = "Reported";
            }

            // Reporting also blocks
            if (blocked[currentVideoId]) {
                blockBtn.disabled = true;
                blockBtn.textContent = "Blocked";
            }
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

function showCreatorSection(channelKey, channelName) {
    currentChannelKey = channelKey;

    creatorDivider.style.display = "block";
    creatorSectionLabel.style.display = "block";
    creatorSectionLabel.textContent = `Creator: ${channelName || formatChannelLabel(channelKey)}`;
    creatorActionRow.style.display = "flex";

    chrome.storage.local.get(["reportedChannels", "blockedChannels"], (res) => {
        const reported = res.reportedChannels || {};
        const blocked = res.blockedChannels || {};

        if (reported[channelKey]) {
            reportCreatorBtn.disabled = true;
            reportCreatorBtn.textContent = "Reported";
        }

        if (blocked[channelKey]) {
            blockCreatorBtn.disabled = true;
            blockCreatorBtn.textContent = "Blocked";
        }
    });
}

reportBtn.addEventListener("click", () => {
    if (!currentVideoId || reportBtn.disabled) return;

    reportBtn.disabled = true;
    reportBtn.textContent = "Reported";
    blockBtn.disabled = true;
    blockBtn.textContent = "Blocked";

    chrome.storage.local.get(["reportedVideos", "blockedVideos"], (res) => {
        const reported = res.reportedVideos || {};
        const blocked = res.blockedVideos || {};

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

        chrome.storage.local.set({ reportedVideos: reported, blockedVideos: blocked });
    });
    chrome.runtime.sendMessage({
        type: "BLOCKAI_SUBMIT_FLAG",
        targetType: "post",
        platform: "youtube",
        nativeId: currentVideoId,
        evidenceText: "Reported via popup while viewing the video",
    });
});

blockBtn.addEventListener("click", () => {
    if (!currentVideoId || blockBtn.disabled) return;

    blockBtn.disabled = true;
    blockBtn.textContent = "Blocked";

    chrome.storage.local.get(["blockedVideos"], (res) => {
        const blocked = res.blockedVideos || {};
        const existing = blocked[currentVideoId] || {};

        let source = "user_block";
        if (existing.source === "badge" || existing.aiLabelText) {
            source = "badge_and_blocked";
        } else if (["user_report", "community", "badge_and_reported"].includes(existing.source)) {
            source = existing.source;
        }

        blocked[currentVideoId] = {
            ...existing,
            isShort: currentVideoIsShort,
            source: source,
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ blockedVideos: blocked });
    });
    // no flag, only block
});

reportCreatorBtn.addEventListener("click", () => {
    if (!currentChannelKey || reportCreatorBtn.disabled) return;

    reportCreatorBtn.disabled = true;
    reportCreatorBtn.textContent = "Reported";
    blockCreatorBtn.disabled = true;
    blockCreatorBtn.textContent = "Blocked";

    chrome.storage.local.get(["reportedChannels", "blockedChannels"], (res) => {
        const reported = res.reportedChannels || {};
        const blocked = res.blockedChannels || {};
        const existing = blocked[currentChannelKey] || {};

        let source = "user_report";
        if (existing.source === "badge") {
            source = "badge_and_reported";
        } else if (existing.source === "community" || existing.source === "badge_and_reported") {
            source = existing.source;
        }

        reported[currentChannelKey] = true;
        blocked[currentChannelKey] = {
            ...existing,
            source,
            reportedAt: Date.now(),
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ reportedChannels: reported, blockedChannels: blocked });
    });
    chrome.runtime.sendMessage({
        type: "BLOCKAI_SUBMIT_FLAG",
        targetType: "creator",
        platform: "youtube",
        nativeId: currentChannelKey,
        evidenceText: "Reported via popup",
    });
});

blockCreatorBtn.addEventListener("click", () => {
    if (!currentChannelKey || blockCreatorBtn.disabled) return;

    blockCreatorBtn.disabled = true;
    blockCreatorBtn.textContent = "Blocked";

    chrome.storage.local.get(["blockedChannels"], (res) => {
        const blocked = res.blockedChannels || {};
        const existing = blocked[currentChannelKey] || {};

        let source = "user_block";
        if (existing.source === "badge") {
            source = "badge_and_blocked";
        } else if (["user_report", "community", "badge_and_reported"].includes(existing.source)) {
            source = existing.source;
        }

        blocked[currentChannelKey] = {
            ...existing,
            source,
            flaggedAt: existing.flaggedAt || Date.now()
        };

        chrome.storage.local.set({ blockedChannels: blocked });
    });
    // no flag, only block
});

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
    const cleaned = raw.replace(/^@/, "");
    if (/^UC[\w-]{22}$/.test(cleaned)) return cleaned; // stable id - keep case
    return cleaned.toLowerCase(); // handle - case-insensitive
}

function formatChannelLabel(channelKey) {
    return /^UC[\w-]{22}$/.test(channelKey) ? channelKey : `@${channelKey}`;
}