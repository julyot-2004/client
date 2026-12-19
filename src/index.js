
import 'dotenv/config';

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { Server } from 'socket.io';

// ==========================================
// DATABASE
// ==========================================

import { checkDatabase, query } from './config/db.js';

// ==========================================
// ROUTES
// ==========================================

import authRoutes from './routes/auth.routes.js';
import userRoutes from './routes/users.routes.js';
import conversationRoutes from './routes/conversations.routes.js';
import uploadRoutes from './routes/uploads.routes.js';
import profileRoutes from './routes/profile.routes.js';

// JITSI AS A SERVICE
import jaasRoutes from './routes/jaas.routes.js';
import turnRoutes from './routes/turn.routes.js';
// ==========================================
// SOCKET.IO
// ==========================================

import { registerSocketHandlers } from './socket/index.js';

// ==========================================
// PATH CONFIGURATION
// ==========================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ==========================================
// ENVIRONMENT
// ==========================================

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

// Render provides PORT automatically.
// Local development uses port 4000.
const PORT = Number(process.env.PORT || 4000);

// Support CLIENT_URL and FRONTEND_URL.
// Multiple origins can be separated by commas.
const CLIENT_URL =
  process.env.CLIENT_URL ||
  process.env.FRONTEND_URL ||
  (IS_PRODUCTION ? '' : 'http://localhost:5173');

// Trust one reverse proxy in production by default.
// Can be explicitly enabled or disabled through TRUST_PROXY.
const trustProxyValue = process.env.TRUST_PROXY;

const TRUST_PROXY =
  trustProxyValue === undefined
    ? IS_PRODUCTION
    : ['1', 'true', 'yes'].includes(
        trustProxyValue.toLowerCase()
      );

// Render persistent disk or another storage path can be
// configured through UPLOADS_DIR.
const uploadsDirectory = path.resolve(
  process.env.UPLOADS_DIR ||
  path.resolve(__dirname, '../uploads')
);

// ==========================================
// VALIDATE ENVIRONMENT
// ==========================================

if (
  !Number.isInteger(PORT) ||
  PORT < 1 ||
  PORT > 65535
) {
  throw new Error('PORT invalide.');
}

if (!process.env.JWT_SECRET) {
  throw new Error(
    'JWT_SECRET est obligatoire.'
  );
}

if (
  IS_PRODUCTION &&
  !CLIENT_URL.trim()
) {
  throw new Error(
    'CLIENT_URL ou FRONTEND_URL est obligatoire en production.'
  );
}

// ==========================================
// NORMALIZE ORIGINS
// ==========================================

function normalizeOrigin(value) {
  try {
    const parsed = new URL(value.trim());

    if (
      !['http:', 'https:'].includes(parsed.protocol)
    ) {
      return null;
    }

    if (
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }

    return parsed.origin;

  } catch {
    return null;
  }
}

const CLIENT_ORIGINS = CLIENT_URL
  .split(',')
  .map(value => normalizeOrigin(value))
  .filter(Boolean);

if (!CLIENT_ORIGINS.length) {
  throw new Error(
    'CLIENT_URL doit contenir au moins une origine valide.'
  );
}

// ==========================================
// CORS ORIGIN VALIDATION
// ==========================================

function isAllowedOrigin(origin) {
  // Allow requests that do not provide an Origin header,
  // such as certain server-to-server requests.
  if (!origin) return true;

  const normalizedOrigin = normalizeOrigin(origin);

  if (!normalizedOrigin) return false;

  if (CLIENT_ORIGINS.includes(normalizedOrigin)) {
    return true;
  }

  // Local development origins.
  if (!IS_PRODUCTION) {
    try {
      const parsed = new URL(normalizedOrigin);

      const localHosts = [
        'localhost',
        '127.0.0.1',
        '[::1]'
      ];

      return (
        localHosts.includes(parsed.hostname) &&
        ['http:', 'https:'].includes(parsed.protocol)
      );

    } catch {
      return false;
    }
  }

  return false;
}

