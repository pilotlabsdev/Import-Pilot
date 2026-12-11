import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import path from "node:path";
import os from "node:os";
import { prisma, getOrCreateConfig, getEffectiveUrl, getSourceKey, cleanupOldLogs, ensureSingleSession, ensureFreshToken, refreshAccessToken } from "./db.server";
import { resolveFileUrl } from "./storage.server";
import { streamFile, isExcluded, parseExcludeFieldRules, getExcludedFields, mappedSkuColumnsFrom } from "./csv-parser.server";
import { getFeedFile } from "./csv-cache.server";
import { getActivePriceRules, calculatePriceSync } from "./price-rules.server";
import { checkDuplicate, logDuplicate, logExternalDuplicate } from "./duplicate-detection.server";
import { rateLimitedGraphql } from "./import-locks.server";
import { getAutomaticCollectionIds } from "./collections.server";
import { enforceMarkets } from "./channels.server";
import {
  mapCsvRowToBulkCreateInput,
  mapCsvRowToBulkUpdateInput,
  mapCsvRowToProductSet,
  mapCsvRowToProductSetUpdate,
  parseUpdateOptions,
  parseTagOwnership,
  computeTargetTags,
  getField,
} from "./product-mapper.server";
import { getLocationId } from "./location.server";
import { incrementalImageUpdate, queryProductMedia, type StoredImage } from "./import-engine.server";
import { ensureMetafieldDefinitions } from "./metafield-definitions";
import { sendNotification } from "./notifications.server";
import { setBulkActive, clearBulkActive } from "./bulk-active-cache.server";
import { invalidateNavCounts } from "./nav-counts.server";
import shopify from "~/shopify.server";

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  eacute: "é", agrave: "à", auml: "ä", ouml: "ö", uuml: "ü",
  ccordil: "ç", ntide: "ñ", iquest: "¿", iexcl: "¡", times: "×",
  divide: "÷", euro: "€", pound: "£", cent: "¢", copy: "©",
  reg: "®", trade: "™", mdash: "—", ndash: "–", lsquo: "'", rsquo: "'",
  ldquo: '"', rdquo: '"', bull: "•", middot: "·", hellip: "…",
  laquo: "«", raquo: "»", para: "§", micro: "µ", acute: "´",
  cedil: "¸", tilde: "~", circ: "ˆ", deg: "°", brvbar: "¦",
  sect: "§", curren: "¤", yen: "¥", not: "¬",
  shy: "\u00AD", macr: "¯",
};
function normalizeHtml(html: string): string {
  if (!html) return "";
  return html
    .normalize("NFC")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&(\w+);/g, (_, name) => HTML_ENTITY_MAP[name] ?? " ")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u200B\u200C\u200D\u00AD\u2060\uFEFF]/g, "")
    .replace(/[^a-záéíóúñüàèìòùäëïöûçñ0-9\s]/gi, " ")
    .replace(/\bwi\s+fi\b/gi, "wifi")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// El feed trae ZWSP (\u200b) en algunos títulos; Shopify lo elimina al guardar.
// Sin esta limpieza la comparación title csv vs live nunca empata → update fantasma cada run.
function stripInvisible(s: string | null): string {
  return (s ?? "").replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "").trim();
}

/**
 * Creates a fresh GraphQL client that always reads the current access token from DB.
 * Returns a Response-like object compatible with Shopify's admin.graphql() interface.
 */
export async function getFreshAdminClient(shopDomain: string) {
  // Always ensure we have the freshest token (Shopify retires old expiring
  // offline tokens when a new token exchange happens, e.g. user opens app)
  await ensureFreshToken(shopDomain);

  const session = await prisma.session.findFirst({
    where: { shop: shopDomain, isOnline: false },
    select: { accessToken: true },
    orderBy: { expires: "desc" },
  });

  if (!session?.accessToken) {
    throw new Error(`No session found for ${shopDomain}`);
  }

  const endpoint = `https://${shopDomain}/admin/api/2026-07/graphql.json`;
  let token = session.accessToken;

  async function doFetch(query: string, vars: any, accessToken: string) {
    return fetch(endpoint, {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables: vars }),
    });
  }

  return {
    graphql: async (query: string, options?: { variables?: any }) => {
      const vars = options?.variables || {};
      const res = await doFetch(query, vars, token);

      if (res.status === 401) {
        const newToken = await ensureFreshToken(shopDomain, true);
        if (newToken && newToken !== token) {
          token = newToken;
          const retryRes = await doFetch(query, vars, token);
          if (!retryRes.ok) {
            const text = await retryRes.text();
            throw new Error(`GraphQL request failed after refresh: ${retryRes.status} ${text}`);
          }
          return retryRes;
        }
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`GraphQL request failed: ${res.status} ${text}`);
      }

      return res; // Raw fetch Response — callers use res.json()
    },
  };
}

const MAX_CHUNK_BYTES = 80 * 1024 * 1024; // Shopify limita JSONL a 100MB

// Directorio de trabajo persistente (configurable vía env) para poder reanudar jobs tras un reinicio.
const BASE_WORK_DIR =
  process.env.BULK_DIR || path.join(os.tmpdir(), "shopify-import-bulk");

// Retención de jobs bulk terminados (done/failed) antes de limpiarlos de la BD y del disco.
const JOB_RETENTION_MS =
  (Number(process.env.MEDIMAX_JOB_RETENTION_DAYS) || 7) * 24 * 60 * 60 * 1000;

export function getBulkWorkDir(): string {
  return BASE_WORK_DIR;
}

const MAX_POST_PROCESS_RETRIES = 10;

async function withRetry<T>(fn: () => Promise<T>, label: string, maxRetries = 3): Promise<T> {
  let lastError: any;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      lastError = e;
      if (attempt < maxRetries) {
        const wait = attempt * 2000;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastError;
}

// Track last refresh time per shop to avoid refreshing too often
const lastRefreshAt = new Map<string, number>();
const MIN_REFRESH_INTERVAL_MS = 30_000; // Don't refresh more than once per 30 seconds

/**
 * Proactively refresh the token if it's about to expire.
 * Called before each batch of mutations to prevent mid-batch 401 errors.
 */
export async function ensureFreshTokenForBulk(shopDomain: string): Promise<void> {
  const now = Date.now();
  const lastRefresh = lastRefreshAt.get(shopDomain) || 0;
  if (now - lastRefresh < MIN_REFRESH_INTERVAL_MS) return; // Too soon

  try {
    await ensureFreshToken(shopDomain);
    lastRefreshAt.set(shopDomain, now);
  } catch (e: any) {
    console.error(`[Bulk] Proactive token refresh failed for ${shopDomain}: ${e?.message}`);
  }
}

async function gql(admin: any, query: string, varsOrOptions?: any, shopDomain?: string): Promise<any> {
  const vars = varsOrOptions?.variables !== undefined ? varsOrOptions.variables : varsOrOptions;
  try {
    return await rateLimitedGraphql(admin, query, vars || {}, 3, false, shopDomain);
  } catch (e: any) {
    const msg = e?.message || "";
    const isAuth = msg.includes("Unauthorized") || msg.includes("Session not found") || e?.response?.status === 401;
    if (!isAuth) throw e;

    if (!shopDomain) {
      console.error(`[Bulk] Auth error en gql (no shopDomain): ${msg}`);
      throw new Error(`Token inválido o expirado. Reinstala la app para obtener un nuevo token.`);
    }

    const now = Date.now();
    const lastRefresh = lastRefreshAt.get(shopDomain) || 0;
    if (now - lastRefresh < MIN_REFRESH_INTERVAL_MS) {
      // Already refreshed successfully recently, try with fresh client anyway
      try {
        const freshAdmin = await getFreshAdminClient(shopDomain);
        return await rateLimitedGraphql(freshAdmin, query, vars || {}, 3, true, shopDomain);
      } catch {
        throw new Error(`Token inválido o expirado tras refresh reciente para ${shopDomain}.`);
      }
    }

    const newToken = await refreshAccessToken(shopDomain);
    if (!newToken) {
      throw new Error(`Token expirado para ${shopDomain} y no se pudo refrescar.`);
    }

    lastRefreshAt.set(shopDomain, now);

    const freshAdmin = await getFreshAdminClient(shopDomain);
    return rateLimitedGraphql(freshAdmin, query, vars || {}, 3, true, shopDomain);
  }
}

interface BulkImageTask {
  productId: string;
  files: Array<{ originalSource: string; mediaContentType: string }>;
  label: string;
}

async function processBulkImageQueue(admin: any, queue: BulkImageTask[], shopDomain?: string, concurrency = 10, onBatch?: () => Promise<void>): Promise<void> {
  if (queue.length === 0) return;

  for (let i = 0; i < queue.length; i += concurrency) {
    if (onBatch) await onBatch().catch(() => {});
    const batch = queue.slice(i, i + concurrency);
    const promises = batch.map(async (task) => {
      try {
        const skuMatch = task.label.match(/SKU=([^\s(]+)/);
        const sku = skuMatch ? skuMatch[1] : "";
        let storedImages: StoredImage[] = [];
        if (shopDomain && sku) {
          const mapping = await prisma.productMapping.findUnique({
            where: { shopDomain_supplierSku: { shopDomain, supplierSku: sku } },
            select: { shopifyImages: true },
          }).catch(() => null);
          if (mapping?.shopifyImages) {
            try { storedImages = JSON.parse(mapping.shopifyImages); } catch {}
          }
        }

        const imgResult = await incrementalImageUpdate(
          admin,
          shopDomain || "",
          task.productId,
          sku,
          task.files.map((f) => ({ originalSource: f.originalSource, alt: "", contentType: f.mediaContentType })),
          task.label,
          storedImages,
        );

        if (shopDomain && sku) {
          await prisma.productMapping.update({
            where: { shopDomain_supplierSku: { shopDomain, supplierSku: sku } },
            data: {
              shopifyImages: JSON.stringify(imgResult.newImages),
              postProcessStatus: "complete",
              postProcessError: null,
            },
          }).catch(() => {});
        }
      } catch (error: any) {
        console.error(`[Bulk] Images ERROR: ${task.label}:`, error?.message);
        if (shopDomain) {
          const skuMatch = task.label.match(/SKU=([^\s(]+)/);
          if (skuMatch) {
            await prisma.productMapping.update({
              where: { shopDomain_supplierSku: { shopDomain, supplierSku: skuMatch[1] } },
              data: { postProcessError: `Images: ${error?.message}` },
            }).catch(() => {});
          }
        }
      }
    });
    await Promise.all(promises);
    if (i + concurrency < queue.length) await new Promise((r) => setTimeout(r, 200));
  }
}

// Espera a que Shopify materialice el media recién creado: polling con backoff (400ms → 5s,
// cap 17s) en vez de dormir 3s fijos. Productos actualizados → media visible al primer intento
// (~400ms); recién creados → se detecta en cuanto aparece, sin esperas ciegas de 3s por fila.
// Si nunca aparece devuelve [] (misma semántica que antes: no se escribe shopifyImages).
const MEDIA_POLL_MAX_MS = 17_000;
async function pollProductMediaForImages(admin: any, productId: string, shopDomain?: string): Promise<StoredImage[]> {
  const start = Date.now();
  let delay = 400;
  for (;;) {
    await new Promise((r) => setTimeout(r, delay));
    try {
      const media = await queryProductMedia(admin, productId, shopDomain);
      if (media.length > 0) return media;
    } catch {}
    if (Date.now() - start >= MEDIA_POLL_MAX_MS) return [];
    delay = Math.min(Math.round(delay * 1.7), 5000);
  }
}

// Like gql() but auto-refreshes token on 401 and retries with new admin client.
// Used in long-running operations (bulk mutations, chunks) where token may expire mid-import.
async function gqlWithRefresh(shopDomain: string, adminRef: { current: any }, query: string, varsOrOptions?: any): Promise<any> {
  const vars = varsOrOptions?.variables !== undefined ? varsOrOptions.variables : varsOrOptions;
  try {
    return await rateLimitedGraphql(adminRef.current, query, vars || {}, 3, false, shopDomain);
  } catch (e: any) {
    const msg = e?.message || "";
    const isAuth = msg.includes("Unauthorized") || msg.includes("Session not found") || e?.response?.status === 401;
    if (!isAuth) throw e;

    // Token expired mid-import → refresh and retry once
    const newToken = await refreshAccessToken(shopDomain);
    if (!newToken) {
      throw new Error(`Token expirado para ${shopDomain} y no se pudo refrescar. El merchant debe acceder al admin para renovar.`);
    }

    // Recreate admin client with fresh token from DB
    const freshAdmin = await getFreshAdminClient(shopDomain);
    adminRef.current = freshAdmin;

    // A4: reintento del mismo request lógico (tras refresh) → no cobra token
    return rateLimitedGraphql(adminRef.current, query, vars || {}, 3, true, shopDomain);
  }
}

// Cancela en Shopify las ops del job que aún están en vuelo.
// Docs oficiales (2026-07): bulkOperationCancel(id: ID!) → { bulkOperation, userErrors }.
// Devuelve nº de ops canceladas. Debe llamarse ANTES de marcar las ops como failed en DB.
export async function cancelJobOpsViaShopify(jobId: string, shopDomain: string): Promise<number> {
  let cancelled = 0;
  try {
    const ops = await prisma.bulkJobOp.findMany({
      where: { jobId, status: { in: ["pending", "launched", "processing"] }, shopifyOpId: { not: null } },
      select: { shopifyOpId: true },
    });
    if (ops.length === 0) return 0;
    await ensureSingleSession(shopDomain);
    const admin = await getFreshAdminClient(shopDomain);
    for (const op of ops) {
      if (!op.shopifyOpId) continue;
      try {
        await gql(admin, `#graphql
          mutation bulkOperationCancel($id: ID!) {
            bulkOperationCancel(id: $id) {
              bulkOperation { id status }
              userErrors { field message }
            }
          }
        `, { id: op.shopifyOpId }, shopDomain);
        cancelled++;
      } catch {}
    }
  } catch {}
  return cancelled;
}

export async function cancelBulkImport(configId: string, shopDomain: string): Promise<{ success: boolean; message: string }> {
  // Find active BulkJob for this config
  const activeJob = await prisma.bulkJob.findFirst({
    where: { configId, phase: { in: ["lookup", "mutations", "finalizing"] } },
  });

  if (!activeJob) {
    // No active BulkJob — but ImportQueue items might be stuck
    const stuckQueueItems = await prisma.importQueue.updateMany({
      where: { configId, shopDomain, status: { in: ["queued", "running"] } },
      data: { status: "cancelled", finishedAt: new Date() },
    });

    // Also fail any "running" ImportLogs for this config
    const stuckLogs = await prisma.importLog.updateMany({
      where: { configId, status: "running" },
      data: { status: "cancelled", completedAt: new Date(), errors: JSON.stringify([{ sku: "SYSTEM", error: "systemError.cancelled_manually" }]) },
    });

    if (stuckQueueItems.count > 0 || stuckLogs.count > 0) {
      return { success: true, message: `Cancelado: ${stuckQueueItems.count} en cola, ${stuckLogs.count} logs` };
    }

    // Check if there's already a completed/failed ImportLog — don't create a duplicate
    const existingLog = await prisma.importLog.findFirst({
      where: { configId, status: { in: ["completed", "completed_with_errors", "cancelled"] } },
      orderBy: { startedAt: "desc" },
      select: { id: true, status: true },
    }).catch(() => null);

    if (existingLog) {
      return { success: false, message: "No hay importación activa para esta configuración" };
    }

    return { success: false, message: "No hay importación activa para esta configuración" };
  }

  // Cancel any active ops via Shopify API (bulkOperationCancel por op en vuelo)
  await cancelJobOpsViaShopify(activeJob.id, shopDomain);

  // Update job and ops to cancelled
  await prisma.bulkJob.update({
    where: { id: activeJob.id },
    data: { phase: "failed" },
  });
  await prisma.bulkJobOp.updateMany({
    where: { jobId: activeJob.id, status: { in: ["pending", "launched", "processing"] } },
    data: { status: "failed" },
  });
  invalidateNavCounts(shopDomain);
  clearBulkActive(shopDomain);

  // Clean up work directory (A6: usar el workDir real del job — antes se
  // construía {shop}/{jobId} que no existe y el dir {shop}/{configId}/{logId} se fugaba)
  try {
    await fs.rm(activeJob.workDir, { recursive: true, force: true });
  } catch {}

  return { success: true, message: "Importación bulk cancelada" };
}

/**
 * Cancela el BulkJob activo de una config (si existe) y libera el flag de bulk
 * activo. Red de seguridad para CUALQUIER path de cancel (cancelQueueItem,
 * intents, API): la fila de cola y el ImportLog por sí solos NO detienen el job
 * → el runBulkImport vivo seguía lanzando ops tras el cancel (zombi).
 */
export async function cancelActiveBulkJobForConfig(configId: string, shopDomain: string): Promise<boolean> {
  const activeJob = await prisma.bulkJob.findFirst({
    where: { configId, shopDomain, phase: { in: ["lookup", "mutations", "finalizing"] } },
  });
  if (!activeJob) return false;

  // Ops ya lanzadas en Shopify ANTES de marcar failed (mismo orden que cancel-bulk-job)
  await cancelJobOpsViaShopify(activeJob.id, shopDomain);
  await prisma.bulkJobOp.updateMany({
    where: { jobId: activeJob.id, status: { in: ["pending", "launched", "processing"] } },
    data: { status: "failed" },
  });
  await prisma.bulkJob.updateMany({
    where: { id: activeJob.id, phase: { in: ["lookup", "mutations", "finalizing"] } },
    data: { phase: "failed" },
  });
  clearBulkActive(shopDomain);
  invalidateNavCounts(shopDomain);
  console.log(`[Bulk] Job ${activeJob.id.slice(0, 8)} cancelado vía cola (config=${configId.slice(0, 8)}, shop=${shopDomain})`);
  return true;
}

// --- productSet unified mutation (replaces productCreate + productUpdate + post-processing) ---
const PRODUCT_SET_MUTATION = `mutation call($identifier: ProductSetIdentifiers, $input: ProductSetInput!) { productSet(identifier: $identifier, input: $input) { product { id title variants(first: 1) { edges { node { id sku barcode price compareAtPrice inventoryItem { id } } } } } userErrors { field message } } }`;

// Legacy mutations kept for backward compatibility during reconcile of in-flight jobs
const LEGACY_CREATE_MUTATION = `mutation call($input: ProductInput!) { productCreate(input: $input) { product { id title variants { edges { node { id sku barcode inventoryItem { id } } } } } userErrors { field message } } }`;
const LEGACY_UPDATE_MUTATION = `mutation call($input: ProductInput!) { productUpdate(input: $input) { product { id variants { edges { node { id sku barcode inventoryItem { id } } } } } userErrors { field message } } }`;

async function setVariantSkuViaRest(shopDomain: string, productId: string, variantId: string, sku: string): Promise<void> {
  const session = await prisma.session.findFirst({
    where: { shop: shopDomain },
    orderBy: { expires: "desc" },
  });
  if (!session?.accessToken) {
    console.error(`[Bulk] SKU ${sku}: no session found for ${shopDomain}, skip REST SKU`);
    return;
  }
  const shopId = productId.replace("gid://shopify/Product/", "");
  const varId = variantId.replace("gid://shopify/ProductVariant/", "");
  const url = `https://${shopDomain}/admin/api/2026-07/products/${shopId}/variants/${varId}.json`;
  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      "X-Shopify-Access-Token": session.accessToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ variant: { id: Number(varId), sku } }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`REST ${resp.status}: ${body}`);
  }
}
const LOOKUP_QUERY = `{
  products {
    edges {
      node {
        id
        title
        variants {
          edges {
            node {
              id
              sku
              barcode
              price
              inventoryItem { id unitCost { amount } inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } }
            }
          }
        }
      }
    }
  }
}`;

interface LookupMatch {
  productId: string;
  variantId: string;
  inventoryItemId: string;
  shopifyCost: number;
  shopifyPrice?: number | null;
  shopifyQuantities?: Record<string, number>;
  sku: string;
  shopifyTitle?: string;
  shopifyDescription?: string;
  shopifyVendor?: string;
  shopifyProductType?: string;
  shopifyTags?: string[];
  shopifyImages?: StoredImage[];
}

