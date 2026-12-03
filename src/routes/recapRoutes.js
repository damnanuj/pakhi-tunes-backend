import { Router } from 'express';
import { getMyRecap } from '../controllers/recapController.js';
import { auth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);

router.get('/:year', auth, getMyRecap);

export default router;
