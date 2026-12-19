
import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuid } from 'uuid';

import {
  query,
  withTransaction
} from '../config/db.js';

import { requireAuth } from '../middleware/auth.js';

import {
  asyncHandler,
  HttpError
} from '../utils/errors.js';

const router = Router();

router.use(requireAuth);

// ==========================================
// CONSTANTS
// ==========================================

const MAX_GROUP_MEMBERS = 50;
const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;
const MAX_AVATAR_URL_LENGTH = 2048;

// ==========================================
// VALIDATION HELPERS
// ==========================================

function validateConversationId(id) {
  const parsed = z.string().uuid().safeParse(id);

  if (!parsed.success) {
    throw new HttpError(
      400,
      'Identifiant de conversation invalide.'
    );
  }

  return parsed.data;
}

function uniqueIds(ids) {
  return [...new Set(ids.map(String))];
}

// ==========================================
// GROUP AVATAR VALIDATION
// ==========================================

function normalizeGroupAvatar(value) {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  const avatar = String(value).trim();

  // Empty string means remove avatar.
  if (!avatar) {
    return null;
  }

  if (avatar.length > MAX_AVATAR_URL_LENGTH) {
    throw new HttpError(
      400,
      'L’adresse de la photo du groupe est trop longue.'
    );
  }

  // No control characters or invalid path traversal.
  if (
    /[\u0000-\u001F\u007F]/.test(avatar) ||
    avatar.includes('..') ||
    avatar.includes('\\')
  ) {
    throw new HttpError(
      400,
      'Adresse de photo de groupe invalide.'
    );
  }

  // External URL: only HTTP or HTTPS.
  if (/^[a-z][a-z0-9+.-]*:/i.test(avatar)) {
    try {
      const url = new URL(avatar);

      if (
        url.protocol !== 'http:' &&
        url.protocol !== 'https:'
      ) {
        throw new Error('Unsupported protocol');
      }

      return url.toString();

    } catch {
      throw new HttpError(
        400,
        'URL de photo de groupe invalide.'
      );
    }
  }

  // Relative URL returned by the upload system.
  if (
    avatar.startsWith('/') ||
    avatar.startsWith('uploads/')
  ) {
    return avatar;
  }

  throw new HttpError(
    400,
    'La photo doit être une URL HTTP(S) ou un chemin de fichier valide.'
  );
}

// ==========================================
// DATABASE HELPERS
// ==========================================

async function ensureMember(conversationId, userId) {
  const rows = await query(
    `SELECT id, member_role
     FROM conversation_members
     WHERE conversation_id = ?
       AND user_id = ?
     LIMIT 1`,
    [conversationId, userId]
  );

  if (!rows[0]) {
    throw new HttpError(
      403,
      'Vous ne faites pas partie de cette conversation.'
    );
  }

  return rows[0];
}

async function ensureGroupAdmin(conversationId, userId) {
  const member = await ensureMember(
    conversationId,
    userId
  );

  if (
    member.member_role !== 'owner' &&
    member.member_role !== 'admin'
  ) {
    throw new HttpError(
      403,
      'Seuls les administrateurs peuvent effectuer cette action.'
    );
  }

  return member;
}

async function findDirectConversation(directKey) {
  const rows = await query(
    `SELECT id
     FROM conversations
     WHERE direct_key = ?
     LIMIT 1`,
    [directKey]
  );

  return rows[0] || null;
}

async function findConversation(conversationId) {
  const rows = await query(
    `SELECT
       id,
       type,
       title,
       avatar_url,
       created_by
     FROM conversations
     WHERE id = ?
     LIMIT 1`,
    [conversationId]
  );

  return rows[0] || null;
}

function isDuplicateEntry(error) {
  return (
    error?.code === 'ER_DUP_ENTRY' ||
    error?.errno === 1062 ||
    error?.meta?.code === '1062' ||
    error?.meta?.code === 1062
  );
}