function parseInventoryLevels(levels: any): Record<string, number> | undefined {
  const nodes = levels?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return undefined;
  const out: Record<string, number> = {};
  for (const n of nodes) {
    const locId = n?.location?.id;
    if (!locId) continue;
    const q = Array.isArray(n?.quantities) ? n.quantities.find((x: any) => x?.name === "available") : null;
    if (q && typeof q.quantity === "number") out[locId] = q.quantity;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

interface MetaLine {
  sku: string;
  ean: string;
  costPrice: number;
  regularPrice: number;
  compareAtPrice: number | null;
  stockQty: number;
  category: string;
  collectionIds: string[];
  title?: string;
  description?: string;
  vendor?: string;
  productType?: string;
  tags?: string[];
  productId?: string;
  variantId?: string;
  inventoryItemId?: string;
  priceChanged?: boolean;
  stockChanged?: boolean;
  priceBaselineLive?: boolean;
  stockBaselineLive?: boolean;
  costChanged?: boolean;
  titleChanged?: boolean;
  descriptionChanged?: boolean;
  vendorChanged?: boolean;
  productTypeChanged?: boolean;
  tagsChanged?: boolean;
  imagesChanged?: boolean;
  priceApplied?: boolean;
  stockApplied?: boolean;
  nameApplied?: boolean;
  descriptionApplied?: boolean;
  vendorApplied?: boolean;
  productTypeApplied?: boolean;
  skipPrice?: boolean;
  skipStock?: boolean;
  prevPrice?: number | null;
  prevQty?: number | null;
  replaceMappingId?: string;
  replaceOldConfigId?: string;
  images?: string[];
  shopifySku?: string;
}

export async function runBulkImport({
  shopDomain,
  triggerType = "scheduled",
  filterType,
  filterSkus,
  filterCategories,
  forceUpdate = false,
  configId,
}: {
  shopDomain: string;
  triggerType?: string;
  filterType?: string;
  filterSkus?: string;
  filterCategories?: string;
  forceUpdate?: boolean;
  configId?: string;
}): Promise<{ bulk: true; jobId: string; logId: string }> {
  let config;
  if (configId) {
    config = await prisma.importConfig.findUnique({ where: { id: configId } });
  } else {
    config = await getOrCreateConfig(shopDomain);
  }

  if (!config) throw new Error("No hay configuración de importación para esta tienda");

  const activeJob = await prisma.bulkJob.findFirst({
    where: { configId: config.id, phase: { in: ["lookup", "mutations", "finalizing"] } },
  });
  if (activeJob) {
    throw new Error(`Ya hay una importación en curso para el proveedor "${config.name || config.id}"`);
  }

  // CRITICAL: Deduplicate sessions before getting admin client.
  // PrismaSessionStorage upserts by session.id (PK), not by shop.
  // Reinstalls create new rows → stale sessions accumulate → bulk gets 401.
  // ensureSingleSession deletes stale ones and returns the best one.
  const bestSession = await ensureSingleSession(shopDomain);
  if (!bestSession) {
    throw new Error(`No hay sesión para ${shopDomain}. Instala la app desde el admin de Shopify.`);
  }

  // Check if token is about to expire and refresh proactively.
  // Access tokens last 1 hour; refresh tokens last 90 days.
  // authenticate.admin() auto-refreshes, but unauthenticated.admin() doesn't.
  const freshToken = await ensureFreshToken(shopDomain);
  if (!freshToken) {
    throw new Error(`Token expirado o inválido para ${shopDomain}.`);
  }

  const admin = await getFreshAdminClient(shopDomain);

  // Pre-flight: verify token is valid before starting bulk operation
  try {
    const pingRes = await gql(admin, `{ shop { name } }`, undefined, shopDomain);
    if (pingRes.errors?.length) {
      const errMsg = pingRes.errors.map((e: any) => e.message).join(", ");
      console.error(`[Bulk] Pre-flight GQL errors for ${shopDomain}:`, errMsg);
      if (errMsg.includes("Unauthorized") || errMsg.includes("401")) {
        throw new Error(`Token inválido para ${shopDomain}. Reinstala la app para obtener un nuevo token.`);
      }
    } else {
      // Pre-flight OK
    }
  } catch (e: any) {
    console.error(`[Bulk] Pre-flight FAILED for ${shopDomain}:`, e?.message || e);
    if (e?.message?.includes("Token inválido") || e?.message?.includes("Session not found") || e?.response?.status === 401) {
      throw new Error(`Token inválido para ${shopDomain}. Reinstala la app para obtener un nuevo token.`);
    }
    throw e;
  }

  await ensureMetafieldDefinitions(admin);
  await getLocationId(admin, shopDomain, config.id);

  const log = await prisma.importLog.create({
    data: {
      shopDomain,
      configId: config.id,
      status: "running",
      triggerType,
    },
  });

  // Enlazar el ImportLog con el ImportQueue item YA: finalizeBulkImport/failJob
  // casan la fila por {configId, logId, status:"running"}, pero processNext solo
  // setea logId cuando runBulkImport retorna → con finalize dentro de
  // runBulkImport (0 mutation ops) la fila quedaba "running" para siempre y
  // bloqueaba futuros imports de esta config (hasRunningInQueue).
  await prisma.importQueue.updateMany({
    where: { shopDomain, configId: config.id, status: "running", logId: null },
    data: { logId: log.id },
  }).catch(() => {});

  const workDir = path.join(BASE_WORK_DIR, shopDomain, config.id, log.id);
  await fs.mkdir(workDir, { recursive: true });

  const job = await prisma.bulkJob.create({
    data: {
      shopDomain,
      configId: config.id,
      logId: log.id,
      phase: "lookup",
      workDir,
      filterType: filterType || null,
      filterSkus: filterSkus || null,
      filterCategories: filterCategories || null,
      forceUpdate,
    },
  });

  // Create lookup op IMMEDIATELY so reconcileLookupPhase can't mistake this for a crashed job.
  // Status "launched" = runBulkImport is handling everything inline — reconcile must not interfere.
  // Will be updated to "processed" after prepareAndLaunch completes.
  await prisma.bulkJobOp.create({
    data: { jobId: job.id, kind: "lookup", index: 0, status: "launched" },
  });

  setBulkActive(shopDomain);

  // --- Targeted lookup: pre-scan CSV → query only SKUs+EANs from the file ---
  const sourceKey = getSourceKey(config);
  const fullConfig = await prisma.importConfig.findUnique({
    where: { id: config.id },
    include: { categoryMaps: true },
  });
  if (!fullConfig) throw new Error("Configuración no encontrada");

  const columnMaps = (await prisma.columnMapping.findMany({
    where: { configId: fullConfig.id, sourceKey },
  })).map((cm) => ({
    shopifyField: cm.shopifyField,
    csvColumn: cm.csvColumn,
    defaultValue: cm.defaultValue,
  }));

  const { skus: preScanSkus, eans: preScanEans } = await preScanCsv(fullConfig, columnMaps, filterSkus, filterCategories);

  const targetedMaps = await queryProductsTargeted(admin, shopDomain, preScanSkus, preScanEans);

  // Heartbeat de fase lookup: el guard de reconcile mata jobs lookup sin
  // lookupOpId con updatedAt >15min (targeted lookup nunca crea lookupOpId) —
  // tocamos updatedAt mientras la fase siga viva; un proceso realmente muerto
  // deja de latir y el guard lo limpia como antes.
  const touchLookup = () =>
    prisma.bulkJob
      .update({ where: { id: job.id }, data: { updatedAt: new Date() } })
      .catch(() => {});
  await touchLookup();

  // Build bySkuMapping from existing ProductMapping records
  const allMappings = await prisma.productMapping.findMany({
    where: { shopDomain },
  });
  console.log(`[Bulk] Hidratación de mappings: ${allMappings.length} existentes para verificar`);
  const bySkuMapping = new Map<string, {
    lastPrice: number | null; lastQuantity: number | null; lastCost: number | null;
    lastTitle: string | null; lastDescription: string | null; lastVendor: string | null;
    lastProductType: string | null; lastTags: string | null;
  }>();
  // Hidratación de mappings: las consultas de producto van EN PARALELO (x10)
  // pero los resultados se aplican EN EL ORDEN ORIGINAL. El orden de aplicación
  // es lo que decide "gana el primero" en bySku/byBarcode y la rama
  // enrich-vs-query — idéntico al bucle secuencial previo, mismos mapas,
  // misma limpieza de huérfanos. El rate limiter (rateLimitedGraphql, sincronizado
  // con el bucket real de Shopify) regula la concurrencia efectiva contra la API.
  type FetchedProduct = { ok: true; product: any } | { ok: false };
  const PRODUCT_LOOKUP_QUERY = `#graphql
    query ($id: ID!) {
      product(id: $id) {
        id title vendor productType tags descriptionHtml
        images(first: 5) { edges { node { id url } } }
        variants(first: 5) {
          edges {
            node { id sku barcode price inventoryItem { id unitCost { amount } inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } } }
          }
        }
      }
    }
  `;
  const fetchResults = new Map<number, FetchedProduct>();
  const toFetch: Array<{ index: number; productId: string }> = [];
  for (let i = 0; i < allMappings.length; i++) {
    const m = allMappings[i];
    if (
      !targetedMaps.bySku.has(m.supplierSku) &&
      m.shopifyProductId &&
      (m.postProcessStatus === "complete" || m.postProcessStatus === "pending" || !m.postProcessStatus || m.postProcessStatus === "error_permanent")
    ) {
      toFetch.push({ index: i, productId: m.shopifyProductId });
    }
  }
  console.log(`[Bulk] Hidratación: ${toFetch.length}/${allMappings.length} consultas de producto a lanzar (concurrency ${10})`);
  const HYDRATE_CONCURRENCY = 10;
  for (let i = 0; i < toFetch.length; i += HYDRATE_CONCURRENCY) {
    await touchLookup();
    const batch = toFetch.slice(i, i + HYDRATE_CONCURRENCY);
    await Promise.all(
      batch.map(async ({ index, productId }) => {
        try {
          const json = await gql(admin, PRODUCT_LOOKUP_QUERY, { variables: { id: productId } }, job.shopDomain);
          fetchResults.set(index, { ok: true, product: json.data?.product ?? null });
        } catch {
          fetchResults.set(index, { ok: false });
        }
      })
    );
  }

  // Aplicación secuencial en orden original (semántica idéntica al bucle previo)
  let hydratedCount = 0;
  for (let i = 0; i < allMappings.length; i++) {
    const m = allMappings[i];
    if (++hydratedCount % 500 === 0) await touchLookup();
    if (targetedMaps.bySku.has(m.supplierSku)) {
      const existing = targetedMaps.bySku.get(m.supplierSku)!;
      if (!existing.inventoryItemId && m.shopifyInventoryItemId) existing.inventoryItemId = m.shopifyInventoryItemId;
      if (!existing.variantId && m.shopifyVariantId) existing.variantId = m.shopifyVariantId;
    } else if (m.shopifyProductId) {
      if (m.postProcessStatus === "complete" || m.postProcessStatus === "pending" || !m.postProcessStatus || m.postProcessStatus === "error_permanent") {
        const fetched = fetchResults.get(i);
        if (!fetched || !fetched.ok) {
          // Si no podemos verificar, conservar el mapping (igual que el catch previo)
        } else if (!fetched.product) {
          await prisma.productMapping.delete({ where: { id: m.id } }).catch(() => {});
          continue;
        } else {
          const product = fetched.product;
          const productId = product.id;
          const productTitle = product.title || undefined;
          const productDescription = product.descriptionHtml || undefined;
          const productVendor = product.vendor || undefined;
          const productProductType = product.productType || undefined;
          const productTags: string[] | undefined = product.tags ?? undefined;
          const productImages: StoredImage[] | undefined = product.images?.edges?.length > 0
            ? product.images.edges.map((e: any) => ({ mediaId: e.node.id || "", url: e.node.url })).filter((img: StoredImage) => img.url)
            : undefined;
          for (const vEdge of product.variants?.edges || []) {
            const v = vEdge.node;
            const matchData: LookupMatch = {
              productId,
              variantId: v.id,
              inventoryItemId: v.inventoryItem?.id || "",
              shopifyCost: parseFloat(v.inventoryItem?.unitCost?.amount ?? "0") || 0,
              shopifyPrice: v.price != null && !Number.isNaN(parseFloat(v.price)) ? parseFloat(v.price) : undefined,
              shopifyQuantities: parseInventoryLevels(v.inventoryItem?.inventoryLevels),
              sku: v.sku || "",
              shopifyTitle: productTitle,
              shopifyDescription: productDescription,
              shopifyVendor: productVendor,
              shopifyProductType: productProductType,
              shopifyTags: productTags,
              shopifyImages: productImages,
            };
            if (v.sku && !targetedMaps.bySku.has(v.sku)) targetedMaps.bySku.set(String(v.sku), matchData);
            if (v.barcode && !targetedMaps.byBarcode.has(String(v.barcode))) targetedMaps.byBarcode.set(String(v.barcode), matchData);
          }
        }
      }
    }
    bySkuMapping.set(m.supplierSku, {
      lastPrice: m.lastPrice,
      lastQuantity: m.lastQuantity,
      lastCost: m.lastCost ?? null,
      lastTitle: m.lastTitle ?? null,
      lastDescription: m.lastDescription ?? null,
      lastVendor: m.lastVendor ?? null,
      lastProductType: m.lastProductType ?? null,
      lastTags: m.lastTags ?? null,
    });
  }

  // Retry incomplete post-processing
  const incompleteMappings = await prisma.productMapping.findMany({
    where: {
      shopDomain,
      configId: fullConfig.id,
      postProcessStatus: { notIn: ["complete", "error_permanent"] },
    },
  });
  const locationId = await getLocationId(admin, shopDomain, fullConfig.id);
  if (incompleteMappings.length > 0) {
    // Reintentos en paralelo (x10): retryPostProcess solo muta SU fila de BD y
    // hace sets idempotentes sobre SU producto (inventario/canales) — sin
    // creaciones, seguro en concurrencia. El rate limiter regula la tasa real.
    const RETRY_CONCURRENCY = 10;
    for (let i = 0; i < incompleteMappings.length; i += RETRY_CONCURRENCY) {
      await touchLookup();
      const batch = incompleteMappings.slice(i, i + RETRY_CONCURRENCY);
      await Promise.all(
        batch.map((mapping) =>
          retryPostProcess(admin, mapping, job, fullConfig, locationId).catch((e: any) => {
            console.error(`[Bulk] retryPostProcess failed for SKU ${mapping.supplierSku}: ${e?.message}`);
          })
        )
      );
    }
  }

  const rules = await getActivePriceRules(job.shopDomain, job.configId);

  // Cancel comprobado justo antes de preparar (defensa; el claim de
  // prepareAndLaunch abortaría igual): job fuera de "lookup" → no preparar.
  const freshPhase = await prisma.bulkJob.findUnique({ where: { id: job.id }, select: { phase: true } });
  if (freshPhase?.phase !== "lookup") {
    console.log(`[Bulk] Job ${job.id.slice(0, 8)} ya no está en "lookup" (phase=${freshPhase?.phase}) → prepare omitido`);
    return { bulk: true, jobId: job.id, logId: log.id };
  }

  await prepareAndLaunch(job, fullConfig, admin, columnMaps, rules, targetedMaps, bySkuMapping, filterType, filterSkus, filterCategories, locationId, sourceKey);

  await prisma.bulkJobOp.updateMany({
    where: { jobId: job.id, kind: "lookup" },
    data: { status: "processed" },
  });

  return { bulk: true, jobId: job.id, logId: log.id };
}

export async function handleBulkOperationFinish({
  admin,
  opId,
  status,
}: {
  admin: any;
  opId: string;
  status: string;
}): Promise<void> {
  const op = await prisma.bulkJobOp.findUnique({ where: { shopifyOpId: opId } });
  if (!op) {
    return;
  }

  const job = await prisma.bulkJob.findUnique({ where: { id: op.jobId } });
  if (!job) {
    return;
  }

  if (op.kind === "lookup") {
    if (job.phase !== "lookup") {
      return;
    }
    await handleLookupFinished(job, admin, status);
    return;
  }

  if (op.kind === "create" || op.kind === "update") {
    if (job.phase !== "mutations") {
      return;
    }
    await handleMutationOpFinished(job, op, admin, status);
  }
}

async function handleLookupFinished(job: any, admin: any, status: string): Promise<void> {
  const claim = await prisma.bulkJobOp.updateMany({
    where: { jobId: job.id, kind: "lookup", status: "launched" },
    data: { status: "processing", startedAt: new Date() },
  });
  if (claim.count === 0) return;

  if (status.toLowerCase() !== "completed") {
    await failJob(job, `La bulk query de productos existentes terminó con estado "${status}"`);
    return;
  }

  const op = await prisma.bulkJobOp.findUnique({
    where: { shopifyOpId: job.lookupOpId },
  });
  const lookupOpId = op?.shopifyOpId || job.lookupOpId;
  if (!lookupOpId) {
    await failJob(job, "systemError.no_lookup_op_id");
    return;
  }

  const lookupPath = path.join(job.workDir, "lookup-result.jsonl");
  await downloadOperationResult(admin, lookupOpId, lookupPath, job.shopDomain);

  const maps = await buildLookupMaps(lookupPath);
  const sampleSkus = [...maps.bySku.entries()].slice(0, 3);

  const allMappings = await prisma.productMapping.findMany({
    where: { shopDomain: job.shopDomain },
  });
  const bySkuMapping = new Map<string, {
    lastPrice: number | null; lastQuantity: number | null; lastCost: number | null;
    lastTitle: string | null; lastDescription: string | null; lastVendor: string | null;
    lastProductType: string | null; lastTags: string | null;
  }>();
  const orphanSkus: string[] = [];
  for (const m of allMappings) {
    if (!maps.bySku.has(m.supplierSku)) {
      if (m.shopifyProductId) {
        if (m.postProcessStatus === "complete" || m.postProcessStatus === "pending" || !m.postProcessStatus || m.postProcessStatus === "error_permanent") {
          try {
            const check = await gql(admin, `query ($id: ID!) { product(id: $id) { id } }`, { variables: { id: m.shopifyProductId } }, job.shopDomain);
            if (!check.data?.product) {
              orphanSkus.push(m.supplierSku);
            }
          } catch {
            // Si no podemos verificar, conservar el mapping
          }
        } else {
        }
      }
    } else {
      const existing = maps.bySku.get(m.supplierSku)!;
      if (!existing.inventoryItemId && m.shopifyInventoryItemId) {
        existing.inventoryItemId = m.shopifyInventoryItemId;
      }
      if (!existing.variantId && m.shopifyVariantId) {
        existing.variantId = m.shopifyVariantId;
      }
      bySkuMapping.set(m.supplierSku, {
        lastPrice: m.lastPrice,
        lastQuantity: m.lastQuantity,
        lastCost: m.lastCost ?? null,
        lastTitle: m.lastTitle ?? null,
        lastDescription: m.lastDescription ?? null,
        lastVendor: m.lastVendor ?? null,
        lastProductType: m.lastProductType ?? null,
        lastTags: m.lastTags ?? null,
      });
    }
  }
  if (orphanSkus.length > 0) {
    await prisma.productMapping.deleteMany({
      where: { shopDomain: job.shopDomain, supplierSku: { in: orphanSkus } },
    });
  }

  const baseConfig = await prisma.importConfig.findUnique({ where: { id: job.configId } });
  if (!baseConfig) throw new Error("Config no encontrada para job");
  const config = await prisma.importConfig.findUnique({
    where: { id: baseConfig.id },
    include: { categoryMaps: true },
  });
  if (!config) throw new Error("Configuración no encontrada");

  const sourceKey = getSourceKey(config);
  const columnMaps = (await prisma.columnMapping.findMany({
    where: { configId: config.id, sourceKey },
  })).map((cm) => ({
    shopifyField: cm.shopifyField,
    csvColumn: cm.csvColumn,
    defaultValue: cm.defaultValue,
  }));
  const rules = await getActivePriceRules(job.shopDomain, job.configId);
  const locationId = await getLocationId(admin, job.shopDomain, job.configId);

  // === RETRY INCOMPLETE POST-PROCESSING ===
  // Find products that were created in previous runs but post-processing didn't complete
  const incompleteMappings = await prisma.productMapping.findMany({
    where: {
      shopDomain: job.shopDomain,
      configId: job.configId,
      postProcessStatus: { notIn: ["complete", "error_permanent"] },
    },
  });

  if (incompleteMappings.length > 0) {
    for (const mapping of incompleteMappings) {
      await retryPostProcess(admin, mapping, job, config, locationId).catch((e: any) => {
        console.error(`[Bulk] retryPostProcess failed for SKU ${mapping.supplierSku}: ${e?.message}`);
      });
    }
  }

  await prepareAndLaunch(job, config, admin, columnMaps, rules, maps, bySkuMapping, job.filterType, job.filterSkus, job.filterCategories, locationId, sourceKey);

  await prisma.bulkJobOp.updateMany({
    where: { jobId: job.id, kind: "lookup" },
    data: { status: "processed" },
  });
}

async function retryPostProcess(
  admin: any,
  mapping: any,
  job: any,
  config: any,
  locationId: string,
): Promise<void> {
  const sku = mapping.supplierSku;
  const shopDomain = job.shopDomain;

  // Check retry limit
  if (mapping.postProcessRetries >= MAX_POST_PROCESS_RETRIES) {
    if (mapping.postProcessStatus !== "error_permanent") {
      await prisma.productMapping.update({
        where: { id: mapping.id },
        data: { postProcessStatus: "error_permanent" },
      }).catch(() => {});
    }
    return;
  }

  // Verify product still exists in Shopify
  let productExists = false;
  let variantId = mapping.shopifyVariantId;
  let inventoryItemId = mapping.shopifyInventoryItemId;

  try {
    const lookup = await withRetry(() => gql(admin,
      `#graphql
      query ($id: ID!) {
        product(id: $id) {
          id
          variants(first: 5) {
            edges { node { id sku inventoryItem { id } } }
          }
        }
      }`,
      { variables: { id: mapping.shopifyProductId } }
    ), `lookup-${sku}`);

    const product = lookup.data?.product;
    if (!product?.id) {
      await prisma.productMapping.update({
        where: { id: mapping.id },
        data: { postProcessStatus: "error_permanent", postProcessError: "Product deleted from Shopify" },
      }).catch(() => {});
      return;
    }
    productExists = true;

    // Refresh variant/inventory IDs from Shopify
    const v = product.variants?.edges?.[0]?.node;
    if (v) {
      variantId = v.id;
      inventoryItemId = v.inventoryItem?.id || inventoryItemId;
      // Update mapping with fresh IDs
      await prisma.productMapping.update({
        where: { id: mapping.id },
        data: { shopifyVariantId: variantId, shopifyInventoryItemId: inventoryItemId },
      }).catch(() => {});
    }
  } catch (e: any) {
    console.error(`[Bulk] SKU ${sku}: retryPostProcess lookup failed: ${e?.message}`);
    await prisma.productMapping.update({
      where: { id: mapping.id },
      data: { postProcessError: `Lookup: ${e?.message}`, postProcessRetries: { increment: 1 } },
    }).catch(() => {});
    return;
  }

  if (!productExists) return;

  const status = mapping.postProcessStatus || "pending";

  // Step 1: Inventory tracking + activation (if status is pending)
  if (status === "pending" || status === "error") {
    if (inventoryItemId) {
      try {
        const invInput: any = { tracked: true };
        if (mapping.lastCost && mapping.lastCost > 0) invInput.cost = String(mapping.lastCost);
        await withRetry(() => gql(admin,
          `#graphql
          mutation inventoryItemUpdate($id: ID!, $input: InventoryItemInput!) {
            inventoryItemUpdate(id: $id, input: $input) {
              inventoryItem { id tracked }
              userErrors { field message }
            }
          }`,
          { variables: { id: inventoryItemId, input: invInput } }
        ), `retry-inv-track-${sku}`);

        await withRetry(() => gql(admin,
          `#graphql
          mutation inventoryBulkToggleActivation($inventoryItemId: ID!, $inventoryItemUpdates: [InventoryBulkToggleActivationInput!]!) {
            inventoryBulkToggleActivation(inventoryItemId: $inventoryItemId, inventoryItemUpdates: $inventoryItemUpdates) {
              inventoryItem { id }
              userErrors { field message code }
            }
          }`,
          { variables: { inventoryItemId, inventoryItemUpdates: [{ locationId, activate: true }] } }
        ), `retry-inv-activate-${sku}`);

        await prisma.productMapping.update({
          where: { id: mapping.id },
          data: { postProcessStatus: "inventory", postProcessError: null, postProcessRetries: { increment: 1 } },
        });
        mapping.postProcessStatus = "inventory";
      } catch (e: any) {
        console.error(`[Bulk] SKU ${sku}: retryPostProcess inventory failed: ${e?.message}`);
        await prisma.productMapping.update({
          where: { id: mapping.id },
          data: { postProcessError: `Inventory: ${e?.message}`, postProcessRetries: { increment: 1 } },
        }).catch(() => {});
        return;
      }
    } else {
      // No inventoryItemId, skip to channels (set to "inventory" so step 2 picks it up)
      await prisma.productMapping.update({
        where: { id: mapping.id },
        data: { postProcessStatus: "inventory", postProcessRetries: { increment: 1 } },
      });
      mapping.postProcessStatus = "inventory";
    }
  }

  // Step 2: Channels (if status is inventory)
  if (mapping.postProcessStatus === "inventory") {
    const allPubIds: string[] = [];
    if (config?.publicationIds) {
      try { allPubIds.push(...JSON.parse(config.publicationIds)); } catch {}
    }
    if (allPubIds.length === 0 && config?.marketIds) {
      try { allPubIds.push(...JSON.parse(config.marketIds)); } catch {}
    }
    if (allPubIds.length > 0) {
      try {
        const input = allPubIds.map((publicationId: string) => ({ publicationId }));
        await withRetry(() => gql(admin,
          `#graphql
          mutation PublishablePublish($id: ID!, $input: [PublicationInput!]!) {
            publishablePublish(id: $id, input: $input) { userErrors { field message } }
          }`,
          { variables: { id: mapping.shopifyProductId, input } }
        ), `retry-channels-${sku}`);

        await prisma.productMapping.update({
          where: { id: mapping.id },
          data: { postProcessStatus: "channels", postProcessError: null },
        });
        mapping.postProcessStatus = "channels";
      } catch (e: any) {
        console.error(`[Bulk] SKU ${sku}: retryPostProcess channels failed: ${e?.message}`);
        await prisma.productMapping.update({
          where: { id: mapping.id },
          data: { postProcessError: `Channels: ${e?.message}`, postProcessRetries: { increment: 1 } },
        }).catch(() => {});
        return;
      }
    } else {
      await prisma.productMapping.update({
        where: { id: mapping.id },
        data: { postProcessStatus: "complete", postProcessError: null },
      });
      mapping.postProcessStatus = "complete";
    }

    // Mercados: apagar los MarketCatalog NO seleccionados (solo CREATE;
    // enforceMarkets nunca lanza — los errores solo se loguean)
    await enforceMarkets(shopDomain, mapping.shopifyProductId, config?.marketIds,
      (q, v) => withRetry(() => gql(admin, q, { variables: v }, shopDomain), `retry-markets-${sku}`));
  }

  // Step 3: Mark complete (images are handled separately by image queue if present)
  if (mapping.postProcessStatus === "channels") {
    await prisma.productMapping.update({
      where: { id: mapping.id },
      data: { postProcessStatus: "complete", postProcessError: null },
    });
  }
}

async function prepareAndLaunch(
  job: any,
  config: any,
  admin: any,
  columnMaps: Array<{ shopifyField: string; csvColumn: string | null; defaultValue: string | null }>,
  rules: any[],
  maps: { byBarcode: Map<string, LookupMatch>; bySku: Map<string, LookupMatch> },
  bySkuMapping: Map<string, {
    lastPrice: number | null; lastQuantity: number | null; lastCost: number | null;
    lastTitle: string | null; lastDescription: string | null; lastVendor: string | null;
    lastProductType: string | null; lastTags: string | null;
  }>,
  filterType?: string | null,
  filterSkus?: string | null,
  filterCategories?: string | null,
  locationId?: string,
  sourceKey?: string
): Promise<void> {
  // Claim atómico lookup→mutations (mismo patrón que tryFinalize): si count===0
  // el job fue cancelado mientras corría el lookup o prepare ya está en marcha
  // (doble llamada) → abortar sin resucitar un job cancelado ("cancel en caliente").
  const phaseClaim = await prisma.bulkJob.updateMany({
    where: { id: job.id, phase: "lookup" },
    data: { phase: "mutations" },
  });
  if (phaseClaim.count === 0) {
    console.log(`[Bulk] prepareAndLaunch abortado: job ${job.id.slice(0, 8)} ya no está en "lookup" (cancelado o preparación ya en marcha)`);
    return;
  }
  const workDir = job.workDir;
  const updateOpts = parseUpdateOptions(config.updateOptions);
  // Colecciones automáticas (ruleSet != null): se excluyen del mapeo —
  // add/remove sobre smart = no-ops y productSet.collections las contamina
  // con productos ajenos a sus reglas (verificado 2026-07).
  const autoCollectionIds = await getAutomaticCollectionIds(admin, job.shopDomain);
  const createFiles: string[] = [];
  const updateFiles: string[] = [];

  let createLines: string[] = [];
  let createMetas: MetaLine[] = [];
  let createBytes = 0;
  let updateLines: string[] = [];
  let updateMetas: MetaLine[] = [];
  let updateBytes = 0;

  let createFileIndex = 0;
  let updateFileIndex = 0;
  let unchangedCount = 0;
  let updateDebugLogged = 0;
  let totalCount = 0;
  let filteredOutCount = 0;
  let dedupedCount = 0;
  let excludedCount = 0;
  let zeroStockSkippedCount = 0;
  let matchedUpdateCount = 0;
  let matchedUnchangedCount = 0;
  const fieldRules = parseExcludeFieldRules(config.excludeFieldRules);
  let newCreateCount = 0;
  const allSkus: string[] = [];
  const errors: Array<{ sku: string; error: string; lineNumber?: number }> = [];
  let duplicateSkippedCount = 0;
  let tagDebugCount = 0;
  let priceDebugCount = 0;
  let stockDebugCount = 0;
  const priorityReplacements: Array<{ mappingId: string; oldConfigId: string; newSku: string; newEan: string }> = [];

  // Pre-load existing EAN mappings from OTHER suppliers for duplicate detection
  const existingEanMappings = new Map<string, { supplierSku: string; configName: string; mappingId: string; configId: string }>();
  // Also preload current supplier's own EANs to avoid self-duplicate false positives
  const selfEanMappings = new Set<string>();
  const shopSettings = await prisma.shopSettings.findUnique({ where: { shopDomain: job.shopDomain } });
  const duplicatePolicy = shopSettings?.duplicatePolicy || "skip_existing";
  const matchMode = shopSettings?.matchMode || "overwrite";

  {
    const allEanMappings = await prisma.productMapping.findMany({
      where: {
        shopDomain: job.shopDomain,
        ean: { not: null },
      },
      include: { config: { select: { name: true } } },
    });
    for (const m of allEanMappings) {
      if (!m.ean) continue;
      if (m.configId === config.id) {
        selfEanMappings.add(m.ean);
      } else if (duplicatePolicy !== "create_both") {
        existingEanMappings.set(m.ean, { supplierSku: m.supplierSku, configName: m.config.name, mappingId: m.id, configId: m.configId });
      }
    }
  }

  // Pre-load shopifyImages for all mappings of this config (for image change detection)
  const imagesBySku = new Map<string, string | null>();
  {
    const allMappings = await prisma.productMapping.findMany({
      where: { shopDomain: job.shopDomain, configId: job.configId },
      select: { supplierSku: true, shopifyImages: true },
    });
    for (const m of allMappings) {
      imagesBySku.set(m.supplierSku, m.shopifyImages);
    }
  }

  const flush = async (type: "create" | "update") => {
    if (type === "create") {
      if (createLines.length === 0) return;
      const inputPath = path.join(workDir, `create-input-${createFileIndex}.jsonl`);
      const metaPath = path.join(workDir, `create-meta-${createFileIndex}.jsonl`);
      await fs.writeFile(inputPath, createLines.join("\n") + "\n");
      await fs.writeFile(metaPath, createMetas.map((m) => JSON.stringify(m)).join("\n") + "\n");
      createFiles.push(inputPath);
      createLines = [];
      createMetas = [];
      createBytes = 0;
      createFileIndex++;
    } else {
      if (updateLines.length === 0) return;
      const inputPath = path.join(workDir, `update-input-${updateFileIndex}.jsonl`);
      const metaPath = path.join(workDir, `update-meta-${updateFileIndex}.jsonl`);
      await fs.writeFile(inputPath, updateLines.join("\n") + "\n");
      await fs.writeFile(metaPath, updateMetas.map((m) => JSON.stringify(m)).join("\n") + "\n");
      updateFiles.push(inputPath);
      updateLines = [];
      updateMetas = [];
      updateBytes = 0;
      updateFileIndex++;
    }
  };

  const pushCreate = async (inputObj: any, meta: MetaLine) => {
    const payload: any = { input: inputObj };
    const line = JSON.stringify(payload);
    createLines.push(line);
    createMetas.push(meta);
    createBytes += Buffer.byteLength(line);
    if (createBytes >= MAX_CHUNK_BYTES) await flush("create");
  };

  const pushUpdate = async (inputObj: any, meta: MetaLine, identifier?: { id: string }) => {
    const payload: any = { input: inputObj };
    if (identifier) payload.identifier = identifier;
    const line = JSON.stringify(payload);
    updateLines.push(line);
    updateMetas.push(meta);
    updateBytes += Buffer.byteLength(line);
    if (updateBytes >= MAX_CHUNK_BYTES) await flush("update");
  };

  const skuSet = filterSkus
    ? new Set(filterSkus.split(",").map((s) => s.trim().toLowerCase()))
    : null;
  const catSet = filterCategories
    ? new Set(filterCategories.split(",").map((s) => s.trim().toLowerCase()))
    : null;
  const hasAnyFilter = skuSet !== null || catSet !== null;

  const seenSkus = new Set<string>();
  const CHECKPOINT_INTERVAL = 500;
  const resumeFromLine = job.resumeFromLine || 0;
  let checkpointCounter = 0;

  for await (const item of streamFile(await getFeedFile(config.id, await resolveFileUrl(getEffectiveUrl(config))), config.csvDelimiter, 3, undefined, { skuOf: (row) => (getField(row, columnMaps, "sku") || row["sku"] || "").trim(), mappedSkuColumns: mappedSkuColumnsFrom(columnMaps) })) {
    const { row, lineNumber } = item;

    const sku = (getField(row, columnMaps, "sku") || row["sku"] || "").trim();
    // "Ausente = no está en el FICHERO": push ANTES del skip de resume (las
    // líneas ya procesadas en la pasada previa siguen en el fichero) — el
    // lookup de stock 0 (allSkus) debe ver todas las filas leídas.
    allSkus.push(sku);

    // Checkpoint/resume: skip lines already processed in a previous run
    if (lineNumber <= resumeFromLine) continue;

    if (!sku) {
      errors.push({ sku: "UNKNOWN", error: "systemError.empty_sku", lineNumber });
      continue;
    }

    const skuLower = sku.toLowerCase();
    const category = (() => {
      const m = columnMaps.find((c) => c.shopifyField === "category");
      if (!m || !m.csvColumn) return m?.defaultValue || "";
      return row[m.csvColumn] || m.defaultValue || "";
    })();

    if (hasAnyFilter) {
      const skuMatch = skuSet?.has(skuLower) ?? false;
      const catMatch = catSet?.has(category.toLowerCase()) ?? false;
      if (!skuMatch && !catMatch) {
        if (filteredOutCount < 3) {
        }
        filteredOutCount++;
        continue;
      }
    }
    if (seenSkus.has(skuLower)) { dedupedCount++; continue; }
    seenSkus.add(skuLower);

    totalCount++;

    // Checkpoint/resume: save progress every CHECKPOINT_INTERVAL rows.
    // Escritura condicional (phase=mutations): si cancelaron el job mientras se
    // preparaba, count===0 → abortar aquí sin persistir manifest ni lanzar ops.
    checkpointCounter++;
    if (checkpointCounter % CHECKPOINT_INTERVAL === 0) {
      const alive = await prisma.bulkJob
        .updateMany({ where: { id: job.id, phase: "mutations" }, data: { resumeFromLine: lineNumber } })
        .catch(() => null);
      if (alive && alive.count === 0) {
        console.log(`[Bulk] prepareAndLaunch cancelado durante la preparación (línea ${lineNumber}) → abortando`);
        return;
      }
    }

    const ean = (() => {
      const mapped = getField(row, columnMaps, "ean");
      if (mapped) return mapped;
      const m = columnMaps.find((c) => c.shopifyField === "ean");
      if (!m || !m.csvColumn) return row["ean"] || row["EAN"] || "";
      return row[m.csvColumn] || row["ean"] || row["EAN"] || "";
    })();

    const exclusion = isExcluded(row, columnMaps, config, getField, { sku, ean });
    if (exclusion.excluded) {
      excludedCount++;
      continue;
    }

    const costPrice = parseFloat((getField(row, columnMaps, "price") || "0").replace(",", "."));

    const prices = calculatePriceSync(rules, sku, category, costPrice);

    const quantity = parseInt(
      (() => {
        const m = columnMaps.find((c) => c.shopifyField === "quantity");
        if (!m || !m.csvColumn) return m?.defaultValue || "0";
        return row[m.csvColumn] || m.defaultValue || "0";
      })()
    );
    // Ensure quantity is never negative (Shopify doesn't accept negative stock)
    const stockQty = Math.max(0, quantity);

    // Match contra Shopify resuelto ANTES del skip de stock 0: hace falta para
    // distinguir CREAR (sin match) de ACTUALIZAR (con match). skipZeroStockCreate
    // = solo creaciones; si el producto ya existe, su stock se aplica aunque sea 0.
    const match = maps.byBarcode.get(ean) || maps.bySku.get(sku);

    if (config.skipZeroStockCreate && stockQty <= 0 && !match) {
      zeroStockSkippedCount++;
      excludedCount++;
      continue;
    }

    // Duplicate detection: check if same EAN exists from another supplier OR already in Shopify
    // AFTER exclusions — only check products that will actually be imported
    let priorityReplaceMappingId: string | undefined;
    let priorityReplaceConfigId: string | undefined;
    if (ean) {
      // Auto-clean stale duplicate logs if current supplier already owns this EAN
      if (selfEanMappings.has(ean)) {
        try {
          await prisma.duplicateLog.deleteMany({
            where: { shopDomain: job.shopDomain, ean },
          });
        } catch {}
      }

      const existingDup = existingEanMappings.get(ean);
      const inByBarcode = maps.byBarcode.has(ean);

      if (existingDup && !selfEanMappings.has(ean)) {
        // === CASE: Same EAN from another app-tracked supplier ===
        if (duplicatePolicy === "priority") {
          let priorityList: string[] = [];
          try {
            priorityList = shopSettings?.supplierPriority ? JSON.parse(shopSettings.supplierPriority) : [];
          } catch {
            priorityList = [];
          }
          const currentIndex = priorityList.indexOf(config.id);
          const existingIndex = priorityList.indexOf(existingDup.configId);
          const fallThrough = priorityList.length === 0 || (currentIndex === -1 && existingIndex === -1);
          // Empty priority list (or neither supplier assigned) — same as chunks checkDuplicate:
          // NOT a duplicate. Row falls through to the UPDATE path (match found via byBarcode),
          // fields filtered by updateOptions, SKU per matchMode. No duplicate logged.
          if (!fallThrough) {
            if (currentIndex === -1 || (existingIndex !== -1 && existingIndex <= currentIndex)) {
              await logDuplicate(job.shopDomain, ean, { supplierSku: existingDup.supplierSku, configId: existingDup.configId, config: { name: existingDup.configName }, shopifyProductId: "" }, config.id, sku);
              duplicateSkippedCount++;
              continue;
            }
            // Current supplier has HIGHER priority — replace old supplier's product
            priorityReplaceMappingId = existingDup.mappingId;
            priorityReplaceConfigId = existingDup.configId;
            // Track for post-processing: delete old mapping if it has a DIFFERENT SKU
            // (if same SKU, the upsert will reassign configId automatically)
            if (existingDup.supplierSku !== sku) {
              priorityReplacements.push({
                mappingId: existingDup.mappingId,
                oldConfigId: existingDup.configId,
                newSku: sku,
                newEan: ean,
              });
            }
          }
        } else {
          // skip_existing
          await logDuplicate(job.shopDomain, ean, { supplierSku: existingDup.supplierSku, configId: existingDup.configId, config: { name: existingDup.configName }, shopifyProductId: "" }, config.id, sku);
          duplicateSkippedCount++;
          continue;
        }
      } else if (maps.byBarcode.has(ean) && !selfEanMappings.has(ean)) {
        // === CASE: Same EAN found in Shopify but not from current supplier (external product) ===
        const matchInfo = maps.byBarcode.get(ean);
        const foundSku = (matchInfo?.sku || "").trim();
        // Same SKU (or SKU-less product) = same product (e.g. manually created) → NOT a
        // duplicate: fall through to UPDATE path, finalize adopts the mapping.
        // Parity with chunks (import-engine: only skip when the Shopify SKU differs).
        const sameSkuProduct = !foundSku || foundSku === sku;
        if (sameSkuProduct) {
          if (foundSku) {
            console.log(`[Bulk] External same-SKU adopt: EAN=${ean} SKU=${sku} → falling through to UPDATE for product ${matchInfo?.productId || ""}`);
          }
        } else if (duplicatePolicy === "skip_existing") {
          await logExternalDuplicate(job.shopDomain, ean, matchInfo?.productId || "", sku, config.id, config.name || "Proveedor", foundSku);
          duplicateSkippedCount++;
          continue;
        } else if (duplicatePolicy === "priority" && shopSettings?.applyToExternal === false) {
          // priority + applyToExternal disabled: skip external products
          await logExternalDuplicate(job.shopDomain, ean, matchInfo?.productId || "", sku, config.id, config.name || "Proveedor", foundSku);
          duplicateSkippedCount++;
          continue;
        }
        // priority + overwrite/update: let the product fall through to UPDATE path
        // (match will be found via byBarcode, product gets updated with current supplier's data)
      }
    }

    const matchingCategoryMaps = (config.categoryMaps || [])
      .filter((cm: any) => cm.csvCategory === category && cm.isActive);
    const collectionIds = matchingCategoryMaps
      .map((cm: any) => cm.collectionId)
      .filter((id: string) => !autoCollectionIds.has(id));
    const categoryTags = matchingCategoryMaps.map((cm: any) => cm.tags).filter(Boolean).join(",");
    const shopifyProductType = matchingCategoryMaps.find((cm: any) => cm.shopifyProductType)?.shopifyProductType || null;

    const csvTitle = getField(row, columnMaps, "title") || "";
    const csvDescription = getField(row, columnMaps, "description") || "";
    const csvVendor = getField(row, columnMaps, "brand") || "";
    const csvProductType = shopifyProductType || getField(row, columnMaps, "category") || "";
    const csvTagsRaw = [config.defaultTags, categoryTags, getField(row, columnMaps, "tags") || "", ...(config.brandTagEnabled ? [csvVendor] : [])].filter(Boolean);
    const csvTags = csvTagsRaw.flatMap((t: string) => t.split(",").map((s: string) => s.trim()).filter(Boolean)).sort();

    const meta: MetaLine = {
      sku,
      ean,
      costPrice,
      regularPrice: prices.regularPrice,
      compareAtPrice: prices.compareAtPrice,
      stockQty,
      category,
      collectionIds,
      title: csvTitle,
      description: csvDescription,
      vendor: csvVendor,
      productType: csvProductType,
      tags: csvTags.length > 0 ? csvTags : undefined,
    };

    if (match) {
      const mapping = bySkuMapping.get(sku);

      // Price/stock baselines: LIVE values from lookup (other suppliers/manual edits change them);
      // fall back to our own last-known values only when the lookup didn't return them.
      const livePrice = typeof match.shopifyPrice === "number" && !Number.isNaN(match.shopifyPrice) ? match.shopifyPrice : null;
      const priceBaselineLive = livePrice !== null;
      const lastPrice = priceBaselineLive ? livePrice : mapping?.lastPrice ?? null;
      const liveQty = locationId && match.shopifyQuantities && typeof match.shopifyQuantities[locationId] === "number"
        ? match.shopifyQuantities[locationId]
        : null;
      const stockBaselineLive = liveQty !== null;
      const lastQty = stockBaselineLive ? liveQty : mapping?.lastQuantity ?? null;
      const lastTitle = mapping?.lastTitle ?? null;
      const lastDescription = mapping?.lastDescription ?? null;
      const lastVendor = mapping?.lastVendor ?? null;
      const lastProductType = mapping?.lastProductType ?? null;
      const lastTags = mapping?.lastTags ?? null;

      const excludedFields = getExcludedFields(sku, fieldRules, ean);
      if (excludedFields) {
      }
      const effectiveOpts = excludedFields
        ? new Set([...updateOpts].filter((o) => !excludedFields.includes(o)))
        : updateOpts;

      // With productSet, price and stock are always sent in the mutation.
      // Track as "applied" whenever the option is selected (productSet handles idempotency).
      // Compare against previous values to detect actual changes.
      const priceChanged = effectiveOpts.has("price") && (lastPrice === null || Math.abs(lastPrice - prices.regularPrice) > 0.01);
      if (priceDebugCount < 5) {
        console.log(`[Bulk] PRICE DEBUG sku=${sku} live=${match.shopifyPrice ?? "undefined"} mapping=${mapping?.lastPrice ?? "null"} csv=${prices.regularPrice} optsPrice=${effectiveOpts.has("price")} changed=${priceChanged}`);
        priceDebugCount++;
      }
      const stockChanged = effectiveOpts.has("stock") && stockQty >= 0 && (lastQty === null || lastQty !== stockQty);
      if (stockDebugCount < 5) {
        console.log(`[Bulk] STOCK DEBUG sku=${sku} liveQty=${liveQty ?? "undefined"} mappingQty=${mapping?.lastQuantity ?? "null"} csv=${stockQty} location=${locationId ?? "none"} changed=${stockChanged}`);
        stockDebugCount++;
      }
      const costChanged =
        costPrice > 0 && !!match.inventoryItemId && Math.abs((match.shopifyCost ?? 0) - costPrice) > 0.001;
      const csvHasImages = effectiveOpts.has("images") && (() => {
        for (let i = 1; i <= 5; i++) { if (getField(row, columnMaps, `image${i}`)) return true; }
        return false;
      })();

      // Pre-compute non-price/stock field changes for accurate counting
      // Compare CSV vs current Shopify value from lookup
      const csvTitle = getField(row, columnMaps, "title") || "";
      const csvDescription = getField(row, columnMaps, "description") || "";
      const csvVendor = getField(row, columnMaps, "brand") || "";
      const titleBaseline = match.shopifyTitle ?? lastTitle ?? "";
      const descBaseline = match.shopifyDescription ?? lastDescription ?? "";
      const vendorBaseline = match.shopifyVendor ?? lastVendor ?? "";
      const ptBaseline = match.shopifyProductType ?? lastProductType ?? "";
      const titleChanged = effectiveOpts.has("name") && stripInvisible(csvTitle) !== stripInvisible(titleBaseline);
      const descriptionChanged = effectiveOpts.has("description") && normalizeHtml(csvDescription).trim() !== normalizeHtml(descBaseline).trim();
      const vendorChanged = effectiveOpts.has("vendor") && csvVendor.trim() !== "" && csvVendor.trim() !== vendorBaseline.trim();

      const productTypeChanged = effectiveOpts.has("productType") && csvProductType !== ptBaseline;
      // Opción 2: target = appTags ∪ (live − ownership) — preserva tags manuales
      // del merchant y poda los tags de config que ya no existen. El valor VIVO
      // de Shopify manda como baseline (incluso [] = borrado); sin live (lookup
      // sin tags) no se tocan tags. ownership = lastTags SOLO si es JSON array
      // (string plano del webhook pre-fix = sin propiedad → nada se poda).
      const tagLogicApplied = effectiveOpts.has("tags") && match.shopifyTags != null;
      const tagResult = tagLogicApplied
        ? computeTargetTags(csvTags, match.shopifyTags, parseTagOwnership(lastTags))
        : null;
      const tagsChanged = !!tagResult?.changed;
      // Ownership (lastTags) en updates: solo con lógica de tags aplicada, y
      // SIEMPRE (incluso csvTags vacío → "[]"): ownership = appTags gestionadas.
      // Sin lógica (checkbox off o sin live) → undefined → el ternario de
      // lastTags deja el campo intacto en BD.
      meta.tags = tagLogicApplied ? csvTags : undefined;
      if (tagsChanged && tagDebugCount < 5) {
        console.log(`[Bulk] TAG DEBUG sku=${sku} target=${JSON.stringify(tagResult?.target)} csvTags=${JSON.stringify(csvTags)} shopifyTags=${JSON.stringify(match.shopifyTags)} ownership=${JSON.stringify(parseTagOwnership(lastTags))} lastTags=${lastTags}`);
        tagDebugCount++;
      }

      // Detect image changes: compare CSV supplier URLs against DB's stored supplier URLs
      // (each mediaId in DB is paired with its original supplier URL — NOT Shopify CDN URLs)
      const csvImageUrls: string[] = [];
      if (effectiveOpts.has("images")) {
        for (let i = 1; i <= 5; i++) { const img = getField(row, columnMaps, `image${i}`); if (img) csvImageUrls.push(img.trim()); }
      }
      const dbImagesRaw = imagesBySku.get(sku);
      const dbImages: StoredImage[] = dbImagesRaw ? JSON.parse(dbImagesRaw) : [];
      const shopifyUrls = dbImages.map((img) => img.url).filter(Boolean);
      // Compare as sets — order may differ (re-added image is appended to DB)
      const csvUrlSet = new Set(csvImageUrls);
      const dbUrlSet = new Set(shopifyUrls);
      const imagesChanged = effectiveOpts.has("images") && csvImageUrls.length > 0 && (
        csvImageUrls.length !== shopifyUrls.length ||
        csvImageUrls.some((url) => !dbUrlSet.has(url)) ||
        shopifyUrls.some((url) => !csvUrlSet.has(url))
      );
      const skuChanged = matchMode === "overwrite" && match.sku && match.sku !== sku;

      // Skip products with NO changes — don't send mutation
      // BUT: if this is a priority replacement, always send UPDATE to reassign configId
      if (!priorityReplaceMappingId && !priceChanged && !stockChanged && !costChanged && !titleChanged && !descriptionChanged && !vendorChanged && !productTypeChanged && !tagsChanged && !imagesChanged && !skuChanged) {
        matchedUnchangedCount++;
        unchangedCount++;
        continue;
      }

      meta.productId = match.productId;
      meta.variantId = match.variantId;
      meta.inventoryItemId = match.inventoryItemId;
      meta.shopifySku = match.sku;
      meta.priceChanged = priceChanged;
      meta.stockChanged = stockChanged;
      meta.priceBaselineLive = priceBaselineLive;
      meta.stockBaselineLive = stockBaselineLive;
      meta.costChanged = costChanged;
      meta.titleChanged = titleChanged;
      meta.descriptionChanged = descriptionChanged;
      meta.vendorChanged = vendorChanged;
      meta.productTypeChanged = productTypeChanged;
      meta.tagsChanged = tagsChanged;
      meta.imagesChanged = imagesChanged;
      meta.images = csvImageUrls;
      meta.priceApplied = effectiveOpts.has("price");
      meta.stockApplied = effectiveOpts.has("stock") && stockQty >= 0;
      meta.nameApplied = effectiveOpts.has("name");
      meta.descriptionApplied = effectiveOpts.has("description");
      meta.vendorApplied = effectiveOpts.has("vendor");
      meta.productTypeApplied = effectiveOpts.has("productType");
      meta.skipPrice = excludedFields?.includes("price") || false;
      meta.skipStock = excludedFields?.includes("stock") || false;
      meta.prevPrice = lastPrice;
      meta.prevQty = lastQty;
      matchedUpdateCount++;

      const inputObj: any = mapCsvRowToProductSetUpdate(
        row,
        columnMaps,
        prices,
        collectionIds,
        locationId!,
        effectiveOpts,
        config.defaultTags || undefined,
        categoryTags || undefined,
        config.brandTagEnabled,
        shopifyProductType
      );
      // Opción 2: enviar SOLO el target calculado; sin cambios (o sin live /
      // checkbox off) se OMITE el campo → productSet deja tags intactos.
      // Sin esto, un config sin tags enviaría `tags: []` y limpiaría todos.
      if (tagResult && tagsChanged) inputObj.tags = tagResult.target;
      else delete inputObj.tags;
      // In "update" mode, preserve the existing Shopify SKU — don't send the file's SKU
      if (matchMode === "update" && inputObj.variants?.[0]) {
        delete inputObj.variants[0].sku;
      }
      // meta.images already set above from csvImageUrls (line ~1462).
      // Do NOT overwrite from inputObj.files — files are excluded from UPDATE productSet
      // (replace semantics) so inputObj.files is always undefined here.
      await pushUpdate(inputObj, meta, { id: match.productId });
    } else {
      const inputObj = mapCsvRowToProductSet(
        row,
        columnMaps,
        prices,
        collectionIds,
        locationId!,
        config.defaultTags || undefined,
        categoryTags || undefined,
        config.brandTagEnabled,
        shopifyProductType,
        config.productStatus || undefined
      );
      meta.images = inputObj.files?.map((f: any) => f.originalSource) || [];
      meta.replaceMappingId = priorityReplaceMappingId;
      meta.replaceOldConfigId = priorityReplaceConfigId;
      await pushCreate(inputObj, meta);
      newCreateCount++;
    }
  }

  await flush("create");
  await flush("update");

  // Checkpoint/resume: streaming complete, clear checkpoint
  await prisma.bulkJob.update({ where: { id: job.id }, data: { resumeFromLine: null } }).catch(() => {});

  console.log(`[Bulk] PREPARE SUMMARY: total=${totalCount}, filtered=${filteredOutCount}, deduped=${dedupedCount}, excluded=${excludedCount}, duplicates=${duplicateSkippedCount}, zeroStockSkip=${zeroStockSkippedCount}, matchedUpdate=${matchedUpdateCount}, matchedUnchanged=${matchedUnchangedCount}, newCreates=${newCreateCount}, unchangedTotal=${unchangedCount}, createFiles=${createFiles.length}, updateFiles=${updateFiles.length}`);

  const allSkusPath = path.join(workDir, "all-skus.jsonl");
  // F4: no persistir SKUs vacíos — un set con basura (filas sin SKU) haría que el pase
  // de ausentes clasifique "todo ausente" y ponga a 0 el stock de toda la tienda.
  const validSkus = allSkus.filter((s: string) => typeof s === "string" && s.trim());
  await fs.writeFile(allSkusPath, validSkus.map((s) => JSON.stringify(s)).join("\n") + "\n");

  const errorsPath = path.join(workDir, "errors.jsonl");
  await fs.writeFile(errorsPath, errors.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const priorityReplacementsPath = path.join(workDir, "priority-replacements.jsonl");
  await fs.writeFile(priorityReplacementsPath, priorityReplacements.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const manifest = {
    createFiles,
    updateFiles,
    allSkusPath,
    errorsPath,
    priorityReplacementsPath,
    unchangedCount,
    totalCount,
  };
  const manifestPath = path.join(workDir, "manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest));

  // Persistir manifest ANTES de lanzar: si el proceso cae a mitad,
  // el resume (reconcileStaleBulkJobs) puede recuperar las ops pendientes.
  // Claim condicional: si el job fue cancelado durante la preparación pesada,
  // no persistir ni lanzar ninguna op (el cancel debe cortar de verdad).
  const manifestClaim = await prisma.bulkJob.updateMany({
    where: { id: job.id, phase: "mutations" },
    data: {
      manifestPath,
      totalMutationOps: createFiles.length + updateFiles.length,
      totalCount,
      unchangedCount,
      excludedCount: excludedCount + duplicateSkippedCount,
      errorCount: errors.length,
    },
  });
  if (manifestClaim.count === 0) {
    console.log(`[Bulk] prepareAndLaunch cancelado antes de lanzar ops (create=${createFiles.length}, update=${updateFiles.length}) → abortando`);
    return;
  }

  // Update ImportLog so queue page shows totals immediately (not waiting for first op)
  await prisma.importLog.update({
    where: { id: job.logId },
    data: {
      totalProducts: totalCount,
      unchanged: unchangedCount,
      excludedCount: excludedCount + duplicateSkippedCount,
    },
  }).catch(() => {});

  // 0 mutation ops (todo unchanged/excluded): no llegará ningún webhook que
  // dispare finalize → finalizar YA con el mismo tryFinalize (claim atómico
  // mutations→finalizing; un cancel/reconcile concurrente pierde el claim).
  // Solo aplica con 0 archivos: cualquier fila a crear/actualizar genera ops
  // y sigue el flujo normal (imports grandes intactos).
  if (createFiles.length === 0 && updateFiles.length === 0) {
    console.log(`[Bulk] Job ${job.id.slice(0, 8)} con 0 mutation ops (todo unchanged) → finalize inmediato`);
    await tryFinalize(job, admin);
    return;
  }

  let launchedCreates = 0;
  let launchedUpdates = 0;

  // Proactive refresh before launching mutations
  await ensureFreshTokenForBulk(job.shopDomain);

  for (let i = 0; i < createFiles.length; i++) {
    // Gate por fichero: cancel durante la ventana de lanzamiento → parar aquí
    const gate = await prisma.bulkJob.findUnique({ where: { id: job.id }, select: { phase: true } });
    if (gate?.phase !== "mutations") {
      console.log(`[Bulk] Lanzamiento de ops cancelado (create ${i + 1}/${createFiles.length}, phase=${gate?.phase})`);
      return;
    }
    const pending = await prisma.bulkJobOp.create({
      data: { jobId: job.id, kind: "create", index: i, status: "pending" },
    });
    const opId = await stageAndLaunch(admin, PRODUCT_SET_MUTATION, createFiles[i], job.shopDomain);
    await prisma.bulkJobOp.update({
      where: { id: pending.id },
      data: { shopifyOpId: opId, status: "launched" },
    });
    launchedCreates++;
  }

  // Proactive refresh before launching updates
  await ensureFreshTokenForBulk(job.shopDomain);

  for (let i = 0; i < updateFiles.length; i++) {
    // Gate por fichero: cancel durante la ventana de lanzamiento → parar aquí
    const gate = await prisma.bulkJob.findUnique({ where: { id: job.id }, select: { phase: true } });
    if (gate?.phase !== "mutations") {
      console.log(`[Bulk] Lanzamiento de ops cancelado (update ${i + 1}/${updateFiles.length}, phase=${gate?.phase})`);
      return;
    }
    const pending = await prisma.bulkJobOp.create({
      data: { jobId: job.id, kind: "update", index: i, status: "pending" },
    });
    const opId = await stageAndLaunch(admin, PRODUCT_SET_MUTATION, updateFiles[i], job.shopDomain);
    await prisma.bulkJobOp.update({
      where: { id: pending.id },
      data: { shopifyOpId: opId, status: "launched" },
    });
    launchedUpdates++;
  }

}

async function handleMutationOpFinished(job: any, op: any, admin: any, status: string): Promise<void> {
  // Token de reclamo: solo la pasada que lo obtiene puede escribir en la op.
  // Si un heartbeat/reconcile resetea la op y otra pasada la reclama, el token
  // anterior queda invalidado → la pasada vieja NO escribe contadores (evita el doble conteo).
  const myClaimToken = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const claim = await prisma.bulkJobOp.updateMany({
    where: { id: op.id, status: "launched" },
    data: {
      status: "processing", startedAt: new Date(), progressCount: 0, progressTotal: null,
      shopifyStatus: null, shopifyObjectCount: null,
      liveCreatedCount: 0, liveUpdatedCount: 0, liveUnchangedCount: 0,
      progressUpdatedAt: new Date(), claimToken: myClaimToken,
    },
  });
  if (claim.count === 0) {
    return;
  }
  // Escritura gated por token: todo write de esta pasada sobre la op pasa por aqui.
  const beatOp = (data: any) =>
    prisma.bulkJobOp.updateMany({ where: { id: op.id, claimToken: myClaimToken }, data });

  if (status.toLowerCase() !== "completed") {
    await beatOp({ status: "failed" });
    await failJob(job, `systemError.op_bad_status`);
    return;
  }

  const config = await prisma.importConfig.findUnique({ where: { id: job.configId } });
  const sourceKey = config ? getSourceKey(config) : null;
  let manifest: any;
  try {
    manifest = JSON.parse(await fs.readFile(job.manifestPath, "utf-8"));
  } catch (e: any) {
    console.error(`[Bulk] handleMutationOpFinished: manifest not readable at ${job.manifestPath}: ${e?.message}`);
    await beatOp({ status: "failed" });
    return;
  }
  const workDir = job.workDir;

  const resultPath = path.join(workDir, `${op.kind}-result-${op.index}.jsonl`);
  try {
    await downloadOperationResult(admin, op.shopifyOpId, resultPath, job.shopDomain);
  } catch (e: any) {
    console.error(`[Bulk] Download FAILED: ${e?.message}`);
    await beatOp({ status: "launched", startedAt: null });
    return;
  }

  const metaPath = path.join(workDir, `${op.kind}-meta-${op.index}.jsonl`);
  const metaLines = await readJsonLines(metaPath);
  const resultLines = await readJsonLines(resultPath);
  await beatOp({ progressTotal: metaLines.length, progressUpdatedAt: new Date() }).catch(() => {});

  // Checkpoint por fila: si una pasada anterior murio a mitad del post-proceso (o fue reseteada
  // por stale) y otra pasada reclamo la op, las filas ya completadas se re-saltan y sus contadores
  // se restauran — sin reprocesar Shopify y sin reclasificar "create" como "update".
  // El nombre incluye op.id: si prepareAndLaunch recrea las ops, los checkpoints viejos quedan
  // huérfanos (limpiados con el workDir) y nunca se aplican a un result file nuevo.
  const processedPath = path.join(workDir, `${op.kind}-processed-${op.id}.jsonl`);
  const processedRecords = new Map<number, any>();
  try {
    for (const rec of await readJsonLines(processedPath)) {
      if (rec && typeof rec.i === "number") processedRecords.set(rec.i, rec);
    }
  } catch {
    // primer arranque / sin checkpoint todavía
  }
  if (processedRecords.size > 0) {
    console.log(`[Bulk] handleMutationOpFinished op ${op.id}: reanudando — ${processedRecords.size} filas ya completadas en pasada anterior (checkpoint)`);
  }
  // Serializa los appends: con filas en paralelo, varios checkpoints pueden encolarse a la vez
  // y esta cadena garantiza que cada línea se escriba completa (appendFile con 'a' es atómico
  // por línea, pero la cadena elimina cualquier riesgo de intercalado).
  let checkpointChain: Promise<void> = Promise.resolve();
  const appendCheckpoint = (rec: any) => {
    checkpointChain = checkpointChain
      .then(() => fs.appendFile(processedPath, JSON.stringify(rec) + "\n"))
      .catch(() => {});
    return checkpointChain;
  };

  const errorsPath = manifest.errorsPath;

  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  let priceChanges = 0;
  let stockChanges = 0;
  let costChanges = 0;
  let titleChanges = 0;
  let descChanges = 0;
  let vendorChanges = 0;
  let ptChanges = 0;
  let tagChanges = 0;
  let imgChanges = 0;
  let opErrors = 0;
  const transientRetries: Array<{ meta: MetaLine; error: string }> = [];
  const skuOverwriteQueue: Array<{ productId: string; variantId: string; newSku: string }> = [];
  const imageQueue: BulkImageTask[] = [];
  const shopSettings = await prisma.shopSettings.findUnique({ where: { shopDomain: job.shopDomain } });
  const matchMode = shopSettings?.matchMode || "overwrite";

  // Batch-load all existing mappings for this shop to avoid N+1 findUnique queries
  const allResultSkus = metaLines.map((m: any) => m?.sku).filter(Boolean);
  const existingMappingsMap = new Map<string, {
    shopifyProductId: string; lastPrice: number | null; lastComparePrice: number | null;
    lastQuantity: number | null; lastCost: number | null; lastTitle: string | null;
    lastDescription: string | null; lastVendor: string | null; lastProductType: string | null; lastTags: string | null;
    shopifyImages: string | null;
  }>();
  if (allResultSkus.length > 0) {
    try {
      const existingMappings = await prisma.productMapping.findMany({
        where: { shopDomain: job.shopDomain, supplierSku: { in: allResultSkus } },
        select: {
          supplierSku: true, shopifyProductId: true,
          lastPrice: true, lastComparePrice: true, lastQuantity: true, lastCost: true,
          lastTitle: true, lastDescription: true, lastVendor: true, lastProductType: true, lastTags: true,
          shopifyImages: true,
        },
      });
      for (const m of existingMappings) {
        existingMappingsMap.set(m.supplierSku, m);
      }
    } catch (e: any) {
      console.error(`[Bulk] Batch load existing mappings failed: ${e?.message}`);
    }
  }

  // Proactive refresh before post-processing mutations
  await ensureFreshTokenForBulk(job.shopDomain);
  const errorWrites: string[] = [];

  // Anti-zombi + contadores en vivo. beatLive escribe el trío (created/updated/unchanged) y el
  // heartbeat en UNA sola escritura gated por claimToken; si el count sale 0, otra pasada reclamó
  // la op (stale reset) → claimLost y esta pasada abandona sin escribir contadores (antes una
  // pasada huérfana seguía decenas de minutos rehaciendo filas ya hechas).
  let claimLost = false;
  let rowsProcessed = 0;
  let rowsSinceBeat = 0;
  let lastBeatAt = Date.now();
  const beatLive = async (extra: any = {}) => {
    const res = await beatOp({
      liveCreatedCount: createdCount,
      liveUpdatedCount: updatedCount,
      liveUnchangedCount: unchangedCount,
      progressUpdatedAt: new Date(),
      ...extra,
    }).catch(() => null);
    if (res && res.count === 0) claimLost = true;
    return res;
  };

  const processRow = async (i: number): Promise<void> => {
    try {
    const meta = metaLines[i] as MetaLine | undefined;
    const line = resultLines[i] as any;
    if (!meta) return;

    // Replay de checkpoint: fila completada por una pasada anterior → restaurar contadores
    // (con los flags reales grabados en esa pasada) y re-encolar trabajos post-loop idempotentes.
    const prior = processedRecords.get(i);
    if (prior) {
      if (prior.actuallyNew) {
        createdCount++;
      } else {
        updatedCount++;
        if (prior.priceChanged) priceChanges++;
        if (prior.stockChanged) stockChanges++;
        if (prior.costChanged) costChanges++;
        if (prior.titleChanged) titleChanges++;
        if (prior.descriptionChanged) descChanges++;
        if (prior.vendorChanged) vendorChanges++;
        if (prior.productTypeChanged) ptChanges++;
        if (prior.tagsChanged) tagChanges++;
        if (prior.imagesChanged) {
          imgChanges++;
          if (meta.images && meta.images.length > 0 && prior.productId) {
            imageQueue.push({
              productId: prior.productId,
              files: meta.images.map((url: string) => ({ originalSource: url, mediaContentType: "IMAGE" as any })),
              label: `SKU=${meta.sku} (bulk post-process)`,
            });
          }
        }
        if (matchMode === "overwrite" && meta.sku && meta.shopifySku && prior.variantId && meta.shopifySku !== meta.sku) {
          skuOverwriteQueue.push({ productId: prior.productId, variantId: prior.variantId, newSku: meta.sku });
        }
      }
      return;
    }

    const userErrors = extractUserErrors(line);
    if (userErrors.length > 0 || line.errors) {
      const errMsg = userErrors.join("; ") || "systemError.variable_error";
      const isTransient = errMsg.includes("currently being modified") || errMsg.includes("try again later");
      if (isTransient) {
        transientRetries.push({ meta, error: errMsg });
      } else {
        opErrors++;
        errorWrites.push(
          JSON.stringify({ sku: meta.sku, error: errMsg, lineNumber: 0 })
        );
      }
      return;
    }

    const product = line.data?.productSet?.product || line.data?.productCreate?.product || line.data?.productUpdate?.product;
    const variant = product?.variants?.edges?.[0]?.node;
    if (!product?.id) {
      opErrors++;
      errorWrites.push(JSON.stringify({ sku: meta.sku, error: "systemError.no_product_id" }));
      return;
    }

    const isNewProduct = op.kind === "create";

    // Check if product already existed (productSet is an upsert — Shopify returns existing product)
    const existingMapping = existingMappingsMap.get(meta.sku) || null;
    const actuallyNew = isNewProduct && !existingMapping;

    // For existing products sent as "create", detect actual changes by comparing with last known state
    let priceChanged = meta.priceChanged || false;
    let stockChanged = meta.stockChanged || false;
    let costChanged = meta.costChanged || false;
    let titleChanged = meta.titleChanged || false;
    let descriptionChanged = meta.descriptionChanged || false;
    let vendorChanged = meta.vendorChanged || false;
    let productTypeChanged = meta.productTypeChanged || false;
    let tagsChanged = meta.tagsChanged || false;
    let imagesChanged = meta.imagesChanged || false;
    if (!actuallyNew && existingMapping) {
      const csvPrice = meta.priceApplied !== false ? meta.regularPrice : undefined;
      const csvCompare = meta.priceApplied !== false ? meta.compareAtPrice : undefined;
      const csvQty = meta.stockApplied !== false ? meta.stockQty : undefined;
      const csvCost = meta.costPrice > 0 ? meta.costPrice : undefined;
      // Re-check against our last-known state — only when prepare did NOT have a live
      // baseline (mapping may be stale/polluted by other suppliers' webhooks)
      if (!meta.priceBaselineLive && csvPrice !== undefined && csvPrice !== existingMapping.lastPrice) priceChanged = true;
      if (!meta.priceBaselineLive && csvCompare !== undefined && csvCompare !== existingMapping.lastComparePrice) priceChanged = true;
      if (!meta.stockBaselineLive && csvQty !== undefined && csvQty !== existingMapping.lastQuantity) stockChanged = true;
      if (csvCost !== undefined && csvCost !== existingMapping.lastCost) costChanged = true;
      // Re-marcación SOLO para campos realmente enviados en la mutación
      // (meta.XApplied !== false: undefined en creates = todo se envía; false en
      // updates con opción apagada = el campo no viajó → NO contar ni aplicar).
      if (!titleChanged && meta.nameApplied !== false && meta.title && existingMapping.lastTitle !== null && meta.title !== existingMapping.lastTitle) titleChanged = true;
      if (!descriptionChanged && meta.descriptionApplied !== false && meta.description && existingMapping.lastDescription !== null && normalizeHtml(meta.description).trim() !== normalizeHtml(existingMapping.lastDescription).trim()) descriptionChanged = true;
      if (!vendorChanged && meta.vendorApplied !== false && meta.vendor && meta.vendor.trim() !== "" && existingMapping.lastVendor !== null && meta.vendor !== existingMapping.lastVendor) vendorChanged = true;
      if (!productTypeChanged && meta.productTypeApplied !== false && meta.productType && existingMapping.lastProductType !== null && meta.productType !== existingMapping.lastProductType) productTypeChanged = true;

    } else {
    }

    const csvImagesForMapping = meta.images?.length
      ? JSON.stringify(meta.images.map((url: string) => ({ mediaId: "", url })))
      : undefined;

    const existingMappingForImages = existingMappingsMap.get(meta.sku);
    const backfillImages = csvImagesForMapping && existingMappingForImages && !existingMappingForImages.shopifyImages
      ? csvImagesForMapping
      : undefined;

    await prisma.productMapping.upsert({
      where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: meta.sku } },
      create: {
        shopDomain: job.shopDomain,
        configId: job.configId,
        supplierSku: meta.sku,
        ean: meta.ean || null,
        shopifyProductId: product.id,
        shopifyVariantId: variant?.id ?? null,
        shopifyInventoryItemId: variant?.inventoryItem?.id ?? null,
        lastPrice: meta.regularPrice,
        lastComparePrice: meta.compareAtPrice,
        lastQuantity: meta.stockQty,
        lastCost: meta.costPrice > 0 ? meta.costPrice : null,
        lastTitle: meta.nameApplied !== false ? meta.title ?? null : null,
        lastDescription: meta.descriptionApplied !== false ? meta.description ?? null : null,
        lastVendor: meta.vendorApplied !== false ? meta.vendor ?? null : null,
        lastProductType: meta.productTypeApplied !== false ? meta.productType ?? null : null,
        lastTags: meta.tags ? JSON.stringify(meta.tags) : null,
        lastImportSource: sourceKey || null,
        postProcessStatus: actuallyNew ? "pending" : "complete",
        ...(csvImagesForMapping ? { shopifyImages: csvImagesForMapping } : {}),
      },
      update: {
        configId: job.configId,
        shopifyProductId: product.id,
        shopifyVariantId: variant?.id ?? null,
        shopifyInventoryItemId: variant?.inventoryItem?.id ?? null,
        lastPrice: meta.priceApplied !== false ? meta.regularPrice : undefined,
        lastComparePrice: meta.priceApplied !== false ? meta.compareAtPrice : undefined,
        lastQuantity: meta.stockApplied !== false ? meta.stockQty : undefined,
        lastCost: meta.costPrice > 0 ? meta.costPrice : undefined,
        lastTitle: meta.nameApplied !== false ? meta.title ?? undefined : undefined,
        lastDescription: meta.descriptionApplied !== false ? meta.description ?? undefined : undefined,
        lastVendor: meta.vendorApplied !== false ? meta.vendor ?? undefined : undefined,
        lastProductType: meta.productTypeApplied !== false ? meta.productType ?? undefined : undefined,
        lastTags: meta.tags ? JSON.stringify(meta.tags) : undefined,
        lastImportSource: sourceKey || undefined,
        postProcessStatus: actuallyNew ? "pending" : "complete",
        postProcessError: null,
        postProcessRetries: 0,
        ...(backfillImages ? { shopifyImages: backfillImages } : {}),
      },
    });

    if (actuallyNew) {
      createdCount++;

      // TEST: inventoryBulkToggleActivation deshabilitado — productSet ya incluye inventoryQuantities
      // Si el stock NO aparece bien en la tienda, descomentar este bloque:
      /*
      if (variant?.inventoryItem?.id) {
        try {
          const locId = await getLocationId(admin, job.shopDomain, job.configId);
          const actRes = await gql(admin,
            `#graphql
            mutation inventoryBulkToggleActivation($inventoryItemId: ID!, $inventoryItemUpdates: [InventoryBulkToggleActivationInput!]!) {
              inventoryBulkToggleActivation(inventoryItemId: $inventoryItemId, inventoryItemUpdates: $inventoryItemUpdates) {
                inventoryItem { id }
                inventoryLevels { location { id } }
                userErrors { field message code }
              }
            }`,
            {
              variables: {
                inventoryItemId: variant.inventoryItem.id,
                inventoryItemUpdates: [{ locationId: locId, activate: true }],
              },
            },
            job.shopDomain
          );
          const actErrors = actRes.data?.inventoryBulkToggleActivation?.userErrors;
          if (actErrors?.length > 0) {
            console.error(`[Bulk] SKU ${meta.sku}: inventoryBulkToggleActivation errors:`, JSON.stringify(actErrors));
          } else {
          }
        } catch (e: any) {
          console.error(`[Bulk] SKU ${meta.sku}: error activando inventory en ubicacion: ${e?.message}`);
        }
      }
      */

      const allPubIds: string[] = [];
      if (config?.publicationIds) {
        try { allPubIds.push(...JSON.parse(config.publicationIds)); } catch {}
      }
      if (allPubIds.length === 0 && config?.marketIds) {
        try { allPubIds.push(...JSON.parse(config.marketIds)); } catch {}
      }
      let channelsDeferred = false;
      if (allPubIds.length > 0) {
        try {
          const pubInput = allPubIds.map((publicationId: string) => ({ publicationId }));
          const pubRes = await withRetry(() => gql(admin,
            `#graphql
            mutation PublishablePublish($id: ID!, $input: [PublicationInput!]!) {
              publishablePublish(id: $id, input: $input) {
                userErrors { field message }
              }
            }`,
            { variables: { id: product.id, input: pubInput } },
            job.shopDomain
          ), `channels-${meta.sku}`);
          const pubErrors = pubRes.data?.publishablePublish?.userErrors || [];
          if (pubErrors.length > 0) {
            const isNotFound = pubErrors.some((e: any) => e.message?.includes("does not exist"));
            if (isNotFound) {
              console.error(`[Bulk] SKU ${meta.sku}: product ${product.id} not found for publish — deferring to retryPostProcess`);
              await prisma.productMapping.update({
                where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: meta.sku } },
                data: { postProcessStatus: "pending", postProcessError: "deferred_channels_not_found" },
              }).catch(() => {});
              channelsDeferred = true;
            } else {
              console.error(`[Bulk] SKU ${meta.sku}: publish userErrors:`, JSON.stringify(pubErrors));
            }
          }
        } catch (error: any) {
          console.error(`[Bulk] SKU ${meta.sku}: error publicando: ${error?.message}`);
        }
      }

      if (!channelsDeferred) {
        // Mercados: apagar los MarketCatalog NO seleccionados (solo CREATE;
        // si el publish se difirió lo hará el finalize de retryPostProcess)
        await enforceMarkets(job.shopDomain, product.id, config?.marketIds,
          (q, v) => withRetry(() => gql(admin, q, { variables: v }, job.shopDomain), `markets-${meta.sku}`));

        await prisma.productMapping.update({
          where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: meta.sku } },
          data: { postProcessStatus: "complete", postProcessError: null },
        }).catch(() => {});

        if (meta.images?.length) {
          try {
            const media = await pollProductMediaForImages(admin, product.id, job.shopDomain);
            if (media.length > 0) {
              const stored: StoredImage[] = media.map((m, i) => ({
                mediaId: m.mediaId,
                url: meta.images?.[i] || m.url,
              }));
              await prisma.productMapping.update({
                where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: meta.sku } },
                data: { shopifyImages: JSON.stringify(stored) },
              }).catch(() => {});
            }
          } catch {}
        }
      }
    } else {
      updatedCount++;
      if (priceChanged) priceChanges++;
      if (stockChanged) stockChanges++;
      if (costChanged) costChanges++;
      if (titleChanged) titleChanges++;
      if (descriptionChanged) descChanges++;
      if (vendorChanged) vendorChanges++;
      if (productTypeChanged) ptChanges++;
      if (tagsChanged) tagChanges++;
      if (imagesChanged) {
        imgChanges++;
        if (meta.images && meta.images.length > 0) {
          imageQueue.push({
            productId: product.id,
            files: meta.images.map((url: string) => ({ originalSource: url, mediaContentType: "IMAGE" as any })),
            label: `SKU=${meta.sku} (bulk post-process)`,
          });
        }
      }
      if (matchMode === "overwrite" && meta.sku && meta.shopifySku && variant?.id && meta.shopifySku !== meta.sku) {
        skuOverwriteQueue.push({ productId: product.id, variantId: variant.id, newSku: meta.sku });
      }
    }
    // Checkpoint de la fila completada (flags finales + ids) — al FINAL del try: si la fila
    // hizo continue antes (error/transient/sin producto) NO se registra y se reprocesa en reentrada.
    await appendCheckpoint({
      i,
      actuallyNew,
      priceChanged, stockChanged, costChanged, titleChanged, descriptionChanged,
      vendorChanged, productTypeChanged, tagsChanged, imagesChanged,
      productId: product.id,
      variantId: variant?.id ?? null,
    });
    } catch (loopErr: any) {
      console.error(`[Bulk] handleMutationOpFinished iteration ${i} CRASH: ${loopErr?.message}\n${loopErr?.stack}`);
      opErrors++;
      const crashSku = (metaLines[i] as any)?.sku || `unknown-${i}`;
      errorWrites.push(JSON.stringify({ sku: crashSku, error: `loop_crash: ${loopErr?.message}`, lineNumber: 0 }));
    }
  };

  // Filas en paralelo (concurrencia configurable, default 4): cada fila es independiente
  // (upsert + GraphQL rate-limited por el token-bucket global de rateLimitedGraphql, contadores
  // incrementados de forma síncrona en el event loop, checkpoints serializados por checkpointChain).
  const rowConcurrency = Math.max(1, Math.min(8, Number(process.env.BULK_ROW_CONCURRENCY) || 4));
  let nextRowIndex = 0;
  const rowWorker = async (): Promise<void> => {
    for (;;) {
      if (claimLost) return;
      const i = nextRowIndex++;
      if (i >= resultLines.length) return;
      // Heartbeat con contadores vivos: cada 5 filas completadas o como máximo cada 10s
      // (los contadores se actualizan casi en tiempo real en la UI; el umbral stale de 10 min
      // sigue muy por encima — 60× margen).
      if (rowsSinceBeat >= 5 || Date.now() - lastBeatAt >= 10_000) {
        rowsSinceBeat = 0;
        lastBeatAt = Date.now();
        await beatLive({ progressCount: rowsProcessed });
        if (claimLost) return;
      }
      await processRow(i);
      rowsProcessed++;
      rowsSinceBeat++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(rowConcurrency, Math.max(resultLines.length, 1)) }, () => rowWorker()));
  await checkpointChain; // drena checkpoints pendientes antes de decidir por el claim
  if (claimLost) {
    console.warn(`[Bulk] handleMutationOpFinished op ${op.id}: claim perdido durante el loop (otra pasada posee la op) — abandonando sin escribir contadores`);
    return;
  }

  await beatLive({ progressCount: resultLines.length });
  if (claimLost) return;

  await fs.appendFile(errorsPath, errorWrites.length ? errorWrites.join("\n") + "\n" : "");

  // SKU overwrite: productSet ignores sku in variants for existing products,
  // so we must use REST API to set the SKU after the mutation completes
  await beatLive();
  if (claimLost) return;
  if (skuOverwriteQueue.length > 0) {
    let skuOverwriteSuccess = 0;
    let skuOverwriteFailed = 0;
    let skuOverwriteBeat = 0;
    for (const { productId, variantId, newSku } of skuOverwriteQueue) {
      if (skuOverwriteBeat % 10 === 0) { await beatLive(); if (claimLost) return; }
      skuOverwriteBeat++;
      try {
        await setVariantSkuViaRest(job.shopDomain, productId, variantId, newSku);
        skuOverwriteSuccess++;
        console.log(`[Bulk] SKU overwrite OK: ${newSku} → variant ${variantId}`);
      } catch (e: any) {
        skuOverwriteFailed++;
        console.error(`[Bulk] SKU overwrite FAILED: ${newSku} → ${e?.message}`);
        errorWrites.push(JSON.stringify({ sku: newSku, error: `sku_overwrite_failed: ${e?.message}`, lineNumber: 0 }));
      }
    }
    await fs.appendFile(errorsPath, errorWrites.length ? errorWrites.join("\n") + "\n" : "");
    console.log(`[Bulk] SKU overwrite: ${skuOverwriteSuccess} ok, ${skuOverwriteFailed} failed`);
    await beatLive();
    if (claimLost) return;
  }

  // Process images: incremental update (must run even when skuOverwriteQueue is empty)
  if (imageQueue.length > 0) {
    console.log(`[Bulk] Processing ${imageQueue.length} image updates...`);
    await processBulkImageQueue(admin, imageQueue, job.shopDomain, 5, async () => { await beatLive(); });
    console.log(`[Bulk] Image processing complete`);
    await beatLive();
    if (claimLost) return;
  }

  // Retry transient errors ("currently being modified") via individual productSet mutations.
  // These happen when two concurrent imports modify the same product.
  let transientRetriedCount = 0;
  let transientFailedCount = 0;
  if (transientRetries.length > 0) {
    const RETRY_DELAYS = [3000, 7000, 15000];
    for (let attempt = 0; attempt <= RETRY_DELAYS.length && transientRetries.length > 0; attempt++) {
      await beatLive();
      if (claimLost) return;
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt - 1]));
      }
      const stillPending: typeof transientRetries = [];
      let transientBeat = 0;
      for (const { meta: rm } of transientRetries) {
        if (transientBeat % 10 === 0) { await beatLive(); if (claimLost) return; }
        transientBeat++;
        try {
          const handle = rm.sku ? `ip-${rm.sku.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}` : undefined;
          const identifier = rm.productId ? { id: rm.productId } : handle ? { handle } : undefined;
          const input: any = { title: rm.sku };
          if (rm.regularPrice > 0) input.price = String(rm.regularPrice);
          if (rm.compareAtPrice && rm.compareAtPrice > 0) input.compareAtPrice = String(rm.compareAtPrice);
          if (rm.ean) input.barcode = rm.ean;
          if (rm.collectionIds?.length) input.collections = rm.collectionIds;

          const res = await withRetry(
            () => gql(admin, PRODUCT_SET_MUTATION, { variables: { identifier, input } }, job.shopDomain),
            `transient-retry-${rm.sku}`
          );
          const errs = extractUserErrors(res);
          if (errs.length > 0) {
            const stillTransient = errs.some((e: string) => e.includes("currently being modified"));
            if (stillTransient && attempt < RETRY_DELAYS.length) {
              stillPending.push({ meta: rm, error: errs.join("; ") });
            } else {
              transientFailedCount++;
              errorWrites.push(JSON.stringify({ sku: rm.sku, error: `retry_failed: ${errs.join("; ")}`, lineNumber: 0 }));
              console.error(`[Bulk] SKU=${rm.sku}: transient retry failed: ${errs.join("; ")}`);
            }
          } else {
            const product = res.data?.productSet?.product;
            if (product?.id) {
              transientRetriedCount++;
              const variant = product.variants?.edges?.[0]?.node;
              await prisma.productMapping.upsert({
                where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: rm.sku } },
                create: {
                  shopDomain: job.shopDomain, configId: job.configId, supplierSku: rm.sku,
                  ean: rm.ean || null, shopifyProductId: product.id,
                  shopifyVariantId: variant?.id ?? null, shopifyInventoryItemId: variant?.inventoryItem?.id ?? null,
                  lastPrice: rm.regularPrice, lastComparePrice: rm.compareAtPrice, lastQuantity: rm.stockQty,
                  lastCost: rm.costPrice > 0 ? rm.costPrice : null,
                  lastTitle: rm.nameApplied !== false ? rm.title ?? null : null,
                  lastDescription: rm.descriptionApplied !== false ? rm.description ?? null : null,
                  lastVendor: rm.vendorApplied !== false ? rm.vendor ?? null : null,
                  lastProductType: rm.productTypeApplied !== false ? rm.productType ?? null : null,
                  lastTags: rm.tags ? JSON.stringify(rm.tags) : null,
                  lastImportSource: sourceKey || null,
                  postProcessStatus: op.kind === "create" ? "pending" : "complete",
                },
                update: {
                  shopifyProductId: product.id, shopifyVariantId: variant?.id ?? null,
                  shopifyInventoryItemId: variant?.inventoryItem?.id ?? null,
                  lastPrice: rm.regularPrice, lastComparePrice: rm.compareAtPrice, lastQuantity: rm.stockQty,
                  lastCost: rm.costPrice > 0 ? rm.costPrice : null,
                  lastTitle: rm.nameApplied !== false ? rm.title ?? undefined : undefined,
                  lastDescription: rm.descriptionApplied !== false ? rm.description ?? undefined : undefined,
                  lastVendor: rm.vendorApplied !== false ? rm.vendor ?? undefined : undefined,
                  lastProductType: rm.productTypeApplied !== false ? rm.productType ?? undefined : undefined,
                  lastTags: rm.tags ? JSON.stringify(rm.tags) : undefined,
                  lastImportSource: sourceKey || undefined,
                  postProcessStatus: op.kind === "create" ? "pending" : "complete", postProcessError: null, postProcessRetries: 0,
                },
              }).catch(() => {});
              if (op.kind === "create") {
                const existedBefore = await prisma.productMapping.findUnique({
                  where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: rm.sku } },
                  select: { shopifyProductId: true, lastPrice: true, lastComparePrice: true, lastQuantity: true, lastCost: true, lastTitle: true, lastDescription: true, lastVendor: true, lastProductType: true, lastTags: true },
                }).catch(() => null);
                if (!existedBefore) {
                  createdCount++;
                } else {
                  let rePriceChanged = false, reStockChanged = false, reCostChanged = false;
                  let reTitleChanged = false, reDescChanged = false, reVendorChanged = false, rePtChanged = false, reTagsChanged = false;
                  if (rm.regularPrice !== existedBefore.lastPrice || rm.compareAtPrice !== existedBefore.lastComparePrice) rePriceChanged = true;
                  if (rm.stockQty !== existedBefore.lastQuantity) reStockChanged = true;
                  if (rm.costPrice > 0 && rm.costPrice !== existedBefore.lastCost) reCostChanged = true;
                  if (rm.title && existedBefore.lastTitle !== null && rm.title !== existedBefore.lastTitle) reTitleChanged = true;
                  if (rm.description && existedBefore.lastDescription !== null && rm.description !== existedBefore.lastDescription) reDescChanged = true;
                  if (rm.vendor && existedBefore.lastVendor !== null && rm.vendor !== existedBefore.lastVendor) reVendorChanged = true;
                  if (rm.productType && existedBefore.lastProductType !== null && rm.productType !== existedBefore.lastProductType) rePtChanged = true;
                  if (rm.tags && existedBefore.lastTags !== null) {
                    const csvTagsJson = JSON.stringify(rm.tags);
                    let existingTagsArr: unknown;
                    try { existingTagsArr = JSON.parse(existedBefore.lastTags || "[]"); } catch { existingTagsArr = [existedBefore.lastTags || ""]; }
                    const existingTagsNormalized = (Array.isArray(existingTagsArr) ? existingTagsArr : [])
                      .flatMap((t: unknown) => (typeof t === "string" ? t.split(",").map((s: string) => s.trim()) : []))
                      .filter(Boolean).sort();
                    if (csvTagsJson !== JSON.stringify(existingTagsNormalized)) reTagsChanged = true;
                  }
                  if (rePriceChanged || reStockChanged || reCostChanged || reTitleChanged || reDescChanged || reVendorChanged || rePtChanged || reTagsChanged) {
                    updatedCount++;
                    if (rePriceChanged) priceChanges++;
                    if (reStockChanged) stockChanges++;
                    if (reCostChanged) costChanges++;
                    if (reTitleChanged) titleChanges++;
                    if (reDescChanged) descChanges++;
                    if (reVendorChanged) vendorChanges++;
                    if (rePtChanged) ptChanges++;
                    if (reTagsChanged) tagChanges++;
                  } else {
                    unchangedCount++;
                  }
                }
              }
              else updatedCount++;
            } else {
              transientFailedCount++;
              errorWrites.push(JSON.stringify({ sku: rm.sku, error: "retry_no_product_id", lineNumber: 0 }));
            }
          }
        } catch (e: any) {
          stillPending.push({ meta: rm, error: e?.message || "retry_exception" });
        }
      }
      transientRetries.length = 0;
      transientRetries.push(...stillPending);
    }
    // Any remaining transient retries are permanent failures
    for (const { meta: rm, error: rErr } of transientRetries) {
      transientFailedCount++;
      errorWrites.push(JSON.stringify({ sku: rm.sku, error: `retry_exhausted: ${rErr}`, lineNumber: 0 }));
    }
  }

  // Escritura final gated por claimToken: si esta pasada fue superada (stale reset + otra
  // pasada reclamó la op), count===0 → NO escribimos contadores (evita doble conteo de create/update).
  const finish = await beatLive({ status: "processed" });
  if (!finish || finish.count === 0) {
    console.warn(`[Bulk] handleMutationOpFinished op ${op.id}: claim superseded (o error de BD) — otra pasada posee la op; omitiendo escritura de contadores`);
    return;
  }

  await prisma.bulkJob.update({
    where: { id: job.id },
    data: {
      mutationOpsDone: { increment: 1 },
      createCount: { increment: op.kind === "create" ? createdCount : 0 },
      updateCount: { increment: updatedCount },
      unchangedCount: { increment: unchangedCount },
      priceChanges: { increment: priceChanges },
      stockChanges: { increment: stockChanges },
      costChanges: { increment: costChanges },
      titleChanges: { increment: titleChanges },
      descriptionChanges: { increment: descChanges },
      vendorChanges: { increment: vendorChanges },
      productTypeChanges: { increment: ptChanges },
      tagsChanges: { increment: tagChanges },
      imageChanges: { increment: imgChanges },
      errorCount: { increment: opErrors },
    },
  });

  // Update ImportLog progress periodically
  const freshJob = await prisma.bulkJob.findUnique({ where: { id: job.id } });
  if (freshJob) {
    await prisma.importLog.update({
      where: { id: job.logId },
      data: {
        totalProducts: freshJob.totalCount,
        created: freshJob.createCount,
        updated: freshJob.updateCount,
        unchanged: freshJob.unchangedCount,
        excludedCount: freshJob.excludedCount,
        priceChanges: freshJob.priceChanges,
        stockChanges: freshJob.stockChanges,
        costChanges: freshJob.costChanges,
        titleChanges: freshJob.titleChanges,
        descriptionChanges: freshJob.descriptionChanges,
        vendorChanges: freshJob.vendorChanges,
        productTypeChanges: freshJob.productTypeChanges,
        tagsChanges: freshJob.tagsChanges,
        imageChanges: freshJob.imageChanges,
      },
    }).catch(() => {});
  }

  const fresh = await prisma.bulkJob.findUnique({ where: { id: job.id } });
  if (fresh && fresh.mutationOpsDone >= fresh.totalMutationOps) {
    await tryFinalize(fresh, admin);
  }
}

