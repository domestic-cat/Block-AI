const SELECTOR_MISS_SAMPLE_RATE = 0.05; // report 1 in 20 page loads that hit a miss
// decided once per page load, not on every DOM change
const sampleThisPageLoad = Math.random() < SELECTOR_MISS_SAMPLE_RATE;
let reportedMissThisPage = false;

function setBlocking(enabled) {
    if (enabled) {
        document.documentElement.classList.add("block-ai-enabled");
        hideAIOverviewText();
        checkForMissedOverview();
    } else {
        document.documentElement.classList.remove("block-ai-enabled");
    }
}

// if a heading that looks exactly like the AI Overview is still visible after hideAIOverviewText() ran, 
// the selectors probably failed and are out of date
function checkForMissedOverview() {
    if (reportedMissThisPage) return;
    if (!sampleThisPageLoad) return;

    document.querySelectorAll("h2, div[role='heading']").forEach((h) => {
        if (reportedMissThisPage) return;
        if (h.textContent.trim() !== "AI Overview") return;
        if (typeof h.checkVisibility === "function" ? !h.checkVisibility() : h.offsetParent === null) return;

        reportedMissThisPage = true;
        chrome.runtime.sendMessage({
            type: "BLOCKAI_REPORT_SELECTOR_MISS",
            surface: "google_ai_overview",
            detail: document.documentElement.lang || "unknown",
        });
    });
}

function hideAIOverviewText() {
    // start from the headings instead of testing every div
    document.querySelectorAll("h2").forEach((h2) => {
        if (h2.textContent.trim() !== "AI Overview") return;

        // container > div > h2
        const wrapper = h2.parentElement;
        const el = wrapper?.parentElement;
        if (!el || wrapper.tagName !== "DIV" || el.tagName !== "DIV") return;

        if (
            el.matches('[data-attrid="AIOverview"]') ||
            el.matches('[data-async-type="aiOverview"]') ||
            el.querySelector('[data-mcp="18"], [jsname="N760b"]')
        ) {
            el.style.display = "none";
        }
    });
}

chrome.storage.local.get("googleAiState", ({ googleAiState }) => {
    setBlocking(googleAiState !== "disabled");
});

chrome.storage.onChanged.addListener((changes) => {
    if (changes.googleAiState) {
        setBlocking(changes.googleAiState.newValue !== "disabled");
    }
});

// one scan per frame no matter how many DOM changes come in
let scanScheduled = false;
const observer = new MutationObserver(() => {
    if (scanScheduled || !document.documentElement.classList.contains("block-ai-enabled")) return;
    scanScheduled = true;

    requestAnimationFrame(() => {
        scanScheduled = false;
        if (!document.documentElement.classList.contains("block-ai-enabled")) return;
        hideAIOverviewText();
        checkForMissedOverview();
    });
});

observer.observe(document.documentElement, {
    childList: true,
    subtree: true
});