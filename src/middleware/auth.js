import jwt from 'jsonwebtoken';
import { prisma } from '../config/db.js';
import { HttpError } from '../utils/errors.js';
import { serializeUser } from '../utils/serializers.js';

export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new HttpError(401, 'Authentification requise.');

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) throw new HttpError(401, 'Session invalide.');

    req.user = serializeUser(user);
    next();
  } catch (error) {
    if (error instanceof HttpError) return res.status(error.status).json({ message: error.message });
    return res.status(401).json({ message: 'Session invalide ou expirée.' });
  }
}