// Claim atómico de la fase de finalización para evitar dobles finalizes (webhook + resume a la vez).
async function tryFinalize(job: any, admin: any): Promise<void> {
  const claimed = await prisma.bulkJob.updateMany({
    where: { id: job.id, phase: "mutations" },
    data: { phase: "finalizing" },
  });
  if (claimed.count === 0) return;

  const fresh = await prisma.bulkJob.findUnique({ where: { id: job.id } });
  if (!fresh) return;
  await finalizeBulkImport(fresh, admin);
}

async function finalizeBulkImport(job: any, admin: any): Promise<void> {
  const workDir = job.workDir;
  let manifest: any;
  try {
    manifest = JSON.parse(await fs.readFile(job.manifestPath, "utf-8"));
  } catch (e: any) {
    console.error(`[Bulk] Finalize: manifest not found at ${job.manifestPath} → ${e?.message}`);
    await failJob(job, "systemError.finalize_no_manifest");
    return;
  }
  const log = await prisma.importLog.findUnique({ where: { id: job.logId } });
  if (!log) {
    await prisma.bulkJob.update({ where: { id: job.id }, data: { phase: "done" } });
    return;
  }
  // Allow finalize to complete even if log was overwritten to "failed" by stale_job_cleanup
  // Finalize will write the real counts and correct status at the end

  try {
  const config = await prisma.importConfig.findUnique({ where: { id: job.configId } });
  const sourceKey = config ? getSourceKey(config) : null;
  const locationId = await getLocationId(admin, job.shopDomain, job.configId);

    await ensureFreshTokenForBulk(job.shopDomain);

    const allSkus = new Set(
      (await readJsonLines(manifest.allSkusPath)).filter((s: any) => typeof s === "string" && s.trim())
    );
    const existingMappings = await prisma.productMapping.findMany({
      where: { shopDomain: job.shopDomain, configId: job.configId, ...(sourceKey ? { lastImportSource: sourceKey } : {}) },
    });

    // productSet does NOT reliably set inventoryQuantities for UPDATES (only for creates).
    // We must set stock explicitly using inventorySetQuantities with absolute values from the CSV.
    const skuStockMap = new Map<string, number>();
    // Reglas por-SKU vivas: respetar "Omitir stock" aunque el prepare corrió con otra config
    const liveConfig = await prisma.importConfig.findUnique({ where: { id: job.configId }, select: { excludeFieldRules: true } });
    const liveFieldRules = parseExcludeFieldRules(liveConfig?.excludeFieldRules);
    for (const metaPath of manifest.updateFiles || []) {
      try {
        const metaFile = metaPath.replace("-input-", "-meta-");
        const metaLines = await readJsonLines(metaFile);
        for (const ml of metaLines) {
          const meta = ml as MetaLine;
          if (!meta.sku || meta.stockQty === undefined) continue;
          if (meta.skipStock === true || meta.stockApplied === false) continue;
          const liveSkip = getExcludedFields(meta.sku, liveFieldRules, meta.ean);
          if (liveSkip && liveSkip.includes("stock")) continue;
          skuStockMap.set(meta.sku, meta.stockQty);
        }
      } catch {}
    }
    for (const metaPath of manifest.createFiles || []) {
      try {
        const metaFile = metaPath.replace("-input-", "-meta-");
        const metaLines = await readJsonLines(metaFile);
        for (const ml of metaLines) {
          const meta = ml as MetaLine;
          if (meta.sku && meta.stockQty !== undefined) {
            skuStockMap.set(meta.sku, meta.stockQty);
          }
        }
      } catch {}
    }

    if (skuStockMap.size > 0) {
      const inventoryUpdates: Array<{ inventoryItemId: string; quantity: number; sku: string }> = [];
      for (const mapping of existingMappings) {
        if (!skuStockMap.has(mapping.supplierSku)) continue;
        if (!mapping.shopifyInventoryItemId) continue;
        const targetQty = skuStockMap.get(mapping.supplierSku)!;
        inventoryUpdates.push({
          inventoryItemId: mapping.shopifyInventoryItemId,
          quantity: targetQty,
          sku: mapping.supplierSku,
        });
      }

      // Ensure inventory is activated at the location before setting quantities.
      // If the product was created by another supplier or the location was activated
      // after creation, inventorySetQuantities fails with "not stocked at the location".
      const activationSet = new Set<string>();
      for (const u of inventoryUpdates) {
        if (activationSet.has(u.inventoryItemId)) continue;
        activationSet.add(u.inventoryItemId);
        try {
          await gql(admin,
            `#graphql
            mutation inventoryBulkToggleActivation($inventoryItemId: ID!, $inventoryItemUpdates: [InventoryBulkToggleActivationInput!]!) {
              inventoryBulkToggleActivation(inventoryItemId: $inventoryItemId, inventoryItemUpdates: $inventoryItemUpdates) {
                inventoryItem { id }
                userErrors { field message code }
              }
            }`,
            { variables: { inventoryItemId: u.inventoryItemId, inventoryItemUpdates: [{ locationId, activate: true }] } },
            job.shopDomain
          );
        } catch (e: any) {
          console.error(`[Bulk] inventory activation failed for ${u.inventoryItemId} (SKU ${u.sku}): ${e?.message}`);
        }
      }

      const INVENTORY_SET_MUTATION = `#graphql
        mutation inventorySetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
          inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
            userErrors { field message }
          }
        }
      `;

      let stockSetCount = 0;
      let stockSetErrors = 0;
      const batchSize = 100;
      for (let i = 0; i < inventoryUpdates.length; i += batchSize) {
        const batch = inventoryUpdates.slice(i, i + batchSize);
        try {
          const res = await gql(admin, INVENTORY_SET_MUTATION, {
            variables: {
              input: {
                name: "available",
                reason: "correction",
                quantities: batch.map((u) => ({
                  inventoryItemId: u.inventoryItemId,
                  locationId,
                  quantity: u.quantity,
                  changeFromQuantity: null,
                })),
              },
              idempotencyKey: `bulk-inv-set-${job.id}-${i}-${Date.now()}`,
            },
          }, job.shopDomain);
          const userErrors = res.data?.inventorySetQuantities?.userErrors || [];
          if (userErrors.length > 0) {
            console.error(`[Bulk] inventorySetQuantities errors:`, userErrors.map((e: any) => e.message).join("; "));
            stockSetErrors += batch.length;
          } else {
            stockSetCount += batch.length;
          }
        } catch (e: any) {
          console.error(`[Bulk] inventorySetQuantities batch ${i} failed: ${e?.message}`);
          stockSetErrors += batch.length;
        }
      }
    }

    // Zero stock for SKUs absent from the CSV.
    if (allSkus.size === 0) {
      console.warn(`[Bulk] Pase de stock ausente OMITIDO (job ${job.id}): el feed no aportó ningún SKU válido — no se pone stock a 0`);
    }

    for (const mapping of existingMappings) {
      if (allSkus.size > 0 && !allSkus.has(mapping.supplierSku) && (mapping.lastQuantity || 0) > 0) {
        try {
          await gql(admin,
            `#graphql
            mutation inventoryAdjustQuantities($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
              inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
                inventoryAdjustmentGroup { id }
                userErrors { field message code }
              }
            }`,
            {
              variables: {
                input: {
                  reason: "correction",
                  name: "available",
                  changes: [{
                    inventoryItemId: mapping.shopifyInventoryItemId || mapping.shopifyProductId,
                    locationId,
                    delta: -(mapping.lastQuantity || 0),
                    changeFromQuantity: null,
                  }],
                },
                idempotencyKey: `bulk-inv-absent-${mapping.shopifyInventoryItemId || mapping.shopifyProductId}-${locationId}-${Date.now()}`,
              },
            },
            job.shopDomain
          );
          await prisma.productMapping.update({
            where: { id: mapping.id },
            data: { lastQuantity: 0 },
          }).catch(() => {});
        } catch {
          // no detener la importación
        }
      }
    }


    // Activate channels for products that were deferred (publishablePublish failed with "does not exist")
    // These products exist in Shopify but weren't published to channels yet
    try {
      const deferredMappings = await prisma.productMapping.findMany({
        where: {
          shopDomain: job.shopDomain,
          configId: job.configId,
          postProcessStatus: "pending",
        },
      });
      if (deferredMappings.length > 0) {
        const allPubIds: string[] = [];
        if (config?.publicationIds) {
          try { allPubIds.push(...JSON.parse(config.publicationIds)); } catch {}
        }
        if (allPubIds.length === 0 && config?.marketIds) {
          try { allPubIds.push(...JSON.parse(config.marketIds)); } catch {}
        }
        if (allPubIds.length > 0) {
          let channelsActivated = 0;
          for (const mapping of deferredMappings) {
            try {
              const pubInput = allPubIds.map((pid: string) => ({ publicationId: pid }));
              const res = await withRetry(() => gql(admin,
                `#graphql
                mutation PublishablePublish($id: ID!, $input: [PublicationInput!]!) {
                  publishablePublish(id: $id, input: $input) { userErrors { field message } }
                }`,
                { variables: { id: mapping.shopifyProductId, input: pubInput } },
                job.shopDomain
              ), `finalize-channels-${mapping.supplierSku}`);
              const errs = res.data?.publishablePublish?.userErrors || [];
              if (errs.length === 0) {
                channelsActivated++;
                await prisma.productMapping.update({
                  where: { id: mapping.id },
                  data: { postProcessStatus: "complete", postProcessError: null },
                }).catch(() => {});
                // Mercados: el producto acaba de existir/publicarse → apagar los
                // MarketCatalog NO seleccionados (mismo criterio que en el create)
                await enforceMarkets(job.shopDomain, mapping.shopifyProductId, config?.marketIds,
                  (q, v) => withRetry(() => gql(admin, q, { variables: v }, job.shopDomain), `finalize-markets-${mapping.supplierSku}`));
              } else {
                console.error(`[Bulk] Finalize channels SKU ${mapping.supplierSku}: userErrors:`, JSON.stringify(errs));
                await prisma.productMapping.update({
                  where: { id: mapping.id },
                  data: { postProcessStatus: "error_permanent", postProcessError: `finalize_channels: ${errs.map((e: any) => e.message).join("; ")}` },
                }).catch(() => {});
              }
            } catch (e: any) {
              console.error(`[Bulk] Finalize channels SKU ${mapping.supplierSku}: ${e?.message}`);
              await prisma.productMapping.update({
                where: { id: mapping.id },
                data: { postProcessRetries: { increment: 1 }, postProcessError: `finalize_channels: ${e?.message}` },
              }).catch(() => {});
            }
          }
          console.log(`[Bulk] Finalize: activated channels for ${channelsActivated}/${deferredMappings.length} deferred products`);
        }
      }
    } catch (e: any) {
      console.error(`[Bulk] Finalize channel activation error: ${e?.message}`);
    }

    // Process priority replacements: delete old mapping
    if (manifest.priorityReplacementsPath) {
      try {
        const replacements = await readJsonLines(manifest.priorityReplacementsPath);
        for (const rep of replacements) {
          try {
            await prisma.productMapping.delete({ where: { id: rep.mappingId } }).catch(() => {});
          } catch (error: any) {
            console.error(`[Bulk] Priority replacement error for SKU ${rep.newSku}:`, error?.message);
          }
        }
      } catch {
        // priority-replacements.jsonl may not exist
      }
    }

    const errors = await readJsonLines(manifest.errorsPath);
    const status = errors.length > 0 ? "completed_with_errors" : "completed";

    await prisma.importLog.update({
      where: { id: log.id },
      data: {
        status,
        totalProducts: job.totalCount,
        created: job.createCount,
        updated: job.updateCount,
        unchanged: job.unchangedCount,
        priceChanges: job.priceChanges,
        stockChanges: job.stockChanges,
        costChanges: job.costChanges,
        titleChanges: job.titleChanges,
        descriptionChanges: job.descriptionChanges,
        vendorChanges: job.vendorChanges,
        productTypeChanges: job.productTypeChanges,
        tagsChanges: job.tagsChanges,
        imageChanges: job.imageChanges,
        excludedCount: job.excludedCount,
        errors: errors.length > 0 ? JSON.stringify(errors) : null,
        completedAt: new Date(),
      },
    });

    await prisma.importConfig.update({
      where: { id: job.configId },
      data: { lastImportAt: new Date() },
    });

    await prisma.bulkJob.update({
      where: { id: job.id },
      data: { phase: "done" },
    });

    // Mark the queue item as completed so processNext can launch the next queued import
    await prisma.importQueue.updateMany({
      where: { configId: job.configId, logId: log.id, status: "running" },
      data: { status: "completed", finishedAt: new Date() },
    }).catch(() => {});

    // Trigger processNext so the next queued import starts immediately
    try {
      const { processNext } = await import("./queue-manager.server");
      await processNext(job.shopDomain);
    } catch {}

    await sendNotification({
      shopDomain: job.shopDomain,
      status,
      totalProducts: job.totalCount,
      created: job.createCount,
      updated: job.updateCount,
      unchanged: job.unchangedCount,
      priceChanges: job.priceChanges,
      stockChanges: job.stockChanges,
      costChanges: job.costChanges,
      titleChanges: job.titleChanges,
      descriptionChanges: job.descriptionChanges,
      vendorChanges: job.vendorChanges,
      productTypeChanges: job.productTypeChanges,
      tagsChanges: job.tagsChanges,
      imageChanges: job.imageChanges,
      errors,
      duration: `${Math.round((Date.now() - new Date(log.startedAt).getTime()) / 1000)}s`,
    });

    await cleanupOldLogs(job.configId).catch(() => {});
    clearBulkActive(job.shopDomain);
    invalidateNavCounts(job.shopDomain);
  } catch (error: any) {
    clearBulkActive(job.shopDomain);
    await failJob(job, error?.message || "systemError.finalize_error");
  }
}

