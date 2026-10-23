import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import { AdminUserOperation, Game, Room, User, UsernameReservation } from '../models/index.js'
import {
  ADMIN_BULK_MAX_USER_IDS,
  ADMIN_OPERATION_STATUS,
  ADMIN_USER_ACTION,
  ADMIN_USER_ACTION_VALUES,
  ADMIN_USER_RESULT,
  ADMIN_USER_RESULT_MESSAGE,
  GAME_STATUS,
  ROOM_CLOSE_REASON,
  ROOM_STATUS
} from '../config/constants.js'
import { io } from '../state.js'
import { closeRoom } from './roomLifecycleService.js'
import { revokeUserSessions } from './sessionService.js'
import logger from '../utils/logger.js'

const SUCCESS_RESULTS = new Set([
  ADMIN_USER_RESULT.DISABLED,
  ADMIN_USER_RESULT.DELETED,
  ADMIN_USER_RESULT.SESSIONS_REVOKED
])

export function normalizeBulkCommand(body = {}, admin = {}) {
  const action = body.action
  if (!ADMIN_USER_ACTION_VALUES.includes(action)) {
    return { error: '不支持的操作' }
  }
  if (!Array.isArray(body.userIds) || body.userIds.length === 0) {
    return { error: '请选择要操作的用户' }
  }
  if (body.userIds.length > ADMIN_BULK_MAX_USER_IDS) {
    return { error: `单次最多操作 ${ADMIN_BULK_MAX_USER_IDS} 个用户` }
  }
  const rawIds = body.userIds.map((id) => String(id))
  if (rawIds.some((id) => !mongoose.isValidObjectId(id))) {
    return { error: '用户 ID 格式错误' }
  }
  const uniqueUserIds = [...new Set(rawIds)]
  const requestId = typeof body.requestId === 'string' && body.requestId.trim()
    ? body.requestId.trim().slice(0, 100)
    : randomUUID()

  return {
    action,
    userIds: uniqueUserIds,
    requestedCount: rawIds.length,
    duplicateCount: rawIds.length - uniqueUserIds.length,
    requestId,
    actorUsername: admin.username,
    actorName: admin.name || admin.username
  }
}

function userResult(target, result, extra = {}) {
  const success = SUCCESS_RESULTS.has(result)
  const failed = result === ADMIN_USER_RESULT.INTERNAL_ERROR
  return {
    userId: String(target?._id || extra.userId || ''),
    username: target?.username || extra.username || null,
    name: target?.name || null,
    // `code` is the stable per-user outcome; `result` is kept as an alias so
    // older callers keep working.
    code: result,
    result,
    outcome: success ? 'success' : (failed ? 'failed' : 'skipped'),
    message: ADMIN_USER_RESULT_MESSAGE[result] || '',
    success,
    skipped: !success && !failed,
    failed,
    reason: extra.reason || null,
    affectedRoomIds: extra.affectedRoomIds || []
  }
}

/**
 * Shared single-user disable logic. Returns a per-user result.
 */
export async function disableUser(target) {
  if (target.status === 0) {
    await revokeUserSessions(target.username, { reason: 'account_disabled' })
    return userResult(target, ADMIN_USER_RESULT.ALREADY_DISABLED)
  }
  await User.updateOne({ _id: target._id, status: { $ne: 0 } }, { $set: { status: 0 } })
  await revokeUserSessions(target.username, { reason: 'account_disabled' })
  return userResult(target, ADMIN_USER_RESULT.DISABLED)
}

/**
 * Shared single-user kick logic. Revoking is token-based, so an account with a
 * valid login token but no live socket is still kicked.
 */
export async function kickUserSessions(target) {
  const { hadSessions } = await revokeUserSessions(target.username, { reason: 'kicked_by_admin' })
  // Token-based revocation means "no live socket" is not the same as "no session",
  // so the only ALREADY_OFFLINE case is a token that was already invalidated.
  return userResult(
    target,
    hadSessions ? ADMIN_USER_RESULT.SESSIONS_REVOKED : ADMIN_USER_RESULT.ALREADY_OFFLINE
  )
}

