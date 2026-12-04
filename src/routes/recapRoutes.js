import { Router } from 'express';
import {
  getMyRecap,
  getRecapViewed,
  markRecapViewed,
} from '../controllers/recapController.js';
import {
  getRecapEngagementAdmin,
  getRecapEngagementUser,
  getRecapEngagementUsers,
  postRecapEvent,
} from '../controllers/recapEngagementController.js';
import {
  getRecapSettingsAdmin,
  patchRecapSettings,
} from '../controllers/recapSettingsController.js';
import { auth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';
import { requireAdmin } from '../middlewares/requireAdmin.js';

const router = Router();

router.use(ensureDbConnection);

// Admin: the recap window. Registered before /:year so "settings" is not a year.
router.get('/settings', auth, requireAdmin, getRecapSettingsAdmin);
router.patch('/settings', auth, requireAdmin, patchRecapSettings);
router.get('/settings/engagement', auth, requireAdmin, getRecapEngagementAdmin);
router.get('/settings/engagement/users', auth, requireAdmin, getRecapEngagementUsers);
router.get('/settings/engagement/users/:userId', auth, requireAdmin, getRecapEngagementUser);

router.post('/:year/events', auth, postRecapEvent);
router.get('/:year/viewed', auth, getRecapViewed);
router.put('/:year/viewed', auth, markRecapViewed);
router.get('/:year', auth, getMyRecap);

export default router;