export async function failJob(job: any, message: string): Promise<void> {
  console.error(`[Bulk] Job ${job.id} fallido: ${message}`);

  await prisma.bulkJob.update({
    where: { id: job.id },
    data: { phase: "failed" },
  });
  invalidateNavCounts(job.shopDomain);

  const log = await prisma.importLog.findUnique({ where: { id: job.logId } });
  if (log) {
    await prisma.importLog.update({
      where: { id: log.id },
      data: {
        status: "failed",
        errors: JSON.stringify([{ sku: "SYSTEM", error: message, lineNumber: 0 }]),
        completedAt: new Date(),
      },
    });
  }

  await sendNotification({
    shopDomain: job.shopDomain,
    status: "failed",
    totalProducts: job.totalCount,
    created: 0,
    updated: 0,
    unchanged: 0,
    priceChanges: 0,
    stockChanges: 0,
    costChanges: 0,
    titleChanges: 0,
    descriptionChanges: 0,
    vendorChanges: 0,
    productTypeChanges: 0,
    tagsChanges: 0,
    imageChanges: 0,
    errors: [{ sku: "SYSTEM", error: message, lineNumber: 0 }],
    duration: "0s",
  });

  // Release queue item so the next queued import can start
  await prisma.importQueue.updateMany({
    where: { configId: job.configId, logId: job.logId, status: "running" },
    data: { status: "failed", finishedAt: new Date() },
  }).catch(() => {});
  try {
    const { processNext } = await import("./queue-manager.server");
    await processNext(job.shopDomain);
  } catch {}
  clearBulkActive(job.shopDomain);
}

