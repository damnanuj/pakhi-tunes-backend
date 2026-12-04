import mongoose from 'mongoose';

/**
 * Year-end recap window. A single document, kept apart from AppConfig so
 * app-update operations (delete, release, restore) never touch it.
 */
const recapSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    year: { type: Number, default: null },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model('RecapSettings', recapSettingsSchema);