// ==========================================
// EXPRESS APPLICATION
// ==========================================

const app = express();
const server = http.createServer(app);

app.disable('x-powered-by');

// Render uses a reverse proxy.
// Trust one proxy hop for correct client IP detection.
if (TRUST_PROXY) {
  app.set('trust proxy', 1);
}

// Track database readiness for the health endpoint.
let databaseReady = false;

// ==========================================
// SECURITY HEADERS
// ==========================================

app.use(
  helmet({
    crossOriginResourcePolicy: {
      policy: 'cross-origin'
    }
  })
);

// ==========================================
// CORS CONFIGURATION
// ==========================================

const corsOptions = {
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }

    console.warn('[CORS] Origin refused:', origin);

    return callback(
      new Error(
        `Origine CORS non autorisée : ${origin}`
      )
    );
  },

  credentials: true,

  methods: [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'OPTIONS'
  ],

  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With'
  ],

  exposedHeaders: [
    'Content-Length'
  ],

  maxAge: 86400
};

app.use(cors(corsOptions));

// ==========================================
// REQUEST BODY
// ==========================================

app.use(
  express.json({
    limit: '2mb'
  })
);

app.use(
  express.urlencoded({
    extended: true,
    limit: '2mb'
  })
);

// ==========================================
// LOGGING
// ==========================================

if (!IS_PRODUCTION && NODE_ENV !== 'test') {
  app.use(morgan('dev'));
} else if (IS_PRODUCTION) {
  app.use(morgan('combined'));
}

// ==========================================
// STATIC UPLOADS
// ==========================================

try {
  fs.mkdirSync(uploadsDirectory, {
    recursive: true
  });
} catch (error) {
  console.error(
    '[UPLOADS] Unable to create upload directory:',
    uploadsDirectory,
    error
  );

  throw error;
}

app.use(
  '/uploads',
  express.static(uploadsDirectory, {
    maxAge: '1d',
    immutable: false,
    dotfiles: 'deny',
    index: false,
    fallthrough: true
  })
);

// ==========================================
// RATE LIMITING
// ==========================================

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,

  limit: 30,

  standardHeaders: 'draft-7',

  legacyHeaders: false,

  message: {
    success: false,
    message:
      'Trop de tentatives. Réessayez dans quelques minutes.'
  },

  handler(_req, res) {
    res.status(429).json({
      success: false,
      message:
        'Trop de tentatives. Réessayez dans quelques minutes.'
    });
  }
});

app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// ==========================================
// HEALTH CHECK
// ==========================================

// Render uses this endpoint to verify that
// the application and its database are ready.

app.get('/api/health', (_req, res) => {
  const ready = databaseReady && !shuttingDown;

  return res.status(ready ? 200 : 503).json({
    success: ready,
    status: ready ? 'ok' : 'starting',
    name: 'NovaChat API',
    environment: NODE_ENV,
    database: databaseReady ? 'connected' : 'connecting',
    timestamp: new Date().toISOString()
  });
});

// ==========================================
// WAIT FOR DATABASE BEFORE API REQUESTS
// ==========================================

app.use('/api', (req, res, next) => {
  if (shuttingDown) {
    return res.status(503).json({
      success: false,
      message: 'Le serveur est en cours d’arrêt.'
    });
  }

  if (!databaseReady) {
    return res.status(503).json({
      success: false,
      message: 'La base de données n’est pas encore prête.'
    });
  }

  return next();
});

// ==========================================
// API ROUTES
// ==========================================

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/profile', profileRoutes);

// ==========================================
// JAAS VIDEO CONFERENCE
// ==========================================

app.use('/api/jaas', jaasRoutes);
app.use('/api/turn', turnRoutes);
// ==========================================
// API NOT FOUND
// ==========================================

app.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route API introuvable.',
    path: req.originalUrl
  });
});

// ==========================================
// GLOBAL ERROR HANDLER
// ==========================================

