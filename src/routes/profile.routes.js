
import { Router } from 'express';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { query } from '../config/db.js';

const router = Router();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const avatarDirectory = path.resolve(
  __dirname,
  '../../uploads/avatars'
);

fs.mkdirSync(avatarDirectory, { recursive: true });

// ==========================================
// AUTHENTICATION
// ==========================================

function authenticate(req, res, next) {
  try {
    const authorization = req.headers.authorization || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      return res.status(401).json({
        success: false,
        message: 'Authentification requise.'
      });
    }

    const decoded = jwt.verify(
      match[1],
      process.env.JWT_SECRET
    );

    if (!decoded?.sub) {
      return res.status(401).json({
        success: false,
        message: 'Session invalide.'
      });
    }

    req.userId = decoded.sub;
    next();

  } catch {
    return res.status(401).json({
      success: false,
      message: 'Session invalide ou expirée.'
    });
  }
}

// ==========================================
// IMAGE UPLOAD CONFIGURATION
// ==========================================

const allowedMimeTypes = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};

const storage = multer.diskStorage({
  destination(_req, _file, callback) {
    callback(null, avatarDirectory);
  },

  filename(_req, file, callback) {
    const extension = allowedMimeTypes[file.mimetype];

    callback(
      null,
      `${randomUUID()}${extension}`
    );
  }
});

const upload = multer({
  storage,

  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1
  },

  fileFilter(_req, file, callback) {
    if (!allowedMimeTypes[file.mimetype]) {
      return callback(
        new Error('Format invalide. Utilisez JPG, PNG ou WEBP.')
      );
    }

    callback(null, true);
  }
});

function uploadAvatar(req, res, next) {
  upload.single('avatar')(req, res, (error) => {
    if (!error) return next();

    const status =
      error instanceof multer.MulterError &&
      error.code === 'LIMIT_FILE_SIZE'
        ? 413
        : 400;

    return res.status(status).json({
      success: false,
      message: error.message || 'Upload impossible.'
    });
  });
}

// ==========================================
// FILE HELPERS
// ==========================================

async function removeOldAvatar(avatarUrl) {
  if (
    !avatarUrl ||
    !avatarUrl.startsWith('/uploads/avatars/')
  ) {
    return;
  }

  const filename = path.basename(avatarUrl);
  const filePath = path.resolve(
    avatarDirectory,
    filename
  );

  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[AVATAR DELETE]', error);
    }
  }
}

// ==========================================
// GET CURRENT PROFILE
// ==========================================

router.get('/me', authenticate, async (req, res) => {
  try {
    const users = await query(
      `SELECT
         id,
         username,
         display_name,
         avatar_url
       FROM users
       WHERE id = ?`,
      [req.userId]
    );

    if (!users[0]) {
      return res.status(404).json({
        success: false,
        message: 'Utilisateur introuvable.'
      });
    }

    return res.json({
      success: true,
      user: users[0]
    });

  } catch (error) {
    console.error('[PROFILE GET]', error);

    return res.status(500).json({
      success: false,
      message: 'Impossible de récupérer le profil.'
    });
  }
});

// ==========================================
// UPLOAD / CHANGE PROFILE PHOTO
// ==========================================

router.post(
  '/avatar',
  authenticate,
  uploadAvatar,
  async (req, res) => {
    let uploadedFile = null;

    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'Veuillez sélectionner une image.'
        });
      }

      uploadedFile = req.file.path;

      const users = await query(
        `SELECT id, username, display_name, avatar_url
         FROM users
         WHERE id = ?`,
        [req.userId]
      );

      const currentUser = users[0];

      if (!currentUser) {
        await fs.promises.unlink(uploadedFile).catch(() => {});

        return res.status(404).json({
          success: false,
          message: 'Utilisateur introuvable.'
        });
      }

      const avatarUrl =
        `/uploads/avatars/${req.file.filename}`;

      await query(
        `UPDATE users
         SET avatar_url = ?,
             updated_at = NOW(3)
         WHERE id = ?`,
        [avatarUrl, req.userId]
      );

      await removeOldAvatar(currentUser.avatar_url);

      const updatedUsers = await query(
        `SELECT
           id,
           username,
           display_name,
           avatar_url
         FROM users
         WHERE id = ?`,
        [req.userId]
      );

      return res.json({
        success: true,
        message: 'Photo de profil mise à jour avec succès.',
        user: updatedUsers[0]
      });

    } catch (error) {
      if (uploadedFile) {
        await fs.promises.unlink(uploadedFile).catch(() => {});
      }

      console.error('[PROFILE AVATAR UPLOAD]', error);

      return res.status(500).json({
        success: false,
        message: 'Impossible de mettre à jour la photo de profil.'
      });
    }
  }
);

// ==========================================
// REMOVE PROFILE PHOTO
// ==========================================

router.delete('/avatar', authenticate, async (req, res) => {
  try {
    const users = await query(
      `SELECT avatar_url
       FROM users
       WHERE id = ?`,
      [req.userId]
    );

    if (!users[0]) {
      return res.status(404).json({
        success: false,
        message: 'Utilisateur introuvable.'
      });
    }

    const oldAvatar = users[0].avatar_url;

    await query(
      `UPDATE users
       SET avatar_url = NULL,
           updated_at = NOW(3)
       WHERE id = ?`,
      [req.userId]
    );

    await removeOldAvatar(oldAvatar);

    return res.json({
      success: true,
      message: 'Photo de profil supprimée.'
    });

  } catch (error) {
    console.error('[PROFILE AVATAR DELETE]', error);

    return res.status(500).json({
      success: false,
      message: 'Impossible de supprimer la photo.'
    });
  }
});

export default router;
