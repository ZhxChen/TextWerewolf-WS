import { GAME_STAGE } from '../config/constants.js'

/**
 * One-shot speech (一次性发言) pure decision helpers.
 *
 * The rule is deliberately narrow:
 *   - only public messages,
 *   - only during the SPEAK stage,
 *   - only when the game snapshot has singleSpeech === true.
 * Last words (EXILE_FINISH_STAGE) are excluded: they keep the 30s timer and the
 * 「遗言完毕」 flow, so a dead player can still finish a full statement.
 */
export function isOneShotSpeechTurn(game, channel) {
  if (!game) return false
  return game.singleSpeech === true
    && channel === 'public'
    && game.stage === GAME_STAGE.SPEAK_STAGE
}

/**
 * Validate that a message belongs to the CURRENT speech turn.
 * Returns null when valid, or a { code, message } error object.
 *
 * A missing turn id is rejected on purpose: filling it from the current game
 * would let a delayed request from a previous turn end the wrong player's turn.
 */
export function validateSpeechTurn(game, speechTurnId) {
  const currentTurnId = game?.speechTurnId
  if (!currentTurnId) {
    return { code: 'STALE_TURN', message: '发言回合已更新，请刷新页面后重试' }
  }
  if (typeof speechTurnId !== 'string' || !speechTurnId) {
    return { code: 'STALE_TURN', message: '发言回合已更新，请刷新页面后重试' }
  }
  if (speechTurnId !== currentTurnId) {
    return { code: 'STALE_TURN', message: '发言回合已更新，请刷新页面后重试' }
  }
  return null
}

export const DUPLICATE_SPEECH_ERROR = {
  code: 'DUPLICATE_SPEECH',
  message: '本回合你已经发过言了'
}