app.use((error, _req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (
    error.message?.startsWith(
      'Origine CORS non autorisée'
    )
  ) {
    return res.status(403).json({
      success: false,
      message: 'Origine non autorisée.'
    });
  }

  if (
    error.type === 'entity.too.large'
  ) {
    return res.status(413).json({
      success: false,
      message: 'La requête est trop volumineuse.'
    });
  }

  if (
    error.type === 'entity.parse.failed'
  ) {
    return res.status(400).json({
      success: false,
      message: 'Le JSON envoyé est invalide.'
    });
  }

  if (error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      success: false,
      message:
        'Le fichier dépasse la taille maximale autorisée.'
    });
  }

  if (error.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({
      success: false,
      message: 'Champ de fichier invalide.'
    });
  }

  const status = Number(
    error.status ||
    error.statusCode ||
    500
  );

  if (
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599
  ) {
    console.error('[NovaChat Error]', error);

    return res.status(500).json({
      success: false,
      message: 'Erreur interne du serveur.'
    });
  }

  if (status >= 500) {
    console.error('[NovaChat Error]', error);
  }

  return res.status(status).json({
    success: false,
    message: status >= 500
      ? 'Erreur interne du serveur.'
      : error.message || 'Requête invalide.'
  });
});

// ==========================================
// SOCKET.IO SERVER
// ==========================================

const io = new Server(server, {
  cors: {
    origin(origin, callback) {
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }

      console.warn(
        '[SOCKET CORS] Origin refused:',
        origin
      );

      return callback(
        new Error('Origine Socket.IO non autorisée.')
      );
    },

    methods: ['GET', 'POST'],

    credentials: true
  },

  transports: [
    'websocket',
    'polling'
  ],

  maxHttpBufferSize: 1e6,

  pingInterval: 25000,

  pingTimeout: 20000,

  connectTimeout: 20000,

  serveClient: false
});

// ==========================================
// SOCKET.IO ERROR HANDLING
// ==========================================

io.engine.on('connection_error', error => {
  console.error('[Socket.IO connection error]', {
    code: error.code,
    message: error.message
  });
});

// ==========================================
// REGISTER EXISTING SOCKET HANDLERS
// ==========================================

try {
  registerSocketHandlers(io);

  console.log(
    '[Socket.IO] Existing handlers registered.'
  );

} catch (error) {
  console.error(
    '[Socket.IO] Handler registration failed:',
    error
  );

  process.exit(1);
}

// ==========================================
// SOCKET USER ID
// ==========================================

function getSocketUserId(socket) {
  const value =
    socket.data?.userId ||
    socket.userId;

  return value ? String(value) : null;
}

// ==========================================
// GROUP CONFERENCE INVITATIONS
// ==========================================

