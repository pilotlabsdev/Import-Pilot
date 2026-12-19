import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  DeliveryMethod,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { shopifyApi, type BillingConfigRecurringLineItem } from "@shopify/shopify-api";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { redirect } from "react-router";
import { prisma } from "~/lib/db.server";
import { ADMIN_ORIGIN, buildAdminAppUrl, shopFromCookieHeader } from "~/lib/admin-link";
import { PLAN_HANDLES, PLAN_LIMITS } from "~/lib/plans";
import { prepareAdminRequest, prepareWebhookRequest } from "~/lib/dual-secret.server";
import { EventEmitter } from "node:events";

// Aviso conocido de Node: BrotliCompress (compresión HTTP de Railway) supera los
// 10 listeners por emitter. process.setMaxListeners NO sirve para esto (solo
// afecta al emitter `process`) — hay que subir el default por emitter.
EventEmitter.defaultMaxListeners = 50;

export { PLAN_HANDLES, PLAN_LIMITS };

function recurring(amount: number, interval: BillingInterval.Every30Days | BillingInterval.Annual = BillingInterval.Every30Days): BillingConfigRecurringLineItem {
  return {
    amount,
    currencyCode: "USD",
    interval,
  };
}

const BILLING_PLANS = {
  [PLAN_HANDLES.BASIC_MONTHLY]: {
    lineItems: [recurring(24.99)],
  },
  [PLAN_HANDLES.BASIC_ANNUAL]: {
    lineItems: [recurring(249.99, BillingInterval.Annual)],
  },
  [PLAN_HANDLES.GROWTH_MONTHLY]: {
    lineItems: [recurring(49.99)],
  },
  [PLAN_HANDLES.GROWTH_ANNUAL]: {
    lineItems: [recurring(499.99, BillingInterval.Annual)],
  },
  [PLAN_HANDLES.PRO_MONTHLY]: {
    lineItems: [recurring(74.99)],
  },
  [PLAN_HANDLES.PRO_ANNUAL]: {
    lineItems: [recurring(749.99, BillingInterval.Annual)],
  },
  [PLAN_HANDLES.BUSINESS_MONTHLY]: {
    lineItems: [recurring(124.99)],
  },
  [PLAN_HANDLES.BUSINESS_ANNUAL]: {
    lineItems: [recurring(1249.99, BillingInterval.Annual)],
  },
};

