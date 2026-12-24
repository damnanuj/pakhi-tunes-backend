import mongoose from 'mongoose';

// → one score row inside a taste map (artist, album, language or genre)
const scoreSchema = new mongoose.Schema(
  {
    name: { type: String, default: '', trim: true },
    score: { type: Number, default: 0 },
  },
  { _id: false }
);

const skipSchema = new mongoose.Schema(
  {
    songId: { type: String, required: true, trim: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// → the language of one full listen, newest last (recent listening outweighs old habits)
const recentLanguageSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// → a picked item from the taste setup (artist / album / playlist)
const pickSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, default: '', trim: true },
    image: { type: String, default: '' },
  },
  { _id: false }
);

/**
 * What one listener likes. Same listener keys as ListeningDaily:
 * user → listenerId = userId, guest → listenerId = deviceId.
 */
const tasteProfileSchema = new mongoose.Schema(
  {
    listenerType: { type: String, enum: ['user', 'guest'], required: true },
    listenerId: { type: String, required: true, trim: true },

    // → explicit choices from the 4-step setup
    picks: {
      languages: { type: [String], default: [] },
      artists: { type: [pickSchema], default: [] },
      albums: { type: [pickSchema], default: [] },
      playlists: { type: [pickSchema], default: [] },
      genres: { type: [String], default: [] },
      completedAt: { type: Date, default: null },
      skippedAt: { type: Date, default: null },
    },

    // → learned scores, keyed by id (language slug / artist id / album id / genre slug)
    languages: { type: Map, of: scoreSchema, default: {} },
    artists: { type: Map, of: scoreSchema, default: {} },
    albums: { type: Map, of: scoreSchema, default: {} },
    genres: { type: Map, of: scoreSchema, default: {} },

    recentSkips: { type: [skipSchema], default: [] },
    recentLanguages: { type: [recentLanguageSchema], default: [] },
    lastDecayAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

tasteProfileSchema.index({ listenerType: 1, listenerId: 1 }, { unique: true });

export default mongoose.model('TasteProfile', tasteProfileSchema);
