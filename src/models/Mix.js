import mongoose from 'mongoose';

/**
 * Daily Mix → one per listener per IST day, ~20 songs.
 *
 * listenerType user / guest → personal mix (same keys as ListeningDaily).
 * listenerType default      → language mix for listeners without one,
 *                             listenerId = language slug ('hindi').
 *
 * Songs are stored whole, so opening the mix needs no catalog call.
 * Old mixes expire on their own after 3 days.
 */
const MIX_TTL_SECONDS = 3 * 24 * 60 * 60;

const mixSchema = new mongoose.Schema(
  {
    listenerType: { type: String, enum: ['user', 'guest', 'default'], required: true },
    listenerId: { type: String, required: true, trim: true },
    dayKey: { type: String, required: true, trim: true },
    title: { type: String, default: 'Daily Mix', trim: true },
    subtitle: { type: String, default: '', trim: true },
    image: { type: [{ _id: false, quality: String, url: String }], default: [] },
    languages: { type: [String], default: [] },
    songs: { type: [mongoose.Schema.Types.Mixed], default: [] },
    builtAt: { type: Date, default: Date.now },
  },
  { timestamps: true, minimize: false }
);

mixSchema.index({ listenerType: 1, listenerId: 1, dayKey: 1 }, { unique: true });
mixSchema.index({ builtAt: 1 }, { expireAfterSeconds: MIX_TTL_SECONDS });

export default mongoose.model('Mix', mixSchema);
