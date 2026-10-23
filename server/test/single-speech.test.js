/**
 * 一次性发言（one-shot speech）规则单元测试。
 *
 * 运行：cd server && node --test "test/*.test.js"
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { GAME_STAGE } from '../src/config/constants.js'
import {
  isOneShotSpeechTurn,
  validateSpeechTurn,
  DUPLICATE_SPEECH_ERROR
} from '../src/services/speechTurn.js'

const baseGame = {
  singleSpeech: true,
  stage: GAME_STAGE.SPEAK_STAGE,
  speechTurnId: 'turn-1'
}

test('开启一次性发言时，公开频道的发言阶段触发回合结束', () => {
  assert.equal(isOneShotSpeechTurn(baseGame, 'public'), true)
})

test('关闭一次性发言时仍可多次发言', () => {
  assert.equal(isOneShotSpeechTurn({ ...baseGame, singleSpeech: false }, 'public'), false)
})

test('狼人 / 亡灵频道不触发一次性发言', () => {
  assert.equal(isOneShotSpeechTurn(baseGame, 'wolf'), false)
  assert.equal(isOneShotSpeechTurn(baseGame, 'ghost'), false)
})

test('非发言阶段（夜晚、投票、遗言）不触发一次性发言', () => {
  for (const stage of [
    GAME_STAGE.PREDICTOR_STAGE,
    GAME_STAGE.WOLF_STAGE,
    GAME_STAGE.WITCH_STAGE,
    GAME_STAGE.AFTER_NIGHT_STAGE,
    GAME_STAGE.VOTE_STAGE,
    GAME_STAGE.VOTE_PK_STAGE,
    GAME_STAGE.EXILE_FINISH_STAGE
  ]) {
    assert.equal(isOneShotSpeechTurn({ ...baseGame, stage }, 'public'), false, `stage=${stage}`)
  }
})

test('遗言阶段即使开启一次性发言也不受回合结束控制', () => {
  const game = { ...baseGame, stage: GAME_STAGE.EXILE_FINISH_STAGE }
  assert.equal(isOneShotSpeechTurn(game, 'public'), false)
})

test('缺少 game 时不抛错', () => {
  assert.equal(isOneShotSpeechTurn(null, 'public'), false)
})

test('回合标识与当前回合一致时校验通过', () => {
  assert.equal(validateSpeechTurn(baseGame, 'turn-1'), null)
})

test('缺失回合标识被拒绝，不会用当前回合补值', () => {
  const error = validateSpeechTurn(baseGame, undefined)
  assert.equal(error.code, 'STALE_TURN')
  const empty = validateSpeechTurn(baseGame, '')
  assert.equal(empty.code, 'STALE_TURN')
  const nonString = validateSpeechTurn(baseGame, 123)
  assert.equal(nonString.code, 'STALE_TURN')
})

test('延迟的旧回合标识被拒绝', () => {
  assert.equal(validateSpeechTurn(baseGame, 'turn-0').code, 'STALE_TURN')
})

test('当前回合没有标识时拒绝所有消息（需要刷新页面）', () => {
  const game = { ...baseGame, speechTurnId: null }
  assert.equal(validateSpeechTurn(game, 'turn-1').code, 'STALE_TURN')
})

test('重复发言错误码与文案固定', () => {
  assert.equal(DUPLICATE_SPEECH_ERROR.code, 'DUPLICATE_SPEECH')
  assert.ok(DUPLICATE_SPEECH_ERROR.message.length > 0)
})
