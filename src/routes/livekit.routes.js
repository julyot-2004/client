import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { AccessToken } from 'livekit-server-sdk';

import { query } from '../config/db.js';

const router = Router();

// ==========================================
// AUTHENTICATION
// ==========================================

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return res.status(401).json({
      success: false,
      message: 'Authentification requise.'
    });
  }

  if (!process.env.JWT_SECRET) {
    return res.status(503).json({
      success: false,
      message: 'La configuration JWT est manquante.'
    });
  }

  try {
    const payload = jwt.verify(
      match[1],
      process.env.JWT_SECRET
    );

    if (!payload?.sub) {
      return res.status(401).json({
        success: false,
        message: 'Session invalide.'
      });
    }

    req.userId = String(payload.sub);
    next();
  } catch {
    return res.status(401).json({
      success: false,
      message: 'Session expirée ou invalide.'
    });
  }
}

// ==========================================
// CREATE LIVEKIT TOKEN
// ==========================================

router.post(
  '/conversations/:conversationId/token',
  requireAuth,
  async (req, res) => {
    try {
      const conversationId = String(
        req.params.conversationId || ''
      );

      const conferenceId = String(
        req.body?.conferenceId || ''
      );

      if (!conversationId) {
        return res.status(400).json({
          success: false,
          message: 'Identifiant du groupe manquant.'
        });
      }

      if (!/^[a-zA-Z0-9-]{12,80}$/.test(conferenceId)) {
        return res.status(400).json({
          success: false,
          message: 'Identifiant de conférence invalide.'
        });
      }

      // ======================================
      // LIVEKIT CONFIG
      // ======================================

      const liveKitUrl = process.env.LIVEKIT_URL;
      const apiKey = process.env.LIVEKIT_API_KEY;
      const apiSecret = process.env.LIVEKIT_API_SECRET;

      if (!liveKitUrl || !apiKey || !apiSecret) {
        return res.status(503).json({
          success: false,
          message: 'LiveKit n’est pas configuré dans le backend.'
        });
      }

      // ======================================
      // CHECK CONVERSATION
      // ======================================

      const conversations = await query(
        `SELECT id, type
         FROM conversations
         WHERE id = ?
         LIMIT 1`,
        [conversationId]
      );

      const conversation = conversations[0];

      if (
        !conversation ||
        conversation.type !== 'group'
      ) {
        return res.status(404).json({
          success: false,
          message: 'Groupe introuvable.'
        });
      }

      // ======================================
      // CHECK GROUP MEMBERSHIP
      // ======================================

      const memberships = await query(
        `SELECT id
         FROM conversation_members
         WHERE conversation_id = ?
           AND user_id = ?
         LIMIT 1`,
        [conversationId, req.userId]
      );

      if (!memberships.length) {
        return res.status(403).json({
          success: false,
          message: 'Vous ne faites pas partie de ce groupe.'
        });
      }

      // ======================================
      // GET USER
      // ======================================

      const users = await query(
        `SELECT id, username, display_name
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [req.userId]
      );

      const user = users[0];

      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'Utilisateur introuvable.'
        });
      }

      // ======================================
      // SAME ROOM FOR ALL GROUP MEMBERS
      // ======================================

      const roomName =
        `novachat-${conversationId}-${conferenceId}`;

      const accessToken = new AccessToken(
        apiKey,
        apiSecret,
        {
          identity: String(user.id),
          name: user.display_name || user.username,
          ttl: '1h'
        }
      );

      accessToken.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true
      });

      const token = await accessToken.toJwt();

      return res.status(200).json({
        success: true,
        token,
        serverUrl: liveKitUrl,
        roomName
      });
    } catch (error) {
      console.error('[LIVEKIT TOKEN]', error);

      return res.status(500).json({
        success: false,
        message: 'Impossible de créer le jeton de conférence.'
      });
    }
  }
);

export default router;