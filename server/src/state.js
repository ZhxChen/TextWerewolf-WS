import NodeCache from 'node-cache'

export const timers = new Map()
// gameId → { turnId, stage, day } captured when the current timer was created.
// Lets an old timer callback detect that its turn/stage was already superseded.
export const timerTurns = new Map()
export const advancingGames = new Set()
// username → primary socket (kept for existing targeted emits)
export const userSockets = new Map()
// username → Set<Socket>; every authenticated connection is tracked so admin
// actions can revoke all sessions instead of only the most recent one.
export const userSocketSets = new Map()
export const validTokens = new Map() // token → { username, expiresAt }
export const revokedTokens = new Map() // token → expiresAt (explicitly revoked)
export const cache = new NodeCache({ stdTTL: 0 }) // 0 = no expiry; timer data must never be silently evicted mid-game
export const playerStatus = new Map() // username → { online: bool, disconnectedAt: Date | null }
export const disconnectTimers = new Map() // username → timeout handle

export function addUserSocket(username, socket) {
  if (!username || !socket) return
  let sockets = userSocketSets.get(username)
  if (!sockets) {
    sockets = new Set()
    userSocketSets.set(username, sockets)
  }
  sockets.add(socket)
  userSockets.set(username, socket)
}

export function getUserSocketList(username) {
  if (!username) return []
  const sockets = userSocketSets.get(username)
  return sockets ? Array.from(sockets) : []
}

// Returns the remaining connection count for that username.
export function removeUserSocket(username, socket) {
  const sockets = userSocketSets.get(username)
  if (!sockets) {
    if (userSockets.get(username) === socket) userSockets.delete(username)
    return 0
  }
  sockets.delete(socket)
  if (sockets.size === 0) {
    userSocketSets.delete(username)
    if (userSockets.get(username) === socket) userSockets.delete(username)
    return 0
  }
  if (userSockets.get(username) === socket) {
    userSockets.set(username, sockets.values().next().value)
  }
  return sockets.size
}

export function isUserOnline(username) {
  return getUserSocketList(username).length > 0
}

// 定期清理过期 token
setInterval(() => {
  const now = Date.now()
  for (const [token, entry] of validTokens) {
    if (now > entry.expiresAt) validTokens.delete(token)
  }
  for (const [token, expiresAt] of revokedTokens) {
    if (now > expiresAt) revokedTokens.delete(token)
  }
}, 600_000).unref() // 每 10 分钟清理一次
export let io = null

export function setIo(ioInstance) {
  io = ioInstance
}
