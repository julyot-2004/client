
import jwt from 'jsonwebtoken';
import { v4 as uuid } from 'uuid';
import { query } from '../config/db.js';

const onlineUsers = new Map();

// ==========================================
// DATABASE HELPERS
// ==========================================

async function isMember(conversationId, userId) {
  if (!conversationId || !userId) return false;

  const rows = await query(
    `SELECT id
     FROM conversation_members
     WHERE conversation_id = ? AND user_id = ?`,
    [conversationId, userId]
  );

  return Boolean(rows[0]);
}

async function getMembers(conversationId) {
  return query(
    `SELECT user_id
     FROM conversation_members
     WHERE conversation_id = ?`,
    [conversationId]
  );
}

async function getMessage(messageId) {
  const rows = await query(
    `SELECT
       m.id,
       m.conversation_id,
       m.sender_id,
       m.body,
       m.message_type,
       m.attachment_url,
       m.attachment_name,
       m.attachment_mime,
       m.attachment_size,
       m.reply_to_id,
       m.edited_at,
       m.deleted_at,
       m.created_at,
       u.username AS sender_username,
       u.display_name AS sender_name,
       u.avatar_url AS sender_avatar,

       (
         SELECT COUNT(*)
         FROM message_receipts r
         WHERE r.message_id = m.id
           AND r.status = 'delivered'
       ) AS delivered_count,

       (
         SELECT COUNT(*)
         FROM message_receipts r
         WHERE r.message_id = m.id
           AND r.status = 'read'
       ) AS read_count

     FROM messages m
     JOIN users u ON u.id = m.sender_id
     WHERE m.id = ?`,
    [messageId]
  );

  const message = rows[0];

  if (!message) return null;

  if (message.deleted_at) {
    message.body = null;
    message.is_deleted = 1;
  } else {
    message.is_deleted = 0;
  }

  message.reactions = await query(
    `SELECT
       mr.emoji,
       mr.user_id,
       u.display_name
     FROM message_reactions mr
     JOIN users u ON u.id = mr.user_id
     WHERE mr.message_id = ?`,
    [messageId]
  );

  return message;
}

// ==========================================
// SOCKET HELPERS
// ==========================================

function emitToUser(io, userId, event, payload) {
  io.to(`user:${userId}`).emit(event, payload);
}

function emitToConversation(io, members, event, payload) {
  for (const member of members) {
    emitToUser(io, member.user_id, event, payload);
  }
}

// ==========================================
// SOCKET HANDLERS
// ==========================================

