import { Router } from 'express';
import { syncMyRecents } from '../controllers/recentContextController.js';
import { auth } from '../middlewares/auth.js';
import { ensureDbConnection } from '../middlewares/ensureDbConnection.js';

const router = Router();

router.use(ensureDbConnection);
router.use(auth);

// → "Jump back in" follows the account (guests keep theirs on the phone)
router.post('/sync', syncMyRecents);

export default router;
