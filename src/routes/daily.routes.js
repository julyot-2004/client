
import { Router } from 'express';
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';

import { query } from '../config/db.js';

const router = Router();

const DAILY_API_BASE = 'https://api.daily.co/v1';

const DEFAULT_ROOM_TTL = 8 * 60 * 60;
const DEFAULT_MAX_PARTICIPANTS = 20;
const DAILY_REQUEST_TIMEOUT = 15000;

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

    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Session expirée ou invalide.'
    });
  }
}

// ==========================================
// DAILY API REQUEST
// ==========================================

async function dailyRequest(
  endpoint,
  {
    method = 'GET',
    body,
    apiKey
  } = {}
) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, DAILY_REQUEST_TIMEOUT);

  try {
    const response = await fetch(
      `${DAILY_API_BASE}${endpoint}`,
      {
        method,

        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },

        body: body
          ? JSON.stringify(body)
          : undefined,

        signal: controller.signal
      }
    );

    const raw = await response.text();

    let data = {};

    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = {
          message: raw
        };
      }
    }

    if (!response.ok) {
      const detail =
        data.info ||
        data.error ||
        data.message ||
        `HTTP ${response.status}`;

      const error = new Error(
        `Daily API (${response.status}): ${detail}`
      );

      error.status = response.status;
      error.dailyApiError = true;
      error.dailyResponse = data;

      throw error;
    }

    return data;

  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error(
        'Le serveur Daily ne répond pas dans le délai imparti.'
      );

      timeoutError.status = 504;
      timeoutError.dailyApiError = true;

      throw timeoutError;
    }

    if (error.dailyApiError) {
      throw error;
    }

    console.error('[DAILY NETWORK ERROR]', error);

    const networkError = new Error(
      'Impossible de contacter le serveur Daily. Vérifiez votre connexion Internet.'
    );

    networkError.status = 502;
    networkError.dailyApiError = true;
    networkError.cause = error;

    throw networkError;

  } finally {
    clearTimeout(timeout);
  }
}

// ==========================================
// DAILY ROOM NAME
// ==========================================

function makeRoomName(conversationId, conferenceId) {
  const hash = createHash('sha256')
    .update(`${conversationId}:${conferenceId}`)
    .digest('hex')
    .slice(0, 40);

  return `novachat-${hash}`;
}

// ==========================================
// ROOM CONFIGURATION
// ==========================================

function getRoomTtl() {
  const configured = Number(
    process.env.DAILY_ROOM_TTL_SECONDS
  );

  if (
    Number.isInteger(configured) &&
    configured >= 3600 &&
    configured <= 86400
  ) {
    return configured;
  }

  return DEFAULT_ROOM_TTL;
}

function getMaxParticipants() {
  const configured = Number(
    process.env.DAILY_MAX_PARTICIPANTS
  );

  if (!Number.isInteger(configured)) {
    return DEFAULT_MAX_PARTICIPANTS;
  }

  return Math.min(200, Math.max(2, configured));
}

// ==========================================
// DAILY ROOM PROPERTIES
// ==========================================

function getRoomProperties() {
  return {
    max_participants: getMaxParticipants(),

    // Activer le partage d'écran.
    enable_screenshare: true,

    // Entrée directe dans la réunion.
    enable_prejoin_ui: false,

    // Afficher les participants.
    enable_people_ui: true,

    // NovaChat gère les messages.
    enable_chat: false,

    // Activer caméra et microphone par défaut.
    start_video_off: false,
    start_audio_off: false
  };
}

// ==========================================
// VALIDATE DAILY ROOM
// ==========================================

function validateDailyRoom(room) {
  if (!room?.url) {
    throw new Error(
      'Daily n’a pas retourné une URL de salle valide.'
    );
  }

  if (
    typeof room.url !== 'string' ||
    !room.url.startsWith('https://')
  ) {
    throw new Error(
      'L’URL de la salle Daily est invalide.'
    );
  }

  if (room.privacy !== 'private') {
    throw new Error(
      'La salle Daily doit être privée.'
    );
  }
}

// ==========================================
// UPDATE EXISTING DAILY ROOM
// ==========================================