io.on('connection', socket => {
  const currentUserId = getSocketUserId(socket);

  if (currentUserId) {
    socket.data.userId = currentUserId;
  }

  console.log(
    '[Socket.IO] Connected:',
    socket.id,
    currentUserId
      ? `User: ${currentUserId}`
      : 'Unauthenticated'
  );

  // ========================================
  // SEND GROUP CALL INVITATION
  // ========================================

  socket.on(
    'group-call:invite',
    async (payload = {}, acknowledge) => {
      const reply =
        typeof acknowledge === 'function'
          ? acknowledge
          : () => {};

      try {
        const senderId = getSocketUserId(socket);

        if (!senderId) {
          return reply({
            ok: false,
            message:
              'Authentification Socket.IO requise.'
          });
        }

        const conversationId = String(
          payload.conversationId || ''
        );

        const conferenceId = String(
          payload.conferenceId || ''
        );

        if (
          !conversationId ||
          conversationId.length > 128
        ) {
          return reply({
            ok: false,
            message:
              'Identifiant du groupe invalide.'
          });
        }

        if (
          !/^[a-zA-Z0-9-]{12,80}$/.test(conferenceId)
        ) {
          return reply({
            ok: false,
            message:
              'Identifiant de conférence invalide.'
          });
        }

        // ==================================
        // VERIFY GROUP
        // ==================================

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
          return reply({
            ok: false,
            message: 'Groupe introuvable.'
          });
        }

        // ==================================
        // VERIFY SENDER MEMBERSHIP
        // ==================================

        const senderMembership = await query(
          `SELECT id
           FROM conversation_members
           WHERE conversation_id = ?
             AND user_id = ?
           LIMIT 1`,
          [conversationId, senderId]
        );

        if (!senderMembership.length) {
          return reply({
            ok: false,
            message:
              'Vous ne faites pas partie de ce groupe.'
          });
        }

        // ==================================
        // GET OTHER MEMBERS
        // ==================================

        const members = await query(
          `SELECT user_id
           FROM conversation_members
           WHERE conversation_id = ?
             AND user_id <> ?`,
          [conversationId, senderId]
        );

        // ==================================
        // GET INVITER
        // ==================================

        const inviters = await query(
          `SELECT id, username, display_name
           FROM users
           WHERE id = ?
           LIMIT 1`,
          [senderId]
        );

        const inviter = inviters[0];

        if (!inviter) {
          return reply({
            ok: false,
            message: 'Utilisateur introuvable.'
          });
        }

        // ==================================
        // GET CONNECTED SOCKETS
        // ==================================

        const connectedSockets = await io.fetchSockets();

        const onlineMemberIds = new Set(
          members.map(member => String(member.user_id))
        );

        const sentUsers = new Set();

        const invitation = {
          conversationId,

          conferenceId,

          inviter: {
            id: String(inviter.id),
            username: inviter.username,
            display_name: inviter.display_name
          },

          createdAt: new Date().toISOString()
        };

        // ==================================
        // SEND INVITATIONS
        // ==================================

        for (const targetSocket of connectedSockets) {
          const targetUserId =
            getSocketUserId(targetSocket);

          if (!targetUserId) continue;
          if (targetUserId === senderId) continue;

          if (!onlineMemberIds.has(targetUserId)) {
            continue;
          }

          // Avoid sending the same invitation
          // multiple times to one user with many tabs.
          if (sentUsers.has(targetUserId)) {
            continue;
          }

          targetSocket.emit(
            'group-call:invite',
            invitation
          );

          sentUsers.add(targetUserId);
        }

        console.log(
          '[GROUP CALL] JaaS invitation sent:',
          {
            conversationId,
            conferenceId,
            inviterId: senderId,
            recipients: sentUsers.size
          }
        );

        return reply({
          ok: true,
          sent: sentUsers.size,
          message:
            'Invitation de conférence envoyée.'
        });

      } catch (error) {
        console.error(
          '[GROUP CALL INVITE]',
          error
        );

        return reply({
          ok: false,
          message:
            'Impossible d’envoyer les invitations.'
        });
      }
    }
  );

  // ========================================
  // DISCONNECT
  // ========================================

  socket.on('disconnect', reason => {
    console.log(
      '[Socket.IO] Disconnected:',
      socket.id,
      reason
    );
  });
});

// ==========================================
// SERVER STATE
// ==========================================

let isListening = false;
let shuttingDown = false;

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

async function closeResources() {
  if (shuttingDown) return;

  shuttingDown = true;
  databaseReady = false;

  console.log(
    '[SERVER] Closing connections...'
  );

  const forceExit = setTimeout(() => {
    console.error('[SERVER] Forced shutdown.');
    process.exit(1);
  }, 10000);

  forceExit.unref();

  try {
    await new Promise(resolve => {
      // Socket.IO closes its Engine.IO connections
      // and the attached HTTP server.
      io.close(() => {
        resolve();
      });
    });

    isListening = false;

    console.log('[SOCKET.IO] Closed.');
    console.log('[SERVER] Shutdown completed.');

    clearTimeout(forceExit);

  } catch (error) {
    console.error(
      '[SERVER] Shutdown error:',
      error
    );

    process.exitCode = 1;

    clearTimeout(forceExit);
  }
}

