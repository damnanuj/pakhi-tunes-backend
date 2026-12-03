import { Router } from 'express';
import {
  getMyRecap,
  getRecapViewed,
  markRecapViewed,
} from '../controllers/recapController.js';
import { auth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

router.get('/:year/viewed', auth, getRecapViewed);
router.put('/:year/viewed', auth, markRecapViewed);
router.get('/:year', auth, getMyRecap);

export default router;
