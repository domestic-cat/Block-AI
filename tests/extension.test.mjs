import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { fakeChrome, jsonResponse, loadExtensionScript, wait, UC } from "./helpers.mjs";

// ---------- background.js ----------

function loadBackground({ store = {}, fetch = async () => jsonResponse(503, {}) } = {}) {
  const fake = fakeChrome(store);
  const context = loadExtensionScript("background.js", { chrome: fake.chrome, fetch, crypto: globalThis.crypto });
  const send = (message) => new Promise((resolve) => fake.messageListeners[0](message, {}, resolve));
  return { ...fake, send, run: (code) => vm.runInContext(code, context) };
}

const flagMessage = (targetType, nativeId) => ({
  type: "BLOCKAI_SUBMIT_FLAG", targetType, platform: "youtube", nativeId, evidenceText: "AI label on the page",
});
const queuedFlags = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: "flag-" + i, targetType: "post", platform: "youtube", nativeId: "video" + i,
    evidenceText: "looks generated", queuedAt: Date.now(),
  }));

// fake backend: records each batch, answers from a list of canned responses
function fakeBackend(...responses) {
  const batches = [];
  const fetch = async (url, init) => {
    batches.push(JSON.parse(init.body).flags);
    return responses[batches.length - 1] ?? jsonResponse(200, { ok: true });
  };
  return { batches, fetch };
}

// fake channel page. decoy id comes first on purpose, the real one is in the canonical link
function fakeYouTube(channelId, { canonical = true, externalId = true } = {}) {
  const requested = [];
  const fetch = async (url, init) => {
    assert.ok(init?.signal, "the lookup must carry a timeout");
    requested.push(url);
    const html = `<html>{"channelId":"${UC("z")}"}` +
      (canonical ? `<link rel="canonical" href="https://www.youtube.com/channel/${channelId}">` : "") +
      (externalId ? `{"externalId":"${channelId}"}` : "") + `</html>`;
    return { ok: true, status: 200, text: async () => html };
  };
  return { requested, fetch };
}

test("two flags queued back to back are both kept", async () => {
  const bg = loadBackground();
  await Promise.all([bg.send(flagMessage("post", "video1")), bg.send(flagMessage("creator", UC("a")))]);
  assert.deepEqual(bg.store.pendingFlags.map((f) => f.nativeId), ["video1", UC("a")]);
});

test("the same target is not queued twice", async () => {
  const bg = loadBackground();
  await bg.send(flagMessage("post", "video1"));
  await bg.send(flagMessage("post", "video1"));
  assert.equal(bg.store.pendingFlags.length, 1);
});

test("Undo takes back a flag that hasn't been sent yet", async () => {
  const bg = loadBackground();
  await bg.send(flagMessage("post", "video1"));
  await bg.send(flagMessage("post", "video2"));
  await bg.send({ type: "BLOCKAI_CANCEL_FLAG", targetType: "post", platform: "youtube", nativeId: "video1" });
  assert.deepEqual(bg.store.pendingFlags.map((f) => f.nativeId), ["video2"]);
});