// Limpieza de jobs stuck (sin lookupOpId o manifestPath) que no se resolverán solos
export async function forceCleanupStuckBulkJobs(shopDomain?: string): Promise<{ cleaned: number; details: string[] }> {
  const where: any = {
    phase: { in: ["lookup", "mutations", "finalizing"] },
  };
  if (shopDomain) where.shopDomain = shopDomain;

  const jobs = await prisma.bulkJob.findMany({ where, include: { ops: true } });
  const details: string[] = [];
  let cleaned = 0;

  for (const job of jobs) {
    const ageMs = Date.now() - new Date(job.createdAt).getTime();

    // Jobs stuck in lookup without lookupOpId
    if (job.phase === "lookup" && !job.lookupOpId) {
      const reason = `lookup stuck sin lookupOpId (age=${Math.round(ageMs/60000)}min)`;
      await prisma.bulkJobOp.deleteMany({ where: { jobId: job.id } });
      await prisma.bulkJob.update({ where: { id: job.id }, data: { phase: "failed" } });
      if (job.workDir) await fs.rm(job.workDir, { recursive: true, force: true }).catch(() => {});
      const log = await prisma.importLog.findUnique({ where: { id: job.logId } });
      if (log && log.status === "running") {
        await prisma.importLog.update({ where: { id: log.id }, data: { status: "failed", completedAt: new Date(), errors: JSON.stringify([{ sku: "SYSTEM", error: reason, lineNumber: 0 }]) } });
      }
      details.push(`Job ${job.id.slice(0,8)}: ${reason}`);
      cleaned++;
      continue;
    }

    // Jobs stuck in mutations without manifestPath
    if (job.phase === "mutations" && !job.manifestPath) {
      const reason = `mutations stuck sin manifestPath (age=${Math.round(ageMs/60000)}min)`;
      await prisma.bulkJobOp.deleteMany({ where: { jobId: job.id } });
      await prisma.bulkJob.update({ where: { id: job.id }, data: { phase: "failed" } });
      if (job.workDir) await fs.rm(job.workDir, { recursive: true, force: true }).catch(() => {});
      const log = await prisma.importLog.findUnique({ where: { id: job.logId } });
      if (log && log.status === "running") {
        await prisma.importLog.update({ where: { id: log.id }, data: { status: "failed", completedAt: new Date(), errors: JSON.stringify([{ sku: "SYSTEM", error: reason, lineNumber: 0 }]) } });
      }
      details.push(`Job ${job.id.slice(0,8)}: ${reason}`);
      cleaned++;
      continue;
    }

    // Jobs older than 2 hours
    if (ageMs > 2 * 60 * 60 * 1000) {
      const reason = `job stuck demasiado viejo (age=${Math.round(ageMs/60000)}min, phase=${job.phase})`;
      await prisma.bulkJobOp.deleteMany({ where: { jobId: job.id } });
      await prisma.bulkJob.update({ where: { id: job.id }, data: { phase: "failed" } });
      if (job.workDir) await fs.rm(job.workDir, { recursive: true, force: true }).catch(() => {});
      const log = await prisma.importLog.findUnique({ where: { id: job.logId } });
      if (log && log.status === "running") {
        await prisma.importLog.update({ where: { id: log.id }, data: { status: "failed", completedAt: new Date(), errors: JSON.stringify([{ sku: "SYSTEM", error: reason, lineNumber: 0 }]) } });
      }
      details.push(`Job ${job.id.slice(0,8)}: ${reason}`);
      cleaned++;
    }
  }

  // Also clean running ImportLogs that have no associated queue item or active BulkJob
  const orphanLogs = await prisma.importLog.findMany({
    where: { status: "running" },
    orderBy: { startedAt: "asc" },
    take: 20,
  });
  for (const log of orphanLogs) {
    const ageMs = Date.now() - new Date(log.startedAt).getTime();
    // Clean if running for >5 minutes with no progress (created+updated+unchanged = 0)
    // or >15 minutes regardless
    const noProgress = (log.created || 0) + (log.updated || 0) + (log.unchanged || 0) === 0;
    if ((noProgress && ageMs > 5 * 60 * 1000) || ageMs > 15 * 60 * 1000) {
      const reason = `orphan ImportLog running por ${Math.round(ageMs/60000)}min (sin progreso: ${noProgress})`;
      await prisma.importLog.update({ where: { id: log.id }, data: { status: "failed", completedAt: new Date(), errors: JSON.stringify([{ sku: "SYSTEM", error: reason, lineNumber: 0 }]) } });
      details.push(`Log ${log.id.slice(0,8)}: ${reason}`);
      cleaned++;
    }
  }

  // Clean stale queued importQueue items
  const staleQueued = await prisma.importQueue.deleteMany({
    where: { status: "queued", createdAt: { lt: new Date(Date.now() - 2 * 60 * 60 * 1000) } },
  });
  if (staleQueued.count > 0) {
    details.push(`${staleQueued.count} queue items stale eliminados`);
    cleaned += staleQueued.count;
  }

  return { cleaned, details };
}

