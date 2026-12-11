import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { streamFile, downloadFile, isExcelUrl } from "./csv-parser.server";
import { prisma } from "./db.server";

interface CacheEntry {
  categories: string[];
  brands: string[];
  skus: Array<{ value: string; label: string; ean: string }>;
  headers: string[];
  totalRows: number;
  createdAt: number;
}

const cache = new Map<string, CacheEntry>();
const MAX_ENTRIES = 50;
const TTL_MS = 60 * 60 * 1000;
// URLs remotas SIN validación (el servidor no manda ETag/Last-Modified o el
// HEAD falla): no sabemos cuándo regenera el proveedor el fichero, así que la
// caducamos antes. Con validación usable se mantiene TTL_MS (la clave ya
// cambia sola al cambiar el fichero).
const REMOTE_UNVALIDATED_TTL_MS = 15 * 60 * 1000;
// Cadencia mínima entre comprobaciones HEAD de la misma URL remota: evita
// martillear al proveedor cuando el usuario recarga el preview seguido.
const REMOTE_CHECK_TTL_MS = 3 * 60 * 1000;
// Tras un HEAD fallido (timeout/405/caído) se espera más antes de reintentar:
// no cuesta 5s en cada petición ni martillea a un proveedor caído.
const REMOTE_CHECK_FAIL_TTL_MS = 10 * 60 * 1000;
const REMOTE_HEAD_TIMEOUT_MS = 5000;
const REMOTE_CHECK_MAX_ENTRIES = 100;

// ---- Caché en disco del feed crudo (feeds grandes: 250k filas / 54MB) ----
// Un feed así no cabe en memoria, así que se descarga UNA vez a disco y todas
// las lecturas (preview, opciones, columnas, imports) pasan por aqui: 1
// descarga por TTL en vez de una por peticion. El preview ya no depende de
// que el proveedor aguante 51 descargas seguidas.
const FEED_CACHE_DIR = process.env.FEED_CACHE_DIR || path.join(process.cwd(), "feed-cache");
const FEED_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024; // LRU por mtime
const FEED_REFRESH_FAIL_BACKOFF_MS = 10 * 60 * 1000;
// Guardia anti-truncamiento: si una descarga limpia (HTTP 200, sin error)
// trae menos del 50% de las lineas del ultimo feed bueno, se considera
// cortada (el PHP de proveedores frágiles muere a mitad y cierra limpio).
const SUSPECT_RATIO = 0.5;
const SUSPECT_MIN_LINES = 1000;

function makeCacheKey(configId: string, url: string, delimiter: string): string {
  return `${configId}|${url}|${delimiter}`;
}

function isExpired(entry: CacheEntry, ttl: number = TTL_MS): boolean {
  return Date.now() - entry.createdAt > ttl;
}

function evictOldest(): void {
  if (cache.size <= MAX_ENTRIES) return;
  let oldestKey = "";
  let oldestTime = Infinity;
  for (const [key, entry] of cache) {
    if (entry.createdAt < oldestTime) {
      oldestTime = entry.createdAt;
      oldestKey = key;
    }
  }
  if (oldestKey) cache.delete(oldestKey);
}

// Dedup in-flight: peticiones concurrentes para la misma clave comparten un
// único stream (evita descargar el feed N veces si el usuario hace clic varias
// veces antes de que responda). Si la promesa falla, se elimina para que el
// siguiente intento relance la descarga (sin envenenar la caché).
const inflight = new Map<string, Promise<unknown>>();

function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const p = fn().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

// Resultado de la última comprobación HEAD por URL remota. `value` es lo que
// se usa en la clave de caché ("" = sin validación usable -> TTL corto);
// `failed` distingue "el HEAD no respondió" (backoff largo) de "respondió
// pero sin validadores" (se reintentará pronto por si el servidor los manda).
const remoteCheckCache = new Map<string, { value: string; at: number; failed: boolean }>();
const remoteCheckInflight = new Map<string, Promise<string>>();

function pruneRemoteChecks(): void {
  while (remoteCheckCache.size > REMOTE_CHECK_MAX_ENTRIES) {
    // Map conserva insercion: la mas antigua es la primera
    const first = remoteCheckCache.keys().next().value;
    if (first === undefined) break;
    remoteCheckCache.delete(first);
  }
}

