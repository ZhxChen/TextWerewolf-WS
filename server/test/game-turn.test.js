import test from 'node:test'
import assert from 'node:assert/strict'
import { Game, Room, Player, Action, GameTag, Record, User, Vision } from '../src/models/index.js'
import {
  GAME_STAGE as Stage, GAME_ROLE as Role, GAME_STATUS, GAME_CAMP, GAME_OUT_REASON,
  GAME_WIN_CONDITION, ROOM_STATUS, PLAYER_STATUS, SKILL_MAP, SKILL_ACTION_KEY as Skill, SKILL_STATUS
} from '../src/config/constants.js'
import { auth } from '../src/middleware/auth.js'
import { createToken } from '../src/utils/helper.js'
import { shootPlayer, nextLastWordSpeaker, nextStage } from '../src/controllers/gameController.js'
import {
  moveToNextStage, startStageTimer, expireTurn, recoverActiveGames, advanceLastWordSpeakerUnlocked
} from '../src/services/gameService.js'
import { settleStage, voteStage } from '../src/services/stageService.js'
import { withRoomMutation } from '../src/services/roomLock.js'
import { stopGameTimer } from '../src/services/timerService.js'
import { registerSelectionHandlers } from '../src/websocket/index.js'
import { cache, timers, timerTurns } from '../src/state.js'

const gameId = 'game'
const roomId = 'room'
const command = { gameId, roomId, stateVersion: 7 }

function player(username, role, position) {
  return {
    _id: username, username, name: username, position, role, gameId, roomId,
    camp: role === Role.WOLF ? GAME_CAMP.WOLF : GAME_CAMP.CLERIC_AND_VILLAGER,
    status: PLAYER_STATUS.ALIVE, skill: structuredClone(SKILL_MAP[role] || [])
  }
}

function matches(doc, filter) {
  return Object.entries(filter).every(([key, value]) =>
    value?.$in ? value.$in.includes(doc[key]) : doc[key] === value)
}

// Stub the persistence boundary, keeping the real queue, socket handlers,
// timer, settlement, records and controllers. Reads must return fresh snapshots.
function setup(t, fields, players = []) {
  const game = {
    _id: gameId, roomId, mode: 'standard_9', status: GAME_STATUS.GOING,
    day: 1, stateVersion: command.stateVersion, stageStack: [], lastWordPlayers: [],
    currentLastWordPosition: -1, currentSpeakerPosition: -1, speechTurnId: null,
    winCondition: GAME_WIN_CONDITION.KILL_HALF_ROLE, ...fields
  }
  const room = { _id: roomId, gameId, owner: 'owner', status: ROOM_STATUS.GOING }
  const actions = []
  const records = []
  t.mock.method(Room, 'findById', async (id) => id === roomId ? room : null)
  t.mock.method(Game, 'find', async () => [structuredClone(game)])
  t.mock.method(Game, 'findById', (id) => {
    assert.equal(id, gameId)
    const snapshot = structuredClone(game)
    const publicFields = { ...snapshot }
    delete publicFields.nightChoice
    return Object.assign(Promise.resolve(publicFields), {
      select: (fields) => fields === '+nightChoice' ? snapshot : publicFields
    })
  })
  t.mock.method(Game, 'findByIdAndUpdate', async (id, { $inc, ...data }) => {
    assert.equal(id, gameId)
    Object.assign(game, structuredClone(data))
    game.stateVersion += $inc?.stateVersion || 0
  })
  t.mock.method(Player, 'findOne', async (q) => structuredClone(players.find(p => matches(p, q))))
  t.mock.method(Player, 'find', (q) => structuredClone(players.filter(p => matches(p, q))))
  t.mock.method(Player, 'findByIdAndUpdate', async (id, data) => Object.assign(players.find(p => p._id === id), data))
  t.mock.method(Action, 'findOne', async (q) => actions.find(a => matches(a, q)))
  t.mock.method(Action, 'exists', async (q) => actions.some(a => matches(a, q)))
  t.mock.method(Action, 'find', async (q) => actions.filter(a => matches(a, q)))
  t.mock.method(Action, 'create', async (a) => { actions.push(a); return a })
  t.mock.method(Record, 'create', async (r) => records.push(r.content))
  t.mock.method(GameTag, 'create', async () => {})
  t.mock.method(Vision, 'findOne', async () => null)
  t.after(() => {
    stopGameTimer(gameId)
    cache.del('game-time-' + gameId)
  })
  return { game, actions, records }
}

