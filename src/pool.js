import { createHash } from "node:crypto";
import { HiyoError, numericID, secret } from "./api.js";

const TTL = 45_000;
const POOL_LIMIT = 6;
const CACHE_LIMIT = 64;
export const fingerprint = (value) =>
  createHash("sha256").update(value).digest("hex");

export function selectedIDs(value) {
  if (typeof value !== "string" || value.length > 120) return [];
  const ids = value
    .trim()
    .split(/\s*[,，]\s*/u)
    .map(numericID);
  return ids.length <= POOL_LIMIT &&
    ids.every(Boolean) &&
    new Set(ids).size === ids.length
    ? ids
    : [];
}

export function availableKeyIDs(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row?.status === "active")
    .filter((row) => {
      if (!row.expires_at) return true;
      const expires = Date.parse(row.expires_at);
      return Number.isFinite(expires) && expires > now;
    })
    .map((row) => numericID(row.id))
    .filter(Boolean);
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new HiyoError("Hiyo 查询已取消"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

export function createPool(api, now) {
  const cache = new Map();

  async function keyCatalog(id, key) {
    try {
      const models = await api.models(key);
      if (models.size) return { id, key, models, status: "ready" };
      return { id, status: "no-models" };
    } catch (error) {
      return {
        id,
        status: "unavailable",
        code: error instanceof HiyoError ? error.status : 0,
      };
    }
  }

  async function consoleCatalog(access, id) {
    try {
      const detail = await api.key(access, id);
      if (numericID(detail?.id) !== id) return { id, status: "unavailable" };
      if (detail.status !== "active") return { id, status: "inactive" };
      if (detail.expires_at && Date.parse(detail.expires_at) <= now())
        return { id, status: "inactive" };
      const key = secret(detail.key);
      if (!key || /\*|…/.test(key)) return { id, status: "masked" };
      return await keyCatalog(id, key);
    } catch (error) {
      if (error?.signIn === "expired") throw error;
      return { id, status: "unavailable" };
    }
  }

  async function resolve(auth, cacheId) {
    if (auth.type === "api") {
      return {
        rows: [await keyCatalog("local", auth.key)],
        cacheId,
        availableCount: 1,
        selectedCount: 1,
        auto: false,
      };
    }
    let ids;
    let availableCount;
    const auto = auth.keyMode === "auto";
    if (auto) {
      const inventory = await api.keys(auth.access);
      ids = availableKeyIDs(inventory.items, now());
      availableCount = ids.length;
      ids = ids.slice(0, POOL_LIMIT);
    } else {
      ids = selectedIDs(auth.keyIDs);
      availableCount = ids.length;
    }
    const rows = await Promise.all(
      ids.map((id) => consoleCatalog(auth.access, id)),
    );
    return {
      rows,
      cacheId,
      availableCount,
      selectedCount: ids.length,
      auto,
    };
  }

  function get(auth, { signal } = {}) {
    if (signal?.aborted)
      return Promise.reject(new HiyoError("Hiyo 查询已取消"));
    let token;
    if (auth?.type === "api" && secret(auth.key)) token = "api:" + auth.key;
    if (auth?.type === "oauth" && secret(auth.access))
      token = `oauth:${auth.access}\n${auth.keyMode ?? "manual"}\n${auth.keyIDs}`;
    if (!token) return Promise.resolve({ rows: [] });
    const cacheId = fingerprint(token);
    let entry = cache.get(cacheId);
    if (entry && (!entry.done || entry.until > now()))
      return waitFor(entry.promise, signal);
    if (cache.size >= CACHE_LIMIT && !entry) {
      cache.delete(cache.keys().next().value);
    }
    entry = { done: false, until: 0 };
    entry.promise = resolve(auth, cacheId).then(
      (snapshot) => {
        entry.done = true;
        entry.until =
          now() +
          (snapshot.rows.some((row) => row.status === "ready") ? TTL : 5000);
        return snapshot;
      },
      (error) => {
        if (cache.get(cacheId) === entry) cache.delete(cacheId);
        throw error;
      },
    );
    cache.set(cacheId, entry);
    return waitFor(entry.promise, signal);
  }

  const rowsFor = (snapshot, model) =>
    snapshot.rows.filter(
      (row) => row.status === "ready" && (!model || row.models.has(model)),
    );
  return {
    get,
    rowsFor,
    rejectKey(row) {
      // Only a later independent request may use the next key. No replay of
      // a generation request; no rotation on rate limits or access policy.
      row.status = "unavailable";
      row.code = 401;
      row.key = undefined;
      row.models = undefined;
    },
  };
}