test("a flush never sends more flags than the backend allows per hour", async () => {
  const backend = fakeBackend();
  const bg = loadBackground({ store: { pendingFlags: queuedFlags(30) }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.equal(backend.batches.length, 1);
  assert.equal(backend.batches[0].length, 20);
  assert.equal(bg.store.pendingFlags.length, 10);
});

test("when the backend takes only part of a batch, the rest stays queued", async () => {
  const backend = fakeBackend(jsonResponse(200, { ok: true, accepted: 5 }));
  const bg = loadBackground({ store: { pendingFlags: queuedFlags(30) }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.equal(bg.store.pendingFlags.length, 25);
  assert.equal(bg.store.pendingFlags[0].nativeId, "video5");
});

test("a rate-limit reply that leaves some room is retried with a batch that fits", async () => {
  const backend = fakeBackend(jsonResponse(429, { error: "rate limited", currentCount: 15, limit: 20 }));
  const bg = loadBackground({ store: { pendingFlags: queuedFlags(30) }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.deepEqual(backend.batches.map((b) => b.length), [20, 5]);
  assert.equal(bg.store.pendingFlags.length, 25);
});

test("a rate-limit reply with no room left keeps the queue for later", async () => {
  const backend = fakeBackend(jsonResponse(429, { error: "rate limited", currentCount: 20, limit: 20 }));
  const bg = loadBackground({ store: { pendingFlags: queuedFlags(30) }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.equal(backend.batches.length, 1);
  assert.equal(bg.store.pendingFlags.length, 30);
});

test("a batch the backend calls invalid is dropped so it can't block the queue", async () => {
  const backend = fakeBackend(jsonResponse(400, { error: "bad targetType in batch" }));
  const bg = loadBackground({ store: { pendingFlags: queuedFlags(30) }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.equal(bg.store.pendingFlags.length, 10);
});

test("a flag that could never be accepted is removed before sending", async () => {
  const backend = fakeBackend();
  const broken = { id: "broken", targetType: "post", platform: "youtube", nativeId: "video-x", evidenceText: "", queuedAt: Date.now() };
  const bg = loadBackground({ store: { pendingFlags: [broken, ...queuedFlags(2)] }, fetch: backend.fetch });
  await bg.run("flushPendingFlags()");
  assert.deepEqual(backend.batches[0].map((f) => f.nativeId), ["video0", "video1"]);
  assert.equal(bg.store.pendingFlags.length, 0);
});

test("a creator flagged by @handle is queued under the channel's UC id", async () => {
  const youtube = fakeYouTube(UC("a"));
  const bg = loadBackground({ fetch: youtube.fetch });
  await bg.send(flagMessage("creator", "somecreator"));
  assert.equal(bg.store.pendingFlags[0].nativeId, UC("a"));
  assert.equal(bg.store.channelIdsByHandle.somecreator, UC("a"));
});

test("blocking a creator from an @handle link stores the block under the UC id", async () => {
  const youtube = fakeYouTube(UC("a"));
  const bg = loadBackground({ fetch: youtube.fetch });
  await bg.run(`handleBlockCreatorClick({ linkUrl: "https://www.youtube.com/@SomeCreator" }, null)`);
  await wait();
  assert.deepEqual(Object.keys(bg.store.blockedChannels), [UC("a")]);
  assert.equal(bg.store.blockedChannels[UC("a")].source, "user_block");
});

test("a creator an older version stored under their @handle is moved to the UC id", async () => {
  const youtube = fakeYouTube(UC("a"));
  const store = {
    blockedChannels: { somecreator: { source: "user_report", flaggedAt: 5 } },
    reportedChannels: { somecreator: true },
  };
  const bg = loadBackground({ store, fetch: youtube.fetch });
  await bg.run("migrateHandleKeyedChannels()");
  assert.deepEqual(bg.store.blockedChannels, { [UC("a")]: { source: "user_report", flaggedAt: 5 } });
  assert.deepEqual(bg.store.reportedChannels, { [UC("a")]: true });
});

test("without a canonical link the page's externalId is used, never another channel's id", async () => {
  const withExternalId = loadBackground({ fetch: fakeYouTube(UC("a"), { canonical: false }).fetch });
  assert.equal(await withExternalId.run(`toCanonicalChannelKey("somecreator")`), UC("a"));

  // only another channel's id on the page, better unresolved than wrong
  const decoyOnly = loadBackground({ fetch: fakeYouTube(UC("a"), { canonical: false, externalId: false }).fetch });
  assert.equal(await decoyOnly.run(`toCanonicalChannelKey("somecreator")`), "somecreator");
});

test("the old handle cache, which may hold wrong channels, is discarded and never used", async () => {
  const store = {
    channelHandleResolutions: { somecreator: UC("z") },
    blockedChannels: { somecreator: { source: "user_block", flaggedAt: 5 } },
  };
  const bg = loadBackground({ store, fetch: fakeYouTube(UC("a")).fetch });
  await bg.run("migrateHandleKeyedChannels()");
  assert.equal(bg.store.channelHandleResolutions, undefined);
  assert.deepEqual(Object.keys(bg.store.blockedChannels), [UC("a")]);
});

test("a handle that can't be resolved is kept as it is", async () => {
  const store = { blockedChannels: { somecreator: { source: "user_block", flaggedAt: 5 } } };
  const bg = loadBackground({ store }); // every fetch fails
  await bg.run("migrateHandleKeyedChannels()");
  assert.deepEqual(Object.keys(bg.store.blockedChannels), ["somecreator"]);
});

test("a non-Latin handle is looked up without being encoded twice", async () => {
  const youtube = fakeYouTube(UC("a"));
  const bg = loadBackground({ fetch: youtube.fetch });
  assert.equal(bg.run(`extractChannelKey("https://www.youtube.com/@日本")`), "日本");
  await bg.run(`toCanonicalChannelKey(extractChannelKey("https://www.youtube.com/@日本"))`);
  assert.deepEqual(youtube.requested, ["https://www.youtube.com/@%E6%97%A5%E6%9C%AC"]);
});

// verdict lookups
function verdictBackend({ batch = true } = {}) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    requests.push(`${init.method || "GET"} ${pathname}`);
    const verdictFor = (nativeId) => ({ status: nativeId.startsWith("bad") ? "published" : "below_quorum", source: "community" });
    if (pathname === "/verdicts") {
      if (!batch) return jsonResponse(404, { error: "not found" });
      const { targets } = JSON.parse(init.body);
      // reversed on purpose, the extension shouldn't rely on reply order
      return jsonResponse(200, { verdicts: targets.map((t) => ({ ...t, ...verdictFor(t.nativeId) })).reverse() });
    }
    if (pathname === "/verdict") return jsonResponse(200, verdictFor(searchParams.get("nativeId")));
    return jsonResponse(404, {});
  };
  return { requests, fetch };
}
const checkMessage = (...ids) => ({ type: "BLOCKAI_CHECK_VERDICTS", platform: "youtube", targets: ids.map((nativeId) => ({ targetType: "post", nativeId })) });

test("a batch of verdicts costs one request and each answer lands on the right video", async () => {
  const backend = verdictBackend();
  const bg = loadBackground({ fetch: backend.fetch });
  const { verdicts } = await bg.send(checkMessage("good1", "bad1", "good2"));
  assert.deepEqual(verdicts.map((v) => v.status), ["below_quorum", "published", "below_quorum"]);
  assert.deepEqual(backend.requests, ["POST /verdicts"]);
});

test("'not blocked' answers are reused for a while instead of being asked for again", async () => {
  const backend = verdictBackend();
  const bg = loadBackground({ fetch: backend.fetch });
  await bg.send(checkMessage("good1", "good2"));
  const { verdicts } = await bg.send(checkMessage("good2", "good1", "new1"));
  assert.deepEqual(verdicts.map((v) => v.status), ["below_quorum", "below_quorum", "below_quorum"]);
  assert.equal(backend.requests.length, 2);

  await bg.send(checkMessage("good1", "good2", "new1")); // all known by now
  assert.equal(backend.requests.length, 2);
});

test("a 'blocked' answer is always asked for fresh, so a withdrawn verdict is noticed", async () => {
  const backend = verdictBackend();
  const bg = loadBackground({ fetch: backend.fetch });
  await bg.send(checkMessage("bad1"));
  await bg.send(checkMessage("bad1"));
  assert.equal(backend.requests.length, 2);
});

test("a backend without the batch endpoint is asked one video at a time instead", async () => {
  const backend = verdictBackend({ batch: false });
  const bg = loadBackground({ fetch: backend.fetch });
  const { verdicts } = await bg.send(checkMessage("good1", "bad1"));
  assert.deepEqual(verdicts.map((v) => v.status), ["below_quorum", "published"]);
  assert.deepEqual(backend.requests, ["POST /verdicts", "GET /verdict", "GET /verdict"]);

  await bg.send(checkMessage("good3"));
  assert.deepEqual(backend.requests.slice(3), ["GET /verdict"], "it should not keep retrying the missing endpoint");
});

test("an unreachable backend gives no answer and nothing is remembered", async () => {
  let online = false;
  const backend = verdictBackend();
  const bg = loadBackground({ fetch: async (...args) => { if (!online) throw new Error("offline"); return backend.fetch(...args); } });
  assert.deepEqual((await bg.send(checkMessage("bad1"))).verdicts, [null]);
  online = true;
  assert.equal((await bg.send(checkMessage("bad1"))).verdicts[0].status, "published");
});

// ---------- youtube_main.js (runs inside the YouTube page) ----------

function loadMainWorld({ url, initialPlayerResponse, livePlayerResponse, owner, renderedVideoId, badgeInsideCard = false }) {
  const posted = [];
  const badge = { getAttribute: () => "AI: Content was made with AI", closest: () => (badgeInsideCard ? {} : null) };
  const ownerLink = owner ? { textContent: owner.name, getAttribute: () => owner.href } : null;
  const document = {
    addEventListener() {},
    getElementById: (id) => (id === "movie_player" && livePlayerResponse ? { getPlayerResponse: () => livePlayerResponse } : null),
    querySelector: (selector) => {
      if (selector === "ytd-watch-flexy") return renderedVideoId ? { getAttribute: () => renderedVideoId } : null;
      if (selector.includes("ytd-channel-name")) return ownerLink;
      return null;
    },
    querySelectorAll: (selector) => (selector.includes("aria-label") ? [badge] : []),
  };
  const globals = {
    document, location: new URL(url), ytInitialPlayerResponse: initialPlayerResponse,
    setInterval() {}, addEventListener() {}, postMessage: (message) => posted.push(message),
  };
  globals.window = globals;
  const context = loadExtensionScript("youtube_main.js", globals);
  vm.runInContext("for (let i = 0; i < 4; i++) inspectWatchPage()", context);
  return posted.filter((m) => m.type === "BLOCK_AI_INSPECTION_RESULT").map((m) => m.detail);
}

const playerResponse = (videoId, channelId, author) => ({ videoDetails: { videoId, channelId, author } });
const watchUrl = "https://www.youtube.com/watch?v=videoB";
const creatorB = { name: "Creator B", href: "/@creatorb" };

test("player data left over from the previous video is not used for the creator", () => {
  const [result] = loadMainWorld({
    url: watchUrl,
    initialPlayerResponse: playerResponse("videoA", UC("a"), "Creator A"),
    owner: creatorB,
  });
  assert.equal(result.videoId, "videoB");
  assert.equal(result.channelId, "creatorb");
  assert.equal(result.channelName, "Creator B");
});

test("player data that names the current video is used", () => {
  const [result] = loadMainWorld({
    url: watchUrl,
    initialPlayerResponse: playerResponse("videoB", UC("b"), "Creator B"),
    owner: creatorB,
  });
  assert.equal(result.channelId, UC("b"));
});

test("the live player is preferred when the page-load data is stale", () => {
  const [result] = loadMainWorld({
    url: watchUrl,
    initialPlayerResponse: playerResponse("videoA", UC("a"), "Creator A"),
    livePlayerResponse: playerResponse("videoB", UC("b"), "Creator B"),
    owner: creatorB,
  });
  assert.equal(result.channelId, UC("b"));
});

test("an AI label still on screen from the previous video is not pinned on the new one", () => {
  // url already says videoB but the page still shows videoA (owner + AI label)
  const results = loadMainWorld({
    url: watchUrl,
    initialPlayerResponse: playerResponse("videoA", UC("a"), "Creator A"),
    livePlayerResponse: playerResponse("videoB", UC("b"), "Creator B"),
    owner: { name: "Creator A", href: "/@creatora" },
    renderedVideoId: "videoA",
  });
  assert.equal(results.length, 0);
});

test("once the page has caught up, the label is read and the creator is the right one", () => {
  const [result] = loadMainWorld({
    url: watchUrl,
    initialPlayerResponse: playerResponse("videoA", UC("a"), "Creator A"),
    livePlayerResponse: playerResponse("videoB", UC("b"), "Creator B"),
    owner: creatorB,
    renderedVideoId: "videoB",
  });
  assert.equal(result.videoId, "videoB");
  assert.equal(result.channelId, UC("b"));
});

test("an AI label inside a recommendation card doesn't mark the video being watched", () => {
  const results = loadMainWorld({ url: watchUrl, owner: creatorB, badgeInsideCard: true });
  assert.equal(results.length, 0);
});

// ---------- youtube_isolated.js (the content script) ----------

async function loadIsolated({ store = {}, onSend } = {}) {
  const fake = fakeChrome(store);
  fake.chrome.runtime.onSend = onSend ?? null;
  const listeners = {};
  const document = { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, body: {} };
  const globals = {
    chrome: fake.chrome, document, location: { pathname: "/", search: "" },
    MutationObserver: class { observe() {} },
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
  };
  globals.window = globals;
  const context = loadExtensionScript("youtube_isolated.js", globals);
  await wait(); // let it read its settings from storage

  const post = (data) => listeners.message.forEach((fn) => fn({ source: globals, data }));
  const sentOfType = (type) => fake.sent.filter((m) => m.type === type);
  return { ...fake, post, sentOfType, run: (code) => vm.runInContext(code, context) };
}

const verdictReply = (status) => (message) =>
  message.type === "BLOCKAI_CHECK_VERDICTS" ? { verdicts: message.targets.map(() => (status ? { status } : null)) } : undefined;
const settle = () => wait(400); // verdict checks go out in batches a moment after they're queued
const verdictsAsked = (page) =>
  page.sentOfType("BLOCKAI_CHECK_VERDICTS").flatMap((m) => m.targets.map((t) => `${t.targetType}:${t.nativeId}`));
const DAY = 24 * 60 * 60 * 1000;

test("an AI label blocks and flags the creator under the UC id even when only the @handle is known", async () => {
  const page = await loadIsolated({
    onSend: (message) => (message.type === "BLOCKAI_RESOLVE_CHANNEL_HANDLE" ? { channelId: UC("a") } : undefined),
  });
  page.post({
    type: "BLOCK_AI_INSPECTION_RESULT",
    detail: { videoId: "video1", channelId: "somecreator", channelName: "Some Creator", isAI: true, aiLabelText: "AI: Content was made with AI", isShort: false },
  });
  await wait();

  assert.equal(page.store.blockedVideos.video1.source, "badge");
  assert.deepEqual(Object.keys(page.store.blockedChannels), [UC("a")]);
  const creatorFlags = page.sentOfType("BLOCKAI_SUBMIT_FLAG").filter((m) => m.targetType === "creator");
  assert.deepEqual(creatorFlags.map((m) => m.nativeId), [UC("a")]);
});

test("an AI label still overrides a manual block (the label is a hard stop)", async () => {
  const page = await loadIsolated({ store: { blockedVideos: { video1: { source: "user_block", flaggedAt: 1 } } } });
  page.post({
    type: "BLOCK_AI_INSPECTION_RESULT",
    detail: { videoId: "video1", channelId: UC("a"), isAI: true, aiLabelText: "AI: Content was made with AI", isShort: false },
  });
  await wait();
  assert.equal(page.store.blockedVideos.video1.source, "badge");
});

test("a published community verdict blocks a video", async () => {
  const page = await loadIsolated({ onSend: verdictReply("published") });
  page.run(`queueVerdictCheck("post", "video1")`);
  await settle();
  assert.equal(page.store.blockedVideos.video1.source, "community");
});

test("Undo sticks: a community verdict doesn't re-block what the user un-blocked", async () => {
  const page = await loadIsolated({ store: { allowedVideos: { video1: 1 }, allowedChannels: { [UC("a")]: 1 } }, onSend: verdictReply("published") });
  page.run(`queueVerdictCheck("post", "video1")`);
  page.run(`queueVerdictCheck("creator", "${UC("a")}")`);
  await settle();
  assert.equal(verdictsAsked(page).length, 0);
  assert.equal(page.store.blockedVideos, undefined);
  assert.equal(page.store.blockedChannels, undefined);
});

test("a cleared verdict lifts a community block at its daily re-check", async () => {
  const store = {
    blockedVideos: { video1: { source: "community", flaggedAt: Date.now() - 2 * DAY } },
    blockedChannels: { [UC("a")]: { source: "community", flaggedAt: Date.now() - 2 * DAY } },
  };
  const page = await loadIsolated({ store, onSend: verdictReply("cleared") });
  page.run(`queueVerdictCheck("post", "video1")`);
  page.run(`queueVerdictCheck("creator", "${UC("a")}")`);
  await settle();
  assert.deepEqual(page.store.blockedVideos, {});
  assert.deepEqual(page.store.blockedChannels, {});
});

test("a community block that still stands is kept and not re-checked again that day", async () => {
  const store = { blockedVideos: { video1: { source: "community", flaggedAt: Date.now() - 2 * DAY } } };
  const page = await loadIsolated({ store, onSend: verdictReply("published") });
  page.run(`queueVerdictCheck("post", "video1")`);
  await settle();
  assert.equal(page.store.blockedVideos.video1.source, "community");
  assert.ok(page.store.blockedVideos.video1.checkedAt > Date.now() - 60 * 1000);

  const fresh = await loadIsolated({ store: page.store, onSend: verdictReply("cleared") });
  fresh.run(`queueVerdictCheck("post", "video1")`);
  await settle();
  assert.equal(verdictsAsked(fresh).length, 0);
});

test("an unreachable backend doesn't lift a community block", async () => {
  const store = { blockedVideos: { video1: { source: "community", flaggedAt: Date.now() - 2 * DAY } } };
  const page = await loadIsolated({ store, onSend: verdictReply(null) });
  page.run(`queueVerdictCheck("post", "video1")`);
  await settle();
  assert.equal(page.store.blockedVideos.video1.source, "community");
});

test("a cleared verdict leaves manual and AI-label blocks alone", async () => {
  const store = { blockedVideos: { mine: { source: "user_block", flaggedAt: 1 }, labelled: { source: "badge", flaggedAt: 1 } } };
  const page = await loadIsolated({ store, onSend: verdictReply("cleared") });
  page.run(`queueVerdictCheck("post", "mine")`);
  page.run(`queueVerdictCheck("post", "labelled")`);
  await settle();
  assert.deepEqual(Object.keys(page.store.blockedVideos), ["mine", "labelled"]);
});

test("a block removed elsewhere (Undo in the popup) isn't re-requested on this page", async () => {
  const store = { blockedVideos: { video1: { source: "community", flaggedAt: Date.now() } } };
  const page = await loadIsolated({ store, onSend: verdictReply("published") });
  await page.chrome.storage.local.set({ blockedVideos: {} }); // what the popup's Undo does
  page.run(`queueVerdictCheck("post", "video1")`);
  await settle();
  assert.equal(verdictsAsked(page).length, 0);
  assert.deepEqual(page.store.blockedVideos, {});
});

test("the Shorts player asks for a community verdict on each new Short", async () => {
  const page = await loadIsolated({ onSend: verdictReply("below_quorum") });
  page.post({ type: "BLOCK_AI_PAGE_CONTEXT", detail: { videoId: "short1", channelId: null, channelName: null } });
  page.post({ type: "BLOCK_AI_PAGE_CONTEXT", detail: { videoId: "short2", channelId: UC("a"), channelName: "Creator" } });
  await settle();
  assert.deepEqual(verdictsAsked(page), ["post:short1", "post:short2", `creator:${UC("a")}`]);
  assert.equal(page.sentOfType("BLOCKAI_CHECK_VERDICTS").length, 1, "all three should travel in one request");
});

// ---------- settings.js (the popup) ----------

async function loadPopup({ url, store = {}, onSend }) {
  const fake = fakeChrome(store);
  fake.chrome.runtime.onSend = onSend ?? null;
  fake.chrome.tabs = {
    query: (query, callback) => callback([{ id: 1, url }]),
    sendMessage: (tabId, message, callback) => callback && callback(undefined),
  };

  const elements = {};
  const getElementById = (id) => (elements[id] ??= {
    style: {}, textContent: "", disabled: false, checked: false, handlers: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { this.handlers[type] = fn; },
  });
  loadExtensionScript("settings.js", { chrome: fake.chrome, document: { getElementById } });
  await wait();

  const click = async (id) => { elements[id].handlers.click(); await wait(); };
  const sentOfType = (type) => fake.sent.filter((m) => m.type === type);
  return { ...fake, elements, click, sentOfType };
}

test("the popup blocks a creator from their @handle page under the UC id", async () => {
  const popup = await loadPopup({
    url: "https://www.youtube.com/@SomeCreator",
    onSend: (message) => (message.type === "BLOCKAI_RESOLVE_CHANNEL_HANDLE" ? { channelId: UC("a") } : undefined),
  });
  assert.equal(popup.elements.creatorSectionLabel.textContent, "Creator: @somecreator");

  await popup.click("blockCreatorBtn");
  assert.deepEqual(Object.keys(popup.store.blockedChannels), [UC("a")]);
});

test("Undo in the popup un-blocks a video and remembers that choice until it's blocked again", async () => {
  const popup = await loadPopup({
    url: "https://www.youtube.com/watch?v=video1",
    store: { blockedVideos: { video1: { source: "community", flaggedAt: 1 } } },
  });
  assert.equal(popup.elements.blockBtn.textContent, "Undo");

  await popup.click("blockBtn");
  assert.deepEqual(popup.store.blockedVideos, {});
  assert.ok(popup.store.allowedVideos.video1 > 0);

  await popup.click("blockBtn");
  assert.equal(popup.store.blockedVideos.video1.source, "user_block");
  assert.deepEqual(popup.store.allowedVideos, {});
});

test("undoing a report in the popup also takes back the flag", async () => {
  const popup = await loadPopup({ url: "https://www.youtube.com/watch?v=video1" });
  await popup.click("reportBtn");
  assert.equal(popup.store.blockedVideos.video1.source, "user_report");
  assert.deepEqual(popup.sentOfType("BLOCKAI_SUBMIT_FLAG").map((m) => m.nativeId), ["video1"]);

  await popup.click("reportBtn");
  assert.deepEqual(popup.store.blockedVideos, {});
  assert.deepEqual(popup.store.reportedVideos, {});
  assert.ok(popup.store.allowedVideos.video1 > 0);
  assert.deepEqual(popup.sentOfType("BLOCKAI_CANCEL_FLAG").map((m) => m.nativeId), ["video1"]);
});

test("an AI-labeled video can't be undone from the popup", async () => {
  const labelled = { source: "badge", aiLabelText: "AI: Content was made with AI", flaggedAt: 1 };
  const popup = await loadPopup({
    url: "https://www.youtube.com/watch?v=video1",
    store: { blockedVideos: { video1: labelled }, reportedVideos: { video1: true } },
  });
  assert.equal(popup.elements.reportBtn.textContent, "AI-labeled");
  assert.equal(popup.elements.reportBtn.disabled, true);
  assert.equal(popup.elements.blockBtn.disabled, true);

  await popup.click("reportBtn");
  await popup.click("blockBtn");
  assert.deepEqual(popup.store.blockedVideos, { video1: labelled });
  assert.equal(popup.store.allowedVideos, undefined);
});