export async function reconcileStaleBulkJobs(): Promise<void> {
  const jobs = await prisma.bulkJob.findMany({
    where: { phase: { in: ["lookup", "mutations", "finalizing"] } },
    include: { ops: true },
  });

  for (const job of jobs) {
    const ageMs = Date.now() - new Date(job.updatedAt).getTime();
    if (ageMs < 60_000) continue;

    // SAFETY: If the job was created less than 10 minutes ago, always skip
    // This gives prepareAndLaunch time to stream CSV and create mutation ops
    const totalAgeMs = Date.now() - new Date(job.createdAt).getTime();
    if (totalAgeMs < 10 * 60 * 1000) continue;

    // LOOKUP PHASE: timeout basado en actividad
    // No lookupOpId después de 15 min → la query nunca se lanzó o falló silenciosamente
    if (job.phase === "lookup" && !job.lookupOpId && ageMs > 15 * 60 * 1000) {
      console.error(`[Bulk] Job ${job.id.slice(0,8)} stuck in lookup phase with no lookupOpId after ${Math.round(ageMs/60000)}min → failing`);
      await failJob(job, "systemError.lookup_never_completed");
      continue;
    }

    // Tiene lookupOpId pero no pasó a mutations después de 120 min → webhook nunca llegó
    // (catalogos grandes pueden tardar 30+ min en la query de Shopify)
    if (job.phase === "lookup" && job.lookupOpId && ageMs > 120 * 60 * 1000) {
      console.error(`[Bulk] Job ${job.id.slice(0,8)} stuck in lookup phase with lookupOpId=${job.lookupOpId} after ${Math.round(ageMs/60000)}min → failing`);
      await failJob(job, `systemError.webhook_never_arrived`);
      continue;
    }

    // MUTATIONS PHASE: timeout basado en actividad
    // No manifest después de 15 min → la preparación falló
    if (job.phase === "mutations" && !job.manifestPath && ageMs > 15 * 60 * 1000) {
      console.error(`[Bulk] Job ${job.id.slice(0,8)} stuck in mutations phase with no manifestPath after ${Math.round(ageMs/60000)}min → failing`);
      await failJob(job, "systemError.mutations_no_manifest");
      continue;
    }

    // 0 ops completadas después de 90 min de inactividad → algo fue mal
    // (updatedAt solo cambia cuando una op completa, así que si ageMs > 90min, no ha habido progreso)
    if (job.phase === "mutations" && job.manifestPath && (job.mutationOpsDone || 0) === 0 && ageMs > 90 * 60 * 1000) {
      console.error(`[Bulk] Job ${job.id.slice(0,8)} stuck in mutations phase with 0 ops done after ${Math.round(ageMs/60000)}min → failing`);
      await failJob(job, "systemError.mutations_no_progress");
      continue;
    }

    // NO HAY timeout de "vida máxima" — los imports grandes pueden durar horas.
    // Siempre confiamos en los timeouts por actividad de cada fase.

    try {
      if (job.phase === "lookup") {
        await reconcileLookupPhase(job);
      } else if (job.phase === "mutations") {
        await reconcileMutationsPhase(job);
      } else if (job.phase === "finalizing") {
        await ensureSingleSession(job.shopDomain);
        const admin = await getFreshAdminClient(job.shopDomain);
        await finalizeBulkImport(job, admin);
      }
    } catch (error: any) {
      const msg = error?.message || "";
      const isAuth = msg.includes("Token inválido") || msg.includes("Session not found") || msg.includes("Unauthorized") || msg.includes("No se pudo crear admin client");
      const isMissingFiles = msg.includes("ENOENT");
      const isMutationSchema = msg.includes("cannot contain more than 1 connection") || msg.includes("Field is not defined on");
      console.error(
        `[Bulk] Error reanudando job ${job.id} (fase ${job.phase}):`,
        msg || error
      );
      if (isAuth) {
        console.error(`[Bulk] Auth error in reconcile → failing job ${job.id.slice(0,8)}: ${msg}`);
        await failJob(job, `systemError.invalid_token`);
      } else if (isMissingFiles) {
        console.error(`[Bulk] Missing files (ephemeral filesystem?) → failing job ${job.id.slice(0,8)}`);
        await failJob(job, `systemError.files_lost_redeploy`);
      } else if (isMutationSchema) {
        console.error(`[Bulk] Mutation schema error → failing job ${job.id.slice(0,8)}: ${msg}`);
        await failJob(job, `systemError.mutation_schema_error`);
      }
      // Non-auth errors: log but continue to next reconcile cycle
    }
  }
}

