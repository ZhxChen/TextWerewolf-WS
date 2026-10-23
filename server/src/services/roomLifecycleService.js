import { Game, Room } from '../models/index.js'
import {
  GAME_STATUS,
  ROOM_CLOSE_MESSAGE,
  ROOM_CLOSE_REASON,
  ROOM_ERROR_CODE,
  ROOM_LIFETIME_MS,
  ROOM_STATUS
} from '../config/constants.js'
import { io, disconnectTimers, getUserSocketList } from '../state.js'
import { withRoomMutation } from './roomLock.js'
import { clearGameRuntime, clearRoomChatRateLimit } from './timerService.js'
import { tryRecordRoomNotice } from './roomEventService.js'
import { ROOM_EVENT_ACTION, ROOM_EVENT_ACTOR_KIND } from '../config/constants.js'
import logger from '../utils/logger.js'

/**
 * Absolute expiry of a room. Historical rooms without `expiresAt` fall back to
 * createdAt + the fixed lifetime (never "now + lifetime", which would keep
 * extending the room on every server restart).
 */
export function getRoomExpiresAt(room) {
  if (!room) return null
  if (room.expiresAt) return new Date(room.expiresAt)
  if (room.createdAt) return new Date(new Date(room.createdAt).getTime() + ROOM_LIFETIME_MS)
  return null
}

export function isRoomExpired(room, now = new Date()) {
  const expiresAt = getRoomExpiresAt(room)
  if (!expiresAt) return false
  const current = now instanceof Date ? now : new Date(now)
  return expiresAt.getTime() <= current.getTime()
}

export function getRoomCloseMessage(reason) {
  return ROOM_CLOSE_MESSAGE[reason] || '房间已关闭'
}

/**
 * Gate used by every room-scoped endpoint. Expired rooms are closed lazily even
 * if the background sweep has not run yet, then rejected with a stable code.
 */
export async function ensureRoomUsable(room) {
  if (!room) {
    return { ok: false, code: ROOM_ERROR_CODE.CLOSED, message: '房间不存在' }
  }
  if (room.status === ROOM_STATUS.INVALID) {
    return {
      ok: false,
      code: ROOM_ERROR_CODE.CLOSED,
      message: getRoomCloseMessage(room.closeReason)
    }
  }
  if (isRoomExpired(room)) {
    try {
      await closeExpiredRoom(room._id)
    } catch (e) {
      logger.error({ err: e }, `[roomLifecycle] failed to lazily close expired room ${room._id}`)
    }
    return {
      ok: false,
      code: ROOM_ERROR_CODE.EXPIRED,
      message: ROOM_CLOSE_MESSAGE[ROOM_CLOSE_REASON.EXPIRED]
    }
  }
  return { ok: true, expiresAt: getRoomExpiresAt(room) }
}

/**
 * Mark a room invalid, stop its game, release runtime resources and notify the
 * room. Must be called while holding the room mutation lock.
 */
