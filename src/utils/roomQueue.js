export const MAX_ROOM_QUEUE_SIZE = 50;

/** The link listeners play when the host picks a queued song. */
export function bestDownloadUrl(downloadUrl) {
  if (!Array.isArray(downloadUrl) || downloadUrl.length === 0) return '';
  const preferred =
    downloadUrl.find((entry) => /320|160|96|48/.test(String(entry.quality))) ??
    downloadUrl[downloadUrl.length - 1];
  return typeof preferred?.url === 'string' ? preferred.url.trim() : '';
}

/** Checks a song sent for the room queue and keeps only the fields we store. */
export function validateQueueAddPayload(payload) {
  const songId =
    typeof payload?.songId === 'string' ? payload.songId.trim() : '';
  const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
  const artist =
    typeof payload?.artist === 'string' ? payload.artist.trim() : '';

  if (!songId || !title || !artist) {
    return { ok: false, error: 'songId, title, and artist are required' };
  }

  const downloadUrl = Array.isArray(payload?.downloadUrl)
    ? payload.downloadUrl
        .filter(
          (entry) =>
            entry &&
            typeof entry.quality === 'string' &&
            typeof entry.url === 'string' &&
            entry.url.trim()
        )
        .map((entry) => ({
          quality: entry.quality.trim(),
          url: entry.url.trim(),
        }))
    : [];

  return {
    ok: true,
    item: {
      songId,
      encryptedId:
        typeof payload?.encryptedId === 'string'
          ? payload.encryptedId.trim()
          : '',
      title,
      artist,
      artworkUrl:
        typeof payload?.artworkUrl === 'string'
          ? payload.artworkUrl.trim()
          : '',
      durationSec: Math.max(0, Number(payload?.durationSec) || 0),
      albumName:
        typeof payload?.albumName === 'string' ? payload.albumName.trim() : '',
      downloadUrl,
    },
  };
}
