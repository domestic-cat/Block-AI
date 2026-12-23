// test helpers: a fake chrome.* API for the extension scripts and a fake D1 (in-memory sqlite) for the worker
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
export const UC = (letter) => "UC" + letter.repeat(22); // a well-formed channel id

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const quietConsole = { log() {}, warn() {}, error() {} };

export function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

// async like the real thing, that delay is what lets overlapping get/set pairs overwrite each other
export function fakeChrome(store = {}) {
  const changeListeners = [];
  const messageListeners = [];
  const sent = [];

  const get = (keys, callback) => {
    const result = wait(1).then(() => {
      const out = {};
      if (keys == null) Object.assign(out, clone(store));
      else if (typeof keys === "string") { if (keys in store) out[keys] = clone(store[keys]); }
      else if (Array.isArray(keys)) { for (const key of keys) if (key in store) out[key] = clone(store[key]); }
      else for (const key of Object.keys(keys)) out[key] = key in store ? clone(store[key]) : keys[key];
      return out;
    });
    if (!callback) return result;
    result.then(callback);
  };

  const set = (items, callback) => {
    const snapshot = clone(items);
    const result = wait(1).then(() => {
      const changes = {};
      for (const key of Object.keys(snapshot)) {
        changes[key] = { oldValue: clone(store[key]), newValue: clone(snapshot[key]) };
        store[key] = snapshot[key];
      }
      for (const listener of changeListeners) listener(changes, "local");
    });
    if (!callback) return result;
    result.then(callback);
  };

  const remove = (keys, callback) => {
    const result = wait(1).then(() => {
      const changes = {};
      for (const key of [].concat(keys)) {
        if (!(key in store)) continue;
        changes[key] = { oldValue: clone(store[key]) };
        delete store[key];
      }
      if (Object.keys(changes).length > 0) for (const listener of changeListeners) listener(changes, "local");
    });
    if (!callback) return result;
    result.then(callback);
  };

  const chrome = {
    storage: { local: { get, set, remove }, onChanged: { addListener: (fn) => changeListeners.push(fn) } },
    alarms: { get: (name, callback) => callback && callback(undefined), create() {}, onAlarm: { addListener() {} } },
    contextMenus: { removeAll: (callback) => callback && callback(), create() {}, onClicked: { addListener() {} } },
    tabs: { sendMessage: async () => ({}), query() {} },
    runtime: {
      lastError: undefined,
      onSend: null, // tests set this to answer messages like the background script would
      onInstalled: { addListener() {} },
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      sendMessage(message, callback) {
        sent.push(message);
        const reply = chrome.runtime.onSend ? chrome.runtime.onSend(message) : undefined;
        if (callback) Promise.resolve(reply).then(callback);
      },
    },
  };

  return { chrome, store, sent, messageListeners };
}

// runs one of the extension scripts in its own sandbox with the given globals
export function loadExtensionScript(file, globals) {
  const context = vm.createContext({ console: quietConsole, setTimeout, clearTimeout, URL, URLSearchParams, AbortSignal, ...globals });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "extension", file), "utf8"), context, { filename: file });
  return context;
}

// fresh worker instance every call so in-memory state doesn't leak between tests
let workerLoads = 0;
export async function loadWorker() {
  const source = fs.readFileSync(path.join(ROOT, "worker/src/index.js"), "utf8") + `\n// instance ${++workerLoads}`;
  const module = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
  return module.default;
}

// same schema as the real db: data.sql then each migration in order
export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const schema = ["data.sql", ...fs.readdirSync(path.join(ROOT, "worker/migrations")).sort().map((f) => "migrations/" + f)];
  for (const file of schema) db.exec(fs.readFileSync(path.join(ROOT, "worker", file), "utf8"));

  const statement = (sql, args = []) => ({
    bind: (...bound) => statement(sql, bound),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  const binding = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      const results = [];
      for (const s of statements) results.push(await s.run());
      return results;
    },
  };
  return { db, binding };
}