// ==========================================
// GET ALL CONVERSATIONS
// ==========================================

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const userId = req.user.id;

    const rows = await query(
      `SELECT
        c.id,
        c.type,
        c.title,
        c.avatar_url,
        c.created_at,
        c.updated_at,

        (
          SELECT m.id
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        ) AS last_message_id,

        (
          SELECT
            CASE
              WHEN m.deleted_at IS NOT NULL
                THEN 'Message supprimé'

              WHEN m.message_type = 'text'
                THEN m.body

              ELSE CONCAT(
                'Fichier : ',
                COALESCE(m.attachment_name, m.message_type)
              )
            END
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        ) AS last_message,

        (
          SELECT m.created_at
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        ) AS last_message_at,

        (
          SELECT m.sender_id
          FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        ) AS last_sender_id,

        (
          SELECT COUNT(*)
          FROM messages m

          LEFT JOIN message_receipts r
            ON r.message_id = m.id
           AND r.user_id = ?

          WHERE m.conversation_id = c.id
            AND m.sender_id <> ?
            AND r.read_at IS NULL
            AND m.deleted_at IS NULL
        ) AS unread_count

      FROM conversations c

      INNER JOIN conversation_members mine
        ON mine.conversation_id = c.id

      WHERE mine.user_id = ?

      ORDER BY
        COALESCE(last_message_at, c.updated_at) DESC,
        c.created_at DESC`,
      [userId, userId, userId]
    );

    // ======================================
    // LOAD MEMBERS
    // ======================================

    const conversationIds = rows.map(item => item.id);

    let allMembers = [];

    if (conversationIds.length > 0) {
      const placeholders = conversationIds
        .map(() => '?')
        .join(',');

      allMembers = await query(
        `SELECT
          cm.conversation_id,
          cm.id AS membership_id,
          cm.member_role,
          cm.joined_at,
          cm.last_read_at,

          u.id,
          u.username,
          u.display_name,
          u.avatar_url,
          u.about,
          u.last_seen

        FROM conversation_members cm

        INNER JOIN users u
          ON u.id = cm.user_id

        WHERE cm.conversation_id IN (${placeholders})

        ORDER BY cm.joined_at ASC`,
        conversationIds
      );
    }

    const membersByConversation = new Map();

    for (const member of allMembers) {
      if (
        !membersByConversation.has(member.conversation_id)
      ) {
        membersByConversation.set(
          member.conversation_id,
          []
        );
      }

      membersByConversation
        .get(member.conversation_id)
        .push(member);
    }

    const conversations = rows.map(conversation => {
      const members =
        membersByConversation.get(conversation.id) || [];

      const other = members.find(
        member => String(member.id) !== String(userId)
      );

      const displayName =
        conversation.type === 'group'
          ? conversation.title || 'Groupe sans nom'
          : other?.display_name || 'Conversation';

      return {
        ...conversation,
        members,
        otherUser: other || null,
        displayName,

        // Group profile.
        avatar_url: conversation.avatar_url || null,

        unread_count: Number(
          conversation.unread_count || 0
        )
      };
    });

    res.json({
      success: true,
      conversations
    });
  })
);