function socketFor(username) {
  const events = {}
  registerSelectionHandlers({
    userInfo: { username },
    on: (name, fn) => { events[name] = fn },
    emit: () => {}
  })
  return events
}

function context(body, username = 'owner') {
  return { request: { body }, userInfo: { username } }
}

for (const shoot of [true, false]) {
  test('最后一名神职猎人被放逐，遗言期间' + (shoot ? '开枪带走最后一狼后好人胜' : '放弃开枪后狼人胜'), async (t) => {
    const hunter = player('hunter', Role.HUNTER, 1)
    const { game, actions } = setup(t, { stage: Stage.VOTE_STAGE, stageStack: [Stage.EXILE_FINISH_STAGE] },
      [hunter, player('wolf', Role.WOLF, 2), player('villager', Role.VILLAGER, 3)])
    actions.push({ gameId, roomId, day: game.day, stage: game.stage, action: Skill.VOTE, from: 'wolf', to: 'hunter' })
    await moveToNextStage(gameId)
    assert.equal(game.status, GAME_STATUS.GOING)
    assert.equal(game.currentLastWordPosition, hunter.position)
    assert.equal(hunter.skill.find(s => s.key === Skill.SHOOT).status, SKILL_STATUS.AVAILABLE)
    if (shoot) {
      const ctx = context({ ...command, stateVersion: game.stateVersion, username: 'wolf' }, 'hunter')
      await shootPlayer(ctx)
      assert.equal(ctx.body.success, true)
      await advanceLastWordSpeakerUnlocked(gameId)
      assert.equal(game.currentLastWordPosition, 2)
    }
    await advanceLastWordSpeakerUnlocked(gameId)
    assert.equal(game.status, GAME_STATUS.FINISHED)
    assert.equal(game.winner, shoot ? GAME_CAMP.CLERIC_AND_VILLAGER : GAME_CAMP.WOLF)
    assert.equal(timers.has(gameId), false)
  })
}

test('空遗言阶段在释放推进锁后直接进入下一天并启动倒计时', async (t) => {
  const { game } = setup(t, { stage: Stage.AFTER_NIGHT, stageStack: [Stage.EXILE_FINISH_STAGE] },
    [player('w', Role.WOLF, 1), player('v', Role.VILLAGER, 2), player('p', Role.PREDICTOR, 3)])
  await moveToNextStage(gameId)
  assert.equal(game.day, 2)
  assert.equal(game.stage, Stage.READY)
  assert.equal(timerTurns.get(gameId).stage, Stage.READY)
})

test('过期的定时器在房间队列内复查版本，不能跳过下一位遗言玩家', async (t) => {
  const { game } = setup(t, {
    stage: Stage.EXILE_FINISH_STAGE, lastWordPlayers: [1, 2, 3], currentLastWordPosition: 1
  })
  await startStageTimer(gameId, game)
  const old = { ...timerTurns.get(gameId), deadline: Date.now() - 1 }
  game.turnDeadline = new Date(old.deadline)
  const manual = withRoomMutation(roomId, () => advanceLastWordSpeakerUnlocked(gameId))
  await Promise.all([manual, expireTurn(gameId, old)])
  assert.equal(game.currentLastWordPosition, 2)
  const currentTimer = timers.get(gameId)
  const stale = context(command)
  await nextLastWordSpeaker(stale)
  assert.equal(stale.body.success, false)
  assert.equal(timers.get(gameId), currentTimer)
  assert.equal(game.currentLastWordPosition, 2)
})