const STALE_PROCESSING_MS = 30 * 60 * 1000;
// Heartbeat: el post-proceso vivo escribe progressUpdatedAt (claim, progressCount cada 25 filas,
// beats entre secciones del post-loop). Solo la pasada poseedora beat-ea (gated por claimToken),
// así que una pasada muerta deja de latir → reset a los 10 min aunque tenga <30 min de edad.
const STALE_PROGRESS_MS = 10 * 60 * 1000;

// Limpia jobs bulk terminados (done/failed) más antiguos que la retención:
// borra sus ops de la BD, las filas de BulkJob y los directorios de trabajo del disco.
export async function cleanupFinishedBulkJobs(): Promise<number> {
  const cutoff = new Date(Date.now() - JOB_RETENTION_MS);

  const jobs = await prisma.bulkJob.findMany({
    where: {
      phase: { in: ["done", "failed"] },
      updatedAt: { lt: cutoff },
    },
    select: { id: true, workDir: true },
  });

  if (jobs.length === 0) return 0;

  const jobIds = jobs.map((j) => j.id);

  await prisma.bulkJobOp.deleteMany({ where: { jobId: { in: jobIds } } });
  await prisma.bulkJob.deleteMany({ where: { id: { in: jobIds } } });

  for (const job of jobs) {
    await fs.rm(job.workDir, { recursive: true, force: true }).catch((error: any) =>
      console.error(`[Bulk] No se pudo borrar ${job.workDir}:`, error?.message || error)
    );
  }

  return jobs.length;
}

// Si una op quedó en "processing" (crash a mitad del procesado), la vuelve a "launched"
// para que un claim atómico pueda retomarla.
// Stale por heartbeat: usa progressUpdatedAt si existe (pasada con heartbeat, ≥10 min sin
// latir = muerta — antes, un post-proceso vivo de 58 min se reseteaba a los 30 min y otra
// pasada reclasificaba los creates como updates). Fallback a startedAt >30 min para ops
// antiguas/sin heartbeat (lookup, filas de builds previos).
async function resetStaleProcessing(row: any): Promise<boolean> {
  if (!row || row.status !== "processing") return false;
  let stale: boolean;
  if (row.progressUpdatedAt) {
    stale = Date.now() - new Date(row.progressUpdatedAt).getTime() > STALE_PROGRESS_MS;
  } else if (row.startedAt) {
    stale = Date.now() - new Date(row.startedAt).getTime() > STALE_PROCESSING_MS;
  } else {
    return false;
  }
  if (!stale) return false;
  console.warn(`[Bulk] resetStaleProcessing: op ${row.id} (${row.kind}) stale (progressUpdatedAt=${row.progressUpdatedAt ?? "n/a"}, startedAt=${row.startedAt ?? "n/a"}) → relanzando`);
  await prisma.bulkJobOp.update({
    where: { id: row.id },
    data: { status: "launched", startedAt: null },
  });
  return true;
}

async function reconcileLookupPhase(job: any): Promise<void> {
  // Deduplicate sessions before getting admin client
  const bestSession = await ensureSingleSession(job.shopDomain);

  if (!bestSession) {
    console.error(`[Bulk] Reconcile lookup: No session for ${job.shopDomain}, aborting`);
    return;
  }

  const admin = await getFreshAdminClient(job.shopDomain);

  const lookupRow =
    job.ops.find((o: any) => o.kind === "lookup" && o.shopifyOpId === job.lookupOpId) ||
    job.ops.find((o: any) => o.kind === "lookup");

  if (!lookupRow || !lookupRow.shopifyOpId) {
    // Targeted approach: lookup runs inline (no shopifyOpId).
    // If status is "launched", runBulkImport is still streaming the CSV — don't interfere.
    if (lookupRow && lookupRow.status === "launched") {
      console.log(`[Bulk] reconcileLookupPhase: BLOCKED re-run for job ${job.id.slice(0,8)} — lookup status="launched", runBulkImport is handling it`);
      return;
    }
    // Targeted approach: lookup completed inline but prepareAndLaunch didn't finish.
    // Re-run the entire import from scratch (idempotent).
    if (lookupRow && lookupRow.status === "processed") {
      // Guard: if prepareAndLaunch already created mutation ops, don't re-run it
      const existingMutationOps = job.ops.filter((o: any) => (o.kind === "create" || o.kind === "update") && (o.status === "launched" || o.status === "processing" || o.status === "processed"));
      if (existingMutationOps.length > 0) {
        return;
      }
      try {
        const config = await prisma.importConfig.findUnique({
          where: { id: job.configId },
          include: { categoryMaps: true },
        });
        if (!config) { await failJob(job, "systemError.config_not_found"); return; }
        const sourceKey = getSourceKey(config);
        const columnMaps = (await prisma.columnMapping.findMany({
          where: { configId: config.id, sourceKey },
        })).map((cm) => ({ shopifyField: cm.shopifyField, csvColumn: cm.csvColumn, defaultValue: cm.defaultValue }));
        const { skus: preScanSkus, eans: preScanEans } = await preScanCsv(config, columnMaps, job.filterSkus, job.filterCategories);
        const targetedMaps = await queryProductsTargeted(admin, job.shopDomain, preScanSkus, preScanEans);
        const allMappings = await prisma.productMapping.findMany({ where: { shopDomain: job.shopDomain } });
  const bySkuMapping = new Map<string, {
    lastPrice: number | null; lastQuantity: number | null; lastCost: number | null;
    lastTitle: string | null; lastDescription: string | null; lastVendor: string | null;
    lastProductType: string | null; lastTags: string | null;
  }>();
        for (const m of allMappings) {
          bySkuMapping.set(m.supplierSku, {
            lastPrice: m.lastPrice, lastQuantity: m.lastQuantity, lastCost: m.lastCost ?? null,
            lastTitle: m.lastTitle ?? null, lastDescription: m.lastDescription ?? null,
            lastVendor: m.lastVendor ?? null, lastProductType: m.lastProductType ?? null,
            lastTags: m.lastTags ?? null,
          });
        }
        const rules = await getActivePriceRules(job.shopDomain, job.configId);
        const locationId = await getLocationId(admin, job.shopDomain, job.configId);
        await prepareAndLaunch(job, config, admin, columnMaps, rules, targetedMaps, bySkuMapping, job.filterType, job.filterSkus, job.filterCategories, locationId, sourceKey);
      } catch (e: any) {
        if (e?.message?.includes("Lookup aborted")) {
          // El job salió de la fase lookup mientras corría (cancel/fallo externo):
          // ya está cerrado — ni log de error ni failJob (que sobrescribiría).
          console.log(`[Bulk] Reconcile lookup: re-run omitido — ${e.message}`);
        } else {
          console.error(`[Bulk] Reconcile lookup: re-run failed: ${e?.message}`);
          if (e?.message?.includes("Lookup incomplete")) {
          } else {
            await failJob(job, e?.message || "systemError.reconcile_lookup_rerun_failed");
          }
        }
      }
      return;
    }
    // Crash justo después de crear el job, antes de lanzar/registrar la lookup.
    // This should be unreachable now that lookup op is created immediately after job creation.
    console.error(`[Bulk] reconcileLookupPhase: lookupRow=${!!lookupRow}, status=${lookupRow?.status}, shopifyOpId=${lookupRow?.shopifyOpId} — unexpected state for job ${job.id}`);
    const op = await runLookupQuery(admin, job.shopDomain);
    if (!op.id) {
      await failJob(job, "systemError.resume_lookup_failed");
      return;
    }
    if (lookupRow) {
      await prisma.bulkJobOp.update({
        where: { id: lookupRow.id },
        data: { shopifyOpId: op.id, status: "launched" },
      });
    } else {
      await prisma.bulkJobOp.create({
        data: { jobId: job.id, shopifyOpId: op.id, kind: "lookup", index: 0, status: "launched" },
      });
    }
    await prisma.bulkJob.update({
      where: { id: job.id },
      data: { lookupOpId: op.id },
    });
    return;
  }

  await resetStaleProcessing(lookupRow);

  const bulk = await getBulkOperation(admin, lookupRow.shopifyOpId, job.shopDomain);
  if (!bulk) return;

  const status = (bulk.status || "").toLowerCase();
  if (["completed", "failed", "canceled"].includes(status)) {
    await handleBulkOperationFinish({ admin, opId: lookupRow.shopifyOpId, status });
  }
}

async function reconcileMutationsPhase(job: any): Promise<void> {
  if (!job.manifestPath) {
    return;
  }

  // Deduplicate sessions before getting admin client
  const bestSession = await ensureSingleSession(job.shopDomain);

  if (!bestSession) {
    await failJob(job, `systemError.no_session`);
    return;
  }

  const admin = await getFreshAdminClient(job.shopDomain);
  const manifest = JSON.parse(await fs.readFile(job.manifestPath, "utf-8"));

  const filesByKey = new Map<string, string>();
  manifest.createFiles.forEach((f: string, i: number) => filesByKey.set(`create-${i}`, f));
  manifest.updateFiles.forEach((f: string, i: number) => filesByKey.set(`update-${i}`, f));

  const opsByKey = new Map<string, any>();
  for (const op of job.ops) {
    if (op.kind !== "create" && op.kind !== "update") continue;
    opsByKey.set(`${op.kind}-${op.index}`, op);
  }

  for (const [key, inputPath] of filesByKey) {
    const op = opsByKey.get(key);
    const kind = key.split("-")[0] as "create" | "update";
    const index = Number(key.split("-")[1]);

    if (!op) {
      // Crash antes de registrar la op (fase ya en mutations pero fila perdida).
      await resumeMissingMutationOp(job, admin, kind, index, inputPath);
      continue;
    }

    if (op.status === "processed") continue;

    await resetStaleProcessing(op);

    if (!op.shopifyOpId) {
      // Ruta pending: verificar antes de relanzar (solo creates; updates son idempotentes).
      await resumePendingMutationOp(job, admin, op, kind, index, inputPath);
      continue;
    }

    const bulk = await getBulkOperation(admin, op.shopifyOpId, job.shopDomain);
    if (!bulk) continue;

    await prisma.bulkJobOp.update({
      where: { id: op.id },
      data: {
        shopifyStatus: bulk.status || null,
        shopifyObjectCount: typeof bulk.objectCount === "number" ? bulk.objectCount : null,
      },
    }).catch(() => {});

    const status = (bulk.status || "").toLowerCase();
    if (["completed", "failed", "canceled"].includes(status)) {
      await handleBulkOperationFinish({ admin, opId: op.shopifyOpId, status });
    }
  }

  const allProcessed = [...filesByKey.keys()].every((key) => {
    const existingOp = opsByKey.get(key);
    return existingOp && existingOp.status === "processed";
  });

  if (allProcessed && job.phase === "mutations") {
    await tryFinalize(job, admin);
  }
}

async function resumeMissingMutationOp(
  job: any,
  admin: any,
  kind: "create" | "update",
  index: number,
  inputPath: string
): Promise<void> {
  if (kind === "update") {
    const opId = await stageAndLaunch(admin, PRODUCT_SET_MUTATION, inputPath, job.shopDomain);
    await prisma.bulkJobOp.create({
      data: { jobId: job.id, shopifyOpId: opId, kind, index, status: "launched" },
    });
    return;
  }

  await resumeOrRebuildCreateOp(job, admin, { opId: null, index, inputPath });
}

async function resumePendingMutationOp(
  job: any,
  admin: any,
  op: any,
  kind: "create" | "update",
  index: number,
  inputPath: string
): Promise<void> {
  if (kind === "update") {
    // productSet es idempotente: relanzar es seguro aunque exista una op fantasma.
    const opId = await stageAndLaunch(admin, PRODUCT_SET_MUTATION, inputPath, job.shopDomain);
    await prisma.bulkJobOp.update({
      where: { id: op.id },
      data: { shopifyOpId: opId, status: "launched" },
    });
    return;
  }

  await resumeOrRebuildCreateOp(job, admin, { opId: op.id, index, inputPath });
}

// Resume seguro de un create pendiente:
// 1. Si hay una op fantasma (mutation op desconocida del mismo job) en curso → esperar.
// 2. Consultar los SKUs del fichero contra Shopify: los que ya existen fueron creados
//    por la op fantasma → se adoptan (ProductMapping + inventario), sin relanzar.
// 3. Reconstruir el fichero con SOLO los SKUs que faltan y lanzarlo. Esto elimina la
//    ventana de duplicados: nunca se relanza un SKU que ya existe.
async function resumeOrRebuildCreateOp(
  job: any,
  admin: any,
  target: { opId: string | null; index: number; inputPath: string }
): Promise<void> {
  const { index, inputPath } = target;
  const workDir = job.workDir;
  const metaPath = path.join(workDir, `create-meta-${index}.jsonl`);

  // Proactive refresh before resume operations
  await ensureFreshTokenForBulk(job.shopDomain);

  const sourceKeyConfig = await prisma.importConfig.findUnique({ where: { id: job.configId } });
  const sourceKey = sourceKeyConfig ? getSourceKey(sourceKeyConfig) : null;

  const ghosts = await findGhostMutationOps(job, admin);
  if (ghosts.some((g) => g.status === "CREATED" || g.status === "RUNNING")) {
    return; // la op fantasma puede seguir creando: esperar al siguiente ciclo
  }

  const metas = (await readJsonLines(metaPath)) as MetaLine[];
  const skus = metas.map((m) => m.sku).filter(Boolean);
  const existing = await lookupSkusSync(admin, skus, job.shopDomain);

  const rawInput = await fs.readFile(inputPath, "utf-8").catch(() => "");
  const inputLines = rawInput.split("\n").filter((l) => l.trim());

  const adopted: MetaLine[] = [];
  const missing: Array<{ meta: MetaLine; line: string }> = [];
  const inventoryWrites: string[] = [];

  for (let i = 0; i < metas.length; i++) {
    const meta = metas[i];
    const match = existing.get(meta.sku) || existing.get(meta.ean);
    if (match) {
      adopted.push(meta);
      await prisma.productMapping.upsert({
        where: { shopDomain_supplierSku: { shopDomain: job.shopDomain, supplierSku: meta.sku } },
        create: {
          shopDomain: job.shopDomain,
          configId: job.configId,
          supplierSku: meta.sku,
          ean: meta.ean || null,
          shopifyProductId: match.productId,
          shopifyVariantId: match.variantId || null,
          shopifyInventoryItemId: match.inventoryItemId || null,
          lastPrice: meta.regularPrice,
          lastComparePrice: meta.compareAtPrice,
          lastQuantity: meta.stockQty,
          lastCost: meta.costPrice > 0 ? meta.costPrice : null,
          lastTitle: meta.title ?? null, lastDescription: meta.description ?? null,
          lastVendor: meta.vendor ?? null, lastProductType: meta.productType ?? null,
          lastTags: meta.tags ? JSON.stringify(meta.tags) : null,
          lastImportSource: sourceKey,
        },
        update: {
          shopifyProductId: match.productId,
          shopifyVariantId: match.variantId || null,
          shopifyInventoryItemId: match.inventoryItemId || null,
          lastPrice: meta.regularPrice,
          lastComparePrice: meta.compareAtPrice,
          lastQuantity: meta.stockQty,
          lastCost: meta.costPrice > 0 ? meta.costPrice : undefined,
          lastTitle: meta.title ?? undefined, lastDescription: meta.description ?? undefined,
          lastVendor: meta.vendor ?? undefined, lastProductType: meta.productType ?? undefined,
          lastTags: meta.tags ? JSON.stringify(meta.tags) : undefined,
          lastImportSource: sourceKey,
        },
      });
      if (match.inventoryItemId) {
        inventoryWrites.push(
          JSON.stringify({ inventoryItemId: match.inventoryItemId, quantity: meta.stockQty, prevQty: meta.prevQty ?? 0 })
        );
        if (meta.costPrice > 0) {
          try {
            await gql(admin,
              `#graphql
              mutation inventoryItemUpdate($id: ID!, $input: InventoryItemInput!) {
                inventoryItemUpdate(id: $id, input: $input) {
                  inventoryItem { id unitCost { amount } }
                  userErrors { field message }
                }
              }`,
              {
                variables: {
                  id: match.inventoryItemId,
                input: { cost: String(meta.costPrice) },
                },
              },
              job.shopDomain
            );
          } catch (e: any) {
            console.error(`[Bulk] SKU ${meta.sku}: error seteando costo en adoptado: ${e?.message}`);
          }
        }
      }
    } else {
      missing.push({ meta, line: inputLines[i] || JSON.stringify({ input: {} }) });
    }
  }

  if (adopted.length > 0) {
    await fs.appendFile(
      path.join(workDir, "inventory-queue.jsonl"),
      inventoryWrites.join("\n") + "\n"
    );
    await prisma.bulkJob.update({
      where: { id: job.id },
      data: { createCount: { increment: adopted.length } },
    });
  }

  // Todos existían → la op fantasma los creó: no relanzar nada.
  if (missing.length === 0) {
    if (target.opId) {
      await prisma.bulkJobOp.update({
        where: { id: target.opId },
        data: { status: "processed" },
      });
    }
    return;
  }

  // Reconstruir el fichero solo con los SKUs que faltan (alineación línea↔meta intacta).
  await fs.writeFile(inputPath, missing.map((m) => m.line).join("\n") + "\n");
  await fs.writeFile(metaPath, missing.map((m) => JSON.stringify(m.meta)).join("\n") + "\n");

  const opId = await stageAndLaunch(admin, PRODUCT_SET_MUTATION, inputPath, job.shopDomain);
  if (target.opId) {
    await prisma.bulkJobOp.update({
      where: { id: target.opId },
      data: { shopifyOpId: opId, status: "launched" },
    });
  } else {
    await prisma.bulkJobOp.create({
      data: { jobId: job.id, shopifyOpId: opId, kind: "create", index, status: "launched" },
    });
  }
}

