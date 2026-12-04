import mongoose from 'mongoose';

/**
 * How one user engaged with one year's recap. A single small document per
 * user per year, updated with atomic counters, so years never mix and the
 * collection stays small however often someone taps.
 */
const recapEngagementSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    year: { type: Number, required: true },
    popupShown: { type: Number, default: 0, min: 0 },
    playClicks: { type: Number, default: 0, min: 0 },
    laterClicks: { type: Number, default: 0, min: 0 },
    headerOpens: { type: Number, default: 0, min: 0 },
    recapLoads: { type: Number, default: 0, min: 0 },
    replays: { type: Number, default: 0, min: 0 },
    /** Furthest slide reached (1-based). */
    maxSlide: { type: Number, default: 0, min: 0 },
    totalSlides: { type: Number, default: 0, min: 0 },
    completed: { type: Boolean, default: false },
    // No default: $min must see a missing field (null would sort below any date).
    firstSeenAt: { type: Date },
    firstOpenedAt: { type: Date },
    lastOpenedAt: { type: Date },
  },
  { timestamps: true }
);

recapEngagementSchema.index({ year: 1, userId: 1 }, { unique: true });
recapEngagementSchema.index({ year: 1, completed: 1 });
recapEngagementSchema.index({ year: 1, updatedAt: -1 });

export default mongoose.model('RecapEngagement', recapEngagementSchema);
