import { ChatMessage, Game, Player, Room } from '../models/index.js'
import {
  GAME_ROLE,
  GAME_STAGE,
  GAME_STATUS,
  PLAYER_STATUS,
  ROOM_CLOSE_MESSAGE,
  ROOM_CLOSE_REASON,
  ROOM_ERROR_CODE,
  ROOM_STATUS
} from '../config/constants.js'
import { cache, getUserSocketList, io } from '../state.js'
import { isRoomExpired, closeExpiredRoom } from './roomLifecycleService.js'
import { withRoomMutation } from './roomLock.js'
import { advanceSpeakerUnlocked } from './gameService.js'
import { DUPLICATE_SPEECH_ERROR, isOneShotSpeechTurn, validateSpeechTurn } from './speechTurn.js'
import { tryConsume } from '../utils/chatRateLimit.js'

const MAX_CONTENT_LENGTH = 500

function fail(code, message) {
  return { ok: false, code, message }
}

/**
 * Accept a chat message under the room mutation lock. For one-shot speech the
 * persisted message and the turn advance are serialized, so concurrent sends
 * cannot both pass the "current turn" check.
 */
export async function acceptChatMessage({ roomId, gameId, channel, content, speechTurnId, userInfo }) {
  if (!roomId || !gameId || !channel || typeof content !== 'string' || !content.trim()) {
    return fail('INVALID', '参数不能为空')
  }
  const username = userInfo?.username
  if (!username) return fail('UNAUTHORIZED', '未登录')

  // Expiry is checked before taking the lock: closing a room also takes the
  // room lock, so it must happen outside this critical section.
  const roomSnapshot = await Room.findById(roomId)
  if (roomSnapshot && roomSnapshot.status !== ROOM_STATUS.INVALID && isRoomExpired(roomSnapshot)) {
    await closeExpiredRoom(roomId)
    return fail('ROOM_EXPIRED', ROOM_CLOSE_MESSAGE[ROOM_CLOSE_REASON.EXPIRED])
  }

  return withRoomMutation(roomId, () => acceptChatMessageUnlocked({
    roomId,
    gameId,
    channel,
    content,
    speechTurnId,
    userInfo
  }))
}