// ==========================================
// CREATE DIRECT OR GROUP CONVERSATION
// ==========================================

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const schema = z.object({
      type: z.enum(['direct', 'group']),

      participantIds: z
        .array(z.string().uuid())
        .min(1)
        .max(49),

      title: z
        .string()
        .trim()
        .min(2)
        .max(100)
        .optional(),

      avatarUrl: z
        .string()
        .trim()
        .max(MAX_AVATAR_URL_LENGTH)
        .nullable()
        .optional(),

      avatar_url: z
        .string()
        .trim()
        .max(MAX_AVATAR_URL_LENGTH)
        .nullable()
        .optional()
    });

    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      throw new HttpError(
        400,
        parsed.error.issues[0]?.message ||
          'Données invalides.'
      );
    }

    const {
      type,
      participantIds,
      title
    } = parsed.data;

    const avatarInput =
      parsed.data.avatarUrl !== undefined
        ? parsed.data.avatarUrl
        : parsed.data.avatar_url;

    const groupAvatar = normalizeGroupAvatar(
      avatarInput
    );

    const currentUserId = String(req.user.id);

    const participants = uniqueIds([
      currentUserId,
      ...participantIds
    ]);

    // ======================================
    // VALIDATE CONVERSATION TYPE
    // ======================================

    if (
      type === 'direct' &&
      participants.length !== 2
    ) {
      throw new HttpError(
        400,
        'Une conversation privée doit avoir exactement deux membres.'
      );
    }

    if (
      type === 'group' &&
      participants.length < 2
    ) {
      throw new HttpError(
        400,
        'Un groupe doit contenir au moins deux membres.'
      );
    }

    if (
      type === 'group' &&
      !title
    ) {
      throw new HttpError(
        400,
        'Le nom du groupe est obligatoire.'
      );
    }

    if (participants.length > MAX_GROUP_MEMBERS) {
      throw new HttpError(
        400,
        `Un groupe ne peut pas dépasser ${MAX_GROUP_MEMBERS} membres.`
      );
    }

    // ======================================
    // CHECK USERS
    // ======================================

    const placeholders = participants
      .map(() => '?')
      .join(',');

    const knownUsers = await query(
      `SELECT id
       FROM users
       WHERE id IN (${placeholders})`,
      participants
    );

    if (knownUsers.length !== participants.length) {
      throw new HttpError(
        400,
        'Un ou plusieurs participants sont introuvables.'
      );
    }

    // ======================================
    // CREATE DIRECT CONVERSATION
    // ======================================

    if (type === 'direct') {
      const directKey = [...participants]
        .sort()
        .join(':');

      const existing = await findDirectConversation(
        directKey
      );

      if (existing) {
        return res.json({
          success: true,
          conversationId: existing.id,
          existing: true
        });
      }

      const conversationId = uuid();

      try {
        await withTransaction(async connection => {
          await connection.execute(
            `INSERT INTO conversations (
              id,
              type,
              direct_key,
              created_by,
              created_at,
              updated_at
            )
            VALUES (?, ?, ?, ?, NOW(3), NOW(3))`,
            [
              conversationId,
              'direct',
              directKey,
              currentUserId
            ]
          );

          for (const userId of participants) {
            await connection.execute(
              `INSERT INTO conversation_members (
                id,
                conversation_id,
                user_id,
                member_role,
                joined_at
              )
              VALUES (?, ?, ?, ?, NOW(3))`,
              [
                uuid(),
                conversationId,
                userId,
                userId === currentUserId
                  ? 'owner'
                  : 'member'
              ]
            );
          }
        });

        return res.status(201).json({
          success: true,
          conversationId,
          existing: false
        });

      } catch (error) {
        if (isDuplicateEntry(error)) {
          const duplicated = await findDirectConversation(
            directKey
          );

          if (duplicated) {
            return res.json({
              success: true,
              conversationId: duplicated.id,
              existing: true
            });
          }
        }

        throw error;
      }
    }

    // ======================================
    // CREATE GROUP CONVERSATION
    // ======================================

    const conversationId = uuid();

    await withTransaction(async connection => {
      await connection.execute(
        `INSERT INTO conversations (
          id,
          type,
          title,
          avatar_url,
          created_by,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, NOW(3), NOW(3))`,
        [
          conversationId,
          'group',
          title,
          groupAvatar ?? null,
          currentUserId
        ]
      );

      for (const userId of participants) {
        await connection.execute(
          `INSERT INTO conversation_members (
            id,
            conversation_id,
            user_id,
            member_role,
            joined_at
          )
          VALUES (?, ?, ?, ?, NOW(3))`,
          [
            uuid(),
            conversationId,
            userId,
            userId === currentUserId
              ? 'owner'
              : 'member'
          ]
        );
      }
    });

    return res.status(201).json({
      success: true,
      conversationId,
      existing: false,
      conversation: {
        id: conversationId,
        type: 'group',
        title,
        displayName: title,
        avatar_url: groupAvatar ?? null
      }
    });
  })
);

