import { Router } from 'express';
import {
  getRecapEngagementAdmin,
  getRecapEngagementUser,
  getRecapEngagementUsers,
  getRecapSettingsAdmin,
  patchRecapSettings,
} from '../controllers/recapAdminController.js';
import { getMyRecap, getRecapViewed, markRecapViewed } from '../controllers/recapController.js';
import { postRecapEvent } from '../controllers/recapEventController.js';
import { auth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';
import { requireAdmin } from '../middlewares/requireAdmin.js';

const router = Router();

router.use(ensureDbConnection);

// Admin. Registered before /:year so "settings" is never read as a year.
router.get('/settings', auth, requireAdmin, getRecapSettingsAdmin);
router.patch('/settings', auth, requireAdmin, patchRecapSettings);
router.get('/settings/engagement', auth, requireAdmin, getRecapEngagementAdmin);
router.get('/settings/engagement/users', auth, requireAdmin, getRecapEngagementUsers);
router.get('/settings/engagement/users/:userId', auth, requireAdmin, getRecapEngagementUser);

// Signed-in user (always their own recap).
router.post('/:year/events', auth, postRecapEvent);
router.get('/:year/viewed', auth, getRecapViewed);
router.put('/:year/viewed', auth, markRecapViewed);
router.get('/:year', auth, getMyRecap);

export default router;