/**
 * Modificador de una URL para usar en la clave de caché.
 *
 * - Fichero local  -> mtime del disco (invalidación exacta).
 * - URL remota     -> intenta ETag/Last-Modified via HEAD (cabeceras HTTP
 *   estándar, válidas con cualquier proveedor). Si el servidor las manda, la
 *   clave cambia sola cuando cambia el fichero. Si no las manda o el HEAD
 *   falla/tarda (proveedores lentos o bloqueados), devuelve "" y el TTL de esa
 *   URL baja a REMOTE_UNVALIDATED_TTL_MS — nunca rompe, solo caduca antes.
 */
export async function getFileModTime(url: string): Promise<string> {
  try {
    if (url.startsWith("/") || url.match(/^[A-Z]:\\/i)) {
      const stat = await fs.stat(url);
      return stat.mtimeMs.toString();
    }
  } catch {}

  // URL remota: caché del resultado para no repetir HEAD en cada petición
  const hit = remoteCheckCache.get(url);
  if (hit) {
    const checkTtl = hit.failed ? REMOTE_CHECK_FAIL_TTL_MS : REMOTE_CHECK_TTL_MS;
    if (Date.now() - hit.at < checkTtl) return hit.value;
  }

  const running = remoteCheckInflight.get(url);
  if (running) return running;

  const p = (async (): Promise<string> => {
    let value = "";
    let failed = false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REMOTE_HEAD_TIMEOUT_MS);
      try {
        const res = await fetch(url, { method: "HEAD", signal: ctrl.signal, redirect: "follow" });
        if (res.ok) {
          value =
            res.headers.get("etag") ||
            res.headers.get("last-modified") ||
            res.headers.get("content-md5") ||
            "";
        } else {
          failed = true; // 405/403... el servidor rechaza HEAD -> backoff
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Timeout / red -> sin validación y backoff largo. No es error.
      failed = true;
      value = "";
    }
    remoteCheckCache.set(url, { value, at: Date.now(), failed });
    pruneRemoteChecks();
    return value;
  })().finally(() => {
    remoteCheckInflight.delete(url);
  });

  remoteCheckInflight.set(url, p);
  return p;
}

/** TTL aplicable a una URL: local/validada = largo, remota sin validar = corto. */
function ttlFor(url: string, modTime: string): number {
  if (url.startsWith("/") || url.match(/^[A-Z]:\\/i)) return TTL_MS;
  return modTime ? TTL_MS : REMOTE_UNVALIDATED_TTL_MS;
}

export function invalidateCache(configId: string): void {
  for (const key of cache.keys()) {
    if (key.startsWith(configId + "|")) {
      cache.delete(key);
    }
  }
}

export async function getCachedCategories(
  configId: string,
  url: string,
  delimiter: string,
  columnName: string = "category"
): Promise<string[]> {
  const modTime = await getFileModTime(url);
  const key = makeCacheKey(configId, url, delimiter) + `|cat|${columnName}|${modTime}`;

  const cached = cache.get(key);
  const ttl = ttlFor(url, modTime);
  if (cached && !isExpired(cached, ttl)) return cached.categories;

  return dedupe(key, async () => {
    const categories = new Set<string>();
    for await (const { row } of streamFile(url, delimiter)) {
      const val = (row[columnName] || "").trim();
      if (val) categories.add(val);
    }
    const result = [...categories].sort();

    evictOldest();
    const existing = cache.get(key);
    cache.set(key, {
      ...(existing || { brands: [], skus: [], headers: [], totalRows: 0, createdAt: Date.now() }),
      categories: result,
      createdAt: Date.now(),
    });

    return result;
  });
}

export async function getCachedBrands(
  configId: string,
  url: string,
  delimiter: string,
  columnName: string = "brand"
): Promise<string[]> {
  const modTime = await getFileModTime(url);
  const key = makeCacheKey(configId, url, delimiter) + `|brand|${columnName}|${modTime}`;

  const cached = cache.get(key);
  const ttl = ttlFor(url, modTime);
  if (cached && !isExpired(cached, ttl)) return cached.brands;

  return dedupe(key, async () => {
    const brands = new Set<string>();
    for await (const { row } of streamFile(url, delimiter)) {
      const val = (row[columnName] || "").trim();
      if (val) brands.add(val);
    }
    const result = [...brands].sort();

    evictOldest();
    const existing = cache.get(key);
    cache.set(key, {
      ...(existing || { categories: [], skus: [], headers: [], totalRows: 0, createdAt: Date.now() }),
      brands: result,
      createdAt: Date.now(),
    });

    return result;
  });
}