/**
 * Shared delete logic. Active-game participants/owners are protected; owned
 * non-active rooms are closed first so no valid room is left without an owner.
 */
export async function deleteUserAccount(target, actor) {
  const actorUsername = typeof actor === 'string' ? actor : actor?.username
  const actorName = typeof actor === 'string' ? actor : (actor?.name || actor?.username)
  if (!target) return userResult(null, ADMIN_USER_RESULT.NOT_FOUND)

  // Re-check immediately before destructive work to narrow the race with game start.
  const activeRoom = await findActiveRoomForUser(target.username)
  if (activeRoom) {
    return userResult(target, ADMIN_USER_RESULT.GAME_IN_PROGRESS, { reason: activeRoom._id })
  }

  const affectedRoomIds = new Set()
  const ownedRooms = await Room.find({ owner: target.username, status: { $ne: ROOM_STATUS.INVALID } })
  for (const room of ownedRooms) {
    const stillActive = await findActiveGameForRoom(room._id)
    if (stillActive) {
      return userResult(target, ADMIN_USER_RESULT.GAME_IN_PROGRESS, { reason: room._id })
    }
    await closeRoom(room._id, ROOM_CLOSE_REASON.ADMIN_CLOSED, {
      username: actorUsername,
      name: actorName,
      kind: 'admin'
    })
    affectedRoomIds.add(String(room._id))
  }

  // Remove membership references from every remaining room, including closed
  // rooms (cheap and keeps historical arrays consistent).
  const memberRooms = await Room.find({
    status: { $ne: ROOM_STATUS.INVALID },
    $or: [{ seats: target.username }, { wait: target.username }, { ob: target.username }]
  })
  for (const room of memberRooms) {
    await Room.updateOne(
      { _id: room._id },
      {
        $set: {
          seats: (room.seats || []).map((seat) => (seat === target.username ? null : seat)),
          wait: (room.wait || []).filter((name) => name !== target.username),
          ob: (room.ob || []).filter((name) => name !== target.username)
        }
      }
    )
    if (room.owner !== target.username) affectedRoomIds.add(String(room._id))
  }

  // Revoke sessions before deletion so no request can succeed against a stale token.
  await revokeUserSessions(target.username, { reason: 'account_deleted' })

  // Reserve the username before deleting so no new account can inherit its history.
  await UsernameReservation.updateOne(
    { username: target.username },
    { $setOnInsert: { username: target.username, deletedAt: new Date(), deletedBy: actorUsername || null } },
    { upsert: true }
  )
  try {
    await User.findByIdAndDelete(target._id)
  } catch (e) {
    await UsernameReservation.deleteOne({ username: target.username })
    throw e
  }

  return userResult(target, ADMIN_USER_RESULT.DELETED, {
    affectedRoomIds: Array.from(affectedRoomIds)
  })
}

async function findActiveGameForRoom(roomId) {
  return Game.findOne({ roomId: String(roomId), status: GAME_STATUS.GOING }).select('_id')
}

async function findActiveRoomForUser(username) {
  const rooms = await Room.find({
    status: ROOM_STATUS.GOING,
    $or: [{ owner: username }, { seats: username }]
  }).select('_id')
  for (const room of rooms) {
    const game = await findActiveGameForRoom(room._id)
    if (game) return room
  }
  return null
}

async function performAction(action, target, command) {
  if (action === ADMIN_USER_ACTION.DISABLE) return disableUser(target)
  if (action === ADMIN_USER_ACTION.KICK) return kickUserSessions(target)
  return deleteUserAccount(target, { username: command.actorUsername, name: command.actorName })
}