async function closeRoomUnlocked(roomId, { reason, actor = null, requireExpired = false, now = new Date() } = {}) {
  const room = await Room.findById(roomId)
  if (!room) return { changed: false, reason: 'missing' }
  if (room.status === ROOM_STATUS.INVALID) {
    // Compensate an interrupted close: an active game may still be attached.
    await stopActiveGamesForRoom(roomId)
    return { changed: false, reason: 'already_closed' }
  }
  if (requireExpired && !isRoomExpired(room, now)) {
    return { changed: false, reason: 'not_expired' }
  }

  const closeReason = reason || ROOM_CLOSE_REASON.OWNER_CLOSED
  const closed = await Room.findOneAndUpdate(
    { _id: roomId, status: { $ne: ROOM_STATUS.INVALID } },
    { $set: { status: ROOM_STATUS.INVALID, closedAt: now, closeReason } },
    { new: true }
  )
  if (!closed) return { changed: false, reason: 'race' }

  const activeGames = await stopActiveGamesForRoom(roomId)
  clearRoomChatRateLimit(roomId)

  // Release disconnect callbacks that belong to this room only. A player who
  // already moved to another room must not lose that room's callback.
  for (const username of collectRoomMembers(closed)) {
    const pending = disconnectTimers.get(username)
    if (!pending) continue
    const stillInRoom = getUserSocketList(username)
      .some((socket) => socket.currentRoomId === String(roomId))
    if (!stillInRoom) {
      clearTimeout(pending)
      disconnectTimers.delete(username)
    }
  }

  const payload = {
    roomId: String(roomId),
    reason: closeReason,
    message: getRoomCloseMessage(closeReason),
    closedAt: now,
    expiresAt: getRoomExpiresAt(closed),
    activeGames
  }

  // Persist the close as a room-level notice (best effort). An expiry notice is
  // attributed to the system, never to the owner.
  const noticeActor = actor
    ? { username: actor.username, name: actor.name, kind: actor.kind }
    : { username: null, name: '系统', kind: ROOM_EVENT_ACTOR_KIND.SYSTEM }
  await tryRecordRoomNotice({
    roomId,
    gameId: closed.gameId ? String(closed.gameId) : null,
    action: ROOM_EVENT_ACTION.CLOSE_ROOM,
    actor: noticeActor,
    extra: { text: getRoomCloseMessage(closeReason) }
  })

  io?.to('room:' + roomId).emit('roomClosed', payload)

  // Detach sockets from the room group after the close event has been emitted.
  try {
    const roomSockets = await io?.in('room:' + roomId).fetchSockets()
    for (const socket of roomSockets || []) {
      if (socket.currentRoomId === String(roomId)) socket.currentRoomId = null
      socket.leave('room:' + roomId)
    }
  } catch (e) {
    logger.warn({ err: e }, `[roomLifecycle] failed to detach sockets for room ${roomId}`)
  }

  io?.to('lobby').emit('refreshLobby')
  logger.info(`[roomLifecycle] room ${roomId} closed (${closeReason})`)
  return { changed: true, reason: closeReason, room: closed, activeGames }
}

function collectRoomMembers(room) {
  const members = new Set()
  if (room.owner) members.add(room.owner)
  for (const seat of room.seats || []) {
    if (seat) members.add(seat)
  }
  for (const username of room.wait || []) members.add(username)
  for (const username of room.ob || []) members.add(username)
  return members
}

async function stopActiveGamesForRoom(roomId) {
  const games = await Game.find({ roomId: String(roomId), status: GAME_STATUS.GOING }).select('_id')
  for (const game of games) {
    const gameId = String(game._id)
    clearGameRuntime(gameId)
    await Game.updateOne({ _id: game._id, status: GAME_STATUS.GOING }, { $set: { status: GAME_STATUS.EXCEPTION } })
  }
  clearRoomChatRateLimit(roomId)
  return games.map((g) => String(g._id))
}

export function closeRoom(roomId, reason = ROOM_CLOSE_REASON.OWNER_CLOSED, actor = null) {
  return withRoomMutation(roomId, () => closeRoomUnlocked(roomId, { reason, actor }))
}

export function closeExpiredRoom(roomId) {
  return withRoomMutation(roomId, () => closeRoomUnlocked(roomId, {
    reason: ROOM_CLOSE_REASON.EXPIRED,
    requireExpired: true
  }))
}

/**
 * Repair "room already INVALID but game still GOING" and timer leftovers.
 * Cheap to call from the periodic sweep.
 */
export async function repairClosedRoom(room) {
  if (!room || room.status !== ROOM_STATUS.INVALID) return
  await stopActiveGamesForRoom(room._id)
}

export function getRoomLifecycleInfo(room) {
  return {
    expiresAt: getRoomExpiresAt(room),
    closedAt: room?.closedAt || null,
    closeReason: room?.closeReason || null
  }
}

// Re-exported for callers that only need the socket set size (diagnostics).
export function getRoomMemberSockets(roomId) {
  const members = new Set()
  for (const [username] of userSockets) {
    for (const socket of getUserSocketList(username)) {
      if (socket.currentRoomId === String(roomId)) members.add(socket)
    }
  }
  return Array.from(members)
}
