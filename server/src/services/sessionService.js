import { User } from '../models/index.js'
import { getUserSocketList, removeUserSocket, userSocketSets } from '../state.js'
import { hasValidUserTokens, removeUserTokens } from '../utils/helper.js'
import logger from '../utils/logger.js'

/**
 * Revoke every session of a user:
 *  - bump the persisted authVersion so already-issued JWTs (and tokens signed
 *    before a process restart) are rejected by REST and Socket auth;
 *  - drop the in-memory token cache entries;
 *  - notify and disconnect every registered socket.
 *
 * `reason` is forwarded to the client so it can show a proper message.
 */
export async function revokeUserSessions(username, { reason = 'session_revoked', bumpVersion = true } = {}) {
  if (!username) return { hadSessions: false, authVersion: null }

  const sockets = getUserSocketList(username)
  // A user can hold a valid token without a live socket; that session must be
  // revoked too, so it counts towards "had sessions".
  const hadTokens = hasValidUserTokens(username)
  let authVersion = null

  if (bumpVersion) {
    const updated = await User.findOneAndUpdate(
      { username },
      { $inc: { authVersion: 1 } },
      { new: true, projection: { username: 1, authVersion: 1 } }
    )
    authVersion = updated?.authVersion ?? null
  }

  removeUserTokens(username)

  for (const socket of sockets) {
    try {
      socket.emit('accountSessionRevoked', { reason })
      socket.disconnect(true)
    } catch (e) {
      logger.warn({ err: e }, `[session] failed to disconnect socket for ${username}`)
    }
    removeUserSocket(username, socket)
  }
  if (sockets.length === 0) {
    userSocketSets.delete(username)
  }

  return { hadSessions: sockets.length > 0 || hadTokens, socketCount: sockets.length, authVersion }
}

export function notifyUser(username, event, payload) {
  for (const socket of getUserSocketList(username)) {
    try {
      socket.emit(event, payload)
    } catch (e) {
      logger.warn({ err: e }, `[session] failed to emit ${event} to ${username}`)
    }
  }
}
