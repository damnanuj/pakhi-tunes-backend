import mongoose from 'mongoose';

/**
 * One row per listener × song × IST day.
 *
 * This is the source of truth for every date-range listening view (dashboard,
 * admin listening tables). Lifetime counters on UserSongStats / Guest stay for
 * all-time totals and the guest listening limit, but they must never be summed
 * for a date range: they hold time from every day the song was ever played.
 */
const listeningDailySchema = new mongoose.Schema(
  {
    dayKey: { type: String, required: true, trim: true },
    listenerType: { type: String, enum: ['user', 'guest'], required: true },
    /** userId as a string for users, deviceId for guests. */
    listenerId: { type: String, required: true, trim: true },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    deviceId: { type: String, default: null, trim: true },
    songId: { type: String, required: true, trim: true },
    encryptedId: { type: String, default: '', trim: true },
    title: { type: String, default: '', trim: true },
    artist: { type: String, default: '', trim: true },
    artworkUrl: { type: String, default: '' },
    albumName: { type: String, default: '', trim: true },
    durationSec: { type: Number, default: 0, min: 0 },
    listenedMs: { type: Number, default: 0, min: 0 },
    plays: { type: Number, default: 0, min: 0 },
    lastPlayedAt: { type: Date, default: Date.now },
    /**
     * Part of listenedMs / plays imported once (2 Dec 2026) from the old
     * lifetime counters (UserSongStats / Guest.totalListenedMs), placed on the
     * last-played / last-active day. Absent on rows that only hold live
     * per-day tracking.
     */
    legacyListenedMs: { type: Number, min: 0 },
    legacyPlays: { type: Number, min: 0 },
  },
  { timestamps: true }
);

listeningDailySchema.index(
  { dayKey: 1, listenerType: 1, listenerId: 1, songId: 1 },
  { unique: true }
);
listeningDailySchema.index({ listenerType: 1, listenerId: 1, dayKey: 1 });
listeningDailySchema.index({ songId: 1, dayKey: 1 });
listeningDailySchema.index({ dayKey: 1, listenedMs: -1 });
listeningDailySchema.index({ lastPlayedAt: -1 });

/**
 * Old guest listening was stored only as one lifetime total per device (no
 * songs), so the import keeps it on a placeholder song id. Song-level views
 * must exclude it.
 */
export const LEGACY_GUEST_SONG_ID = '__legacy_guest_total__';

export default mongoose.model('ListeningDaily', listeningDailySchema);
