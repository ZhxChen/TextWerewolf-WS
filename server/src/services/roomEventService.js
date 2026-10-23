import { RoomEvent, User } from '../models/index.js'
import {
  ROOM_EVENT_ACTION,
  ROOM_EVENT_ACTOR_KIND,
  ROOM_NOTICE_DEFAULT_LIMIT,
  ROOM_NOTICE_MAX_LIMIT
} from '../config/constants.js'
import { io } from '../state.js'
import logger from '../utils/logger.js'

const ACTION_TEXT = {
  [ROOM_EVENT_ACTION.GAME_START]: (who) => `${who}开始了一局游戏。`,
  [ROOM_EVENT_ACTION.NEXT_STAGE]: (who) => `${who}执行了“下一阶段”。`,
  [ROOM_EVENT_ACTION.NEXT_SPEAKER]: (who) => `${who}将发言推进至下一位。`,
  [ROOM_EVENT_ACTION.NEXT_LAST_WORD_SPEAKER]: (who) => `${who}将遗言推进至下一位。`,
  [ROOM_EVENT_ACTION.RESTART_GAME]: (who) => `${who}执行了“重开”，已重新发牌。`,
  [ROOM_EVENT_ACTION.GAME_DESTROY]: (who) => `${who}执行了“结束游戏”。`,
  [ROOM_EVENT_ACTION.GAME_AGAIN]: (who) => `${who}执行了“返回准备”。`,
  [ROOM_EVENT_ACTION.CLOSE_ROOM]: (who) => `${who}关闭了房间。`
}

/**
 * Decide how the acting user should be presented. Admins are labelled as
 * administrators unless they own the room, so we never pretend an admin is the
 * owner.
 */
export function resolveRoomActor(room, userInfo) {
  if (!userInfo?.username) return null
  const isOwner = room?.owner === userInfo.username
  const isAdmin = userInfo.role === 'admin'
  return {
    username: userInfo.username,
    name: userInfo.name || userInfo.username,
    kind: isAdmin && !isOwner ? ROOM_EVENT_ACTOR_KIND.ADMIN : ROOM_EVENT_ACTOR_KIND.OWNER
  }
}

export function buildRoomNoticeText(action, actor, extra = {}) {
  // Expiry is a system action: never present it as an owner click.
  if (actor?.kind === ROOM_EVENT_ACTOR_KIND.SYSTEM) {
    return extra.text || '房间已关闭。'
  }
  const kindLabel = actor?.kind === ROOM_EVENT_ACTOR_KIND.ADMIN ? '管理员' : '房主'
  const who = `${kindLabel} ${actor?.name || actor?.username || '未知用户'} `
  if (action === ROOM_EVENT_ACTION.KICK_PLAYER) {
    return `${who}将 ${extra.targetName || extra.targetUsername || '一名玩家'} 移出了房间。`
  }
  const build = ACTION_TEXT[action]
  return build ? build(who) : `${who}执行了管理操作。`
}

/**
 * Persist and broadcast a successful management action. `requestId` makes
 * request retries idempotent: the same request never writes/broadcasts twice.
 */
export async function recordRoomNotice({
  roomId,
  gameId = null,
  newGameId = null,
  action,
  actor,
  requestId = null,
  extra = {}
}) {
  if (!roomId || !action || !actor) return { changed: false, notice: null }

  if (requestId) {
    const existing = await RoomEvent.findOne({ requestId })
    if (existing) return { changed: false, notice: existing, duplicate: true }
  }

  const text = buildRoomNoticeText(action, actor, extra)
  let notice
  try {
    notice = await RoomEvent.create({
      roomId: String(roomId),
      gameId: gameId ? String(gameId) : null,
      newGameId: newGameId ? String(newGameId) : null,
      requestId: requestId || null,
      action,
      actor,
      text
    })
  } catch (e) {
    if (e?.code === 11000 && requestId) {
      const existing = await RoomEvent.findOne({ requestId })
      return { changed: false, notice: existing, duplicate: true }
    }
    throw e
  }

  const payload = toPayload(notice)
  io?.to('room:' + roomId).emit('roomNotice', payload)
  return { changed: true, notice: payload }
}

function toPayload(notice) {
  return {
    eventId: String(notice._id),
    roomId: String(notice.roomId),
    gameId: notice.gameId || null,
    newGameId: notice.newGameId || null,
    action: notice.action,
    actor: notice.actor,
    text: notice.text,
    createdAt: notice.createdAt
  }
}

export async function listRoomNotices(roomId, { before = null, limit = ROOM_NOTICE_DEFAULT_LIMIT } = {}) {
  const safeLimit = Math.min(ROOM_NOTICE_MAX_LIMIT, Math.max(1, Number(limit) || ROOM_NOTICE_DEFAULT_LIMIT))
  const query = { roomId: String(roomId) }
  if (before) {
    const beforeDate = new Date(before)
    if (!Number.isNaN(beforeDate.getTime())) query.createdAt = { $lt: beforeDate }
  }
  const notices = await RoomEvent.find(query).sort({ createdAt: -1, _id: -1 }).limit(safeLimit)
  return notices.map(toPayload).reverse()
}

/**
 * Best-effort notice for actions whose state change already succeeded. A notice
 * failure must never make the client retry the business action.
 */
export async function tryRecordRoomNotice(args) {
  try {
    return await recordRoomNotice(args)
  } catch (e) {
    logger.error({ err: e }, `[roomNotice] failed to record ${args?.action} for room ${args?.roomId}`)
    return { changed: false, notice: null, failed: true }
  }
}

export async function resolveActorName(actor) {
  if (!actor) return null
  const user = await User.findOne({ username: actor.username }).select('name')
  return user?.name || actor.name
}