export function registerSocketHandlers(io) {

  // ========================================
  // AUTHENTICATION
  // ========================================

  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token;

      if (!token) {
        return next(new Error('Authentification requise.'));
      }

      const payload = jwt.verify(
        token,
        process.env.JWT_SECRET
      );

      if (!payload?.sub) {
        return next(new Error('Session invalide.'));
      }

      socket.userId = payload.sub;

      next();

    } catch (error) {
      next(new Error('Session invalide.'));
    }
  });

  // ========================================
  // CONNECTION
  // ========================================

  io.on('connection', async (socket) => {
    const userId = socket.userId;

    socket.join(`user:${userId}`);

    const wasOnline = onlineUsers.has(userId);

    if (!onlineUsers.has(userId)) {
      onlineUsers.set(userId, new Set());
    }

    onlineUsers.get(userId).add(socket.id);

    if (!wasOnline) {
      io.emit('presence:update', {
        userId,
        online: true
      });
    }

    // ======================================
    // JOIN CONVERSATION
    // ======================================

    socket.on(
      'conversation:join',
      async ({ conversationId } = {}, ack = () => {}) => {
        try {
          if (
            !conversationId ||
            !(await isMember(conversationId, userId))
          ) {
            return ack({
              ok: false,
              message: 'Accès refusé.'
            });
          }

          socket.join(`conversation:${conversationId}`);

          ack({ ok: true });

        } catch (error) {
          console.error('[conversation:join]', error);

          ack({
            ok: false,
            message: 'Impossible de rejoindre cette conversation.'
          });
        }
      }
    );

    // ======================================
    // SEND MESSAGE
    // ======================================

    socket.on(
      'message:send',
      async (payload = {}, ack = () => {}) => {
        try {
          const {
            conversationId,
            body = '',
            messageType = 'text',
            attachment = null,
            replyToId = null
          } = payload;

          if (!conversationId) {
            return ack({
              ok: false,
              message: 'Conversation invalide.'
            });
          }

          // Vérification de l'appartenance
          if (!(await isMember(conversationId, userId))) {
            return ack({
              ok: false,
              message: 'Conversation inaccessible.'
            });
          }

          const cleanBody = String(body)
            .trim()
            .slice(0, 10000);

          const allowedTypes = new Set([
            'text',
            'image',
            'video',
            'file',
            'audio'
          ]);

          if (!allowedTypes.has(messageType)) {
            return ack({
              ok: false,
              message: 'Type de message invalide.'
            });
          }

          if (messageType === 'text' && !cleanBody) {
            return ack({
              ok: false,
              message: 'Message vide.'
            });
          }

          if (
            messageType !== 'text' &&
            (!attachment || !attachment.url)
          ) {
            return ack({
              ok: false,
              message: 'Pièce jointe manquante.'
            });
          }

          const id = uuid();

          // IMPORTANT :
          // created_at et updated_at sont définis explicitement.
          // Les requêtes SQL brutes ne déclenchent pas @updatedAt
          // automatiquement dans Prisma.

          await query(
            `INSERT INTO messages (
               id,
               conversation_id,
               sender_id,
               body,
               message_type,
               attachment_url,
               attachment_name,
               attachment_mime,
               attachment_size,
               reply_to_id,
               created_at,
               updated_at
             )
             VALUES (
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               NOW(3),
               NOW(3)
             )`,
            [
              id,
              conversationId,
              userId,
              cleanBody || null,
              messageType,
              attachment?.url || null,
              attachment?.name || null,
              attachment?.mime || null,
              Number(attachment?.size || 0) || null,
              replyToId
            ]
          );

          // Mise à jour de la conversation
          await query(
            `UPDATE conversations
             SET updated_at = NOW(3)
             WHERE id = ?`,
            [conversationId]
          );

          const members = await getMembers(conversationId);

          // Accusés de réception pour les membres connectés
          for (const member of members) {
            if (
              member.user_id !== userId &&
              onlineUsers.has(member.user_id)
            ) {
              await query(
                `INSERT IGNORE INTO message_receipts (
                   id,
                   message_id,
                   user_id,
                   status,
                   delivered_at
                 )
                 VALUES (?, ?, ?, 'delivered', NOW(3))`,
                [
                  uuid(),
                  id,
                  member.user_id
                ]
              );
            }
          }

          // Récupération du message complet
          const message = await getMessage(id);

          if (!message) {
            throw new Error('Message créé mais introuvable.');
          }

          // Notification temps réel pour tous les membres
          emitToConversation(
            io,
            members,
            'message:new',
            message
          );

          ack({
            ok: true,
            message
          });

        } catch (error) {
          console.error('[message:send]', error);

          ack({
            ok: false,
            message: 'Impossible d’envoyer ce message.'
          });
        }
      }
    );

    // ======================================
    // EDIT MESSAGE
    // ======================================

    socket.on(
      'message:edit',
      async ({ messageId, body } = {}, ack = () => {}) => {
        try {
          const text = String(body || '')
            .trim()
            .slice(0, 10000);

          if (!text) {
            return ack({
              ok: false,
              message: 'Le message ne peut pas être vide.'
            });
          }

          const rows = await query(
            `SELECT *
             FROM messages
             WHERE id = ?
               AND sender_id = ?
               AND deleted_at IS NULL`,
            [messageId, userId]
          );

          const original = rows[0];

          if (!original) {
            return ack({
              ok: false,
              message: 'Message introuvable.'
            });
          }

          if (
            Date.now() -
            new Date(original.created_at).getTime() >
            15 * 60 * 1000
          ) {
            return ack({
              ok: false,
              message: 'Le délai de modification est dépassé (15 min).'
            });
          }

          await query(
            `UPDATE messages
             SET
               body = ?,
               edited_at = NOW(3),
               updated_at = NOW(3)
             WHERE id = ?`,
            [text, messageId]
          );

          const message = await getMessage(messageId);

          const members = await getMembers(
            original.conversation_id
          );

          emitToConversation(
            io,
            members,
            'message:updated',
            message
          );

          ack({
            ok: true,
            message
          });

        } catch (error) {
          console.error('[message:edit]', error);

          ack({
            ok: false,
            message: 'Modification impossible.'
          });
        }
      }
    );

    // ======================================
    // DELETE MESSAGE
    // ======================================

    socket.on(
      'message:delete',
      async ({ messageId, forEveryone = true } = {}, ack = () => {}) => {
        try {
          const rows = await query(
            `SELECT *
             FROM messages
             WHERE id = ?
               AND sender_id = ?
               AND deleted_at IS NULL`,
            [messageId, userId]
          );

          const original = rows[0];

          if (!original) {
            return ack({
              ok: false,
              message: 'Message introuvable ou non autorisé.'
            });
          }

          if (!forEveryone) {
            return ack({
              ok: false,
              message: 'La suppression pour soi seul n’est pas encore disponible.'
            });
          }

          await query(
            `UPDATE messages
             SET
               body = NULL,
               attachment_url = NULL,
               deleted_at = NOW(3),
               updated_at = NOW(3)
             WHERE id = ?`,
            [messageId]
          );

          const message = await getMessage(messageId);

          const members = await getMembers(
            original.conversation_id
          );

          emitToConversation(
            io,
            members,
            'message:updated',
            message
          );

          ack({
            ok: true,
            message
          });

        } catch (error) {
          console.error('[message:delete]', error);

          ack({
            ok: false,
            message: 'Suppression impossible.'
          });
        }
      }
    );

    // ======================================
    // MESSAGE REACTION
    // ======================================

    socket.on(
      'message:react',
      async ({ messageId, emoji } = {}, ack = () => {}) => {
        try {
          if (!messageId || !emoji) {
            return ack({
              ok: false,
              message: 'Réaction invalide.'
            });
          }

          const rows = await query(
            `SELECT conversation_id
             FROM messages
             WHERE id = ?`,
            [messageId]
          );

          if (
            !rows[0] ||
            !(await isMember(rows[0].conversation_id, userId))
          ) {
            return ack({
              ok: false,
              message: 'Message inaccessible.'
            });
          }

          const safeEmoji = String(emoji).slice(0, 16);

          const current = await query(
            `SELECT id, emoji
             FROM message_reactions
             WHERE message_id = ?
               AND user_id = ?`,
            [messageId, userId]
          );

          if (current[0]?.emoji === safeEmoji) {
            await query(
              'DELETE FROM message_reactions WHERE id = ?',
              [current[0].id]
            );
          } else if (current[0]) {
            await query(
              `UPDATE message_reactions
               SET emoji = ?
               WHERE id = ?`,
              [safeEmoji, current[0].id]
            );
          } else {
            await query(
              `INSERT INTO message_reactions (
                 id,
                 message_id,
                 user_id,
                 emoji
               )
               VALUES (?, ?, ?, ?)`,
              [
                uuid(),
                messageId,
                userId,
                safeEmoji
              ]
            );
          }

          const message = await getMessage(messageId);

          const members = await getMembers(
            rows[0].conversation_id
          );

          emitToConversation(
            io,
            members,
            'message:updated',
            message
          );

          ack({
            ok: true,
            message
          });

        } catch (error) {
          console.error('[message:react]', error);

          ack({
            ok: false,
            message: 'Réaction impossible.'
          });
        }
      }
    );

    // ======================================
    // MARK CONVERSATION AS READ
    // ======================================

    socket.on(
      'conversation:read',
      async ({ conversationId } = {}, ack = () => {}) => {
        try {
          if (
            !conversationId ||
            !(await isMember(conversationId, userId))
          ) {
            return ack({
              ok: false,
              message: 'Conversation inaccessible.'
            });
          }

          await query(
            `INSERT INTO message_receipts (
               id,
               message_id,
               user_id,
               status,
               delivered_at,
               read_at
             )
             SELECT
               UUID(),
               m.id,
               ?,
               'read',
               NOW(3),
               NOW(3)
             FROM messages m
             WHERE m.conversation_id = ?
               AND m.sender_id <> ?
             ON DUPLICATE KEY UPDATE
               status = 'read',
               read_at = NOW(3)`,
            [
              userId,
              conversationId,
              userId
            ]
          );

          await query(
            `UPDATE conversation_members
             SET last_read_at = NOW(3)
             WHERE conversation_id = ?
               AND user_id = ?`,
            [
              conversationId,
              userId
            ]
          );

          const sent = await query(
            `SELECT id, sender_id
             FROM messages
             WHERE conversation_id = ?
               AND sender_id <> ?
             ORDER BY created_at DESC
             LIMIT 100`,
            [
              conversationId,
              userId
            ]
          );

          const senderIds = [
            ...new Set(sent.map(item => item.sender_id))
          ];

          for (const senderId of senderIds) {
            for (
              const messageRow of sent.filter(
                item => item.sender_id === senderId
              )
            ) {
              const message = await getMessage(
                messageRow.id
              );

              if (message) {
                emitToUser(
                  io,
                  senderId,
                  'message:updated',
                  message
                );
              }
            }
          }

          ack({ ok: true });

        } catch (error) {
          console.error('[conversation:read]', error);

          ack({
            ok: false,
            message: 'Impossible de marquer les messages comme lus.'
          });
        }
      }
    );

    // ======================================
    // TYPING INDICATOR
    // ======================================

    socket.on(
      'typing:start',
      async ({ conversationId } = {}) => {
        try {
          if (
            conversationId &&
            await isMember(conversationId, userId)
          ) {
            const members = await getMembers(conversationId);

            for (const member of members) {
              if (member.user_id !== userId) {
                emitToUser(
                  io,
                  member.user_id,
                  'typing:update',
                  {
                    conversationId,
                    userId,
                    typing: true
                  }
                );
              }
            }
          }
        } catch (error) {
          console.error('[typing:start]', error);
        }
      }
    );

    socket.on(
      'typing:stop',
      async ({ conversationId } = {}) => {
        try {
          if (
            conversationId &&
            await isMember(conversationId, userId)
          ) {
            const members = await getMembers(conversationId);

            for (const member of members) {
              if (member.user_id !== userId) {
                emitToUser(
                  io,
                  member.user_id,
                  'typing:update',
                  {
                    conversationId,
                    userId,
                    typing: false
                  }
                );
              }
            }
          }
        } catch (error) {
          console.error('[typing:stop]', error);
        }
      }
    );

    // ======================================
    // WEBRTC: CALL OFFER
    // ======================================

    socket.on(
      'call:offer',
      async (payload = {}, ack = () => {}) => {
        try {
          const {
            conversationId,
            targetUserId,
            offer,
            callType = 'video'
          } = payload;

          if (
            !conversationId ||
            !targetUserId ||
            !offer ||
            !['audio', 'video'].includes(callType)
          ) {
            return ack({
              ok: false,
              message: 'Informations d’appel incomplètes.'
            });
          }

          if (
            !(await isMember(conversationId, userId)) ||
            !(await isMember(conversationId, targetUserId))
          ) {
            return ack({
              ok: false,
              message: 'Appel non autorisé.'
            });
          }

          if (!onlineUsers.has(targetUserId)) {
            return ack({
              ok: false,
              message: 'Cet utilisateur est hors ligne pour le moment.'
            });
          }

          const id = uuid();

          await query(
            `INSERT INTO call_logs (
               id,
               conversation_id,
               caller_id,
               receiver_id,
               call_type,
               status
             )
             VALUES (?, ?, ?, ?, ?, 'ringing')`,
            [
              id,
              conversationId,
              userId,
              targetUserId,
              callType
            ]
          );

          const callerRows = await query(
            `SELECT
               id,
               username,
               display_name,
               avatar_url
             FROM users
             WHERE id = ?`,
            [userId]
          );

          const caller = callerRows[0];

          emitToUser(
            io,
            targetUserId,
            'call:incoming',
            {
              callId: id,
              conversationId,
              callType,
              offer,
              caller
            }
          );

          ack({
            ok: true,
            callId: id
          });

        } catch (error) {
          console.error('[call:offer]', error);

          ack({
            ok: false,
            message: error.message || 'Appel impossible.'
          });
        }
      }
    );

    // ======================================
    // WEBRTC: CALL ANSWER
    // ======================================

    socket.on(
      'call:answer',
      async ({ callId, answer, targetUserId } = {}, ack = () => {}) => {
        try {
          if (!callId || !answer || !targetUserId) {
            return ack({
              ok: false,
              message: 'Informations de réponse incomplètes.'
            });
          }

          const result = await query(
            `UPDATE call_logs
             SET
               status = 'answered',
               answered_at = NOW(3)
             WHERE id = ?
               AND receiver_id = ?`,
            [
              callId,
              userId
            ]
          );

          emitToUser(
            io,
            targetUserId,
            'call:answered',
            {
              callId,
              answer,
              answererId: userId
            }
          );

          ack({ ok: true });

        } catch (error) {
          console.error('[call:answer]', error);

          ack({
            ok: false,
            message: error.message
          });
        }
      }
    );

    // ======================================
    // WEBRTC: CALL REJECT
    // ======================================

    socket.on(
      'call:reject',
      async ({ callId, targetUserId } = {}) => {
        try {
          if (callId) {
            await query(
              `UPDATE call_logs
               SET
                 status = 'rejected',
                 ended_at = NOW(3)
               WHERE id = ?
                 AND receiver_id = ?`,
              [
                callId,
                userId
              ]
            );
          }

          if (targetUserId) {
            emitToUser(
              io,
              targetUserId,
              'call:rejected',
              {
                callId,
                userId
              }
            );
          }
        } catch (error) {
          console.error('[call:reject]', error);
        }
      }
    );

    // ======================================
    // WEBRTC: ICE CANDIDATES
    // ======================================

    socket.on(
      'call:ice',
      ({ targetUserId, candidate, callId } = {}) => {
        if (!targetUserId || !candidate) return;

        emitToUser(
          io,
          targetUserId,
          'call:ice',
          {
            candidate,
            callId,
            fromUserId: userId
          }
        );
      }
    );

    // ======================================
    // WEBRTC: END CALL
    // ======================================

    socket.on(
      'call:end',
      async ({ callId, targetUserId } = {}) => {
        try {
          if (callId) {
            await query(
              `UPDATE call_logs
               SET
                 status = 'ended',
                 ended_at = NOW(3)
               WHERE id = ?
                 AND (
                   caller_id = ?
                   OR receiver_id = ?
                 )`,
              [
                callId,
                userId,
                userId
              ]
            );
          }

          if (targetUserId) {
            emitToUser(
              io,
              targetUserId,
              'call:ended',
              {
                callId,
                userId
              }
            );
          }
        } catch (error) {
          console.error('[call:end]', error);
        }
      }
    );

    // ======================================
    // DISCONNECT / PRESENCE
    // ======================================

    socket.on('disconnect', async () => {
      try {
        const connections = onlineUsers.get(userId);

        if (connections) {
          connections.delete(socket.id);

          // Raha mbola misy socket hafa mifandray
          // amin'ilay compte dia mbola online izy.
          if (connections.size === 0) {
            onlineUsers.delete(userId);

            await query(
              `UPDATE users
               SET last_seen = NOW(3)
               WHERE id = ?`,
              [userId]
            );

            io.emit('presence:update', {
              userId,
              online: false,
              lastSeen: new Date().toISOString()
            });
          }
        }
      } catch (error) {
        console.error('[disconnect]', error);
      }
    });

  });
}
