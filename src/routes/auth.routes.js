import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { prisma } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, HttpError } from '../utils/errors.js';
import { serializeUser } from '../utils/serializers.js';

const router = Router();
const registerSchema = z.object({
  username: z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9_.]+$/, 'Nom utilisateur invalide.'),
  email: z.string().trim().email().max(190),
  displayName: z.string().trim().min(2).max(80),
  password: z.string().min(8).max(72)
});
const loginSchema = z.object({ identity: z.string().trim().min(1), password: z.string().min(1) });

function createToken(user) {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET doit contenir au moins 32 caractères.');
  }
  return jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });
}

router.post('/register', asyncHandler(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message || 'Données invalides.');

  const { username, email, displayName, password } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  const existing = await prisma.user.findFirst({
    where: { OR: [{ username }, { email: normalizedEmail }] },
    select: { id: true }
  });
  if (existing) throw new HttpError(409, 'Ce nom utilisateur ou cet e-mail est déjà utilisé.');

  const user = await prisma.user.create({
    data: {
      username,
      email: normalizedEmail,
      displayName,
      passwordHash: await bcrypt.hash(password, 12)
    }
  });
  res.status(201).json({ token: createToken(user), user: serializeUser(user) });
}));

router.post('/login', asyncHandler(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Veuillez saisir votre identifiant et votre mot de passe.');
  const { identity, password } = parsed.data;
  const user = await prisma.user.findFirst({
    where: { OR: [{ email: identity.toLowerCase() }, { username: identity }] }
  });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw new HttpError(401, 'Identifiants incorrects.');
  }
  res.json({ token: createToken(user), user: serializeUser(user) });
}));

router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

router.patch('/profile', requireAuth, asyncHandler(async (req, res) => {
  const schema = z.object({
    displayName: z.string().trim().min(2).max(80).optional(),
    about: z.string().trim().max(160).optional(),
    avatarUrl: z.string().max(500).nullable().optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, 'Profil invalide.');

  const data = {};
  if (Object.hasOwn(parsed.data, 'displayName')) data.displayName = parsed.data.displayName;
  if (Object.hasOwn(parsed.data, 'about')) data.about = parsed.data.about;
  if (Object.hasOwn(parsed.data, 'avatarUrl')) data.avatarUrl = parsed.data.avatarUrl;

  const user = await prisma.user.update({ where: { id: req.user.id }, data });
  res.json({ user: serializeUser(user) });
}));

export default router;
