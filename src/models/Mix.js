import mongoose from 'mongoose';

/**
 * Daily Mixes → one document per listener (same keys as ListeningDaily),
 * holding 3 mixes of ~20 songs. No song appears in two mixes.
 *
 * Rebuilt nightly, and on read when new listening came in (15 min apart at most).
 * Songs are stored whole, so opening a mix needs no catalog call.
 * Listeners who stop coming back lose their mixes after 30 days.
 */
const MIX_TTL_SECONDS = 30 * 24 * 60 * 60;

const mixSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    title: { type: String, default: '', trim: true },
    subtitle: { type: String, default: '', trim: true },
    image: { type: [{ _id: false, quality: String, url: String }], default: [] },
    languages: { type: [String], default: [] },
    songs: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { _id: false, minimize: false }
);

const mixSetSchema = new mongoose.Schema(
  {
    listenerType: { type: String, enum: ['user', 'guest'], required: true },
    listenerId: { type: String, required: true, trim: true },
    /** IST day of the build → a new day means a fresh build */
    dayKey: { type: String, required: true, trim: true },
    builtAt: { type: Date, default: Date.now },
    /** latest 30s+ play the build was based on */
    lastPlayAt: { type: Date, default: null },
    mixes: { type: [mixSchema], default: [] },
  },
  { timestamps: true, minimize: false }
);

mixSetSchema.index({ listenerType: 1, listenerId: 1 }, { unique: true });
mixSetSchema.index({ builtAt: 1 }, { expireAfterSeconds: MIX_TTL_SECONDS });

export default mongoose.model('Mix', mixSetSchema);