test('定时器先推进时，房主的旧请求不能再次跳阶段', async (t) => {
  const { game } = setup(t, { stage: Stage.READY, stageStack: [Stage.VOTE_STAGE], turnDeadline: new Date(0) })
  await startStageTimer(gameId, game)
  await withRoomMutation(roomId, () => {})
  assert.equal(game.stage, Stage.VOTE_STAGE)
  const ctx = context(command)
  await nextStage(ctx)
  assert.equal(ctx.body.success, false)
  assert.equal(game.stage, Stage.VOTE_STAGE)
})

test('同一猎人同时中刀和中毒只记录一次死亡，不能开枪', async (t) => {
  const hunter = player('h', Role.HUNTER, 1)
  const { records, actions } = setup(t, { stage: Stage.AFTER_NIGHT }, [hunter])
  for (const [stage, action] of [[Stage.WOLF_STAGE, Skill.KILL], [Stage.WITCH_STAGE, Skill.POISON]]) {
    actions.push({ gameId, roomId, day: 1, stage, action, to: 'h' })
  }
  assert.deepEqual(await settleStage(gameId), [1])
  assert.equal(records.filter(r => r.action === Skill.DIE).length, 1)
  assert.equal(hunter.outReason, GAME_OUT_REASON.POISON)
  assert.equal(hunter.skill.find(s => s.key === Skill.SHOOT).status, SKILL_STATUS.UNAVAILABLE)
})

test('PK 只统计有投票权且未投票的存活玩家', async (t) => {
  const { actions, records } = setup(t, { stage: Stage.VOTE_PK_STAGE, pkCandidates: ['a', 'b'] },
    ['a', 'b', 'c', 'd'].map((u, i) => player(u, Role.VILLAGER, i + 1)))
  actions.push({ gameId, roomId, day: 1, stage: Stage.VOTE_PK_STAGE, action: Skill.VOTE, from: 'c', to: 'a' })
  await voteStage(gameId)
  assert.equal(records.find(r => r.actionName === '弃票').text, '4号弃票')
})

test('认证只处理凭证错误，用户查询和下游业务异常交给全局错误处理', async (t) => {
  const ctx = { headers: { authorization: 'invalid' } }
  await auth(ctx, assert.fail)
  assert.equal(ctx.body.errorCode, -3)
  ctx.headers.authorization = await createToken({ username: 'p' })
  const error = new Error('database offline')
  const user = { username: 'p', status: 1 }
  t.mock.method(User, 'findOne', () => ({ select: () => user }))
  await assert.rejects(auth(ctx, async () => { throw error }), error)
  User.findOne.mock.mockImplementation(() => { throw error })
  await assert.rejects(auth(ctx, assert.fail), error)
})

for (const [role, stage, event, input, expected] of [
  [Role.PREDICTOR, Stage.PREDICTOR_STAGE, 'predictorSelectTarget', { targetUsername: 'v' }, Skill.CHECK],
  [Role.WOLF, Stage.WOLF_STAGE, 'wolfSelectTarget', { targetUsername: 'v' }, Skill.KILL],
  [Role.WITCH, Stage.WITCH_STAGE, 'witchSelectTarget', { poisonTargetUsername: 'v' }, Skill.POISON]
]) {
  test(event + ' 在重启后保留选择和原截止时间，结算后清除', async (t) => {
    const { game, actions } = setup(t, { stage, stageStack: [Stage.VOTE_STAGE] },
      [player('actor', role, 1), player('v', Role.VILLAGER, 2), player('other', Role.VILLAGER, 3)])
    await startStageTimer(gameId, game)
    const deadline = game.turnDeadline.getTime()
    await socketFor('actor')[event]({ ...command, ...input })
    assert.ok(game.nightChoice)
    stopGameTimer(gameId)
    cache.del('game-time-' + gameId)
    t.mock.method(Date, 'now', () => deadline - 3500)
    await recoverActiveGames()
    assert.equal(timerTurns.get(gameId).deadline, deadline)
    assert.equal(cache.get('game-time-' + gameId), 4)
    await withRoomMutation(roomId, () => moveToNextStage(gameId))
    assert.deepEqual(actions.map(a => [a.action, a.to]), [[expected, 'v']])
    assert.equal(game.nightChoice, null)
    assert.equal(game.stage, Stage.VOTE_STAGE)
    assert.notEqual(game.turnDeadline.getTime(), deadline)
  })
}

