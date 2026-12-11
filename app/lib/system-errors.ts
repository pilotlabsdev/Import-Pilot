/**
 * Maps hardcoded SYSTEM error strings (Spanish) to i18next translation keys.
 * Used for backward compatibility with old logs that stored Spanish strings.
 * New code should store translation keys directly.
 */
const SPANISH_TO_KEY: Record<string, string> = {
  "Cancelado manualmente": "systemError.cancelled_manually",
  "Replaced by resume": "systemError.replaced_by_resume",
  "Error desconocido": "systemError.unknown_error",
  "Timeout: no progress >15min": "systemError.timeout_no_progress",
  "Timeout: orphan, no progress >15min": "systemError.timeout_orphan",
  "SKU vacío": "systemError.empty_sku",
  "Error de variable": "systemError.variable_error",
  "Sin ID de producto en resultado": "systemError.no_product_id",
  "Producto eliminado de Shopify, mapping borrado": "systemError.product_deleted",
  "Error general": "systemError.general_error",
  "Sin ID de bulk query de productos existentes": "systemError.no_lookup_op_id",
  "Lookup nunca completó (posible token inválido). Reinstala la app y vuelve a intentar.": "systemError.lookup_never_completed",
  "Mutations sin manifest (posible fallo durante preparación).": "systemError.mutations_no_manifest",
  "Mutations sin progreso (webhooks de mutaciones no llegaron). Verifica los webhooks.": "systemError.mutations_no_progress",
  "Archivos de importación perdidos (redeploy). La importación debe reiniciarse.": "systemError.files_lost_redeploy",
  "No se pudo lanzar la bulk query de productos existentes (resume)": "systemError.resume_lookup_failed",
  "Job en fase mutations sin manifest (resume): imposible reanudar": "systemError.resume_no_manifest",
  "Error finalizando importación bulk": "systemError.finalize_error",
};

/**
 * Template literal patterns that contain dynamic values.
 * These are matched by prefix and the dynamic part is extracted.
 */
