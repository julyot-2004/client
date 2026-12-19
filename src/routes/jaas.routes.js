
import { Router } from 'express';
import {
  createHash,
  createPrivateKey
} from 'node:crypto';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

import { query } from '../config/db.js';

const router = Router();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Racine du backend : D:\novachat\server
const SERVER_ROOT = path.resolve(__dirname, '../..');

const DEFAULT_TOKEN_TTL = 3600;
const REQUIRED_RSA_BITS = 4096;

// ==========================================
// HTTP ERROR
// ==========================================

function createHttpError(message, status = 500) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ==========================================
// AUTHENTICATION
// ==========================================

function requireAuth(req, res, next) {
  const authorization = req.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return res.status(401).json({
      success: false,
      message: 'Authentification requise.'
    });
  }

  if (!process.env.JWT_SECRET) {
    return res.status(503).json({
      success: false,
      message: 'La configuration JWT du serveur est manquante.'
    });
  }

  try {
    const payload = jwt.verify(
      match[1],
      process.env.JWT_SECRET
    );

    if (
      !payload ||
      typeof payload !== 'object' ||
      !payload.sub
    ) {
      return res.status(401).json({
        success: false,
        message: 'Session invalide.'
      });
    }

    req.userId = String(payload.sub);

    return next();
  } catch {
    return res.status(401).json({
      success: false,
      message: 'Session expirée ou invalide.'
    });
  }
}

// ==========================================
// PRIVATE KEY
// ==========================================

