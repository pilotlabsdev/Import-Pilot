import type { LoaderFunctionArgs } from "react-router";
import { data, useLoaderData } from "react-router";
import { useState, useEffect, useCallback, useRef } from "react";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  Checkbox,
  DataTable,
  InlineStack,
  Pagination,
  Spinner,
  Text,
} from "@shopify/polaris";
import { safeAuthenticate } from "~/shopify.server";
import { SearchableMultiSelect } from "~/components/SearchableMultiSelect";
import { parseSystemError } from "~/lib/system-errors";
import { useTranslation } from "react-i18next";

// Ventana de la tabla que pide al servidor. El feed completo (251k filas /
// 54MB) NUNCA se manda al navegador: el servidor pagina 50 filas por peticion.
const TABLE_PAGE_SIZE = 50;

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await safeAuthenticate(request);
  const shopDomain = session.shop;
  const configId = params.id as string;
  return data({ shopDomain, configId });
}

export default function Preview() {
  const { shopDomain, configId } = useLoaderData<typeof loader>();
  const { t } = useTranslation();

  const [preview, setPreview] = useState<any[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [importFilteredTotal, setImportFilteredTotal] = useState(0);
  const [stats, setStats] = useState<{ creates: number; updates: number; unchanged: number; excluded: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingPhase, setLoadingPhase] = useState<"idle" | "window" | "stats">("idle");
  const [error, setError] = useState<string | null>(null);
  const [feedWarning, setFeedWarning] = useState<{ received: number; expected: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const loadIdRef = useRef(0);

  const [filterBySku, setFilterBySku] = useState(false);
  const [filterByCategory, setFilterByCategory] = useState(false);
  const [selectedSkus, setSelectedSkus] = useState<string[]>([]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [skuOptions, setSkuOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [catOptions, setCatOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [loadingSku, setLoadingSku] = useState(false);
  const [loadingCat, setLoadingCat] = useState(false);
  const [skuTotal, setSkuTotal] = useState(0);
  const [skuOffset, setSkuOffset] = useState(0);
  const [catTotal, setCatTotal] = useState(0);
  const [catOffset, setCatOffset] = useState(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();

  const fetchSkuOptions = useCallback((q: string, append = false) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setLoadingSku(true);
      try {
        const params = new URLSearchParams({ shop: shopDomain, type: "sku", limit: "200", configId });
        if (q) params.set("q", q);
        if (append && skuOffset > 0) params.set("offset", String(skuOffset));
        const res = await fetch(`/api/csv-options?${params}`);
        const d = await res.json();
        if (append) {
          setSkuOptions((prev) => [...prev, ...(d.options || [])]);
        } else {
          setSkuOptions(d.options || []);
          setSkuOffset(0);
        }
        setSkuTotal(d.total || 0);
        setSkuOffset((append ? skuOffset : 0) + (d.options?.length || 0));
      } catch { if (!append) setSkuOptions([]); }
      finally { setLoadingSku(false); }
    }, 300);
  }, [shopDomain, configId, skuOffset]);

  const fetchCatOptions = useCallback((q: string, append = false) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setLoadingCat(true);
      try {
        const params = new URLSearchParams({ shop: shopDomain, type: "category", limit: "200", configId });
        if (q) params.set("q", q);
        if (append && catOffset > 0) params.set("offset", String(catOffset));
        const res = await fetch(`/api/csv-options?${params}`);
        const d = await res.json();
        if (append) {
          setCatOptions((prev) => [...prev, ...(d.options || [])]);
        } else {
          setCatOptions(d.options || []);
          setCatOffset(0);
        }
        setCatTotal(d.total || 0);
        setCatOffset((append ? catOffset : 0) + (d.options?.length || 0));
      } catch { if (!append) setCatOptions([]); }
      finally { setLoadingCat(false); }
    }, 300);
  }, [shopDomain, configId, catOffset]);

  const stopLoading = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    loadingRef.current = false;
    setLoadingPhase("idle");
  }, []);

  const buildPreviewParams = useCallback((pageN: number, withStats: boolean, force: boolean) => {
    const params = new URLSearchParams({
      shop: shopDomain,
      page: String(pageN),
      perPage: String(TABLE_PAGE_SIZE),
      configId,
      computeStats: withStats ? "1" : "0",
    });
    if (force) params.set("forceRefresh", "1");
    if (selectedSkus.length > 0) params.set("filterSkus", selectedSkus.join(","));
    if (selectedCategories.length > 0) params.set("filterCategories", selectedCategories.join(","));
    return params;
  }, [shopDomain, configId, selectedSkus, selectedCategories]);

  // Una peticion = UNA ventana de 50 filas que pagina el servidor (el feed
  // entero nunca viaja al navegador). `withStats` solo en carga inicial o
  // cambio de filtro: los stats son globales, al navegar de pagina se reutilizan.
  const fetchPreviewWindow = useCallback(async (pageN: number, opts?: { reset?: boolean; force?: boolean; withStats?: boolean }) => {
    const reset = opts?.reset ?? false;
    const withStats = opts?.withStats ?? reset;
    if (loadingRef.current) stopLoading();
    await new Promise(r => setTimeout(r, 50));

    const myLoadId = ++loadIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    loadingRef.current = true;

    if (reset) {
      setPage(1);
      setFilteredTotal(0);
      setFeedWarning(null);
    }
    setLoading(true);
    setError(null);
    if (withStats) setStats(null);
    setLoadingPhase(withStats ? "stats" : "window");

    try {
      const params = buildPreviewParams(pageN, withStats, opts?.force ?? false);
      const res = await fetch(`/api/preview?${params}`, { signal: controller.signal });
      if (!res.ok) {
        if (res.status === 401) {
          throw new Error(t("common.sessionExpired") || "Sesión expirada. Recarga la página.");
        }
        const text = await res.text().catch(() => "");
        throw new Error(text || `HTTP ${res.status}`);
      }
      const d = await res.json();

      if (loadIdRef.current !== myLoadId) return;

      if (d.error) {
        const parsed = parseSystemError(d.error);
        setError(t(parsed.key, parsed.vars || {}));
        return;
      }

      setPreview(d.preview || []);
      setTotalRows(d.totalRows || 0);
      setFilteredTotal(d.filteredTotal || 0);
      setImportFilteredTotal(d.importFilteredTotal || 0);
      setPage(pageN);
      if (d.stats) setStats(d.stats);
      setFeedWarning(d.feedWarning || null);
    } catch (e: any) {
      if (e?.name !== "AbortError" && loadIdRef.current === myLoadId) {
        setError(e.message);
      }
    } finally {
      if (loadIdRef.current === myLoadId) {
        loadingRef.current = false;
        setLoadingPhase("idle");
        setLoading(false);
      }
    }
  }, [buildPreviewParams, stopLoading, t]);

  const loadPreviewStream = useCallback((reset = true, force = false) => {
    return fetchPreviewWindow(1, { reset, force, withStats: true });
  }, [fetchPreviewWindow]);

  const loadPage = useCallback((pageN: number) => {
    return fetchPreviewWindow(pageN, { reset: false, withStats: false });
  }, [fetchPreviewWindow]);

  useEffect(() => { loadPreviewStream(true); }, []);
  useEffect(() => {
    return () => { abortRef.current?.abort(); };
  }, []);
  useEffect(() => { if (filterByCategory) { setCatOffset(0); fetchCatOptions(""); } }, [filterByCategory]);
  useEffect(() => { if (filterBySku) { setSkuOffset(0); fetchSkuOptions(""); } }, [filterBySku]);

  const [page, setPage] = useState(1);
  const tableTotalPages = Math.max(1, Math.ceil(filteredTotal / TABLE_PAGE_SIZE));

  const isLoadingStats = loadingPhase === "stats";
  const hasAnyPreviewFilter = (filterBySku && selectedSkus.length > 0) || (filterByCategory && selectedCategories.length > 0);

  const rows = preview.map((p) => {
    const priceDiff = p.shopifyPrice !== null && Math.abs(p.regularPrice - p.shopifyPrice) > 0.001;
    const compareDiff = p.shopifyCompareAtPrice !== null && p.shopifyCompareAtPrice > 0 && Math.abs(p.compareAtPrice - p.shopifyCompareAtPrice) > 0.001;
    const stockDiff = p.stockFromCsv !== p.shopifyStock;

    const diffStyle = (diff: boolean): React.CSSProperties => diff ? { color: "#d82c0d", fontWeight: "bold" } : {};

    return [
      <code key={`s-${p.sku}`}>{p.sku}</code>,
      p.ean || "—",
      p.name,
      <Badge
        key={`a-${p.sku}`}
        tone={p.action === "create" ? "success" : p.action === "update" ? "attention" : p.action === "skip" ? "critical" : p.action === "excluded" ? "critical" : "info"}
      >
        {p.action === "create" ? t("preview.createAction") : p.action === "update" ? t("preview.updateAction") : p.action === "skip" ? t("preview.skipStockZero") : p.action === "excluded" ? t("preview.excludeAction") : t("preview.unchangedAction")}
      </Badge>,
      `${p.costPrice.toFixed(2)} €`,
      <span key={`p-${p.sku}`} style={{ fontWeight: "bold" }}>
        {p.regularPrice.toFixed(2)} €
      </span>,
      p.compareAtPrice ? `${p.compareAtPrice.toFixed(2)} €` : "—",
      p.shopifyPrice !== null ? (
        <span key={`sp-${p.sku}`} style={diffStyle(priceDiff)}>
          {p.shopifyPrice.toFixed(2)} €{priceDiff ? " *" : ""}
        </span>
      ) : "—",
      p.shopifyCompareAtPrice !== null && p.shopifyCompareAtPrice > 0 ? (
        <span key={`sc-${p.sku}`} style={diffStyle(compareDiff)}>
          {p.shopifyCompareAtPrice.toFixed(2)} €{compareDiff ? " *" : ""}
        </span>
      ) : "—",
      String(p.stockFromCsv),
      <span key={`ss-${p.sku}`} style={diffStyle(stockDiff)}>
        {String(p.shopifyStock)}{stockDiff ? " *" : ""}
      </span>,
      String(p.totalStock ?? 0),
      p.category,
      p.errors.length > 0 ? (
        p.errors.map((e: string) => (
          <Badge key={e} tone="critical">{e}</Badge>
        ))
      ) : (
        <Badge key={p.sku} tone="success">{t("preview.okStatus")}</Badge>
      ),
    ];
  });

  // La ventana ya llega paginada del servidor: `rows` es exactamente la pagina actual
  const tableRows = rows;

  return (
    <BlockStack gap="400">
      <div data-tutorial="preview-filters">
      <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">{t("preview.filterProducts")}</Text>
            <Checkbox
              label={t("preview.allProducts")}
              checked={!filterBySku && !filterByCategory}
              onChange={() => { setFilterBySku(false); setFilterByCategory(false); setSelectedSkus([]); setSelectedCategories([]); }}
            />
            <Checkbox
              label={t("preview.bySku")}
              checked={filterBySku}
              onChange={(val) => { setFilterBySku(val); if (!val) setSelectedSkus([]); }}
            />
            {filterBySku && (
              <SearchableMultiSelect
                label={t("preview.individualSkus")}
                options={skuOptions}
                selected={selectedSkus}
                onToggle={(val) => setSelectedSkus((prev) => prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val])}
                loading={loadingSku}
                onSearch={(q) => { setSkuOffset(0); fetchSkuOptions(q); }}
                onLoadMore={() => fetchSkuOptions("", true)}
                hasMore={skuOffset < skuTotal}
                placeholder={t("preview.searchSku")}
              />
            )}
            <Checkbox
              label={t("preview.byCategories")}
              checked={filterByCategory}
              onChange={(val) => { setFilterByCategory(val); if (!val) setSelectedCategories([]); }}
            />
            {filterByCategory && (
              <SearchableMultiSelect
                label={t("preview.fileCategories")}
                options={catOptions}
                selected={selectedCategories}
                onToggle={(val) => setSelectedCategories((prev) => prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val])}
                loading={loadingCat}
                onSearch={(q) => { setCatOffset(0); fetchCatOptions(q); }}
                onLoadMore={() => fetchCatOptions("", true)}
                hasMore={catOffset < catTotal}
                placeholder={t("common.search")}
              />
            )}
            <InlineStack gap="200">
              <Button variant="primary" onClick={() => loadPreviewStream(true, true)} disabled={loading}>
                {loading ? t("common.loading") : t("preview.updatePreview")}
              </Button>
              {loading && (
                <Button onClick={stopLoading}>
                  {t("common.stop")}
                </Button>
              )}
            </InlineStack>
          </BlockStack>
        </Card>
        </div>

        {loading && (
          <Card>
            <InlineStack gap="300" blockAlign="center">
              <Spinner size="small" />
              <Text as="p">{isLoadingStats ? t("preview.loadingStats") : t("common.loading")}</Text>
            </InlineStack>
          </Card>
        )}

        {feedWarning && (
          <Banner tone="warning">
            <Text as="p">
              {t("preview.feedShrunkWarning", {
                received: feedWarning.received.toLocaleString(),
                expected: feedWarning.expected.toLocaleString(),
              })}
            </Text>
          </Banner>
        )}

        {error && (
          <Banner tone="critical">
            <Text as="p">{error}</Text>
          </Banner>
        )}

        {preview.length > 0 && (
          <>
            <div data-tutorial="preview-stats">
            <InlineStack gap="300" wrap>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">{totalRows.toLocaleString()}</Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("preview.totalRows")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">
                    {hasAnyPreviewFilter ? filteredTotal.toLocaleString() : totalRows.toLocaleString()}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("preview.filteredPreview")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">{importFilteredTotal.toLocaleString()}</Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("preview.filteredImport")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">
                    {stats === null ? (isLoadingStats ? "..." : "-") : stats.creates.toLocaleString()}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("preview.toCreate")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">
                    {stats === null ? (isLoadingStats ? "..." : "-") : stats.updates.toLocaleString()}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("preview.toUpdate")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">
                    {stats === null ? (isLoadingStats ? "..." : "-") : stats.unchanged.toLocaleString()}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("common.unchanged")}</Text>
                </BlockStack>
              </Card>
              <Card>
                <BlockStack gap="100">
                  <Text as="p" variant="headingXl" alignment="center">
                    {stats === null ? (isLoadingStats ? "..." : "-") : stats.excluded.toLocaleString()}
                  </Text>
                  <Text as="p" variant="bodySm" tone="subdued" alignment="center">{t("common.excluded")}</Text>
                </BlockStack>
              </Card>
            </InlineStack>
            </div>

            <div data-tutorial="preview-table">
            <Card padding="0">
                <DataTable
                  columnContentTypes={["text", "text", "text", "text", "numeric", "numeric", "numeric", "numeric", "numeric", "numeric", "numeric", "numeric", "text", "text"]}
                  headings={[t("common.sku"), t("common.ean"), t("common.name"), t("preview.action"), t("preview.cost"), t("common.price"), t("preview.comparison"), t("preview.priceComparison"), t("preview.compareShopify"), t("preview.stockCsv"), t("preview.stockShopify"), t("preview.stockTotal"), t("common.category"), t("common.errors")]}
                  rows={tableRows}
                />
              </Card>
              {tableTotalPages > 1 && (
                <div style={{ marginTop: "1rem", display: "flex", justifyContent: "center" }}>
                  <Pagination
                    label={`${page} / ${tableTotalPages}`}
                    hasPrevious={page > 1}
                    onPrevious={() => { if (!loading) loadPage(page - 1); }}
                    hasNext={page < tableTotalPages}
                    onNext={() => { if (!loading) loadPage(page + 1); }}
                  />
                </div>
              )}
              <Text as="p" variant="bodySm" tone="subdued">
                {t("preview.diffNote")}
              </Text>
              </div>
          </>
        )}
      </BlockStack>
  );
}