// ==========================================
// UPDATE GROUP PROFILE
// PATCH /:id/profile
// ==========================================

router.patch(
  '/:id/profile',
  asyncHandler(async (req, res) => {
    const conversationId = validateConversationId(
      req.params.id
    );

    const currentUserId = String(req.user.id);

    // ======================================
    // CHECK CONVERSATION
    // ======================================

    const conversation = await findConversation(
      conversationId
    );

    if (!conversation) {
      throw new HttpError(
        404,
        'Conversation introuvable.'
      );
    }

    if (conversation.type !== 'group') {
      throw new HttpError(
        400,
        'Cette action est réservée aux groupes.'
      );
    }

    // ======================================
    // CHECK PERMISSIONS
    // ======================================

    await ensureGroupAdmin(
      conversationId,
      currentUserId
    );

    // ======================================
    // VALIDATE BODY
    // ======================================

    const schema = z.object({
      title: z
        .string()
        .trim()
        .min(2)
        .max(100)
        .optional(),

      avatarUrl: z
        .string()
        .trim()
        .max(MAX_AVATAR_URL_LENGTH)
        .nullable()
        .optional(),

      avatar_url: z
        .string()
        .trim()
        .max(MAX_AVATAR_URL_LENGTH)
        .nullable()
        .optional()
    }).refine(
      data =>
        data.title !== undefined ||
        data.avatarUrl !== undefined ||
        data.avatar_url !== undefined,
      {
        message: 'Aucune modification fournie.'
      }
    );

    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      throw new HttpError(
        400,
        parsed.error.issues[0]?.message ||
          'Données du profil invalides.'
      );
    }

    // ======================================
    // BUILD UPDATE
    // ======================================

    const updates = [];
    const params = [];

    if (parsed.data.title !== undefined) {
      updates.push('title = ?');
      params.push(parsed.data.title);
    }

    const hasAvatar =
      parsed.data.avatarUrl !== undefined ||
      parsed.data.avatar_url !== undefined;

    if (hasAvatar) {
      const avatarInput =
        parsed.data.avatarUrl !== undefined
          ? parsed.data.avatarUrl
          : parsed.data.avatar_url;

      const avatarUrl = normalizeGroupAvatar(
        avatarInput
      );

      updates.push('avatar_url = ?');
      params.push(avatarUrl);
    }

    updates.push('updated_at = NOW(3)');

    // ======================================
    // SAVE PROFILE
    // ======================================

    await query(
      `UPDATE conversations
       SET ${updates.join(', ')}
       WHERE id = ?
         AND type = 'group'`,
      [
        ...params,
        conversationId
      ]
    );

    // ======================================
    // FETCH UPDATED PROFILE
    // ======================================

    const updated = await findConversation(
      conversationId
    );

    return res.json({
      success: true,
      message: 'Profil du groupe mis à jour.',
      conversation: {
        id: updated.id,
        type: updated.type,
        title: updated.title,
        displayName: updated.title,
        avatar_url: updated.avatar_url || null
      }
    });
  })
);

// ==========================================
// GET CONVERSATION MESSAGES
// ==========================================

