export function serializeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    display_name: user.displayName,
    avatar_url: user.avatarUrl,
    about: user.about,
    last_seen: user.lastSeen,
    created_at: user.createdAt
  };
}

export function serializeMember(member) {
  const user = member.user || member;
  return {
    id: user.id,
    username: user.username,
    display_name: user.displayName ?? user.display_name,
    avatar_url: user.avatarUrl ?? user.avatar_url,
    about: user.about,
    last_seen: user.lastSeen ?? user.last_seen,
    member_role: member.memberRole ?? member.member_role ?? 'member'
  };
}

export function serializeMessage(message) {
  if (!message) return null;
  const deleted = Boolean(message.deletedAt);
  const receipts = message.receipts || [];
  const reactions = (message.reactions || []).map((reaction) => ({
    emoji: reaction.emoji,
    user_id: reaction.userId ?? reaction.user?.id,
    display_name: reaction.user?.displayName ?? reaction.displayName ?? reaction.display_name
  }));

  return {
    id: message.id,
    conversation_id: message.conversationId,
    sender_id: message.senderId,
    body: deleted ? null : message.body,
    is_deleted: deleted ? 1 : 0,
    deleted_at: message.deletedAt,
    message_type: message.messageType,
    attachment_url: message.attachmentUrl,
    attachment_name: message.attachmentName,
    attachment_mime: message.attachmentMime,
    attachment_size: message.attachmentSize == null ? null : Number(message.attachmentSize),
    reply_to_id: message.replyToId,
    edited_at: message.editedAt,
    created_at: message.createdAt,
    sender_username: message.sender?.username,
    sender_name: message.sender?.displayName,
    sender_avatar: message.sender?.avatarUrl,
    delivered_count: message.deliveredCount ?? receipts.filter(item => item.status === 'delivered' || item.status === 'read').length,
    read_count: message.readCount ?? receipts.filter(item => item.status === 'read').length,
    reactions
  };
}
