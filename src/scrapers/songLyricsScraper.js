import axios from 'axios';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function buildApiUrl(baseUrl, call, params) {
  const url = new URL(`${baseUrl}/api.php`);
  url.searchParams.set('__call', call);
  url.searchParams.set('_format', 'json');
  url.searchParams.set('_marker', '0');
  url.searchParams.set('api_version', '4');
  url.searchParams.set('ctx', 'web6dot0');
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }
  return url.toString();
}

function decodeEntities(text) {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/**
 * Upstream sends one string with lines joined by <br>.
 * Blank lines become a single "" stanza break; leading/trailing blanks are dropped.
 */
function toLines(raw) {
  const lines = raw
    .split(/<br\s*\/?>/i)
    .map((line) => decodeEntities(line.replace(/<[^>]*>/g, '')).trim());

  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();

  return lines.filter((line, i) => line || lines[i - 1]);
}

/**
 * Plain (unsynced) lyrics for a song from the catalog API.
 * Returns null when the song has no lyrics upstream.
 * Throws on network / upstream errors so callers never cache a failure as "no lyrics".
 * Only lyric text is returned; upstream credit and tracking fields are dropped.
 */
export async function fetchSongLyrics(baseUrl, songId) {
  const url = buildApiUrl(baseUrl, 'lyrics.getLyrics', { lyrics_id: songId });
  const { data } = await axios.get(url, {
    headers: { 'User-Agent': UA },
    timeout: 10000,
  });

  // Upstream answers 200 with status "failure" for songs without lyrics.
  if (!data || data.status === 'failure' || typeof data.lyrics !== 'string') {
    return null;
  }

  const lines = toLines(data.lyrics);
  if (!lines.length) return null;

  const snippet = typeof data.snippet === 'string' ? decodeEntities(data.snippet).trim() : '';

  return {
    songId,
    lines,
    snippet: snippet || null,
    synced: false,
  };
}