router.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const conversationId = validateConversationId(
      req.params.id
    );

    await ensureMember(
      conversationId,
      req.user.id
    );

    // ======================================
    // PAGINATION
    // ======================================

    const requestedLimit = Number.parseInt(
      String(
        req.query.limit ||
        DEFAULT_MESSAGE_LIMIT
      ),
      10
    );

    const limit = Number.isFinite(requestedLimit)
      ? Math.min(
          Math.max(requestedLimit, 1),
          MAX_MESSAGE_LIMIT
        )
      : DEFAULT_MESSAGE_LIMIT;

    let before = null;

    if (req.query.before) {
      before = new Date(String(req.query.before));

      if (Number.isNaN(before.getTime())) {
        throw new HttpError(
          400,
          'Date de pagination invalide.'
        );
      }
    }

    // ======================================
    // LOAD MESSAGES
    // ======================================

    let sql = `
      SELECT
        m.id,
        m.conversation_id,
        m.sender_id,

        CASE
          WHEN m.deleted_at IS NOT NULL
            THEN NULL
          ELSE m.body
        END AS body,

        IF(
          m.deleted_at IS NOT NULL,
          1,
          0
        ) AS is_deleted,

        m.message_type,
        m.attachment_url,
        m.attachment_name,
        m.attachment_mime,
        m.attachment_size,
        m.reply_to_id,
        m.edited_at,
        m.deleted_at,
        m.created_at,
        m.updated_at,

        u.username AS sender_username,
        u.display_name AS sender_name,
        u.avatar_url AS sender_avatar_url,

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

      INNER JOIN users u
        ON u.id = m.sender_id

      WHERE m.conversation_id = ?
    `;

    const params = [conversationId];

    if (before) {
      sql += ' AND m.created_at < ?';
      params.push(before);
    }

    sql += `
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ?
    `;

    params.push(limit);

    const rows = await query(sql, params);

    const messages = rows.reverse();

    // ======================================
    // LOAD REACTIONS
    // ======================================

    if (messages.length > 0) {
      const messageIds = messages.map(
        message => message.id
      );

      const placeholders = messageIds
        .map(() => '?')
        .join(',');

      const reactions = await query(
        `SELECT
          mr.message_id,
          mr.emoji,
          mr.user_id,
          mr.created_at,
          u.display_name

        FROM message_reactions mr

        INNER JOIN users u
          ON u.id = mr.user_id

        WHERE mr.message_id IN (${placeholders})

        ORDER BY mr.created_at ASC`,
        messageIds
      );

      const reactionsByMessage = new Map();

      for (const reaction of reactions) {
        if (
          !reactionsByMessage.has(reaction.message_id)
        ) {
          reactionsByMessage.set(
            reaction.message_id,
            []
          );
        }

        reactionsByMessage
          .get(reaction.message_id)
          .push(reaction);
      }

      for (const message of messages) {
        message.reactions =
          reactionsByMessage.get(message.id) || [];
      }
    }

    // ======================================
    // SERIALIZE
    // ======================================

    const serializedMessages = messages.map(message => ({
      ...message,

      is_deleted: Boolean(message.is_deleted),

      attachment_size:
        message.attachment_size == null
          ? null
          : String(message.attachment_size),

      delivered_count: Number(
        message.delivered_count || 0
      ),

      read_count: Number(
        message.read_count || 0
      ),

      sender_avatar_url:
        message.sender_avatar_url || null,

      reactions: message.reactions || []
    }));

    return res.json({
      success: true,
      messages: serializedMessages,
      hasMore: messages.length === limit
    });
  })
);

// ==========================================
// MARK CONVERSATION AS READ
// ==========================================