function toOperationView(operation) {
  return {
    operationId: String(operation._id),
    requestId: operation.requestId,
    action: operation.action,
    status: operation.status,
    requestedCount: operation.requestedCount,
    uniqueCount: operation.uniqueCount,
    duplicateCount: operation.duplicateCount,
    successCount: operation.successCount,
    skippedCount: operation.skippedCount,
    failedCount: operation.failedCount,
    results: operation.results || [],
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt
  }
}

async function loadExistingOperation(requestId, command) {
  const existing = await AdminUserOperation.findOne({ requestId })
  if (!existing) return null
  if (existing.actorUsername !== command.actorUsername || existing.action !== command.action) {
    return { conflict: true }
  }
  return { operation: existing }
}

/**
 * Execute an idempotent bulk action. Reusing a requestId returns the stored
 * result instead of re-running the operation.
 */
export async function executeBulkUserAction(command) {
  const existing = await loadExistingOperation(command.requestId, command)
  if (existing?.conflict) return { error: 'requestId 已被其他操作使用', code: 409 }
  if (existing?.operation) return { ok: true, operation: toOperationView(existing.operation), duplicate: true }

  let operation
  try {
    operation = await AdminUserOperation.create({
      requestId: command.requestId,
      actorUsername: command.actorUsername,
      action: command.action,
      userIds: command.userIds,
      status: ADMIN_OPERATION_STATUS.PROCESSING,
      requestedCount: command.requestedCount,
      uniqueCount: command.userIds.length,
      duplicateCount: command.duplicateCount,
      results: []
    })
  } catch (e) {
    if (e?.code === 11000) {
      const raced = await loadExistingOperation(command.requestId, command)
      if (raced?.conflict) return { error: 'requestId 已被其他操作使用', code: 409 }
      if (raced?.operation) return { ok: true, operation: toOperationView(raced.operation), duplicate: true }
    }
    throw e
  }

  const results = []
  const affectedRoomIds = new Set()
  let successCount = 0
  let skippedCount = 0
  let failedCount = 0

  for (const userId of command.userIds) {
    let result
    try {
      const target = await User.findById(userId).select('username name role status')
      if (!target) {
        result = userResult(null, ADMIN_USER_RESULT.NOT_FOUND, { userId })
      } else if (target.username === command.actorUsername) {
        result = userResult(target, ADMIN_USER_RESULT.SELF_PROTECTED)
      } else if (target.role === 'admin') {
        result = userResult(target, ADMIN_USER_RESULT.ADMIN_PROTECTED)
      } else {
        result = await performAction(command.action, target, command)
        for (const roomId of result.affectedRoomIds || []) affectedRoomIds.add(roomId)
      }
    } catch (e) {
      logger.error({ err: e }, `[adminUserService] ${command.action} failed for ${userId}`)
      result = userResult(null, ADMIN_USER_RESULT.INTERNAL_ERROR, { userId, reason: e.message })
    }

    if (result.success) successCount += 1
    else if (result.failed) failedCount += 1
    else skippedCount += 1
    results.push(result)

    await AdminUserOperation.updateOne(
      { _id: operation._id },
      { $set: { results, successCount, skippedCount, failedCount } }
    )
  }

  const completed = await AdminUserOperation.findByIdAndUpdate(
    operation._id,
    {
      $set: {
        status: ADMIN_OPERATION_STATUS.COMPLETED,
        results,
        successCount,
        skippedCount,
        failedCount
      }
    },
    { new: true }
  )

  // Aggregate room/lobby refreshes once per batch instead of one storm per user.
  for (const roomId of affectedRoomIds) {
    io?.to('room:' + roomId).emit('refreshRoom')
  }
  if (affectedRoomIds.size > 0 || command.action === ADMIN_USER_ACTION.DELETE) {
    io?.to('lobby').emit('refreshLobby')
  }

  return { ok: true, operation: toOperationView(completed) }
}

export async function getOperationById(operationId) {
  if (!mongoose.isValidObjectId(operationId)) return null
  const operation = await AdminUserOperation.findById(operationId)
  return operation ? toOperationView(operation) : null
}
