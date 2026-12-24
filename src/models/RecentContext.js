import mongoose from 'mongoose';

/** What a "Jump back in" tile can open. */
export const RECENT_KINDS = [
  'album',
  'playlist',
  'userPlaylist',
  'artist',
  'mix',
  'genre',
  'favorites',
  'song',
];

// → only for song tiles: enough for the player to start from
const songSchema = new mongoose.Schema(
  {
    songId: { type: String, required: true },
    encryptedId: { type: String, default: '' },
    title: { type: String, default: '' },
    artist: { type: String, default: '' },
    artworkUrl: { type: String, default: '' },
    albumId: { type: String, default: '' },
    albumName: { type: String, default: '' },
    durationSec: { type: Number, default: 0 },
    language: { type: String, default: '' },
  },
  { _id: false }
);

const itemSchema = new mongoose.Schema(
  {
    // → "album:123", "song:abc"… one tile per key
    key: { type: String, required: true },
    kind: { type: String, enum: RECENT_KINDS, required: true },
    id: { type: String, required: true },
    name: { type: String, default: '' },
    subtitle: { type: String, default: '' },
    images: { type: [String], default: [] },
    song: { type: songSchema, default: undefined },
    playedAt: { type: Date, required: true },
  },
  { _id: false, id: false }
);

/**
 * "Jump back in" of a signed-in user → one document, newest tile first.
 * Guests keep theirs on the phone only.
 */
const recentContextSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    items: { type: [itemSchema], default: [] },
    // → bumped on every write, so two phones syncing at once never drop a tile
    revision: { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.model('RecentContext', recentContextSchema);