// ==========================================
// DATABASE + SERVER STARTUP
// ==========================================

async function startServer() {
  try {
    console.log('');

    console.log(
      '=========================================='
    );

    console.log(
      '             NOVACHAT SERVER'
    );

    console.log(
      '=========================================='
    );

    console.log(
      '[SERVER] Environment:',
      NODE_ENV
    );

    console.log(
      '[SERVER] Host: 0.0.0.0'
    );

    console.log(
      '[SERVER] Port:',
      PORT
    );

    console.log(
      '[SERVER] Trust proxy:',
      TRUST_PROXY
    );

    // ======================================
    // START HTTP SERVER FIRST
    // ======================================

    // This allows Render to detect the open port
    // while the application establishes the database connection.

    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(error);
      };

      const onListening = () => {
        server.off('error', onError);

        isListening = true;

        resolve();
      };

      server.once('error', onError);

      server.once('listening', onListening);

      server.listen(PORT, '0.0.0.0');
    });

    console.log(
      `[SERVER] HTTP listening on 0.0.0.0:${PORT}`
    );

    // ======================================
    // CONNECT DATABASE
    // ======================================

    console.log(
      '[DATABASE] Connecting to MySQL...'
    );

    await checkDatabase();

    databaseReady = true;

    console.log(
      '[DATABASE] MySQL connection successful.'
    );

    // ======================================
    // SERVER INFORMATION
    // ======================================

    console.log('');

    console.log(
      '=========================================='
    );

    console.log(
      '[SUCCESS] NOVACHAT IS RUNNING'
    );

    console.log(
      '=========================================='
    );

    console.log(`[API] Listening on port ${PORT}`);

    console.log(
      `[HEALTH] /api/health`
    );

    console.log(
      '[SOCKET.IO] Enabled'
    );

    console.log(
      '[SOCKET.IO] Group conference invitations enabled'
    );

    console.log(
      '[DATABASE] MySQL Connected'
    );

    console.log(
      '[CORS] Configured origins:'
    );

    CLIENT_ORIGINS.forEach(origin => {
      console.log(`  - ${origin}`);
    });

    if (!IS_PRODUCTION) {
      console.log(
        '[CORS] Local development origins enabled.'
      );
    }

    console.log(
      '[UPLOADS] Directory:',
      uploadsDirectory
    );

    console.log(
      '[PROFILE] /api/profile/avatar'
    );

    console.log(
      '[JAAS] /api/jaas'
    );

    console.log(
      '[GROUP CALL] group-call:invite'
    );

    console.log('');

    console.log(
      '[SERVER] Ready for connections.'
    );

    console.log(
      '=========================================='
    );

    console.log('');

  } catch (error) {
    console.error('');

    console.error(
      '=========================================='
    );

    console.error(
      '[FATAL] NOVACHAT STARTUP FAILED'
    );

    console.error(
      '=========================================='
    );

    console.error(error);

    console.error('');

    process.exitCode = 1;

    await closeResources();
  }
}

// ==========================================
// PROCESS SIGNALS
// ==========================================

process.on('SIGINT', () => {
  console.log(
    '\n[SIGNAL] SIGINT received.'
  );

  closeResources();
});

process.on('SIGTERM', () => {
  console.log(
    '\n[SIGNAL] SIGTERM received.'
  );

  closeResources();
});

// ==========================================
// PROCESS ERRORS
// ==========================================

process.on('unhandledRejection', error => {
  console.error(
    '[UNHANDLED REJECTION]',
    error
  );
});

process.on('uncaughtException', error => {
  console.error(
    '[UNCAUGHT EXCEPTION]',
    error
  );

  closeResources().finally(() => {
    process.exit(1);
  });
});

// ==========================================
// START APPLICATION
// ==========================================

startServer();