router.post(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const conversationId = validateConversationId(
      req.params.id
    );

    const userId = req.user.id;

    await ensureMember(
      conversationId,
      userId
    );

    await withTransaction(async connection => {
      await connection.execute(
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
          AND m.deleted_at IS NULL

        ON DUPLICATE KEY UPDATE
          status = 'read',
          read_at = NOW(3)`,
        [
          userId,
          conversationId,
          userId
        ]
      );

      await connection.execute(
        `UPDATE conversation_members
         SET last_read_at = NOW(3)
         WHERE conversation_id = ?
           AND user_id = ?`,
        [
          conversationId,
          userId
        ]
      );
    });

    return res.json({
      success: true,
      message: 'Messages marqués comme lus.'
    });
  })
);

// ==========================================
// ADD MEMBERS TO GROUP
// ==========================================

router.post(
  '/:id/members',
  asyncHandler(async (req, res) => {
    const conversationId = validateConversationId(
      req.params.id
    );

    const currentUserId = String(req.user.id);

    // ======================================
    // CHECK CONVERSATION
    // ======================================

    const conversation = await findConversation(
      conversationId
    );

    if (!conversation) {
      throw new HttpError(
        404,
        'Conversation introuvable.'
      );
    }

    if (conversation.type !== 'group') {
      throw new HttpError(
        400,
        'Les membres ne peuvent être ajoutés qu’à un groupe.'
      );
    }

    // ======================================
    // CHECK ADMIN
    // ======================================

    await ensureGroupAdmin(
      conversationId,
      currentUserId
    );

    // ======================================
    // VALIDATE USERS
    // ======================================

    const schema = z.object({
      userIds: z
        .array(z.string().uuid())
        .min(1)
        .max(30)
    });

    const parsed = schema.safeParse(req.body);

    if (!parsed.success) {
      throw new HttpError(
        400,
        parsed.error.issues[0]?.message ||
          'Liste de membres invalide.'
      );
    }

    const userIds = uniqueIds(
      parsed.data.userIds
    ).filter(id => id !== currentUserId);

    if (userIds.length === 0) {
      throw new HttpError(
        400,
        'Aucun nouveau membre à ajouter.'
      );
    }

    // ======================================
    // CHECK USERS
    // ======================================

    const placeholders = userIds
      .map(() => '?')
      .join(',');

    const knownUsers = await query(
      `SELECT id
       FROM users
       WHERE id IN (${placeholders})`,
      userIds
    );

    if (knownUsers.length !== userIds.length) {
      throw new HttpError(
        400,
        'Un ou plusieurs utilisateurs sont introuvables.'
      );
    }

    // ======================================
    // CHECK EXISTING MEMBERS
    // ======================================

    const existingMembers = await query(
      `SELECT user_id
       FROM conversation_members
       WHERE conversation_id = ?
         AND user_id IN (${placeholders})`,
      [
        conversationId,
        ...userIds
      ]
    );

    const existingIds = new Set(
      existingMembers.map(member => String(member.user_id))
    );

    const newUserIds = userIds.filter(
      id => !existingIds.has(String(id))
    );

    if (newUserIds.length === 0) {
      return res.json({
        success: true,
        addedCount: 0,
        message: 'Ces utilisateurs sont déjà membres du groupe.'
      });
    }

    // ======================================
    // CHECK CAPACITY
    // ======================================

    const countRows = await query(
      `SELECT COUNT(*) AS total
       FROM conversation_members
       WHERE conversation_id = ?`,
      [conversationId]
    );

    const currentCount = Number(
      countRows[0]?.total || 0
    );

    if (
      currentCount + newUserIds.length >
      MAX_GROUP_MEMBERS
    ) {
      throw new HttpError(
        400,
        `Un groupe ne peut pas dépasser ${MAX_GROUP_MEMBERS} membres.`
      );
    }

    // ======================================
    // INSERT MEMBERS
    // ======================================

    await withTransaction(async connection => {
      for (const userId of newUserIds) {
        await connection.execute(
          `INSERT INTO conversation_members (
            id,
            conversation_id,
            user_id,
            member_role,
            joined_at
          )
          VALUES (?, ?, ?, 'member', NOW(3))`,
          [
            uuid(),
            conversationId,
            userId
          ]
        );
      }

      await connection.execute(
        `UPDATE conversations
         SET updated_at = NOW(3)
         WHERE id = ?`,
        [conversationId]
      );
    });

    return res.status(201).json({
      success: true,
      addedCount: newUserIds.length,
      message: 'Membres ajoutés avec succès.'
    });
  })
);

// ==========================================
// EXPORT ROUTER
// ==========================================

export default router;
