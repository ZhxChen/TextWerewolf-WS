import { Game, Room } from '../models/index.js'
import {
  GAME_STATUS,
  INVALID_ROOM_RETENTION_MS,
  ROOM_CLEANUP_INTERVAL_MS,
  ROOM_STATUS
} from '../config/constants.js'
import logger from '../utils/logger.js'
import { io } from '../state.js'
import { closeExpiredRoom, isRoomExpired, repairClosedRoom } from './roomLifecycleService.js'
import { withRoomMutation } from './roomLock.js'
import { clearGameRuntime } from './timerService.js'

// On startup, clear seats in READY rooms — connections are all gone after a crash/restart.
// The update is conditional on the room still being READY, so a room that started
// between the query and the update is never touched. Expiry is NOT extended here.
async function clearStaleSeatsOnStartup() {
  try {
    const rooms = await Room.find({ status: ROOM_STATUS.READY })
    let cleared = 0
    for (const room of rooms) {
      const hasSeats = (room.seats || []).some((s) => s)
      if (hasSeats) {
        const emptySeats = (room.seats || []).map(() => null)
        const result = await Room.updateOne(
          { _id: room._id, status: ROOM_STATUS.READY },
          { seats: emptySeats, wait: [], lastActivityAt: new Date() }
        )
        if (result.modifiedCount > 0) cleared++
      }
    }
    if (cleared > 0) {
      logger.info(`[roomCleanup] Cleared stale seats in ${cleared} READY room(s) on startup`)
      io?.to('lobby').emit('refreshLobby')
    }
  } catch (err) {
    logger.error({ err }, '[roomCleanup] Failed to clear stale seats on startup')
  }
}

/**
 * Close every READY/GOING room whose absolute expiry has passed. Rooms without a
 * persisted expiresAt fall back to createdAt + lifetime, so historical rooms do
 * not get a fresh two hours on every restart.
 */
export async function closeExpiredRooms(now = new Date()) {
  const rooms = await Room.find({ status: { $in: [ROOM_STATUS.READY, ROOM_STATUS.GOING] } })
    .select('_id status expiresAt createdAt closedAt closeReason gameId')
  let closed = 0
  for (const room of rooms) {
    if (!isRoomExpired(room, now)) continue
    try {
      const result = await closeExpiredRoom(room._id)
      if (result?.changed) closed++
    } catch (err) {
      logger.error({ err }, `[roomCleanup] Failed to close expired room ${room._id}`)
    }
  }
  return closed
}

// A game must stop being GOING once its room is gone, closed, expired or has
// already moved on to a different game.
function isOrphanedGame(game, room, now) {
  if (!room) return true
  if (room.status === ROOM_STATUS.INVALID) return true
  if (isRoomExpired(room, now)) return true
  // A room that already points at another game must not keep this one alive.
  return !!room.gameId && String(room.gameId) !== String(game._id)
}

/**
 * Compensate for interrupted closes: an active game whose room is missing,
 * closed, expired or points at a different game must not stay GOING.
 */
export async function repairInterruptedState(now = new Date()) {
  const games = await Game.find({ status: GAME_STATUS.GOING }).select('_id roomId')
  let repaired = 0
  for (const game of games) {
    const room = await Room.findById(game.roomId).catch(() => null)
    if (!isOrphanedGame(game, room, now)) continue

    const repair = async () => {
      const freshGame = await Game.findById(game._id)
      if (!freshGame || freshGame.status !== GAME_STATUS.GOING) return false
      const freshRoom = await Room.findById(game.roomId).catch(() => null)
      // Re-check under the room lock: the game may have been restarted or the
      // room may have been given a new game while we were waiting.
      if (!isOrphanedGame(freshGame, freshRoom, now)) return false
      clearGameRuntime(String(freshGame._id))
      await Game.updateOne(
        { _id: freshGame._id, status: GAME_STATUS.GOING },
        { $set: { status: GAME_STATUS.EXCEPTION } }
      )
      if (freshRoom?.status === ROOM_STATUS.INVALID) {
        await repairClosedRoom(freshRoom)
      }
      return true
    }

    // Serialize with gameStart/restart/closeRoom so a game that is being created
    // right now is never mistaken for an orphan.
    const changed = room
      ? await withRoomMutation(String(game.roomId), repair)
      : await repair()
    if (changed) repaired++
  }
  return repaired
}

async function runCleanup() {
  const now = new Date()

  try {
    const closed = await closeExpiredRooms(now)
    const repaired = await repairInterruptedState(now)

    // Keep the existing 7-day hard-delete policy for closed rooms. Use closedAt
    // where available, falling back to updatedAt for legacy INVALID rooms.
    const deleteThreshold = new Date(now.getTime() - INVALID_ROOM_RETENTION_MS)
    const deleteResult = await Room.deleteMany({
      status: ROOM_STATUS.INVALID,
      $expr: {
        $lt: [
          { $ifNull: ['$closedAt', '$updatedAt'] },
          deleteThreshold
        ]
      }
    })
    if (deleteResult.deletedCount > 0) {
      logger.info(`[roomCleanup] Deleted ${deleteResult.deletedCount} expired INVALID room(s)`)
    }

    if (closed > 0 || deleteResult.deletedCount > 0) {
      io?.to('lobby').emit('refreshLobby')
    }
    if (repaired > 0) {
      logger.info(`[roomCleanup] Marked ${repaired} orphaned active game(s) as EXCEPTION`)
    }
  } catch (err) {
    logger.error({ err }, '[roomCleanup] Cleanup error')
  }
}

export async function startRoomCleanup() {
  // Close expired rooms first so we never clear seats in a room we are about to close.
  await runCleanup()
  await clearStaleSeatsOnStartup()
  setInterval(runCleanup, ROOM_CLEANUP_INTERVAL_MS).unref()
  logger.info('[roomCleanup] Room cleanup scheduler started')
}