test('并发狼刀保留每位狼人的选择，同一阶段的跨天旧消息被拒绝', async (t) => {
  const { game } = setup(t, { stage: Stage.WOLF_STAGE }, [
    player('a', Role.WOLF, 1), player('b', Role.WOLF, 2),
    player('x', Role.VILLAGER, 3), player('y', Role.VILLAGER, 4)
  ])
  const a = socketFor('a')
  const b = socketFor('b')
  await Promise.all([
    a.wolfSelectTarget({ ...command, targetUsername: 'x' }),
    b.wolfSelectTarget({ ...command, targetUsername: 'y' })
  ])
  assert.deepEqual(game.nightChoice, { a: 'x', b: 'y' })
  const change = withRoomMutation(roomId, async () => {
    await Promise.resolve()
    game.day++
    game.stateVersion++
    game.nightChoice = null
  })
  await Promise.all([change, a.wolfSelectTarget({ ...command, targetUsername: 'x' })])
  assert.equal(game.nightChoice, null)
  await a.wolfSelectTarget({ roomId, gameId, targetUsername: 'y' })
  assert.equal(game.nightChoice, null)
})

test('投票截止或阶段版本改变后不会再写入选票', async (t) => {
  const { game } = setup(t, { stage: Stage.VOTE_STAGE }, [
    player('a', Role.WOLF, 1), player('b', Role.VILLAGER, 2)
  ])
  const write = t.mock.method(Action, 'findOneAndUpdate', async () => {})
  const vote = socketFor('a').voteSelectTarget
  const input = { ...command, targetUsername: 'b' }
  await vote(input)
  assert.equal(write.mock.callCount(), 1)
  game.turnDeadline = new Date(0)
  await vote(input)
  game.turnDeadline = null
  game.stateVersion++
  await vote(input)
  assert.equal(write.mock.callCount(), 1)
})

test('重启时若截止时间已过，立即结算一次，不重新发放整轮时间', async (t) => {
  const { game, actions } = setup(t, {
    stage: Stage.WOLF_STAGE, stageStack: [Stage.WITCH_STAGE], turnDeadline: new Date(0),
    nightChoice: { w: 'v' }
  }, [player('w', Role.WOLF, 1), player('v', Role.VILLAGER, 2)])
  await recoverActiveGames()
  assert.equal(game.stage, Stage.WITCH_STAGE)
  assert.equal(timerTurns.get(gameId).stage, Stage.WITCH_STAGE)
  assert.deepEqual(actions.map(a => a.to), ['v'])
})

test('恢复已写入的女巫行动，只补扣药品，不重复执行', async (t) => {
  const witch = player('w', Role.WITCH, 1)
  const { game, actions } = setup(t, {
    stage: Stage.WITCH_STAGE, stageStack: [Stage.AFTER_NIGHT], turnDeadline: new Date(0),
    nightChoice: { poisonTargetUsername: 'v' }
  }, [witch, player('v', Role.VILLAGER, 2)])
  actions.push({ gameId, roomId, day: 1, stage: Stage.WITCH_STAGE, action: Skill.POISON, from: 'w', to: 'v' })
  await recoverActiveGames()
  assert.equal(game.stage, Stage.AFTER_NIGHT)
  assert.equal(actions.length, 1)
  assert.equal(witch.skill.find(s => s.key === Skill.POISON).status, SKILL_STATUS.UNAVAILABLE)
  assert.deepEqual(game.lastWordPlayers, [2])
})

test('没有截止时间的旧对局首次恢复时保存截止时间，再次恢复不会重置', async (t) => {
  const { game } = setup(t, { stage: Stage.VOTE_STAGE })
  await recoverActiveGames()
  const deadline = game.turnDeadline.getTime()
  stopGameTimer(gameId)
  t.mock.method(Date, 'now', () => deadline - 1000)
  await recoverActiveGames()
  assert.equal(cache.get('game-time-' + gameId), 1)
  assert.equal(game.turnDeadline.getTime(), deadline)
})