async function updateDailyRoom(
  roomName,
  apiKey
) {
  const encodedName = encodeURIComponent(roomName);

  await dailyRequest(
    `/rooms/${encodedName}`,
    {
      method: 'POST',
      apiKey,

      body: {
        privacy: 'private',

        properties: getRoomProperties()
      }
    }
  );

  console.log(
    '[DAILY] Existing room configuration updated:',
    roomName
  );

  return dailyRequest(
    `/rooms/${encodedName}`,
    { apiKey }
  );
}

// ==========================================
// GET OR CREATE PRIVATE DAILY ROOM
// ==========================================

async function getOrCreateDailyRoom(
  roomName,
  apiKey
) {
  const encodedName = encodeURIComponent(roomName);

  // ========================================
  // 1. SEARCH EXISTING ROOM
  // ========================================

  try {
    const existingRoom = await dailyRequest(
      `/rooms/${encodedName}`,
      { apiKey }
    );

    validateDailyRoom(existingRoom);

    // Hamarino raha efa mampiasa ny configuration vaovao.
    const config = existingRoom.config || {};

    const needsUpdate =
      config.enable_prejoin_ui !== false ||
      config.enable_screenshare !== true ||
      config.enable_people_ui !== true ||
      config.enable_chat !== false;

    if (needsUpdate) {
      console.log(
        '[DAILY] Updating existing room:',
        roomName
      );

      const updatedRoom = await updateDailyRoom(
        roomName,
        apiKey
      );

      validateDailyRoom(updatedRoom);

      return updatedRoom;
    }

    console.log(
      '[DAILY] Existing room reused:',
      roomName
    );

    return existingRoom;

  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }

  // ========================================
  // 2. CREATE NEW PRIVATE ROOM
  // ========================================

  const now = Math.floor(Date.now() / 1000);

  const ttl = getRoomTtl();

  const roomProperties = {
    ...getRoomProperties(),

    exp: now + ttl,

    eject_at_room_exp: true
  };

  try {
    const room = await dailyRequest(
      '/rooms',
      {
        method: 'POST',
        apiKey,

        body: {
          name: roomName,

          privacy: 'private',

          properties: roomProperties
        }
      }
    );

    validateDailyRoom(room);

    console.log(
      '[DAILY] New private room created:',
      roomName
    );

    return room;

  } catch (createError) {
    // ======================================
    // 3. HANDLE CONCURRENT ROOM CREATION
    // ======================================

    // Mety efa namorona an'ilay salle ny fangatahana
    // avy amin'ny utilisateur hafa.
    if (
      createError.status === 400 ||
      createError.status === 409
    ) {
      try {
        console.log(
          '[DAILY] Room creation conflict. Checking existing room:',
          roomName
        );

        const existingRoom = await dailyRequest(
          `/rooms/${encodedName}`,
          { apiKey }
        );

        validateDailyRoom(existingRoom);

        const updatedRoom = await updateDailyRoom(
          roomName,
          apiKey
        );

        validateDailyRoom(updatedRoom);

        return updatedRoom;

      } catch (recoveryError) {
        console.error(
          '[DAILY] Room recovery failed:',
          recoveryError.message
        );
      }
    }

    throw createError;
  }
}

// ==========================================
// CREATE DAILY MEETING TOKEN
// ==========================================

async function createDailyMeetingToken({
  apiKey,
  roomName,
  userId,
  userName,
  room
}) {
  const now = Math.floor(Date.now() / 1000);

  // ========================================
  // VALIDATE USER ID
  // ========================================

  const dailyUserId = String(userId).slice(0, 36);

  if (!dailyUserId) {
    throw new Error(
      'Identifiant utilisateur invalide.'
    );
  }

  // ========================================
  // ROOM EXPIRATION
  // ========================================

  const roomExpiration = Number(
    room.config?.exp
  );

  const effectiveRoomExpiration =
    Number.isFinite(roomExpiration) &&
    roomExpiration > now
      ? roomExpiration
      : now + getRoomTtl();

  // ========================================
  // TOKEN EXPIRATION
  // ========================================

  // Tsy tokony hihoatra ny daty expiration an'ny salle.
  const tokenExpiration = Math.min(
    now + getRoomTtl(),
    effectiveRoomExpiration - 60
  );

  if (tokenExpiration <= now + 60) {
    throw new Error(
      'Cette conférence a expiré. Démarrez une nouvelle conférence.'
    );
  }

  // ========================================
  // USER DISPLAY NAME
  // ========================================

  const safeUserName = String(
    userName || 'Utilisateur'
  )
    .trim()
    .slice(0, 80);

  // ========================================
  // CREATE TOKEN
  // ========================================

  const result = await dailyRequest(
    '/meeting-tokens',
    {
      method: 'POST',
      apiKey,

      body: {
        properties: {

          // Mitovy amin'ny salle an'ny conférence.
          room_name: roomName,

          // Identifiant unique an'ny participant.
          user_id: dailyUserId,

          // Anarana aseho ao amin'ny Daily.
          user_name: safeUserName,

          // Expiration.
          exp: tokenExpiration,

          eject_at_token_exp: true,

          // Partage d'écran.
          enable_screenshare: true,

          // Entrée directe.
          enable_prejoin_ui: false,

          // Caméra sy microphone.
          start_video_off: false,
          start_audio_off: false
        }
      }
    }
  );

  if (!result?.token) {
    throw new Error(
      'Daily n’a pas retourné de meeting token.'
    );
  }

  console.log(
    '[DAILY] Meeting token generated:',
    {
      roomName,
      userId: dailyUserId,
      userName: safeUserName
    }
  );

  return result.token;
}