// Operaciones MUTATION recientes del job que no conocemos en DB → candidatas a "op fantasma".
async function findGhostMutationOps(
  job: any,
  admin: any
): Promise<Array<{ id: string; status: string; createdAt: string }>> {
  const recent = await listRecentMutationOps(admin, job.shopDomain);
  const known = new Set<string>();
  for (const op of job.ops) {
    if (op.shopifyOpId) known.add(op.shopifyOpId);
  }
  const jobStart = new Date(job.createdAt).getTime();
  return recent.filter((o) => {
    if (known.has(o.id)) return false;
    return new Date(o.createdAt).getTime() >= jobStart;
  });
}

async function listRecentMutationOps(
  admin: any,
  shopDomain?: string
): Promise<Array<{ id: string; status: string; createdAt: string }>> {
  const json = await gql(admin,
    `#graphql
    query {
      bulkOperations(first: 50, query: "operation_type:MUTATION", sortKey: CREATED_AT, reverse: true) {
        edges {
          node { id status createdAt }
        }
      }
    }`,
    undefined,
    shopDomain
  );
  return (json.data?.bulkOperations?.edges || []).map((e: any) => e.node);
}

// Lookup síncrono y acotado a los SKUs indicados (solo en recuperación).
async function lookupSkusSync(admin: any, skus: string[], shopDomain?: string): Promise<Map<string, LookupMatch>> {
  const result = new Map<string, LookupMatch>();
  const unique = [...new Set(skus)].filter(Boolean);

  const batchSize = 50;
  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = unique.slice(i, i + batchSize);
    const query = batch.map((sku) => `sku:'${String(sku).replace(/'/g, "")}'`).join(" OR ");

    const json = await gql(admin,
      `#graphql
      query ($q: String!) {
        products(first: 100, query: $q) {
          edges {
            node {
              id
              variants(first: 5) {
                edges {
                  node { id sku barcode price inventoryItem { id unitCost { amount } inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } } }
                }
              }
            }
          }
        }
      }`,
      { variables: { q: query } },
      shopDomain
    );

    for (const edge of json.data?.products?.edges || []) {
      const productId = edge.node.id;
      for (const vEdge of edge.node.variants?.edges || []) {
        const variant = vEdge.node;
        const match: LookupMatch = {
          productId,
          variantId: variant.id,
          inventoryItemId: variant.inventoryItem?.id || "",
          shopifyCost: parseFloat(variant.inventoryItem?.unitCost?.amount ?? "0") || 0,
          shopifyPrice: variant.price != null && !Number.isNaN(parseFloat(variant.price)) ? parseFloat(variant.price) : undefined,
          shopifyQuantities: parseInventoryLevels(variant.inventoryItem?.inventoryLevels),
          sku: variant.sku || "",
        };
        if (variant.sku) result.set(String(variant.sku), match);
        if (variant.barcode) result.set(String(variant.barcode), match);
      }
    }
  }

  return result;
}

// --- Targeted lookup: only query SKUs and EANs from the CSV ---

async function preScanCsv(
  config: any,
  columnMaps: Array<{ shopifyField: string; csvColumn: string | null; defaultValue: string | null }>,
  filterSkus?: string,
  filterCategories?: string
): Promise<{ skus: string[]; eans: string[] }> {
  const skuSet = new Set<string>();
  const eanSet = new Set<string>();
  const seenSkus = new Set<string>();

  const skuFilter = filterSkus ? new Set(filterSkus.split(",").map((s) => s.trim().toLowerCase())) : null;
  const catFilter = filterCategories ? new Set(filterCategories.split(",").map((s) => s.trim().toLowerCase())) : null;

  for await (const item of streamFile(await getFeedFile(config.id, await resolveFileUrl(getEffectiveUrl(config))), config.csvDelimiter, 3, undefined, { skuOf: (row) => (getField(row, columnMaps, "sku") || row["sku"] || "").trim(), mappedSkuColumns: mappedSkuColumnsFrom(columnMaps) })) {
    const { row } = item;
    const sku = (getField(row, columnMaps, "sku") || row["sku"] || "").trim();
    if (!sku) continue;
    if (seenSkus.has(sku.toLowerCase())) continue;
    seenSkus.add(sku.toLowerCase());

    if (skuFilter || catFilter) {
      const category = (() => {
        const m = columnMaps.find((c) => c.shopifyField === "category");
        if (!m || !m.csvColumn) return m?.defaultValue || "";
        return row[m.csvColumn] || m.defaultValue || "";
      })();
      const skuMatch = skuFilter ? skuFilter.has(sku.toLowerCase()) : true;
      const catMatch = catFilter ? catFilter.has(category.toLowerCase()) : true;
      if (skuFilter && !skuMatch) continue;
      if (catFilter && !catMatch) continue;
    }

    skuSet.add(sku);

    const ean = (() => {
      const mapped = getField(row, columnMaps, "ean");
      if (mapped) return mapped;
      const m = columnMaps.find((c) => c.shopifyField === "ean");
      if (!m || !m.csvColumn) return row["ean"] || row["EAN"] || "";
      return row[m.csvColumn] || row["ean"] || row["EAN"] || "";
    })();
    if (ean) eanSet.add(ean);
  }

  console.log(`[Bulk] preScanCsv: ${skuSet.size} SKUs, ${eanSet.size} EANs (skuFilter=${!!skuFilter}, catFilter=${!!catFilter})`);
  return { skus: [...skuSet], eans: [...eanSet] };
}

async function queryProductsTargeted(
  admin: any,
  shopDomain: string,
  skus: string[],
  eans: string[]
): Promise<{ bySku: Map<string, LookupMatch>; byBarcode: Map<string, LookupMatch> }> {
  const bySku = new Map<string, LookupMatch>();
  const byBarcode = new Map<string, LookupMatch>();

  const TARGETED_QUERY = `#graphql
    query ($q: String!) {
      products(first: 100, query: $q) {
        edges {
          node {
            id title vendor productType tags descriptionHtml
            images(first: 5) { edges { node { id url } } }
            variants(first: 5) {
              edges {
                node { id sku barcode price inventoryItem { id unitCost { amount } inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } } }
              }
            }
          }
        }
      }
    }
  `;

  // Query by SKUs in batches of 15 with retry — MUST complete fully or throw
  const uniqueSkus = [...new Set(skus)].filter(Boolean);
  // Heartbeat: lookup dirigido no tiene lookupOpId; si esta fase dura >15min en
  // catálogos grandes, el guard de reconcile mataría el job sano. Tocar
  // updatedAt del job lookup de la tienda cada ~20 lotes lo mantiene vivo.
  // count=0 = el job salió de la fase lookup (cancelado/fallido) → bucles lo usan
  // como guard para detenerse en silencio en vez de seguir consultando y logueando.
  const beatLookup = async (): Promise<number> => {
    try {
      const r = await prisma.bulkJob.updateMany({
        where: { shopDomain, phase: "lookup" },
        data: { updatedAt: new Date() },
      });
      return r.count;
    } catch {
      return 1; // error de BD transitorio → no abortar por eso
    }
  };
  const abortIfLookupDead = (where: string, count: number) => {
    if (count === 0) {
      console.log(`[Bulk] Lookup abortado en ${where}: el job ya no está en fase lookup — se detiene sin reintentos`);
      throw new Error(`Lookup aborted: job fuera de fase lookup (${where})`);
    }
  };
  const failedSkuBatches: string[][] = [];
  for (let i = 0; i < uniqueSkus.length; i += 15) {
    if (i > 0 && (i / 15) % 20 === 0) abortIfLookupDead("SKU batches", await beatLookup());
    const batch = uniqueSkus.slice(i, i + 15);
    const query = batch.map((s) => `sku:'${String(s).replace(/'/g, "")}'`).join(" OR ");
    let succeeded = false;
    for (let attempt = 0; attempt < 3 && !succeeded; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        const json = await gql(admin, TARGETED_QUERY, { variables: { q: query } }, shopDomain);
        for (const edge of json.data?.products?.edges || []) {
          const node = edge.node;
          const productId = node.id;
          const productTitle = node.title || undefined;
          const productDescription = node.descriptionHtml || undefined;
          const productVendor = node.vendor || undefined;
          const productProductType = node.productType || undefined;
          const productTags: string[] | undefined = node.tags ?? undefined;
          const productImages: StoredImage[] | undefined = node.images?.edges?.length > 0
            ? node.images.edges.map((e: any) => ({ mediaId: e.node.id || "", url: e.node.url })).filter((img: StoredImage) => img.url)
            : undefined;
          for (const vEdge of node.variants?.edges || []) {
            const v = vEdge.node;
            const match: LookupMatch = {
              productId,
              variantId: v.id,
              inventoryItemId: v.inventoryItem?.id || "",
              shopifyCost: parseFloat(v.inventoryItem?.unitCost?.amount ?? "0") || 0,
              shopifyPrice: v.price != null && !Number.isNaN(parseFloat(v.price)) ? parseFloat(v.price) : undefined,
              shopifyQuantities: parseInventoryLevels(v.inventoryItem?.inventoryLevels),
              sku: v.sku || "",
              shopifyTitle: productTitle,
              shopifyDescription: productDescription,
              shopifyVendor: productVendor,
              shopifyProductType: productProductType,
              shopifyTags: productTags,
              shopifyImages: productImages,
            };
            if (v.sku) bySku.set(String(v.sku), match);
            if (v.barcode) byBarcode.set(String(v.barcode), match);
          }
        }
        succeeded = true;
      } catch (e: any) {
        if (attempt === 2) {
          console.error(`[Bulk] Targeted SKU query batch failed (3 attempts): ${batch.join(",")} → ${e?.message}`);
          failedSkuBatches.push(batch);
        }
      }
    }
  }
  if (failedSkuBatches.length > 0) {
    const failedSkus = failedSkuBatches.flat();
    console.error(`[Bulk] Lookup INCOMPLETO: ${failedSkus.length} SKUs no se pudieron consultar → import abortado, se reintentará en el próximo ciclo`);
    throw new Error(`Lookup incomplete: ${failedSkus.length} SKU queries failed after 3 attempts. Import will retry next cycle.`);
  }

  // Query barcodes via productVariants with barcode:VAL OR barcode:VAL
  const BARCODE_VARIANT_QUERY = `#graphql
    query ($q: String!) {
      productVariants(first: 250, query: $q) {
        edges {
          node {
            id sku barcode price
            product { id title vendor productType tags descriptionHtml images(first: 5) { edges { node { id url } } } }
            inventoryItem { id unitCost { amount } inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } }
          }
        }
      }
    }
  `;
  const uniqueEans = [...new Set(eans)].filter((e) => e && !byBarcode.has(e));
  console.log(`[Bulk] Barcode lookup: ${uniqueEans.length} EANs to check via productVariants`);
  const failedEanBatches: string[][] = [];
  for (let i = 0; i < uniqueEans.length; i += 50) {
    if (i > 0 && (i / 50) % 20 === 0) abortIfLookupDead("barcode batches", await beatLookup());
    const batch = uniqueEans.slice(i, i + 50);
    const query = batch.map((e) => `barcode:${String(e).replace(/'/g, "")}`).join(" OR ");
    let succeeded = false;
    for (let attempt = 0; attempt < 3 && !succeeded; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        const json = await gql(admin, BARCODE_VARIANT_QUERY, { variables: { q: query } }, shopDomain);
        const variantEdges = json.data?.productVariants?.edges || [];
        console.log(`[Bulk] Barcode batch ${Math.floor(i / 50) + 1}: query=${batch.length} EANs, found=${variantEdges.length} variants`);
        for (const edge of variantEdges) {
          const v = edge.node;
          const prod = v.product || {};
          const match: LookupMatch = {
            productId: prod.id || "",
            variantId: v.id,
            inventoryItemId: v.inventoryItem?.id || "",
            shopifyCost: parseFloat(v.inventoryItem?.unitCost?.amount ?? "0") || 0,
            shopifyPrice: v.price != null && !Number.isNaN(parseFloat(v.price)) ? parseFloat(v.price) : undefined,
            shopifyQuantities: parseInventoryLevels(v.inventoryItem?.inventoryLevels),
            sku: v.sku || "",
            shopifyTitle: prod.title || undefined,
            shopifyDescription: prod.descriptionHtml || undefined,
            shopifyVendor: prod.vendor || undefined,
            shopifyProductType: prod.productType || undefined,
            shopifyTags: prod.tags ?? undefined,
            shopifyImages: prod.images?.edges?.length > 0
              ? prod.images.edges.map((e: any) => ({ mediaId: e.node.id || "", url: e.node.url })).filter((img: StoredImage) => img.url)
              : undefined,
          };
          if (v.sku && !bySku.has(v.sku)) bySku.set(String(v.sku), match);
          if (v.barcode) byBarcode.set(String(v.barcode), match);
        }
        succeeded = true;
      } catch (e: any) {
        if (attempt === 2) {
          console.error(`[Bulk] Barcode batch failed (3 attempts): ${batch.slice(0, 3).join(",")}... → ${e?.message}`);
          failedEanBatches.push(batch);
        }
      }
    }
  }
  if (failedEanBatches.length > 0) {
    const failedEans = failedEanBatches.flat();
    console.error(`[Bulk] Lookup INCOMPLETO: ${failedEans.length} EANs no se pudieron consultar → import abortado`);
    throw new Error(`Lookup incomplete: ${failedEans.length} EAN queries failed after 3 attempts. Import will retry next cycle.`);
  }

  console.log(`[Bulk] Lookup done: byBarcode.size=${byBarcode.size}, bySku.size=${bySku.size}`);
  return { bySku, byBarcode };
}

// --- Helpers de Shopify ---

async function runLookupQuery(admin: any, shopDomain?: string) {
  const json = await gql(admin,
    `#graphql
    mutation bulkOp($query: String!) {
      bulkOperationRunQuery(query: $query) {
        bulkOperation { id status }
        userErrors { field message }
      }
    }`,
    { variables: { query: LOOKUP_QUERY } },
    shopDomain
  );
  const userErrors = json.data?.bulkOperationRunQuery?.userErrors || [];
  if (userErrors.length > 0) {
    throw new Error(userErrors.map((e: any) => e.message).join(", "));
  }
  return json.data?.bulkOperationRunQuery?.bulkOperation || {};
}

async function getBulkOperation(admin: any, id: string, shopDomain?: string) {
  const json = await gql(admin,
    `#graphql
    query bulkOp($id: ID!) {
      bulkOperation(id: $id) {
        id status errorCode completedAt objectCount fileSize url partialDataUrl
      }
    }`,
    { variables: { id } },
    shopDomain
  );
  return json.data?.bulkOperation;
}

async function downloadOperationResult(admin: any, opId: string, targetPath: string, shopDomain?: string): Promise<void> {
  const op = await getBulkOperation(admin, opId, shopDomain);
  const url = op?.url || op?.partialDataUrl;
  if (!url) {
    throw new Error(`Operación bulk ${opId} sin URL de resultados (status ${op?.status})`);
  }

  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Error descargando resultados de ${opId}: ${response.status}`);
  }

  const stream = createWriteStream(targetPath);
  for await (const chunk of Readable.fromWeb(response.body as any)) {
    if (!stream.write(chunk)) {
      await new Promise<void>((resolve) => stream.once("drain", resolve));
    }
  }
  await new Promise<void>((resolve, reject) => {
    stream.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

async function stageAndLaunch(admin: any, mutation: string, inputPath: string, shopDomain?: string): Promise<string> {
  const content = await fs.readFile(inputPath);

  let staged;
  try {
    staged = await gql(admin,
      `#graphql
      mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
        stagedUploadsCreate(input: $input) {
          userErrors { field message }
          stagedTargets {
            url
            resourceUrl
            parameters { name value }
          }
        }
      }`,
      {
        variables: {
          input: [
            {
              resource: "BULK_MUTATION_VARIABLES",
              filename: "import.jsonl",
              mimeType: "text/jsonl",
              httpMethod: "POST",
            },
          ],
        },
      },
      shopDomain
    );
  } catch (e: any) {
    const msg = e?.message || "";
    if (msg.includes("Unauthorized") || msg.includes("Session not found") || e?.response?.status === 401) {
      throw new Error(`Token expirado durante staged upload. Reinstala la app para obtener un nuevo token.`);
    }
    throw e;
  }
  const target = staged.data?.stagedUploadsCreate?.stagedTargets?.[0];
  const stagedErrors = staged.data?.stagedUploadsCreate?.userErrors || [];
  if (!target || stagedErrors.length > 0) {
    throw new Error(`Error reservando upload: ${stagedErrors.map((e: any) => e.message).join(", ")}`);
  }

  const form = new FormData();
  for (const param of target.parameters || []) {
    form.append(param.name, param.value);
  }
  form.append("file", new Blob([content]), "import.jsonl");

  const uploadResponse = await fetch(target.url, { method: "POST", body: form });
  if (!uploadResponse.ok) {
    throw new Error(`Error subiendo JSONL: ${uploadResponse.status} ${uploadResponse.statusText}`);
  }

  const key = (target.parameters || []).find((p: any) => p.name === "key")?.value;
  if (!key) throw new Error("Sin stagedUploadPath (key) en la respuesta");

  let launch;
  try {
    launch = await gql(admin,
      `#graphql
      mutation bulkOp($mutation: String!, $stagedUploadPath: String!) {
        bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath) {
          bulkOperation { id status }
          userErrors { field message }
        }
      }`,
      { variables: { mutation, stagedUploadPath: key } },
      shopDomain
    );
  } catch (e: any) {
    const msg = e?.message || "";
    if (msg.includes("Unauthorized") || msg.includes("Session not found") || e?.response?.status === 401) {
      throw new Error(`Token expirado durante bulkOperationRunMutation. Reinstala la app para obtener un nuevo token.`);
    }
    throw e;
  }
  const launchErrors = launch.data?.bulkOperationRunMutation?.userErrors || [];
  if (launchErrors.length > 0) {
    throw new Error(launchErrors.map((e: any) => e.message).join(", "));
  }
  const opId = launch.data?.bulkOperationRunMutation?.bulkOperation?.id;
  if (!opId) throw new Error("No se devolvió ID de la bulk operation");
  return opId;
}

// --- Helpers de datos ---

async function readJsonLines(filePath: string): Promise<any[]> {
  try {
    const content = await fs.readFile(filePath, "utf-8");
    const results: any[] = [];
    let skipped = 0;
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        results.push(JSON.parse(trimmed));
      } catch {
        skipped++;
        if (skipped <= 3) {
          console.warn(`[readJsonLines] Skipped invalid JSON line in ${filePath}: ${trimmed.substring(0, 120)}`);
        }
      }
    }
    if (skipped > 0) {
      console.warn(`[readJsonLines] ${skipped} invalid line(s) skipped in ${filePath}`);
    }
    return results;
  } catch {
    return [];
  }
}

async function buildLookupMaps(lookupPath: string): Promise<{
  byBarcode: Map<string, LookupMatch>;
  bySku: Map<string, LookupMatch>;
}> {
  const byBarcode = new Map<string, LookupMatch>();
  const bySku = new Map<string, LookupMatch>();
  const variantIds = new Map<string, LookupMatch>();

  let currentProductId = "";
  const allLines = await readJsonLines(lookupPath);

  let productLines = 0;
  let variantLines = 0;
  let invItemLines = 0;
  let skippedNoSkuBarcode = 0;
  let variantsWithBarcode = 0;
  let variantsWithoutBarcode = 0;
  let sampleVariant: any = null;

  for (const line of allLines) {
    if (!line.__parentId) {
      currentProductId = line.id || "";
      productLines++;
      continue;
    }

    const parentId = line.__parentId;
    const id = line.id || "";
    if (!id) continue;

    if (variantIds.has(parentId)) {
      const existing = variantIds.get(parentId)!;
      if (!existing.inventoryItemId) {
        existing.inventoryItemId = line.id || "";
      }
      invItemLines++;
      continue;
    }

    variantLines++;
    if (!sampleVariant && line.sku) {
      sampleVariant = { id, parentId, sku: line.sku, barcode: line.barcode, hasInventoryItem: !!line.inventoryItem };
    }

    if (line.barcode) variantsWithBarcode++;
    else variantsWithoutBarcode++;

    if (!line.sku && !line.barcode) {
      skippedNoSkuBarcode++;
      continue;
    }

    const skuStr = String(line.sku || "").trim();
    if (skuStr && /^\d+[\.,]\d+\s*€?$/.test(skuStr)) continue;

    const match: LookupMatch = {
      productId: currentProductId,
      variantId: id,
      inventoryItemId: line.inventoryItem?.id || "",
      shopifyCost: parseFloat(line.inventoryItem?.unitCost?.amount ?? "0") || 0,
      shopifyPrice: line.price != null && !Number.isNaN(parseFloat(line.price)) ? parseFloat(line.price) : undefined,
      shopifyQuantities: parseInventoryLevels(line.inventoryItem?.inventoryLevels),
      sku: skuStr,
    };

    variantIds.set(id, match);
    if (line.barcode) byBarcode.set(String(line.barcode), match);
    if (line.sku) bySku.set(String(line.sku), match);
  }

  return { byBarcode, bySku };
}

function extractUserErrors(line: any): string[] {
  if (!line) return [];
  if (line.errors) {
    return (line.errors as any[]).map((e: any) => e.message || "Error");
  }
  const data = line.data;
  if (!data) return [];
  const createErrors = data.productCreate?.userErrors;
  const updateErrors = data.productUpdate?.userErrors;
  const setErrors = data.productSet?.userErrors;
  const errors = createErrors || updateErrors || setErrors || [];
  return (errors as any[]).map((e: any) => e.message || "Error");
}
