export interface SalesChannel {
  id: string;
  name: string;
  handle: string;
}

export interface Market {
  id: string;
  name: string;
  handle: string;
  status: string;
  publicationId: string | null;
}

async function fetchAllPublications(admin: any): Promise<Array<{ id: string; name: string }>> {
  const response = await admin.graphql(`
    #graphql
    query AllPublications {
      publications(first: 50) {
        nodes {
          id
          name
        }
      }
    }
  `);
  const json = await response.json();
  return json.data?.publications?.nodes || [];
}

export async function getChannels(admin: any): Promise<SalesChannel[]> {
  const pubs = await fetchAllPublications(admin);
  const marketPubIds = await getMarketPublicationIds(admin);

  return pubs
    .filter((p) => !marketPubIds.has(p.id))
    .map((p) => ({
      id: p.id,
      name: p.name || "Canal",
      handle: "",
    }));
}

async function getMarketPublicationIds(admin: any): Promise<Set<string>> {
  const response = await admin.graphql(`
    #graphql
    query MarketPubs {
      markets(first: 50) {
        nodes {
          name
          catalogs(first: 5) {
            nodes {
              publication { id }
            }
          }
        }
      }
    }
  `);
  const json = await response.json();
  const markets = json.data?.markets?.nodes || [];
  const ids = new Set<string>();
  for (const m of markets) {
    for (const cat of m.catalogs?.nodes || []) {
      if (cat.publication?.id) ids.add(cat.publication.id);
    }
  }
  return ids;
}

export async function getMarkets(admin: any): Promise<Market[]> {
  const pubs = await fetchAllPublications(admin);
  const pubsByName = new Map<string, string>();
  for (const p of pubs) {
    if (p.name) pubsByName.set(p.name.toLowerCase(), p.id);
  }

  const response = await admin.graphql(`
    #graphql
    query Markets {
      markets(first: 50) {
        nodes {
          id
          name
          handle
          status
          catalogs(first: 5) {
            nodes {
              id
              title
              publication {
                id
              }
            }
          }
        }
      }
    }
  `);
  const json = await response.json();
  const markets = json.data?.markets?.nodes || [];
  return markets.map((m: any) => {
    // Preferir el catálogo CON publication (un mercado puede tener 2 catálogos:
    // pricing-only sin publication + publication-only; el [0] podía ser el inútil)
    const pubCat = (m.catalogs?.nodes || []).find((c: any) => c?.publication?.id);
    let publicationId = pubCat?.publication?.id ?? null;
    if (!publicationId && m.name) {
      publicationId = pubsByName.get(m.name.toLowerCase()) ?? null;
    }
    return {
      id: m.id,
      name: m.name,
      handle: m.handle,
      status: m.status,
      publicationId,
    };
  });
}

// ============================================================================
// Mercados (MarketCatalog) — enforcement en CREATE
// ----------------------------------------------------------------------------
// Historia: los MarketCatalog de la tienda tienen autoPublish=true, así que en
// el CREATE Shopify publica el producto en TODOS los mercados y el
// publishablePublish a los seleccionados era un no-op ("publicaba todos"); sin
// publishableUnpublish no había manera de apagar los demás ("ninguno") → la UI
// de mercados se ocultó (config.tsx). Mecanismo validado en prod 2026-11-22
// (specs-lote/aplicar-catalogos.cjs: 330/330 ok, 0 errores).
// Decisión (2026-12-08): marketIds vacío = NO tocar nada (comportamiento
// actual intacto); enforcement SOLO en CREATE; nunca toca canales de venta.
// ============================================================================

export interface MarketPublication {
  title: string;
  publicationId: string;
}

const marketPubsCache = new Map<string, { at: number; pubs: MarketPublication[] }>();
const MARKET_PUBS_TTL_MS = 10 * 60_000;

type GqlExec = (query: string, variables?: Record<string, any>) => Promise<any>;

/**
 * MarketCatalogs de la tienda con su publication (caché 10 min por tienda,
 * patrón getAutomaticCollectionIds). Fail-open: si la query falla devuelve la
 * caché (o []) y NUNCA lanza — un fallo de lectura no debe bloquear el import
 * ni provocar unpublish a ciegas.
 */
export async function getMarketPublications(shopDomain: string, exec: GqlExec): Promise<MarketPublication[]> {
  const hit = marketPubsCache.get(shopDomain);
  if (hit && Date.now() - hit.at < MARKET_PUBS_TTL_MS) return hit.pubs;
  try {
    const json = await exec(
      `#graphql
      query MarketCatalogPubs {
        catalogs(first: 60) {
          nodes {
            id
            title
            publication { id }
          }
        }
      }`,
    );
    if (json?.errors || !json?.data?.catalogs) return hit?.pubs ?? [];
    const pubs: MarketPublication[] = (json.data.catalogs.nodes || [])
      // Solo MarketCatalog (NUNCA canales AppCatalog) y con publication asociada
      // (los pricing-only no controlan visibilidad → se ignoran)
      .filter((c: any) => typeof c?.id === "string" && c.id.includes("MarketCatalog") && c.publication?.id)
      .map((c: any) => ({ title: c.title || c.id, publicationId: c.publication.id }));
    marketPubsCache.set(shopDomain, { at: Date.now(), pubs });
    return pubs;
  } catch {
    return hit?.pubs ?? [];
  }
}

/**
 * Apaga los MarketCatalog NO seleccionados para un producto recién creado
 * (1 sola mutación con array de publicationId). `exec` = wrapper de reintentos
 * del motor que llama (gql+withRetry en bulk, graphqlWithRetry en chunks).
 *
 * - marketIds vacío/ausente/ilegible → NO toca nada.
 * - userErrors "not published" = ya estaba apagado en ese mercado → OK.
 * - Cualquier otro error solo se loguea: NUNCA rompe el import.
 */
export async function enforceMarkets(
  shopDomain: string,
  productId: string,
  marketIdsJson: string | null | undefined,
  exec: GqlExec,
): Promise<void> {
  if (!productId || !marketIdsJson) return;
  let selected: string[] = [];
  try {
    selected = JSON.parse(marketIdsJson);
  } catch {
    return;
  }
  if (!Array.isArray(selected) || selected.length === 0) return; // vacío = no tocar

  const all = await getMarketPublications(shopDomain, exec);
  if (all.length === 0) return; // fail-open: sin datos no se toca nada
  const sel = new Set(selected);
  const toUnpublish = all.filter((m) => !sel.has(m.publicationId)).map((m) => m.publicationId);
  if (toUnpublish.length === 0) return;

  try {
    const res = await exec(
      `#graphql
      mutation EnforceMarkets($id: ID!, $input: [PublicationInput!]!) {
        publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
      }`,
      { id: productId, input: toUnpublish.map((publicationId) => ({ publicationId })) },
    );
    const errs = res?.data?.publishableUnpublish?.userErrors || [];
    const real = errs.filter((e: any) => !/not published|no está publicado/i.test(e?.message || ""));
    if (real.length > 0) {
      console.error(`[Markets] ${shopDomain}: publishableUnpublish userErrors (${productId}):`, JSON.stringify(real));
    }
  } catch (e: any) {
    console.error(`[Markets] ${shopDomain}: error apagando mercados (${productId}): ${e?.message}`);
  }
}