export async function getCachedSkus(
  configId: string,
  url: string,
  delimiter: string,
  skuColumn: string = "sku",
  titleColumn: string = "name",
  search?: string,
  eanColumn?: string
): Promise<Array<{ value: string; label: string; ean: string }>> {
  const modTime = await getFileModTime(url);
  const key = makeCacheKey(configId, url, delimiter) + `|sku|${modTime}`;

  const cached = cache.get(key);
  const ttl = ttlFor(url, modTime);
  if (cached && !isExpired(cached, ttl) && !search) return cached.skus;

  if (cached && !isExpired(cached, ttl) && search) {
    const searchLower = search.toLowerCase();
    return cached.skus.filter(
      (s) => s.value.toLowerCase().includes(searchLower) || s.label.toLowerCase().includes(searchLower) || (s.ean && s.ean.toLowerCase().includes(searchLower))
    );
  }

  const seen = new Map<string, { name: string; ean: string }>();
  let validSkuCol = skuColumn;
  let validTitleCol = titleColumn;
  let validEanCol = eanColumn || "ean";
  let headersValidated = false;

  const full = await dedupe(key, async () => {
    for await (const { headers, row } of streamFile(url, delimiter)) {
      if (!headersValidated) {
        headersValidated = true;
        if (!headers.includes(validSkuCol)) {
          validSkuCol = headers.find((h) => h === "sku") || headers[0] || "sku";
        }
        if (!headers.includes(validTitleCol)) {
          validTitleCol = headers.find((h) => h === "name") || "name";
        }
        if (!headers.includes(validEanCol)) {
          validEanCol = headers.find((h) => h === "ean") || "";
        }
      }
      const sku = (row[validSkuCol] || "").trim();
      if (!sku) continue;
      const name = (row[validTitleCol] || "").trim();
      const ean = validEanCol ? (row[validEanCol] || "").trim() : "";
      if (!seen.has(sku)) {
        seen.set(sku, { name, ean });
      }
    }

    const result = [...seen.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sku, data]) => ({
        value: sku,
        label: data.name ? `${sku} — ${data.name}` : sku,
        ean: data.ean,
      }));

    evictOldest();
    cache.set(key, {
      categories: [],
      brands: [],
      skus: result,
      headers: [],
      totalRows: result.length,
      createdAt: Date.now(),
    });

    return result;
  });

  if (search) {
    const searchLower = search.toLowerCase();
    return full.filter(
      (s) => s.value.toLowerCase().includes(searchLower) || s.label.toLowerCase().includes(searchLower) || (s.ean && s.ean.toLowerCase().includes(searchLower))
    );
  }

  return full;
}

export async function getCachedHeaders(
  configId: string,
  url: string,
  delimiter: string
): Promise<string[]> {
  const modTime = await getFileModTime(url);
  const key = makeCacheKey(configId, url, delimiter) + `|headers|${modTime}`;

  const cached = cache.get(key);
  if (cached && !isExpired(cached, ttlFor(url, modTime))) return cached.headers;

  return dedupe(key, async () => {
    let headers: string[] = [];
    for await (const { headers: h } of streamFile(url, delimiter)) {
      headers = h;
      break;
    }

    evictOldest();
    const existing = cache.get(key);
    cache.set(key, {
      ...(existing || { categories: [], brands: [], skus: [], totalRows: 0, createdAt: Date.now() }),
      headers,
      createdAt: Date.now(),
    });

    return headers;
  });
}

// ===================== Caché en disco del feed crudo =====================
// (documentación en la cabecera del fichero)

interface FeedFileInfo {
  path: string;
  /** Presente si el usuario aceptó a proposito un feed muy menor al anterior (forceRefresh). */
  warning?: { received: number; expected: number };
}

function sha1(s: string): string {
  return crypto.createHash("sha1").update(s).digest("hex");
}

/** Extensión del fichero cacheado: preserva .xlsx/.xls/.ods (isExcelUrl la mira), de más .csv. */
function feedCacheExt(url: string): string {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (ext === ".xlsx" || ext === ".xls" || ext === ".ods") return ext;
  } catch {}
  return ".csv";
}

/** Nº de lineas del fichero (para la guardia anti-truncamiento). \n es 1 byte: sin problemas de particion. */
async function countFileLines(filePath: string): Promise<number> {
  const buf = await fs.readFile(filePath);
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  if (buf.length > 0 && buf[buf.length - 1] !== 10) n++;
  return n;
}