function readJaasPrivateKey() {
  let privateKeyPem = '';

  const envPrivateKey = String(
    process.env.JAAS_PRIVATE_KEY || ''
  ).trim();

  if (envPrivateKey) {
    // Option 1 : clé dans une variable d'environnement.
    privateKeyPem = envPrivateKey
      .replace(/\\n/g, '\n')
      .replace(/^\s*["']|["']\s*$/g, '')
      .replace(/^\uFEFF/, '')
      .trim();
  } else {
    // Option 2 : clé dans un fichier PEM.
    let configuredPath = String(
      process.env.JAAS_PRIVATE_KEY_PATH ||
      './secrets/jaas_private.pem'
    )
      .trim()
      .replace(/^\s*["']|["']\s*$/g, '');

    configuredPath = configuredPath.replace(/\\/g, path.sep);

    const privateKeyPath = path.isAbsolute(configuredPath)
      ? path.normalize(configuredPath)
      : path.resolve(SERVER_ROOT, configuredPath);

    try {
      privateKeyPem = fs.readFileSync(
        privateKeyPath,
        'utf8'
      )
        .replace(/^\uFEFF/, '')
        .trim();
    } catch (error) {
      console.error('[JAAS] Private key file error:', {
        code: error.code,
        path: privateKeyPath
      });

      if (error.code === 'ENOENT') {
        throw createHttpError(
          'Le fichier Private Key JaaS est introuvable.',
          503
        );
      }

      if (error.code === 'EACCES') {
        throw createHttpError(
          'Permission refusée pour lire la Private Key JaaS.',
          503
        );
      }

      throw createHttpError(
        'Impossible de lire la Private Key JaaS.',
        503
      );
    }
  }

  if (
    !privateKeyPem.includes('-----BEGIN') ||
    !privateKeyPem.includes('PRIVATE KEY-----')
  ) {
    throw createHttpError(
      'Le fichier ne contient pas une Private Key PEM valide.',
      503
    );
  }

  let privateKeyObject;

  try {
    const keyOptions = {
      key: privateKeyPem,
      format: 'pem'
    };

    const passphrase = String(
      process.env.JAAS_PRIVATE_KEY_PASSPHRASE || ''
    );

    if (passphrase) {
      keyOptions.passphrase = passphrase;
    }

    privateKeyObject = createPrivateKey(keyOptions);
  } catch (error) {
    console.error('[JAAS] Invalid private key:', {
      code: error.code,
      message: error.message
    });

    throw createHttpError(
      'La Private Key PEM est illisible ou invalide. Vérifiez son format et sa passphrase.',
      503
    );
  }

  if (privateKeyObject.asymmetricKeyType !== 'rsa') {
    throw createHttpError(
      'La clé privée JaaS doit être une clé RSA.',
      503
    );
  }

  const rsaBits =
    privateKeyObject.asymmetricKeyDetails?.modulusLength || 0;

  console.log('[JAAS] RSA private key detected:', {
    type: privateKeyObject.asymmetricKeyType,
    bits: rsaBits
  });

  if (rsaBits !== REQUIRED_RSA_BITS) {
    throw createHttpError(
      `La clé RSA doit avoir ${REQUIRED_RSA_BITS} bits. Taille détectée : ${rsaBits}.`,
      503
    );
  }

  return privateKeyObject;
}

// ==========================================
// JAAS CONFIGURATION
// ==========================================

function getJaasConfiguration() {
  const appId = String(
    process.env.JAAS_APP_ID || ''
  ).trim();

  const apiKeyId = String(
    process.env.JAAS_API_KEY_ID || ''
  ).trim();

  if (!/^vpaas-magic-cookie-[a-zA-Z0-9-]+$/.test(appId)) {
    throw createHttpError(
      'JAAS_APP_ID est manquant ou invalide.',
      503
    );
  }

  const expectedPrefix = `${appId}/`;

  if (
    !apiKeyId.startsWith(expectedPrefix) ||
    !apiKeyId.slice(expectedPrefix.length).trim()
  ) {
    throw createHttpError(
      'JAAS_API_KEY_ID doit être au format AppID/KeyID.',
      503
    );
  }

  const privateKey = readJaasPrivateKey();

  return {
    appId,
    apiKeyId,
    privateKey
  };
}

// ==========================================
// TOKEN EXPIRATION
// ==========================================

function getTokenTtl() {
  const configured = Number(
    process.env.JAAS_TOKEN_TTL_SECONDS
  );

  if (
    !Number.isInteger(configured) ||
    configured < 300 ||
    configured > 7200
  ) {
    return DEFAULT_TOKEN_TTL;
  }

  return configured;
}

// ==========================================
// ROOM NAME
// ==========================================

function makeRoomName(conversationId, conferenceId) {
  const hash = createHash('sha256')
    .update(`${conversationId}:${conferenceId}`)
    .digest('hex')
    .slice(0, 40);

  return `novachat-${hash}`;
}

// ==========================================
// USER AVATAR
// ==========================================

function getPublicAvatar(value) {
  if (!value) return undefined;

  try {
    const url = new URL(String(value));

    if (
      url.protocol === 'https:' ||
      url.protocol === 'http:'
    ) {
      return url.toString();
    }
  } catch {
    // URL invalide ou relative.
  }

  return undefined;
}

// ==========================================
// GENERATE JAAS JWT
// ==========================================

function createJaasToken({
  appId,
  apiKeyId,
  privateKey,
  roomName,
  user
}) {
  const now = Math.floor(Date.now() / 1000);
  const expiration = now + getTokenTtl();

  const displayName = String(
    user.display_name ||
    user.username ||
    'Utilisateur'
  )
    .trim()
    .slice(0, 80) || 'Utilisateur';

  const avatar = getPublicAvatar(user.avatar_url);

  // IMPORTANT :
  // Le claim room doit contenir uniquement le nom
  // de la salle, sans AppID/.
  //
  // JaaSMeeting reçoit appId séparément et préfixe
  // le roomName automatiquement côté frontend.

  const claims = {
    aud: 'jitsi',
    iss: 'chat',
    sub: appId,

    room: roomName,

    iat: now,
    nbf: now - 5,
    exp: expiration,

    context: {
      user: {
        id: String(user.id).slice(0, 100),
        name: displayName,
        ...(avatar ? { avatar } : {})
      },

      room: {
        regex: false
      },

      features: {
        livestreaming: false,
        recording: false,
        transcription: false,
        'outbound-call': false
      }
    }
  };

  let token;

  try {
    token = jwt.sign(
      claims,
      privateKey,
      {
        algorithm: 'RS256',
        keyid: apiKeyId,
        header: {
          typ: 'JWT'
        }
      }
    );
  } catch (error) {
    console.error('[JAAS] JWT signing failed:', error.message);

    throw createHttpError(
      'Impossible de signer le token JWT JaaS. Vérifiez la clé privée et le Key ID.',
      503
    );
  }

  return {
    token,
    expiration
  };
}

// ==========================================
// CREATE CONFERENCE ACCESS TOKEN
// ==========================================

router.post(
  '/conversations/:conversationId/token',
  requireAuth,
  async (req, res) => {
    try {
      // ======================================
      // VALIDATE INPUT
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

      if (!/^[a-zA-Z0-9-]{12,80}$/.test(conferenceId)) {
        return res.status(400).json({
          success: false,
          message: 'Identifiant de conférence invalide.'
        });
      }

      // ======================================
      // VERIFY GROUP
      // ======================================

      const conversations = await query(
        `SELECT id, type
         FROM conversations
         WHERE id = ?
         LIMIT 1`,
        [conversationId]
      );

      const conversation = conversations?.[0];

      if (!conversation) {
        return res.status(404).json({
          success: false,
          message: 'Groupe introuvable.'
        });
      }

      if (
        String(conversation.type).toLowerCase() !== 'group'
      ) {
        return res.status(400).json({
          success: false,
          message: 'Cette conversation ne prend pas en charge les conférences de groupe.'
        });
      }

      // ======================================
      // VERIFY MEMBERSHIP
      // ======================================

      const memberships = await query(
        `SELECT id
         FROM conversation_members
         WHERE conversation_id = ?
           AND user_id = ?
         LIMIT 1`,
        [conversationId, req.userId]
      );

      if (!memberships || memberships.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'Vous ne faites pas partie de ce groupe.'
        });
      }

      // ======================================
      // GET USER
      // ======================================

      const users = await query(
        `SELECT
           id,
           username,
           display_name,
           avatar_url
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [req.userId]
      );

      const user = users?.[0];

      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'Utilisateur introuvable.'
        });
      }

      // ======================================
      // JAAS CONFIGURATION
      // ======================================

      const {
        appId,
        apiKeyId,
        privateKey
      } = getJaasConfiguration();

      // ======================================
      // ROOM NAME
      // ======================================

      const roomName = makeRoomName(
        conversationId,
        conferenceId
      );

      // ======================================
      // GENERATE PERSONAL JWT
      // ======================================

      const {
        token,
        expiration
      } = createJaasToken({
        appId,
        apiKeyId,
        privateKey,
        roomName,
        user
      });

      // ======================================
      // RESPONSE
      // ======================================

      console.log('[JAAS] Conference token generated:', {
        conversationId,
        conferenceId,
        userId: String(user.id),
        roomName,
        rsaBits: privateKey.asymmetricKeyDetails?.modulusLength
      });

      return res.status(200).json({
        success: true,
        provider: 'jaas',
        appId,
        roomName,
        token,

        expiresAt: new Date(
          expiration * 1000
        ).toISOString(),

        participant: {
          id: String(user.id),
          username: user.username,
          displayName:
            user.display_name ||
            user.username ||
            'Utilisateur'
        }
      });

    } catch (error) {
      console.error('[JAAS CONFERENCE ERROR]', {
        message: error.message,
        status: error.status || 500,
        code: error.code,
        userId: req.userId,
        conversationId: req.params.conversationId
      });

      const status = Number(error.status) || 500;

      return res.status(
        status >= 400 && status <= 599
          ? status
          : 500
      ).json({
        success: false,
        message: status === 503
          ? error.message
          : 'Impossible de préparer la conférence JaaS.'
      });
    }
  }
);

export default router;