// ==========================================
// CREATE CONFERENCE ACCESS
// ==========================================

router.post(
  '/conversations/:conversationId/token',
  requireAuth,
  async (req, res) => {
    try {

      // ======================================
      // INPUT VALIDATION
      // ======================================

      const conversationId = String(
        req.params.conversationId || ''
      ).trim();

      const conferenceId = String(
        req.body?.conferenceId || ''
      ).trim();

      if (
        !conversationId ||
        conversationId.length > 128
      ) {
        return res.status(400).json({
          success: false,
          message: 'Identifiant du groupe invalide.'
        });
      }

      if (
        !/^[a-zA-Z0-9-]{12,80}$/.test(conferenceId)
      ) {
        return res.status(400).json({
          success: false,
          message: 'Identifiant de conférence invalide.'
        });
      }

      // ======================================
      // DAILY API CONFIGURATION
      // ======================================

      const apiKey = String(
        process.env.DAILY_API_KEY || ''
      ).trim();

      if (!apiKey) {
        return res.status(503).json({
          success: false,
          message: 'Daily.co n’est pas configuré dans le backend.'
        });
      }

      // ======================================
      // CHECK GROUP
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
        [
          conversationId,
          req.userId
        ]
      );

      if (!memberships.length) {
        return res.status(403).json({
          success: false,
          message: 'Vous ne faites pas partie de ce groupe.'
        });
      }

      // ======================================
      // GET AUTHENTICATED USER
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
      // BUILD SHARED ROOM NAME
      // ======================================

      // Ny rehetra ao amin'ny conférence iray
      // dia mampiasa ity roomName iray ity.
      const roomName = makeRoomName(
        conversationId,
        conferenceId
      );

      // ======================================
      // GET OR CREATE DAILY ROOM
      // ======================================

      const room = await getOrCreateDailyRoom(
        roomName,
        apiKey
      );

      validateDailyRoom(room);

      // ======================================
      // CREATE PERSONAL TOKEN
      // ======================================

      const userName =
        user.display_name ||
        user.username ||
        'Utilisateur';

      const token = await createDailyMeetingToken({
        apiKey,
        roomName,

        userId: user.id,

        userName,

        room
      });

      // ======================================
      // RESPONSE
      // ======================================

      return res.status(200).json({
        success: true,

        provider: 'daily',

        token,

        roomName,

        roomUrl: room.url,

        participant: {
          id: String(user.id),

          username: user.username,

          displayName: userName
        }
      });

    } catch (error) {

      // ======================================
      // ERROR LOGGING
      // ======================================

      console.error('[DAILY CONFERENCE ERROR]', {
        message: error.message,

        status: error.status,

        dailyResponse: error.dailyResponse || null,

        userId: req.userId,

        conversationId: req.params.conversationId
      });

      // ======================================
      // HTTP STATUS
      // ======================================

      let status = 500;

      if (error.dailyApiError) {
        if (error.status === 504) {
          status = 504;
        } else if (error.status === 429) {
          status = 503;
        } else {
          status = 502;
        }
      }

      // ======================================
      // RESPONSE
      // ======================================

      return res.status(status).json({
        success: false,

        message: error.message ||
          'Impossible de préparer la conférence Daily.'
      });
    }
  }
);

export default router;