/** Baseline anti-truncamiento solo aplica a la MISMA URL (si cambia el proveedor en la config, no hay referencia). */
async function getLastGoodBaseline(configId: string, feedKey: string): Promise<number | null> {
  try {
    const c = await prisma.importConfig.findUnique({
      where: { id: configId },
      select: { lastGoodRowCount: true, lastGoodFeedKey: true },
    });
    if (!c || c.lastGoodRowCount == null) return null;
    if (c.lastGoodFeedKey !== feedKey) return null;
    return c.lastGoodRowCount;
  } catch (e: any) {
    console.warn(`[FeedCache] No se pudo leer lastGoodRowCount: ${e?.message}`);
    return null;
  }
}

async function recordGoodBaseline(
  configId: string,
  feedKey: string,
  lines: number,
  reset: boolean
): Promise<void> {
  try {
    const c = await prisma.importConfig.findUnique({
      where: { id: configId },
      select: { lastGoodRowCount: true, lastGoodFeedKey: true },
    });
    const current = c?.lastGoodFeedKey === feedKey ? (c?.lastGoodRowCount ?? 0) : 0;
    // Normal: solo crece (una descarga un poco menor no baja la referencia).
    // reset (forceRefresh) o URL nueva: se guarda tal cual.
    if (reset || c?.lastGoodFeedKey !== feedKey || lines > current) {
      await prisma.importConfig.update({
        where: { id: configId },
        data: { lastGoodRowCount: lines, lastGoodFeedKey: feedKey },
      });
    }
  } catch (e: any) {
    console.warn(`[FeedCache] No se pudo guardar lastGoodRowCount: ${e?.message}`);
  }
}

function isSuspectRowCount(lastGood: number | null, lines: number): boolean {
  return lastGood !== null && lastGood >= SUSPECT_MIN_LINES && lines < Math.floor(lastGood * SUSPECT_RATIO);
}

/**
 * Descarga a disco con guardia anti-truncamiento.
 *
 * Proveedores frágiles (PHP que muere a mitad) cierran la conexion limpiamente
 * con HTTP 200 y un cuerpo corto: sin esta guardia el parser lo acepta como un
 * feed bueno de 6 filas. Aquí: si las lineas recibidas son <50% del ultimo
 * feed bueno, se reintenta una vez y, si persiste, se descarta y se lanza el
 * error systemError.feed_truncated (patroneado en system-errors.ts).
 * `forceRefresh` (botón "Actualizar preview") acepta a proposito el recuento
 * nuevo — p.ej. si el proveedor ha reducido el catalogo de verdad — y la
 * respuesta incluye `feedWarning` para avisar en el UI.
 */
async function downloadFeedWithGuard(
  configId: string,
  url: string,
  dest: string,
  opts?: { forceRefresh?: boolean }
): Promise<FeedFileInfo> {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  const checkLines = !isExcelUrl(url) && !isExcelUrl(dest);
  const feedKey = sha1(url);
  let warning: FeedFileInfo["warning"];

  try {
    await downloadFile(url, tmp);

    if (checkLines) {
      let lines = await countFileLines(tmp);
      const lastGood = await getLastGoodBaseline(configId, feedKey);

      if (isSuspectRowCount(lastGood, lines)) {
        if (opts?.forceRefresh) {
          // Aceptación explicita del usuario del recuento nuevo.
          warning = { received: lines, expected: lastGood! };
          await recordGoodBaseline(configId, feedKey, lines, true);
          console.warn(`[FeedCache] forceRefresh acepta feed reducido: ${lines} lineas (antes ${lastGood}) — ${configId}`);
        } else {
          console.warn(`[FeedCache] Sospecha de truncado (${lines} lineas vs ${lastGood} buenas) — reintento para ${configId}`);
          await fs.rm(tmp, { force: true }).catch(() => {});
          await downloadFile(url, tmp);
          lines = await countFileLines(tmp);
          if (isSuspectRowCount(lastGood, lines)) {
            throw new Error(
              `Datos incompletos del proveedor: se recibieron ${lines} lineas de las esperadas ${lastGood}. Reintenta mas tarde; si el catalogo ha cambiado de verdad, pulsa "Actualizar preview".`
            );
          }
          await recordGoodBaseline(configId, feedKey, lines, false);
        }
      } else {
        await recordGoodBaseline(configId, feedKey, lines, false);
      }
    }

    await fs.rename(tmp, dest);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }

  await evictFeedCache(dest);
  return { path: dest, warning };
}