const TEMPLATE_PATTERNS: Array<{
  prefix: string;
  key: string;
  extractVars: (s: string) => Record<string, string>;
  /** Si está presente, el patrón solo aplica cuando this devuelve true
   * (permite dos claves con el mismo prefix: con URL y sin URL). */
  when?: (s: string) => boolean;
}> = [
  {
    prefix: "La bulk query de productos existentes terminó con estado",
    key: "systemError.query_bad_status",
    extractVars: (s) => {
      const m = s.match(/estado "([^"]+)"/);
      return { status: m?.[1] || "unknown" };
    },
  },
  {
    prefix: "Operación bulk",
    key: "systemError.op_bad_status",
    extractVars: (s) => {
      const m = s.match(/Operación bulk (\w+) #(\d+) terminó con estado "([^"]+)"/);
      return { kind: m?.[1] || "", index: m?.[2] || "0", status: m?.[3] || "unknown" };
    },
  },
  {
    prefix: "Token inválido",
    key: "systemError.invalid_token",
    extractVars: (s) => {
      const m = s.match(/Token inválido: (.+)\. Reinstala/);
      return { msg: m?.[1] || s };
    },
  },
  {
    // "Token expirado durante staged upload/bulkOperationRunMutation. Reinstala..."
    // → misma clave amable; la traducción ya no muestra {{msg}} ni "Reinstala".
    prefix: "Token expirado",
    key: "systemError.invalid_token",
    extractVars: () => ({}),
  },
  {
    prefix: "Webhook BULK_OPERATIONS_FINISH nunca llegó",
    key: "systemError.webhook_never_arrived",
    extractVars: (s) => {
      const m = s.match(/lookup (\w+)/);
      return { opId: m?.[1] || "" };
    },
  },
  {
    prefix: "No hay sesión para",
    key: "systemError.no_session",
    extractVars: (s) => {
      const m = s.match(/No hay sesión para (\S+)/);
      return { shop: m?.[1] || "" };
    },
  },
  {
    prefix: "Cabeceras CSV no válidas",
    key: "systemError.invalid_headers",
    extractVars: () => ({}),
  },
  {
    // "Error descargando CSV: 404 Not Found — URL: https://..." (nuevo formato,
    // con la URL intentada para que el merchant vea su typo de una vez)
    prefix: "Error descargando",
    key: "systemError.download_failed_url",
    when: (s) => s.includes(" — URL: "),
    extractVars: (s) => {
      const m = s.match(/Error descargando (?:CSV|Excel): (\d+)/);
      const u = s.match(/ — URL: (\S+)/);
      return { status: m?.[1] || "—", url: u?.[1] || "" };
    },
  },
  {
    // "Error descargando CSV: 403 Forbidden" / "Error descargando Excel: 404 Not Found"
    // (logs antiguos, sin URL)
    prefix: "Error descargando",
    key: "systemError.download_failed",
    extractVars: (s) => {
      const m = s.match(/Error descargando (?:CSV|Excel): (\d+)/);
      return { status: m?.[1] || "—" };
    },
  },
  {
    // "Error de red descargando el feed: ENOTFOUND — URL: https://..." (undici
    // TypeError envuelto: DNS/conexión/TLS falló antes de recibir respuesta HTTP)
    prefix: "Error de red descargando",
    key: "systemError.download_network",
    extractVars: (s) => {
      const m = s.match(/Error de red descargando el feed: (.+?) — URL: (\S+)/);
      return { reason: m?.[1] || "—", url: m?.[2] || "—" };
    },
  },
  {
    // "URL no soportada (chrome-extension:). Usa una URL http:// o https:// — URL: ..."
    prefix: "URL no soportada",
    key: "systemError.unsupported_url",
    extractVars: (s) => {
      const p = s.match(/URL no soportada \(([^)]+)\)/);
      const u = s.match(/ — URL: (\S+)/);
      return { protocol: p?.[1] || "—", url: u?.[1] || "—" };
    },
  },
  {
    // TypeError crudo de undici en logs legacy (sin URL, sin causa envuelta)
    prefix: "fetch failed",
    key: "systemError.download_network",
    extractVars: () => ({ reason: "—", url: "—" }),
  },
  {
    // TypeError crudo de undici cuando fetch recibe "" (logs legacy)
    prefix: "Failed to parse URL",
    key: "systemError.invalid_url",
    extractVars: () => ({}),
  },
  {
    prefix: "El servidor del feed no respondió",
    key: "systemError.feed_timeout",
    extractVars: (s) => {
      const m = s.match(/tras (\d+)s/);
      return { seconds: m?.[1] || "120" };
    },
  },
  {
    prefix: "Feed ilegible",
    key: "systemError.feed_unreadable",
    extractVars: () => ({}),
  },
  {
    // "Datos incompletos del proveedor: se recibieron 6 lineas de las esperadas 251985. ..."
    // (descarga limpia HTTP 200 pero truncada: PHP del proveedor muerto a mitad)
    prefix: "Datos incompletos del proveedor",
    key: "systemError.feed_truncated",
    extractVars: (s) => {
      const m = s.match(/se recibieron (\d+) lineas de las esperadas (\d+)/);
      return { received: m?.[1] || "—", expected: m?.[2] || "—" };
    },
  },
  {
    prefix: "No se puede descargar de Google",
    key: "systemError.google_not_shared",
    extractVars: () => ({}),
  },
  {
    prefix: "Job excedió tiempo máximo de vida",
    key: "systemError.job_too_old",
    extractVars: (s) => {
      const m = s.match(/\((\d+)min\)/);
      return { minutes: m?.[1] || "0" };
    },
  },
];

export interface TranslatedError {
  key: string;
  vars?: Record<string, string>;
}

/**
 * Converts a SYSTEM error string (possibly Spanish, possibly a translation key)
 * into a translation key with variables.
 */
export function parseSystemError(errorStr: string): TranslatedError {
  if (!errorStr) return { key: "systemError.unknown_error" };

  // Already a translation key
  if (errorStr.startsWith("systemError.")) {
    return { key: errorStr };
  }

  // Exact match from Spanish
  const exactKey = SPANISH_TO_KEY[errorStr];
  if (exactKey) return { key: exactKey };

  // Template literal patterns
  for (const pattern of TEMPLATE_PATTERNS) {
    if (errorStr.startsWith(pattern.prefix) && (!pattern.when || pattern.when(errorStr))) {
      return { key: pattern.key, vars: pattern.extractVars(errorStr) };
    }
  }

  // Unknown — return as-is (will display the original string)
  return { key: errorStr };
}
