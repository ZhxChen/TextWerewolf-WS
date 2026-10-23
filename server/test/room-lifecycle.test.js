/**
 * 纯逻辑单元测试：房间寿命、关闭原因、加锁串行、批量命令校验、公告文案。
 *
 * 运行：cd server && node --test test
 * 这些用例不连接 MongoDB，也不启动 HTTP/Socket.IO 服务。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ROOM_LIFETIME_MS,
  ROOM_CLOSE_REASON,
  ROOM_CLOSE_MESSAGE,
  ROOM_EVENT_ACTION,
  ROOM_EVENT_ACTOR_KIND,
  ADMIN_USER_ACTION,
  ADMIN_BULK_MAX_USER_IDS,
  ADMIN_USERS_PAGE_SIZES
} from '../src/config/constants.js'
import {
  getRoomExpiresAt,
  isRoomExpired,
  getRoomCloseMessage
} from '../src/services/roomLifecycleService.js'
import { withRoomMutation } from '../src/services/roomLock.js'
import { normalizeBulkCommand } from '../src/services/adminUserService.js'
import { buildRoomNoticeText } from '../src/services/roomEventService.js'
import { getTokenVersion, isTokenVersionValid } from '../src/utils/helper.js'

test('房间寿命常量固定为两小时', () => {
  assert.equal(ROOM_LIFETIME_MS, 2 * 60 * 60 * 1000)
  assert.equal(ROOM_LIFETIME_MS, 7_200_000)
})

test('缺少 expiresAt 的历史房间按 createdAt + 2h 推算，而不是按当前时间', () => {
  const createdAt = new Date('2026-01-01T00:00:00.000Z')
  const room = { createdAt, expiresAt: undefined }
  assert.equal(
    getRoomExpiresAt(room).getTime(),
    createdAt.getTime() + ROOM_LIFETIME_MS
  )
})

test('显式 expiresAt 优先生效，且不会被 createdAt 覆盖', () => {
  const createdAt = new Date('2026-01-01T00:00:00.000Z')
  const expiresAt = new Date('2026-01-01T00:30:00.000Z')
  assert.equal(getRoomExpiresAt({ createdAt, expiresAt }).getTime(), expiresAt.getTime())
})

test('到期判定在边界时刻立即生效，前一毫秒仍有效', () => {
  const createdAt = new Date('2026-01-01T00:00:00.000Z')
  const room = { createdAt }
  const expiry = createdAt.getTime() + ROOM_LIFETIME_MS

  assert.equal(isRoomExpired(room, expiry - 1), false)
  assert.equal(isRoomExpired(room, expiry), true)
  assert.equal(isRoomExpired(room, expiry + 1), true)
})

test('无 createdAt 且无 expiresAt 时不崩溃', () => {
  const room = { createdAt: null, expiresAt: null }
  assert.equal(getRoomExpiresAt(room), null)
  assert.equal(isRoomExpired(room, Date.now()), false)
})

test('每种关闭原因都有面向玩家的文案', () => {
  for (const reason of Object.values(ROOM_CLOSE_REASON)) {
    assert.equal(typeof getRoomCloseMessage(reason), 'string')
    assert.ok(getRoomCloseMessage(reason).length > 0, `${reason} 缺少文案`)
    assert.equal(getRoomCloseMessage(reason), ROOM_CLOSE_MESSAGE[reason])
  }
})

test('同一房间的变更严格串行，不同房间互不阻塞', async () => {
  const events = []
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const first = withRoomMutation('room-a', async () => {
    events.push('a1-start')
    await sleep(30)
    events.push('a1-end')
  })
  const second = withRoomMutation('room-a', async () => {
    events.push('a2-start')
    events.push('a2-end')
  })
  const other = withRoomMutation('room-b', async () => {
    events.push('b1')
  })

  await Promise.all([first, second, other])

  assert.deepEqual(events.filter((e) => e.startsWith('a')), ['a1-start', 'a1-end', 'a2-start', 'a2-end'])
  // room-b 不应排到 room-a 的队列后面
  assert.ok(events.includes('b1'))
  assert.ok(events.indexOf('b1') < events.indexOf('a2-start'))
})

test('队列中的任务抛错不会卡死后续任务', async () => {
  await assert.rejects(withRoomMutation('room-error', async () => {
    throw new Error('boom')
  }))
  const result = await withRoomMutation('room-error', async () => 'ok')
  assert.equal(result, 'ok')
})

test('批量命令拒绝非法 action / 空列表 / 非法 ObjectId / 超长列表', () => {
  assert.match(normalizeBulkCommand({ action: 'nuke', userIds: ['507f1f77bcf86cd799439011'] }).error, /不支持/)
  assert.match(normalizeBulkCommand({ action: ADMIN_USER_ACTION.DISABLE, userIds: [] }).error, /请选择/)
  assert.match(normalizeBulkCommand({ action: ADMIN_USER_ACTION.DISABLE, userIds: ['not-an-id'] }).error, /ID/)
  const tooMany = {
    action: ADMIN_USER_ACTION.DISABLE,
    userIds: Array.from({ length: ADMIN_BULK_MAX_USER_IDS + 1 }, () => '507f1f77bcf86cd799439011')
  }
  assert.match(normalizeBulkCommand(tooMany).error, /最多/)
})

test('批量命令去重并保留原始数量用于回显', () => {
  const command = normalizeBulkCommand({
    action: ADMIN_USER_ACTION.KICK,
    userIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'],
    requestId: 'req-1'
  }, { username: 'admin', name: '管理员' })

  assert.equal(command.error, undefined)
  assert.equal(command.action, ADMIN_USER_ACTION.KICK)
  assert.equal(command.userIds.length, 2)
  assert.equal(command.requestedCount, 3)
  assert.equal(command.duplicateCount, 1)
  assert.equal(command.requestId, 'req-1')
  assert.equal(command.actorUsername, 'admin')
  assert.equal(command.actorName, '管理员')
})

test('未提供 requestId 时自动生成，保证幂等接口可用', () => {
  const command = normalizeBulkCommand({
    action: ADMIN_USER_ACTION.DISABLE,
    userIds: ['507f1f77bcf86cd799439011']
  })
  assert.equal(typeof command.requestId, 'string')
  assert.ok(command.requestId.length > 0)
})

test('每页数量只开放 20/50/100', () => {
  assert.deepEqual(ADMIN_USERS_PAGE_SIZES, [20, 50, 100])
})

test('公告文案区分房主、管理员与系统', () => {
  const ownerActor = { username: 'boss', name: '房主甲', kind: ROOM_EVENT_ACTOR_KIND.OWNER }
  const adminActor = { username: 'admin', name: '管理员乙', kind: ROOM_EVENT_ACTOR_KIND.ADMIN }

  assert.match(buildRoomNoticeText(ROOM_EVENT_ACTION.KICK_PLAYER, ownerActor, { targetName: '小明' }), /^房主 房主甲/)
  assert.match(buildRoomNoticeText(ROOM_EVENT_ACTION.KICK_PLAYER, adminActor, { targetName: '小明' }), /^管理员 管理员乙/)
  assert.match(
    buildRoomNoticeText(
      ROOM_EVENT_ACTION.CLOSE_ROOM,
      { kind: ROOM_EVENT_ACTOR_KIND.SYSTEM, name: '系统' },
      { text: '房间已满两小时，自动关闭' }
    ),
    /^房间已满两小时/
  )
})

test('公告文案在昵称缺失时回退到用户名', () => {
  const actor = { username: 'owner1', name: null, kind: ROOM_EVENT_ACTOR_KIND.OWNER }
  assert.match(buildRoomNoticeText(ROOM_EVENT_ACTION.NEXT_STAGE, actor), /owner1/)
})

test('token 版本校验兼容旧 token 并拒绝低版本 token', () => {
  assert.equal(getTokenVersion({}), 0)
  assert.equal(getTokenVersion({ v: 3 }), 3)
  assert.equal(getTokenVersion({ v: '7' }), 7)
  assert.equal(getTokenVersion({ v: 'abc' }), 0)

  assert.equal(isTokenVersionValid({}, { authVersion: 2 }), false)
  assert.equal(isTokenVersionValid({ v: 2 }, { authVersion: 2 }), true)
  assert.equal(isTokenVersionValid({ v: 1 }, { authVersion: 2 }), false)
  // 旧账号没有 authVersion 字段时按 0 处理
  assert.equal(isTokenVersionValid({ v: 0 }, {}), true)
})