/** LRU por mtime del propio directorio de caché (nunca toca el fichero recien usado). */
async function evictFeedCache(keepPath: string): Promise<void> {
  try {
    const names = await fs.readdir(FEED_CACHE_DIR);
    const files: Array<{ name: string; size: number; mtime: number }> = [];
    let total = 0;
    for (const name of names) {
      if (name.includes(".tmp-")) continue;
      const st = await fs.stat(path.join(FEED_CACHE_DIR, name)).catch(() => null);
      if (!st || !st.isFile()) continue;
      files.push({ name, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    }
    if (total <= FEED_CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtime - b.mtime); // mas antiguo primero
    for (const f of files) {
      if (total <= FEED_CACHE_MAX_BYTES) break;
      if (path.join(FEED_CACHE_DIR, f.name) === keepPath) continue;
      const ok = await fs.rm(path.join(FEED_CACHE_DIR, f.name), { force: true }).then(() => true).catch(() => false);
      if (ok) total -= f.size;
    }
  } catch {}
}

// Refresco en segundo plano (stale-while-revalidate): si el fichero en disco
// esta caducado, se SIRVE YA y la descarga nueva corre en background — una
// peticion normal jamas espera la red. Si el refresh falla, se sigue sirviendo
// el fichero anterior (y no se reintenta 10 min: backoff).
const feedRefreshInflight = new Set<string>();
const feedRefreshFailures = new Map<string, number>();

function scheduleFeedRefresh(configId: string, url: string, dest: string): void {
  const name = path.basename(dest);
  if (feedRefreshInflight.has(name)) return;
  const lastFail = feedRefreshFailures.get(name) || 0;
  if (Date.now() - lastFail < FEED_REFRESH_FAIL_BACKOFF_MS) return;
  feedRefreshInflight.add(name);
  void (async () => {
    try {
      await downloadFeedWithGuard(configId, url, dest);
      feedRefreshFailures.delete(name);
      console.log(`[FeedCache] Feed refrescado en segundo plano: ${name}`);
    } catch (e: any) {
      feedRefreshFailures.set(name, Date.now());
      console.warn(`[FeedCache] Refresh en segundo plano fallo, se sirve el fichero anterior: ${e?.message}`);
    } finally {
      feedRefreshInflight.delete(name);
    }
  })();
}

/**
 * Fichero local con el feed, listo para streamFile().
 *
 * - URL http(s) normal (proveedor, Drive, Sheets) → se descarga una vez a
 *   disco y se sirve de ahi mientras no caduque (TTL:1h con validadores del
 *   servidor, 15min sin ellos). Caducado → se sirve el actual y se refresca
 *   en segundo plano (nunca se espera la red en una peticion normal).
 * - forceRefresh ("Actualizar preview") → descarga sincrona nueva (acepta el
 *   recuento aunque baje, con feedWarning).
 * - Presigned del bucket / rutas locales / data: → se devuelven tal cual
 *   (S3 es rapido y fiable; no merece caché en disco).
 */
export async function getFeedFileWithInfo(
  configId: string,
  url: string,
  opts?: { forceRefresh?: boolean }
): Promise<FeedFileInfo> {
  if (!/^https?:\/\//i.test(url) || url.includes("X-Amz-") || url.includes("Signature=")) {
    return { path: url };
  }

  await fs.mkdir(FEED_CACHE_DIR, { recursive: true }).catch(() => {});

  const modTime = await getFileModTime(url); // HEAD con backoff de fallos
  const ttl = ttlFor(url, modTime);
  const name = `${sha1(url)}-${sha1(modTime || "v")}${feedCacheExt(url)}`;
  const dest = path.join(FEED_CACHE_DIR, name);

  const stat = await fs.stat(dest).catch(() => null);
  if (stat && !opts?.forceRefresh) {
    if (Date.now() - stat.mtimeMs < ttl) return { path: dest };
    scheduleFeedRefresh(configId, url, dest);
    return { path: dest };
  }

  // Primera vez o actualizacion explicita: descarga sincrona con dedupe
  // (peticiones concurrentes comparten la misma descarga).
  return dedupe(`feed:${name}${opts?.forceRefresh ? ":force" : ""}`, () =>
    downloadFeedWithGuard(configId, url, dest, opts)
  );
}

export async function getFeedFile(
  configId: string,
  url: string,
  opts?: { forceRefresh?: boolean }
): Promise<string> {
  const info = await getFeedFileWithInfo(configId, url, opts);
  return info.path;
}

export function getCacheStats(): { entries: number; maxEntries: number; ttlMs: number } {
  return { entries: cache.size, maxEntries: MAX_ENTRIES, ttlMs: TTL_MS };
}
