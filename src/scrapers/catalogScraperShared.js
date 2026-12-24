export const CATALOG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function buildCatalogApiUrl(baseUrl, call, params) {
  const url = new URL(`${baseUrl}/api.php`);
  url.searchParams.set('__call', call);
  url.searchParams.set('_format', 'json');
  url.searchParams.set('_marker', '0');
  url.searchParams.set('api_version', '4');
  url.searchParams.set('ctx', 'web6dot0');
  url.searchParams.set('cc', 'in');
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.set(k, String(v));
  }
  return url.toString();
}

export function decodeCatalogHtml(text) {
  return String(text ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/** → true for the stock picture (often a logo) sent for artists without a photo */
export function isPlaceholderImage(url) {
  return String(url ?? '').includes('/_i/');
}

export function catalogImageLinks(input) {
  const raw = Array.isArray(input) ? input[0] : input;
  const url = typeof raw === 'string' ? raw : raw?.url ?? '';
  if (!url) return [];
  const https = url.replace(/^http:\/\//, 'https://');
  return ['50x50', '150x150', '500x500'].map((quality) => ({
    quality,
    url: https.replace(/50x50|150x150|500x500/, quality),
  }));
}

// → the site's own brand is one 8-letter name made of two words (3 + 5 letters)
const BRAND_SPLIT = 3;

function sourceLabelPattern() {
  try {
    const { hostname } = new URL(process.env.SCRAPER_SOURCE_BASE_URL);
    const brand = hostname.split('.').at(-2) ?? '';
    const words = [brand.slice(0, BRAND_SPLIT), brand.slice(BRAND_SPLIT)];
    // → plain letters only, so nothing in the host can act as a pattern
    return words.every((word) => /^[a-z]{3,}$/i.test(word)) ? new RegExp(words.join('|'), 'i') : null;
  } catch {
    return null;
  }
}

/** → true when a label names the source site itself; those are never shown */
export function namesTheSource(text) {
  return sourceLabelPattern()?.test(text) ?? false;
}