export function isDeveloperStore(shopDomain: string): boolean {
  const stores = (process.env.DEVELOPER_STORES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return stores.includes(shopDomain);
}

// Config API compartida. shopifyApp() NO expone .utils/.api en su objeto
// retornado, así que se crea además una instancia OFICIAL de
// @shopify/shopify-api con la misma config para usar utils.sanitizeShop y
// utils.sanitizeHost (validación de parámetros shop/host en safeAuthenticate).
// Esa instancia SOLO se usa para eso: auth/webhooks van por shopifyApp().
const SHOPIFY_API_CONFIG = {
  apiKey: process.env.SHOPIFY_API_KEY!,
  apiSecretKey: process.env.SHOPIFY_API_SECRET!,
  scopes: process.env.SCOPES?.split(",") ?? [],
  appUrl: process.env.SHOPIFY_APP_URL!,
  apiVersion: ApiVersion.July26,
};

const shopifyCore = shopifyApi({
  ...SHOPIFY_API_CONFIG,
  hostName: new URL(SHOPIFY_API_CONFIG.appUrl).host,
  isEmbeddedApp: true,
});

const shopify = shopifyApp({
  ...SHOPIFY_API_CONFIG,
  distribution: AppDistribution.AppStore,
  sessionStorage: new PrismaSessionStorage(prisma),
  billing: BILLING_PLANS,
  // Debe coincidir con el `polarisUrl` de <AppProvider> en app.tsx: el preload
  // del header Link y el <script> del CDN tienen que apuntar al mismo fichero.
  // v4 por defecto cargaría polaris-2.js (tema Admin Next); fijamos 1.x para
  // conservar la UI actual.
  polarisUrl: "https://cdn.shopify.com/shopifycloud/polaris-1.js",
  future: {
    expiringOfflineAccessTokens: true,
  },
  webhooks: {
    APP_UNINSTALLED: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    BULK_OPERATIONS_FINISH: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    PRODUCTS_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    INVENTORY_ITEMS_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    INVENTORY_LEVELS_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    CUSTOMERS_DATA_REQUEST: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    CUSTOMERS_REDACT: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    SHOP_REDACT: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    PRODUCTS_DELETE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
    APP_SUBSCRIPTIONS_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks",
    },
  },
  hooks: {
    afterAuth: async ({ session }) => {
      // Webhooks (app/uninstalled, bulk_operations/finish, products/*, inventory_items/*)
      // are registered via shopify.app.toml [webhooks] section — not via GraphQL API.
      // registerWebhooks() was removed because it requires write_webhooks scope which
      // we don't have, and it was causing 401 errors that could block the auth flow.

      try {
        const existingSessions = await prisma.session.findMany({
          where: { shop: session.shop },
          select: { id: true, expires: true, accessToken: true, isOnline: true },
        });
        console.log(`[Shopify] afterAuth: ${session.shop} has ${existingSessions.length} existing session(s) before cleanup`);

        const deletedSessions = await prisma.session.deleteMany({
          where: {
            shop: session.shop,
            id: { not: session.id },
          },
        });
        if (deletedSessions.count > 0) {
          console.log(`[Shopify] Cleaned up ${deletedSessions.count} stale session(s) for ${session.shop}`);
        }

        const finalSessions = await prisma.session.findMany({
          where: { shop: session.shop },
          select: { id: true, expires: true, accessToken: true },
        });
        console.log(`[Shopify] afterAuth: ${session.shop} now has ${finalSessions.length} session(s): [${finalSessions.map(s => `id=${s.id},expires=${s.expires?.toISOString() || "null"},token=${s.accessToken ? "present" : "MISSING"}`).join("; ")}]`);

        const existingSettings = await prisma.shopSettings.findUnique({
          where: { shopDomain: session.shop },
        });

        if (existingSettings && !existingSettings.active) {
          await prisma.shopSettings.update({
            where: { shopDomain: session.shop },
            data: { active: true, uninstalledAt: null },
          });
          console.log(`[Shopify] Shop ${session.shop} reactivado tras reinstalación`);
          // Re-armar timers de importaciones (se limpiaron al desinstalar).
          // Import dinámico para no crear ciclo con scheduler.server → shopify.server
          void import("~/lib/scheduler.server")
            .then((m) => m.refreshSchedules())
            .catch(() => {});
        }
      } catch (err: any) {
        console.error(`[Shopify] afterAuth: cleanup failed for ${session.shop}: ${err?.message || err}`);
      }

      console.log(`[Shopify] afterAuth complete: shop=${session.shop}, scope=${session.scope}, accessToken=${session.accessToken ? "present" : "MISSING"}`);
    },
  },
});

export default shopify;

/**
 * Aceptación de DOS client secrets durante la rotación de SHOPIFY_API_SECRET
 * (ver módulo: lib/dual-secret.server.ts — fundamento en las docs oficiales
 * "Manage your app credentials" paso 2 y "Verify webhook deliveries").
 *
 * La librería valida con UN solo secret (su config interna NO es accesible),
 * así que si Shopify firma con el legacy la petición se RE-FIRMA aquí antes
 * de entregarla. Sin SHOPIFY_API_SECRET_OLD ambas funciones devuelven la
 * request intacta → comportamiento idéntico al actual.
 *
 * Puntos de validación de la app (auditados 2026-10-26):
 *  - session token (id_token): SOLO authenticate.admin → safeAuthenticate()
 *    (línea ~386) y routes/auth.$.tsx → cubierto por `admin` abajo.
 *  - webhook HMAC: authenticate.webhook en routes/webhooks.tsx → cubierto.
 *  - HMAC manual de webhooks compliance/app-uninstalled: propio de esa ruta.
 */
const baseAuthenticate = shopify.authenticate;
export const authenticate = {
  ...baseAuthenticate,
  admin: ((request: Request) =>
    baseAuthenticate.admin(prepareAdminRequest(request))) as typeof baseAuthenticate.admin,
  webhook: (async (request: Request) =>
    baseAuthenticate.webhook(await prepareWebhookRequest(request))) as typeof baseAuthenticate.webhook,
};

export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;