async function acceptChatMessageUnlocked({ roomId, gameId, channel, content, speechTurnId, userInfo }) {
  const trimmed = content.trim()
  if (trimmed.length > MAX_CONTENT_LENGTH) {
    return fail('TOO_LONG', `消息长度不能超过 ${MAX_CONTENT_LENGTH} 个字符`)
  }
  const username = userInfo.username

  const room = await Room.findById(roomId)
  if (!room) return fail('ROOM_CLOSED', '房间不存在')
  if (room.status === ROOM_STATUS.INVALID) {
    return fail('ROOM_CLOSED', ROOM_CLOSE_MESSAGE[room.closeReason] || '房间已关闭')
  }
  if (isRoomExpired(room)) {
    return fail('ROOM_EXPIRED', ROOM_CLOSE_MESSAGE[ROOM_CLOSE_REASON.EXPIRED])
  }

  const game = await Game.findById(gameId)
  if (!game || game.status === GAME_STATUS.FINISHED || game.status === GAME_STATUS.EXCEPTION) {
    return fail('GAME_ENDED', '游戏不存在或已结束')
  }
  if (String(room.gameId || '') !== String(game._id)) {
    return fail('GAME_ENDED', '当前对局已结束，请刷新页面')
  }
  if (game.status !== GAME_STATUS.GOING) {
    return fail('GAME_ENDED', '游戏不存在或已结束')
  }

  const player = await Player.findOne({ roomId, gameId: String(gameId), username })
  if (!player) return fail('NOT_IN_GAME', '您不在本局游戏中')

  // Spectator check
  if (!player.position) {
    return fail('NOT_SEATED', '您未在座，无法发言')
  }

  // Dead players cannot speak in public, except during their last-words turn
  if (player.status === PLAYER_STATUS.DEAD && channel === 'public') {
    const isLastWordSpeaker = game.stage === GAME_STAGE.EXILE_FINISH_STAGE
      && game.currentLastWordPosition === player.position
      && (game.lastWordPlayers || []).includes(player.position)
    if (!isLastWordSpeaker) {
      return fail('DEAD', '您已出局，无法在公开频道发言')
    }
  }

  // Channel permissions
  if (channel === 'wolf') {
    if (player.role !== GAME_ROLE.WOLF || player.status !== PLAYER_STATUS.ALIVE) {
      return fail('FORBIDDEN', '您不是狼人或已出局，无权在狼人频道发言')
    }
  } else if (channel === 'ghost') {
    if (player.status !== PLAYER_STATUS.DEAD) {
      return fail('FORBIDDEN', '只有已出局的玩家才能在亡灵频道发言')
    }
    const lastWordPlayers = game.lastWordPlayers || []
    const currentSpeakerIdx = lastWordPlayers.indexOf(game.currentLastWordPosition)
    const playerIdx = lastWordPlayers.indexOf(player.position)
    const isSpeakingOrWaitingLastWords = game.stage === GAME_STAGE.EXILE_FINISH_STAGE
      && playerIdx !== -1
      && (currentSpeakerIdx === -1 || playerIdx >= currentSpeakerIdx)
    if (isSpeakingOrWaitingLastWords) {
      return fail('FORBIDDEN', '您当前尚未完成遗言，无法在亡灵频道发言')
    }
  } else if (channel === 'public') {
    // Night muting
    if ([GAME_STAGE.PREDICTOR_STAGE, GAME_STAGE.WOLF_STAGE, GAME_STAGE.WITCH_STAGE].includes(game.stage)) {
      return fail('NIGHT_MUTED', '夜晚闭眼，无法在公开频道发言')
    }

    // Turn-based speech muting
    if (game.stage === GAME_STAGE.SPEAK_STAGE && player.position !== game.currentSpeakerPosition) {
      return fail('NOT_YOUR_TURN', '当前不是您的发言顺序')
    }

    // Last-words muting: only current last-word speaker may speak
    if (game.stage === GAME_STAGE.EXILE_FINISH_STAGE) {
      const isCurrentLastWordSpeaker = player.position === game.currentLastWordPosition
        && (game.lastWordPlayers || []).includes(player.position)
      if (!isCurrentLastWordSpeaker) {
        return fail('LAST_WORD_MUTED', '当前为遗言阶段，请保持安静')
      }
    }
  } else {
    return fail('UNKNOWN_CHANNEL', '未知频道')
  }

  // One-shot speech applies only to public messages during the speech stage.
  const shouldFinish = isOneShotSpeechTurn(game, channel)

  // Turn identity is validated BEFORE the rate limiter so a stale/duplicate retry
  // cannot burn the sender's quota and block the legitimate message behind it.
  if (shouldFinish) {
    const turnError = validateSpeechTurn(game, speechTurnId)
    if (turnError) return fail(turnError.code, turnError.message)

    const already = await ChatMessage.exists({
      gameId: String(gameId),
      speechTurnId,
      channel: 'public'
    })
    if (already) return fail(DUPLICATE_SPEECH_ERROR.code, DUPLICATE_SPEECH_ERROR.message)
  }

  // Chat anti-spam: checked after permissions so wrong-channel attempts do not consume the quota.
  const rateLimitCacheKey = 'room-chat-rate-limit-' + roomId
  let roomChatRateLimit = cache.get(rateLimitCacheKey)
  if (roomChatRateLimit === undefined) {
    roomChatRateLimit = room.chatRateLimit === false ? false : true
    cache.set(rateLimitCacheKey, roomChatRateLimit, 60)
  }
  if (roomChatRateLimit) {
    const { ok } = tryConsume(username, String(roomId))
    if (ok === false) {
      return fail('RATE_LIMIT', '发言过于频繁，请稍后再试')
    }
  }

  let newMessage
  try {
    newMessage = await ChatMessage.create({
      roomId,
      gameId: String(gameId),
      sender: username,
      senderName: userInfo.name || username,
      senderPosition: player.position,
      senderRole: player.role,
      channel,
      content: trimmed,
      // Only one-shot speech messages carry the durable turn constraint, so
      // ordinary multi-message turns are not restricted by the unique index.
      speechTurnId: shouldFinish ? speechTurnId : null
    })
  } catch (e) {
    // The partial unique index is the last line of defence against two sockets
    // racing past the read check.
    if (e?.code === 11000) {
      return fail(DUPLICATE_SPEECH_ERROR.code, DUPLICATE_SPEECH_ERROR.message)
    }
    throw e
  }

  await emitChatMessage({ roomId, gameId: String(gameId), game, message: newMessage })

  let advance = null
  if (shouldFinish) {
    advance = await advanceSpeakerUnlocked(gameId, {
      expectedTurnId: speechTurnId,
      expectedSpeakerPosition: player.position,
      source: 'first_public_message'
    })
  }

  return { ok: true, message: newMessage, advance }
}

async function emitChatMessage({ roomId, gameId, game, message }) {
  if (message.channel === 'public') {
    io?.to('room:' + roomId).emit('chatMessage', message)
    return
  }

  if (message.channel === 'wolf') {
    const wolves = await Player.find({ gameId, role: GAME_ROLE.WOLF })
    for (const wolf of wolves) {
      for (const socket of getUserSocketList(wolf.username)) {
        socket.emit('chatMessage', message)
      }
    }
  } else if (message.channel === 'ghost') {
    const deadPlayers = await Player.find({ gameId, status: PLAYER_STATUS.DEAD })
    const lastWordPlayers = game.lastWordPlayers || []
    const currentSpeakerIdx = lastWordPlayers.indexOf(game.currentLastWordPosition)
    for (const dp of deadPlayers) {
      const dpIdx = lastWordPlayers.indexOf(dp.position)
      const dpIsSpeakingOrWaitingLastWords = game.stage === GAME_STAGE.EXILE_FINISH_STAGE
        && dpIdx !== -1
        && (currentSpeakerIdx === -1 || dpIdx >= currentSpeakerIdx)
      if (dpIsSpeakingOrWaitingLastWords) continue
      for (const socket of getUserSocketList(dp.username)) {
        socket.emit('chatMessage', message)
      }
    }
  }

  // Admin spectators can see wolf/ghost channels.
  try {
    const roomSockets = await io?.in('room:' + roomId).fetchSockets()
    for (const rSocket of roomSockets || []) {
      if (rSocket.userInfo?.role === 'admin') {
        rSocket.emit('chatMessage', message)
      }
    }
  } catch {
    // best-effort admin mirror
  }
}

export { MAX_CONTENT_LENGTH }
