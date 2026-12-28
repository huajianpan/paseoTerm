import type { HintCatalog } from "@/lib/hint-engine";

const CATALOG_URL = "/hint-catalog.json?v=1";
const CACHE_NAME = "paseo-hint-catalog-v1";
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;

let catalog: HintCatalog | null = null;
let inflight: Promise<HintCatalog | null> | null = null;
let scheduled = false;
const listeners = new Set<(value: HintCatalog) => void>();

function parseCatalog(text: string): HintCatalog {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("catalog root is not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.commands) || !record.commands.length) {
    throw new Error("unsupported hint catalog");
  }
  return { version: 1, commands: record.commands as HintCatalog["commands"] };
}

function parseCatalogAsync(text: string): Promise<HintCatalog> {
  return new Promise((resolve, reject) => {
    try {
      const blob = new Blob(["onmessage=e=>{try{postMessage(JSON.parse(e.data))}catch(err){postMessage({__error:String(err)})}}"], { type: "text/javascript" });
      const blobUrl = URL.createObjectURL(blob);
      let worker: Worker;
      try {
        worker = new Worker(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      worker.onmessage = (event) => {
        worker.terminate();
        const value = event.data;
        if (!value || value.__error || value.version !== 1 || !Array.isArray(value.commands) || !value.commands.length) reject(new Error("unsupported hint catalog"));
        else resolve({ version: 1, commands: value.commands });
      };
      worker.onerror = () => { worker.terminate(); try { resolve(parseCatalog(text)); } catch (err) { reject(err); } };
      worker.postMessage(text);
    } catch { try { resolve(parseCatalog(text)); } catch (err) { reject(err); } }
  });
}

async function readCached() {
  if (!("caches" in globalThis)) return null;
  try {
    const cache = await caches.open(CACHE_NAME);
    const response = await cache.match(CATALOG_URL);
    return response ? await response.text() : null;
  } catch { return null; }
}

async function writeCached(text: string) {
  if (!("caches" in globalThis)) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(CATALOG_URL, new Response(text, {
      headers: { "content-type": "application/json; charset=utf-8" },
    }));
  } catch {}
}

async function deleteCached() {
  if (!("caches" in globalThis)) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(CATALOG_URL);
  } catch {}
}

async function fetchCatalogText() {
  const response = await fetch(CATALOG_URL, { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new Error(`catalog HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_CATALOG_BYTES) throw new Error("catalog too large");
  return text;
}

export function hintCatalog() {
  return catalog;
}

export function subscribeHintCatalog(listener: (value: HintCatalog) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function loadHintCatalog(): Promise<HintCatalog | null> {
  if (catalog) return Promise.resolve(catalog);
  if (inflight) return inflight;
  inflight = (async () => {
    let parsed: HintCatalog | null = null;
    const cachedText = await readCached();
    if (cachedText) {
      try {
        parsed = await parseCatalogAsync(cachedText);
      } catch {
        await deleteCached();
      }
    }
    if (!parsed) {
      const freshText = await fetchCatalogText();
      parsed = await parseCatalogAsync(freshText);
      await writeCached(freshText);
    }
    catalog = parsed;
    for (const listener of listeners) listener(parsed);
    return parsed;
  })().catch(() => null).finally(() => { inflight = null; });
  return inflight;
}

export function preloadHintCatalog() {
  if (scheduled || catalog) return;
  scheduled = true;
  const run = () => {
    scheduled = false;
    void loadHintCatalog();
  };
  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    window.requestIdleCallback(run, { timeout: 8000 });
  } else {
    setTimeout(run, 3000);
  }
}