/**
 * Respuesta de bounce para documentos top-level que llegan SIN el parámetro
 * `shop` (F5 con foco en el iframe — el fetch pasa por nuestro Service Worker
 * con dest=empty+mode=navigate —, URL SPA desnuda, pestaña stale).
 * Devuelve null si la petición no debe intervenirse: lleva `shop`, es una
 * petición .data/prefetch (dest=empty, mode=cors) o está embebida
 * (dest=iframe / Referer=admin → sigue el bounce oficial de App Bridge).
 *
 * NUNCA un 302: si la petición vive dentro del iframe, el navegador seguiría
 * la redirección DENTRO del marco → admin.shopify.com responde
 * X-Frame-Options: deny (pantalla del gatito). El HTML con script funciona en
 * ambos contextos (top===self en documento puro).
 *
 * OJO (bug corregido aquí): React Router ejecuta en paralelo los loaders
 * padre (/app) e hijo (/app/queue, /app/supplier/...). Los hijos llaman a
 * safeAuthenticate → 401 sin sesión → redirect("/") — un redirect de hijo LE
 * GANA al error lanzado por el padre → la respuesta final era un 302 dentro
 * del iframe → gatito. Por eso este bounce se lanza TAMBIÉN desde
 * safeAuthenticate: padre e hijo lanzan la MISMA respuesta 200 con script y
 * el ErrorBoundary de /app la renderiza (marker `data-loader-bounce`).
 * Cada llamada crea una Response NUEVA: su body solo puede leerse una vez.
 */
// RR pasa instancias de Request DIFERENTES a cada loader (comprobado en E2E),
// así que la dedupe es por clave (ruta+dest+mode) en una ventana de 3s: el
// loader padre y los hijos disparan el bounce en el mismo milisegundo →
// UNA línea por petición en vez de 2-3. Nivel info: el bounce es la ruta
// esperada (sana), no un error.
const bounceLoggedAt = new Map<string, number>();
const BOUNCE_DEDUP_MS = 3_000;
// Ídem para el log de 401+retry: el loader padre y los hijos de RR lo disparan
// en el mismo ms (2-4 líneas por ráfaga) → dedupe por pathname en 3s = 1 línea.
// console.info en vez de warn: es el evento ESPERADO (token caducado en reposo,
// App Bridge renueva), no un error → Railway lo pinta en su nivel real.
const retry401LoggedAt = new Map<string, number>();
// Cooldown del gate REAUTH (ver safeAuthenticate): un solo intento de rescate
// por tienda+ruta cada 60s. Si el admin sigue sin poder embeber la app con
// id_token fresco, el segundo intento cae en el bounce oficial (302) y la
// cadena se detiene — nunca bucle de navegación.
const reauthAt = new Map<string, number>();
const REAUTH_COOLDOWN_MS = 60_000;
// Ventana de "hermanos": React Router ejecuta en paralelo los loaders padre
// (/app) e hijo de la MISMA petición — el segundo en llegar ve el cooldown
// activo y caería al bounce 302, cuyo redirect("/") LE GANA al error REAUTH
// del primero (mismo bug documentado en shoplessBounceResponse). Los hermanos
// llegan en el mismo milisegundo (con `shop` el shoplessBounce sale al
// instante, sin awaits) → dentro de 2s se re-lanza la MISMA respuesta REAUTH
// sin renovar el timestamp; fuera de 2s es un intento de recuperación REAL y
// aplica el cooldown. El timestamp solo se renueva al lanzar → como máximo 1
// rescate por ventana de 60s, con sus hermanos incluidos.
const REAUTH_SIBLING_MS = 2_000;

export async function shoplessBounceResponse(request: Request, label = "loader"): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) return null;
  const dest = (request.headers.get("Sec-Fetch-Dest") || "").toLowerCase();
  const mode = (request.headers.get("Sec-Fetch-Mode") || "").toLowerCase();
  const accept = request.headers.get("Accept") || "";
  const referer = request.headers.get("Referer") || "";
  if (dest === "iframe" || referer.startsWith(ADMIN_ORIGIN)) return null;
  const isTopLevelDocument =
    dest === "document" ||
    mode === "navigate" ||
    (dest === "" && mode === "" && accept.includes("text/html"));
  if (!isTopLevelDocument) return null;

  let shop = shopFromCookieHeader(request.headers.get("Cookie"));
  let source = shop ? "cookie" : null;
  if (!shop) {
    try {
      const rows = await prisma.session.findMany({ select: { shop: true }, distinct: ["shop"] });
      if (rows.length === 1) { shop = rows[0].shop; source = "db-unico"; }
    } catch {}
  }
  const target = buildAdminAppUrl(shop, `${url.pathname}${url.search}`);
  const refHost = (() => { try { return referer ? new URL(referer).host + new URL(referer).pathname : "-"; } catch { return "-"; } })();
  const now = Date.now();
  const dedupeKey = `${url.pathname}|${dest}|${mode}`;
  if (now - (bounceLoggedAt.get(dedupeKey) ?? 0) > BOUNCE_DEDUP_MS) {
    bounceLoggedAt.set(dedupeKey, now);
    if (bounceLoggedAt.size > 200) {
      for (const [key, at] of bounceLoggedAt) if (now - at > BOUNCE_DEDUP_MS) bounceLoggedAt.delete(key);
    }
    console.info(`[Bounce:${label}] URL sin shop en ${url.pathname} → bounce a ${target} (fuente: ${source || "universal"}, dest=${dest || "-"}, mode=${mode || "-"}, referer=${refHost})`);
  }
  return new Response(
    `<script data-loader-bounce>try{window.top.location.replace(${JSON.stringify(target)})}catch(e){window.open(${JSON.stringify(target)},"_top")}</script>`,
    { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } }
  );
}

