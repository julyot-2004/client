import { Router } from 'express';
import { prisma } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { serializeUser } from '../utils/serializers.js';

const router = Router();
router.use(requireAuth);

router.get('/search', asyncHandler(async (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 60);
  if (term.length < 2) return res.json({ users: [] });
  const users = await prisma.user.findMany({
    where: {
      id: { not: req.user.id },
      OR: [
        { username: { contains: term } },
        { displayName: { contains: term } },
        { email: { contains: term } }
      ]
    },
    orderBy: { displayName: 'asc' },
    take: 20
  });
  res.json({ users: users.map(serializeUser) });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!user) return res.status(404).json({ message: 'Utilisateur introuvable.' });
  res.json({ user: serializeUser(user) });
}));

export default router;