/**
 * Safe wrapper around authenticate.admin() that handles session expiry gracefully.
 * - 401 CON el header oficial X-Shopify-Retry-Invalid-Session-Request (token de
 *   sesión inválido): se re-lanza tal cual → App Bridge renueva el token y
 *   reintenta la petición en la MISMA página (ver catch abajo).
 * - Resto de 401/410 (API upstream, bots): redirect a "/" como fallback.
 * - Responses con Location (OAuth, bounce de documentos): se re-lanzan intactos.
 * Uses throw redirect() so React Router follows it automatically (no ErrorBoundary).
 */
export async function safeAuthenticate(request: Request) {
  // Documento top-level sin `shop` → bounce inline (ver shoplessBounceResponse).
  // Sin esto, el 401 de un loader HIJO → redirect("/") le ganaría al bounce
  // del loader padre y la respuesta final sería un 302 dentro del iframe.
  const shoplessBounce = await shoplessBounceResponse(request, "safeAuthenticate");
  if (shoplessBounce) throw shoplessBounce;

  // Gate REAUTH — fetch de recuperación de App Bridge (shopify-reload) con el
  // canal idToken muerto. Tras un reposo largo el host admin no responde al
  // SessionToken.request (timeout 60s de App Bridge → "idToken unavailable"):
  // App Bridge borra el documento y fetchea la URL original con el header
  // `X-Shopify-Bounce` pero, al fallar el idToken, SIN Authorization. El
  // bounce oficial responde 302 → App Bridge escribe esa página-bounce sobre
  // el documento ya vacío → iframe en blanco para siempre (hasta F5 manual).
  //
  // Respondemos con el header OFICIAL X-Shopify-API-Request-Failure-Reauthorize-Url
  // (patrón redirectWithAppBridgeHeaders de la propia librería; el interceptor
  // fetch de App Bridge v4 hace Navigation.redirect.remote a esa URL → la
  // ventana top navega al admin → Shopify re-embebe la app con id_token
  // fresco). El body lleva además el bounce inline ya probado en prod
  // (shoplessBounce/plans-gate) como red de seguridad: si el header no
  // llegase a procesarse, el documento escrito navega al admin igualmente.
  // Status 200 (no 401 como el helper oficial): es un document request y el
  // ErrorBoundary solo entrega el bounce HTML con status 200 (isAppBridgeHtml).
  // Cooldown en memoria 60s por tienda+ruta → sin bucles de navegación.
  if (
    request.method === "GET" &&
    request.headers.get("X-Shopify-Bounce") &&
    !request.headers.get("Authorization") &&
    (request.headers.get("Accept") || "").includes("text/html")
  ) {
    const urlA = new URL(request.url);
    const rawShopA = urlA.searchParams.get("shop");
    const shopA = (rawShopA ? shopifyCore.utils.sanitizeShop(rawShopA) : null) || shopFromCookieHeader(request.headers.get("Cookie"));
    const targetA = buildAdminAppUrl(shopA, `${urlA.pathname}${urlA.search}`);
    const keyA = `reauth|${shopA || "-"}|${urlA.pathname}`;
    const nowA = Date.now();
    const gapA = nowA - (reauthAt.get(keyA) ?? 0);
    // Fuera de cooldown O dentro de la ventana de hermanos (ver REAUTH_SIBLING_MS):
    // se lanza la MISMA respuesta en todos los loaders de la petición.
    if (gapA > REAUTH_COOLDOWN_MS || gapA <= REAUTH_SIBLING_MS) {
      if (gapA > REAUTH_COOLDOWN_MS) {
        reauthAt.set(keyA, nowA);
        if (reauthAt.size > 200) {
          for (const [k, at] of reauthAt) if (nowA - at > REAUTH_COOLDOWN_MS) reauthAt.delete(k);
        }
        console.info(`[Auth] Recovery de App Bridge sin idToken → REAUTH al admin: ${targetA}`);
      }
      throw new Response(
        `<script data-loader-bounce>try{window.top.location.replace(${JSON.stringify(targetA)})}catch(e){window.open(${JSON.stringify(targetA)},"_top")}</script>`,
        {
          status: 200,
          headers: {
            "content-type": "text/html;charset=utf-8",
            "cache-control": "no-store",
            "X-Shopify-API-Request-Failure-Reauthorize-Url": targetA,
          },
        }
      );
    }
    // Cooldown activo (2s < gap ≤ 60s): intento de rescate REAL dentro de la
    // ventana → cae en el bounce oficial de abajo (302), un intento por ventana.
  }
  try {
    // Pre-validación con los helpers OFICIALES utils.sanitizeShop/sanitizeHost
    // (solo se llaman si el parámetro está presente). Sin ella, shops/hosts de
    // fuzzing de revisión provocan HTML App Bridge inútil o TypeError
    // (ERR_INVALID_URL) en sanitizeHost que React Router responde como 500.
    const params = new URL(request.url).searchParams;
    const rawShop = params.get("shop");
    if (rawShop !== null) {
      const cleanShop = shopifyCore.utils.sanitizeShop(rawShop);
      if (!cleanShop) {
        console.warn(`[Auth] shop inválido descartado: ${rawShop.slice(0, 80)}`);
        throw new Response("Invalid shop parameter", { status: 400 });
      }
    }
    const rawHost = params.get("host");
    if (rawHost !== null) {
      let cleanHost: string | null = null;
      try {
        cleanHost = shopifyCore.utils.sanitizeHost(rawHost);
      } catch {
        cleanHost = null;
      }
      if (!cleanHost) {
        console.warn(`[Auth] host inválido descartado`);
        throw new Response("Invalid host parameter", { status: 400 });
      }
    }
    const ta0 = Date.now();
    const authResult = await authenticate.admin(request);
    console.log(`[Timing] authenticate.admin: ${Date.now() - ta0}ms`);
    return authResult;
  } catch (res: any) {
    // Fallback: cualquier TypeError de URL interna de la librería → 400.
    if (!(res instanceof Response) && (res?.code === "ERR_INVALID_URL" || res instanceof TypeError)) {
      console.warn(`[Auth] parámetros inválidos: ${String(res?.message || res).slice(0, 120)}`);
      throw new Response("Invalid request parameters", { status: 400 });
    }
    if (res instanceof Response) {
      // Follow any redirect (302/307 OAuth redirects, 401 session expiry, etc.)
      const location = res.headers.get("Location");
      if (location) {
        throw res;
      }
      // 401 CON el header oficial de retry → re-lanzarlo tal cual (status +
      // headers intactos). Doc oficial (shopify.dev implement-token-exchange):
      // "App Bridge intercepts the response, fetches a fresh ID token, and
      // retries the request once" → la petición se repite en la MISMA página,
      // sin navegar. Antes lo convertíamos en redirect("/") → perdíamos la
      // ruta y el usuario aterrizaba en el dashboard tras dejar la pestaña en
      // reposo (los ID tokens caducan a los ~1 min). El redirect("/") sigue
      // para el resto de 401/410 (API upstream, bots) donde un token nuevo
      // no arregla nada.
      if (res.status === 401 && res.headers.get("X-Shopify-Retry-Invalid-Session-Request")) {
        const now401 = Date.now();
        const path401 = (() => { try { return new URL(request.url).pathname; } catch { return "-"; } })();
        const key401 = `401-retry|${path401}`;
        if (now401 - (retry401LoggedAt.get(key401) ?? 0) > BOUNCE_DEDUP_MS) {
          retry401LoggedAt.set(key401, now401);
          if (retry401LoggedAt.size > 200) {
            for (const [k, at] of retry401LoggedAt) if (now401 - at > BOUNCE_DEDUP_MS) retry401LoggedAt.delete(k);
          }
          console.info("[Auth] 401 con retry oficial de App Bridge → re-lanzado sin navegar (misma página)");
        }
        throw res;
      }
      // 401/410 sin retry — redirect a / as before
      if (res.status === 401 || res.status === 410) {
        throw redirect("/");
      }
    }
    throw res;
  }
}