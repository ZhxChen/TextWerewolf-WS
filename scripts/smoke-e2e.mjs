#!/usr/bin/env node
/**
 * 端到端冒烟脚本（需要真实运行的 server + MongoDB）。
 *
 * 覆盖本批次六个功能的可验证行为：
 *   1. 房间两小时到期：过期接口拒绝、房间置 INVALID、广播 roomClosed、公告归属 system
 *   2. 房主昵称：roomList / roomInfo 的 ownerName
 *   3. 一次性发言：默认开启、发一条即推进、重复/过期回合被拒；关闭后同一回合可发多条
 *   4. 管理操作公告：房主推进发言写入 RoomEvent 并可读取
 *   5. 屠边/屠城：创建值 → Game 快照 → gameInfo 回显
 *   6. 管理员用户管理：分页参数校验、关键词搜索、批量禁用/踢下线/删除、
 *      自我保护/管理员保护/进行中对局跳过、requestId 幂等
 *
 * 用法：
 *   BASE_URL=http://localhost:6200 \
 *   MONGO_URI=mongodb://localhost:27018/smoke \
 *   node scripts/smoke-e2e.mjs
 *
 * 该脚本会创建测试账号与房间，请只在测试库/测试实例上运行。
 */
import assert from 'node:assert/strict'
import { io } from 'socket.io-client'
import mongoose from 'mongoose'

const BASE = process.env.BASE_URL || 'http://localhost:6200'
const MONGO_URI = process.env.MONGO_URI || 'mongodb://localhost:27018/smoke'
const RUN = Date.now().toString(36)

let passed = 0
function ok(label, detail = '') {
  passed += 1
  console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ''}`)
}
function section(title) {
  console.log(`\n== ${title}`)
}

// ---------------------------------------------------------------- HTTP helper
async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = await res.json()
  return json
}

async function apiOk(method, path, options) {
  const json = await api(method, path, options)
  if (!json.success) {
    throw new Error(`${method} ${path} 失败: [${json.errorCode}] ${json.errorMessage}`)
  }
  return json.data
}

async function apiFail(method, path, options) {
  const json = await api(method, path, options)
  if (json.success) throw new Error(`${method} ${path} 本应失败却成功`)
  return json
}

// ---------------------------------------------------------------- socket helper
function connect(token, { roomId, lobby } = {}) {
  const query = {}
  if (roomId) query.roomId = roomId
  if (lobby) query.lobby = 'true'
  const socket = io(BASE, { auth: { token }, query, transports: ['websocket'], reconnection: false })
  socket.events = []
  const originalOnevent = socket.onevent.bind(socket)
  socket.onevent = (packet) => {
    socket.events.push({ name: packet.data[0], payload: packet.data[1] })
    originalOnevent(packet)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket 连接超时')), 8000)
    socket.on('connect', () => { clearTimeout(timer); resolve(socket) })
    socket.on('connect_error', (e) => { clearTimeout(timer); reject(e) })
  })
}

async function waitFor(predicate, { timeout = 6000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`等待超时: ${label}`)
}

const countEvents = (socket, name) => socket.events.filter((e) => e.name === name).length
const lastEvent = (socket, name) => [...socket.events].reverse().find((e) => e.name === name)

// Game starts at READY and walks through the night (READY 5s + three 10s night
// stages + 5s after-night). If anyone died on night 1, the server inserts the
// night last-words stage (60s) before SPEAK, so allow up to ~150s here.
async function waitForSpeakStage(token, roomId, gameId, { timeout = 150_000 } = {}) {
  const deadline = Date.now() + timeout
  let info = null
  while (Date.now() < deadline) {
    info = await apiOk('GET', `/api/game/info/auth?id=${gameId}&roomId=${roomId}`, { token })
    if (info.stage === 5 && info.speechTurnId) return info
    if (info.status !== 1) throw new Error(`对局在进入发言阶段前结束(状态=${info.status})`)
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`等待发言阶段超时，最后阶段=${info?.stage}`)
}

// ---------------------------------------------------------------- setup
async function main() {
  console.log(`BASE_URL=${BASE}\nMONGO_URI=${MONGO_URI}\nRUN=${RUN}`)

  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 8000 })
  const rooms = mongoose.connection.collection('rooms')
  const games = mongoose.connection.collection('games')
  const roomEvents = mongoose.connection.collection('room_events')

  section('准备账号')
  const admin = await apiOk('POST', '/api/auth/login', { body: { username: 'admin', password: '123456' } })
  const players = []
  for (let i = 1; i <= 8; i += 1) {
    const username = `smoke_${RUN}_p${i}`
    await apiOk('POST', '/api/admin/users', {
      token: admin.token,
      body: { username, password: '123456', name: `测试玩家${i}`, role: 'user' }
    })
    const login = await apiOk('POST', '/api/auth/login', { body: { username, password: '123456' } })
    players.push({ username, name: `测试玩家${i}`, token: login.token })
  }
  const admin2Name = `smoke_${RUN}_admin2`
  await apiOk('POST', '/api/admin/users', {
    token: admin.token,
    body: { username: admin2Name, password: '123456', name: '测试管理员', role: 'admin' }
  })
  ok('创建 8 个玩家与 1 个管理员', `run=${RUN}`)

  const owner = players[0]
  const others = players.slice(1, 6) // 5 players -> standard_6
  const spare = players[6] // 只用于到期房间
  const deletable = players[7] // 不加入任何房间，用于成功删除

  // ------------------------------------------------------------ feature 5 + 2
  section('创建房间：屠城 + 一次性发言 + 房主昵称')
  const roomA = await apiOk('POST', '/api/room/create/auth', {
    token: owner.token,
    body: {
      name: `冒烟房A-${RUN}`,
      mode: 'standard_6',
      singleSpeech: true,
      winCondition: 2,
      chatRateLimit: false,
      nightActionTime: 10,
      speakActionTime: 30
    }
  })
  const list = await apiOk('GET', '/api/room/list/auth', { token: owner.token })
  const listed = list.find((r) => r._id === roomA)
  assert.ok(listed, '房间应出现在大厅列表')
  assert.equal(listed.ownerName, owner.name, 'ownerName 应为房主昵称')
  assert.equal(listed.owner, owner.username, 'owner 仍是用户名')
  assert.equal(listed.singleSpeech, true)
  assert.equal(listed.winCondition, 2)
  assert.ok(listed.expiresAt, '列表应返回 expiresAt')
  assert.ok(!('password' in listed), '不应泄露密码字段')
  const ttl = new Date(listed.expiresAt).getTime() - Date.now()
  assert.ok(ttl > 7_000_000 && ttl <= 7_200_000, `expiresAt 应约为 2 小时，实际 ${ttl}ms`)
  ok('roomList 返回 ownerName/expiresAt/singleSpeech/winCondition', `ttl=${Math.round(ttl / 1000)}s`)

  const roomAInfo = await apiOk('GET', `/api/room/info/auth?id=${roomA}`, { token: owner.token })
  assert.equal(roomAInfo.ownerName, owner.name)
  assert.equal(roomAInfo.singleSpeech, true)
  assert.equal(roomAInfo.winCondition, 2)
  ok('roomInfo 回显房主昵称与规则')

  for (let i = 0; i < others.length; i += 1) {
    await apiOk('POST', '/api/room/join/auth', {
      token: others[i].token,
      body: { id: roomA, position: i + 2 }
    })
  }
  ok('5 名玩家入座')

  // ------------------------------------------------------------ feature 3 + 5
  section('开局快照')
  await apiOk('POST', '/api/game/start/auth', { token: owner.token, body: { roomId: roomA } })
  const gameAId = (await apiOk('GET', `/api/room/info/auth?id=${roomA}`, { token: owner.token })).gameId
  console.log('  … 等待夜晚（含首夜遗言）推进到发言阶段，最多 150s')
  const gameA = await waitForSpeakStage(owner.token, roomA, gameAId)
  assert.equal(gameA.singleSpeech, true, 'Game 应快照 singleSpeech')
  assert.equal(gameA.winCondition, 2, 'Game 应快照 winCondition=屠城')
  assert.equal(typeof gameA.stateVersion, 'number')
  assert.ok(gameA.speechTurnId, '发言阶段应有回合标识')
  assert.equal(gameA.owner, owner.username)
  assert.equal(gameA.ownerName, owner.name)
  ok('gameInfo 返回 singleSpeech/winCondition/speechTurnId/stateVersion/ownerName')

  const roomADetail = await apiOk('GET', `/api/room/info/auth?id=${roomA}`, { token: owner.token })
  const positionToPlayer = (position) => {
    const seat = (roomADetail.seat || []).find((s) => s.position === position)
    return players.find((p) => p.username === seat?.player)
  }
  const speakerA = positionToPlayer(gameA.currentSpeakerPosition)
  assert.ok(speakerA, '应能找到当前发言者')

  section('一次性发言：一条即推进')
  const speakerSocket = await connect(speakerA.token, { roomId: roomA })
  const ownerSocket = await connect(owner.token, { roomId: roomA })
  speakerSocket.emit('sendChatMessage', {
    roomId: roomA,
    gameId: gameAId,
    channel: 'public',
    content: '第一条发言',
    speechTurnId: gameA.speechTurnId
  })
  await waitFor(() => countEvents(speakerSocket, 'chatMessage') === 1, { label: '收到自己的消息' })
  await waitFor(() => countEvents(ownerSocket, 'stageChange') >= 1, { label: '发言推进' })
  const afterFirst = await apiOk('GET', `/api/game/info/auth?id=${gameAId}&roomId=${roomA}`, { token: owner.token })
  assert.notEqual(afterFirst.speechTurnId, gameA.speechTurnId, '应生成新的回合标识')
  assert.notEqual(afterFirst.currentSpeakerPosition, gameA.currentSpeakerPosition, '应轮到下一位')
  ok('首条公开消息后自动推进到下一位', `${gameA.currentSpeakerPosition}→${afterFirst.currentSpeakerPosition}`)

  const persisted = await mongoose.connection.collection('chat_messages')
    .countDocuments({ gameId: String(gameAId), speechTurnId: gameA.speechTurnId })
  assert.equal(persisted, 1, '该回合只应持久化一条消息')
  ok('数据库仅保存该回合一条消息')

  section('一次性发言：旧回合被拒绝')
  const speakerB = positionToPlayer(afterFirst.currentSpeakerPosition)
  const speakerBSocket = await connect(speakerB.token, { roomId: roomA })
  // The new speaker resends the PREVIOUS turn id (a retry from the old page).
  speakerBSocket.emit('sendChatMessage', {
    roomId: roomA,
    gameId: gameAId,
    channel: 'public',
    content: '延迟的旧请求',
    speechTurnId: gameA.speechTurnId
  })
  await waitFor(() => countEvents(speakerBSocket, 'chatError') === 1, { label: '旧回合报错' })
  assert.match(lastEvent(speakerBSocket, 'chatError').payload, /刷新页面/)
  const afterStale = await apiOk('GET', `/api/game/info/auth?id=${gameAId}&roomId=${roomA}`, { token: owner.token })
  assert.equal(afterStale.currentSpeakerPosition, afterFirst.currentSpeakerPosition, '旧请求不得推进回合')
  assert.equal(afterStale.speechTurnId, afterFirst.speechTurnId, '旧请求不得改变回合')
  ok('旧 speechTurnId 被拒绝且不推进', lastEvent(speakerBSocket, 'chatError').payload)

  section('一次性发言：同回合并发只成功一条')
  const secondSocket = await connect(speakerB.token, { roomId: roomA })
  for (const s of [speakerBSocket, secondSocket]) {
    s.emit('sendChatMessage', {
      roomId: roomA,
      gameId: gameAId,
      channel: 'public',
      content: '并发消息',
      speechTurnId: afterFirst.speechTurnId
    })
  }
  await waitFor(
    () => countEvents(speakerBSocket, 'chatError') + countEvents(secondSocket, 'chatError') >= 1,
    { label: '并发只允许一条' }
  )
  await new Promise((r) => setTimeout(r, 300))
  const accepted = await mongoose.connection.collection('chat_messages')
    .countDocuments({ gameId: String(gameAId), speechTurnId: afterFirst.speechTurnId })
  assert.equal(accepted, 1, '并发同回合只允许一条消息落库')
  ok('两个连接并发发送时只有一条成功')

  // ------------------------------------------------------------ feature 4
  section('管理操作公告：房主推进发言')
  const beforeNotices = await apiOk('GET', `/api/room/notices/auth?id=${roomA}&limit=50`, { token: owner.token })
  const advanceRes = await apiOk('POST', '/api/game/nextSpeaker/auth', {
    token: owner.token,
    body: {
      roomId: roomA,
      gameId: gameAId,
      speechTurnId: (await apiOk('GET', `/api/game/info/auth?id=${gameAId}&roomId=${roomA}`, { token: owner.token })).speechTurnId,
      requestId: `smoke-next-speaker-${RUN}`
    }
  })
  assert.ok(advanceRes !== undefined)
  const notices = await apiOk('GET', `/api/room/notices/auth?id=${roomA}&limit=50`, { token: owner.token })
  assert.equal(notices.length, beforeNotices.length + 1, '应新增一条公告')
  const newer = notices[notices.length - 1]
  assert.equal(newer.action, 'nextSpeaker')
  assert.equal(newer.actor.kind, 'owner')
  assert.equal(newer.actor.name, owner.name)
  assert.match(newer.text, /房主/)
  ok('房主推进发言写入公告', newer.text)

  const replay = await apiOk('POST', '/api/game/nextSpeaker/auth', {
    token: owner.token,
    body: {
      roomId: roomA,
      gameId: gameAId,
      speechTurnId: (await apiOk('GET', `/api/game/info/auth?id=${gameAId}&roomId=${roomA}`, { token: owner.token })).speechTurnId,
      requestId: `smoke-next-speaker-${RUN}`
    }
  })
  assert.ok(replay !== null)
  const noticesAfterReplay = await apiOk('GET', `/api/room/notices/auth?id=${roomA}&limit=50`, { token: owner.token })
  assert.equal(noticesAfterReplay.length, notices.length, '同 requestId 重放不得重复公告')
  ok('requestId 重复请求不重复写公告')

  await apiOk('POST', '/api/game/destroy/auth', {
    token: owner.token,
    body: { roomId: roomA, gameId: gameAId, requestId: `smoke-destroy-${RUN}` }
  })
  const destroyed = await apiOk('GET', `/api/room/info/auth?id=${roomA}`, { token: owner.token })
  assert.equal(destroyed.status, 0, '结束游戏后房间回到等待')
  ok('结束游戏后房间回到 READY')
  // Free the players' seats so they can join the next room.
  await apiOk('DELETE', `/api/room/delete/auth?id=${roomA}`, { token: owner.token })
  const roomAGone = await rooms.countDocuments({ _id: new mongoose.Types.ObjectId(roomA) })
  assert.equal(roomAGone, 0, '删除房间后应不存在')
  ok('房主删除房间后座位释放')
  speakerSocket.disconnect()
  ownerSocket.disconnect()
  speakerBSocket.disconnect()
  secondSocket.disconnect()

  // ------------------------------------------------------------ multi message
  section('关闭一次性发言：同一回合可发多条')
  const roomB = await apiOk('POST', '/api/room/create/auth', {
    token: owner.token,
    body: {
      name: `冒烟房B-${RUN}`,
      mode: 'standard_6',
      singleSpeech: false,
      winCondition: 1,
      chatRateLimit: false,
      nightActionTime: 10,
      speakActionTime: 30
    }
  })
  const roomBInfo = await apiOk('GET', `/api/room/info/auth?id=${roomB}`, { token: owner.token })
  assert.equal(roomBInfo.singleSpeech, false, '显式 false 必须被保留')
  assert.equal(roomBInfo.winCondition, 1)
  for (let i = 0; i < others.length; i += 1) {
    await apiOk('POST', '/api/room/join/auth', {
      token: others[i].token,
      body: { id: roomB, position: i + 2 }
    })
  }
  await apiOk('POST', '/api/game/start/auth', { token: owner.token, body: { roomId: roomB } })
  const gameBId = (await apiOk('GET', `/api/room/info/auth?id=${roomB}`, { token: owner.token })).gameId
  console.log('  … 等待夜晚（含首夜遗言）推进到发言阶段，最多 150s')
  const gameB = await waitForSpeakStage(owner.token, roomB, gameBId)
  assert.equal(gameB.singleSpeech, false)
  assert.equal(gameB.winCondition, 1)
  const roomBDetail = await apiOk('GET', `/api/room/info/auth?id=${roomB}`, { token: owner.token })
  const seatB = (roomBDetail.seat || []).find((s) => s.position === gameB.currentSpeakerPosition)
  const speakerB2 = players.find((p) => p.username === seatB.player)
  const socketB = await connect(speakerB2.token, { roomId: roomB })
  socketB.emit('sendChatMessage', {
    roomId: roomB, gameId: gameBId, channel: 'public', content: '多言一', speechTurnId: gameB.speechTurnId
  })
  await waitFor(() => countEvents(socketB, 'chatMessage') === 1, { label: '第一条' })
  socketB.emit('sendChatMessage', {
    roomId: roomB, gameId: gameBId, channel: 'public', content: '多言二', speechTurnId: gameB.speechTurnId
  })
  await waitFor(() => countEvents(socketB, 'chatMessage') === 2, { label: '第二条' })
  const stillSameTurn = await apiOk('GET', `/api/game/info/auth?id=${gameBId}&roomId=${roomB}`, { token: owner.token })
  assert.equal(stillSameTurn.speechTurnId, gameB.speechTurnId, '关闭一次性发言后不应自动推进')
  assert.equal(stillSameTurn.currentSpeakerPosition, gameB.currentSpeakerPosition)
  ok('同一回合连续两条消息都被接受且不推进')
  socketB.disconnect()

  // ------------------------------------------------------------ feature 1
  section('房间到期：接口拒绝 + 关闭资源 + 系统公告')
  const roomC = await apiOk('POST', '/api/room/create/auth', {
    token: spare.token,
    body: { name: `冒烟房C-${RUN}`, mode: 'standard_6', singleSpeech: true }
  })
  const spareSocket = await connect(spare.token, { roomId: roomC })
  await new Promise((r) => setTimeout(r, 200))
  const past = new Date(Date.now() - 3 * 60 * 60 * 1000)
  await rooms.updateOne(
    { _id: new mongoose.Types.ObjectId(roomC) },
    { $set: { createdAt: past, expiresAt: new Date(past.getTime() + 7_200_000) } }
  )
  const expired = await apiFail('GET', `/api/room/info/auth?id=${roomC}`, { token: spare.token })
  assert.equal(expired.errorCode, 4102, '过期房间应返回 4102')
  assert.match(expired.errorMessage, /两小时/)
  const closedDoc = await rooms.findOne({ _id: new mongoose.Types.ObjectId(roomC) })
  assert.equal(closedDoc.status, 2, '房间应置为 INVALID')
  assert.equal(closedDoc.closeReason, 'expired')
  assert.ok(closedDoc.closedAt, '应记录 closedAt')
  await waitFor(() => countEvents(spareSocket, 'roomClosed') >= 1, { label: 'roomClosed 事件' })
  const closePayload = lastEvent(spareSocket, 'roomClosed').payload
  assert.equal(closePayload.reason, 'expired')
  assert.match(closePayload.message, /两小时/)
  const expiryNotice = await roomEvents.findOne({ roomId: roomC, action: 'closeRoom' })
  assert.ok(expiryNotice, '到期应写入关闭公告')
  assert.equal(expiryNotice.actor.kind, 'system', '到期公告归属系统')
  ok('过期房间关闭并广播', closePayload.message)

  const expiredJoin = await apiFail('POST', '/api/room/join/auth', { token: owner.token, body: { id: roomC, position: 2 } })
  assert.equal(expiredJoin.errorCode, 4101)
  ok('关闭后加入被拒绝（4101）')
  spareSocket.disconnect()

  // ------------------------------------------------------------ feature 6
  section('管理员：分页与参数校验')
  const page1 = await apiOk('GET', '/api/admin/users?page=1&pageSize=20', { token: admin.token })
  assert.ok(Array.isArray(page1.items))
  assert.equal(page1.items.length, Math.min(20, page1.total))
  assert.equal(page1.page, 1)
  assert.equal(page1.pageSize, 20)
  assert.equal(page1.totalPages, Math.ceil(page1.total / 20))
  assert.deepEqual(page1.pageSizes, [20, 50, 100])
  assert.ok(!('password' in page1.items[0]), '列表不得返回密码哈希')
  assert.ok(!('authVersion' in page1.items[0]), '列表不得返回 authVersion')
  assert.equal(typeof page1.items[0].online, 'boolean')
  ok('分页返回 items/total/totalPages/pageSizes 且字段白名单', `total=${page1.total}`)

  const page2 = await apiOk('GET', '/api/admin/users?page=2&pageSize=20', { token: admin.token })
  assert.equal(page2.page, 2)
  assert.ok(page2.items.length > 0)
  const noOverlap = page2.items.every((u) => !page1.items.some((p) => String(p._id) === String(u._id)))
  assert.ok(noOverlap, '第二页不应与第一页重复')
  ok('第二页数据不与第一页重复')

  const badSize = await apiFail('GET', '/api/admin/users?page=1&pageSize=30', { token: admin.token })
  assert.match(badSize.errorMessage, /20\/50\/100/)
  const badPage = await apiFail('GET', '/api/admin/users?page=0', { token: admin.token })
  assert.match(badPage.errorMessage, /页码/)
  const badStatus = await apiFail('GET', '/api/admin/users?status=9', { token: admin.token })
  assert.match(badStatus.errorMessage, /状态/)
  const longKeyword = await apiFail('GET', `/api/admin/users?keyword=${'a'.repeat(51)}`, { token: admin.token })
  assert.match(longKeyword.errorMessage, /50/)
  ok('非法 page/pageSize/status/keyword 均被拒绝')

  const searched = await apiOk('GET', `/api/admin/users?keyword=${encodeURIComponent(`smoke_${RUN}_p1`)}`, { token: admin.token })
  assert.ok(searched.total >= 1)
  assert.ok(searched.items.every((u) => u.username.includes(`smoke_${RUN}_p1`) || u.name.includes(`smoke_${RUN}_p1`)))
  ok('关键词同时匹配用户名与昵称')

  section('管理员：批量操作的保护与幂等')
  const allUsers = await apiOk('GET', '/api/admin/users?pageSize=100', { token: admin.token })
  const findUser = (username) => allUsers.items.find((u) => u.username === username)
  const selfUser = findUser('admin')
  const adminUser = findUser(admin2Name)
  const kickTarget = findUser(`smoke_${RUN}_p6`) // 有有效 token，但没有 socket
  const victim1 = findUser(`smoke_${RUN}_p2`) // 在 roomB 进行中的对局里
  const deleteTarget = findUser(`smoke_${RUN}_p8`) // 不在任何房间

  const requestId = `smoke-bulk-${RUN}`
  const bulk1 = await apiOk('POST', '/api/admin/users/bulk-actions', {
    token: admin.token,
    body: {
      action: 'disable',
      userIds: [selfUser._id, adminUser._id, victim1._id, victim1._id],
      requestId
    }
  })
  assert.equal(bulk1.requestedCount, 4)
  assert.equal(bulk1.uniqueCount, 3)
  assert.equal(bulk1.duplicateCount, 1)
  const codeOf = (username) => bulk1.results.find((r) => r.username === username)?.code
  assert.equal(codeOf('admin'), 'SELF_PROTECTED')
  assert.equal(codeOf(admin2Name), 'ADMIN_PROTECTED')
  assert.equal(codeOf(victim1.username), 'DISABLED')
  assert.equal(bulk1.successCount, 1)
  assert.equal(bulk1.skippedCount, 2)
  ok('自我保护/管理员保护/重复 ID 合并', JSON.stringify({ success: bulk1.successCount, skipped: bulk1.skippedCount }))

  const replayBulk = await apiOk('POST', '/api/admin/users/bulk-actions', {
    token: admin.token,
    body: { action: 'disable', userIds: [victim1._id], requestId }
  })
  assert.equal(replayBulk.status, 'completed')
  assert.equal(replayBulk.operationId, bulk1.operationId, '同 requestId 应返回同一操作记录')
  assert.equal(replayBulk.successCount, bulk1.successCount, '重放不得重新执行')
  ok('requestId 幂等返回同一操作记录')

  const fetchedOp = await apiOk('GET', `/api/admin/user-operations/${bulk1.operationId}`, { token: admin.token })
  assert.equal(fetchedOp.operationId, bulk1.operationId)
  ok('操作记录可按 id 查询')

  const kicked = await apiOk('POST', '/api/admin/users/bulk-actions', {
    token: admin.token,
    body: { action: 'kick', userIds: [kickTarget._id], requestId: `smoke-kick-${RUN}` }
  })
  assert.equal(kicked.results[0].code, 'SESSIONS_REVOKED', '仅有 token 没有 socket 也应算已撤销')
  ok('批量踢下线：无 socket 但持有 token 的账号也被撤销', kicked.results[0].code)

  section('会话撤销：旧 token 立刻失效')
  const revoked = await apiFail('GET', '/api/room/list/auth', { token: victim1.token })
  assert.equal(revoked.errorCode, -3)
  ok('被禁用账号的旧 token 返回 -3')

  const deleted = await apiOk('POST', '/api/admin/users/bulk-actions', {
    token: admin.token,
    body: { action: 'delete', userIds: [deleteTarget._id], requestId: `smoke-delete-${RUN}` }
  })
  assert.equal(deleted.results[0].code, 'DELETED')
  const userGone = await mongoose.connection.collection('users').countDocuments({ username: deleteTarget.username })
  assert.equal(userGone, 0, '账号应被删除')
  const reservation = await mongoose.connection.collection('username_reservations').countDocuments({ username: deleteTarget.username })
  assert.equal(reservation, 1, '删除后用户名应被保留')
  const reRegister = await apiFail('POST', '/api/auth/register', {
    body: { username: deleteTarget.username, password: '123456', name: '重名测试' }
  })
  assert.match(reRegister.errorMessage, /保留/)
  ok('删除账号后用户名被保留，无法重新注册')

  const deleteActive = await apiOk('POST', '/api/admin/users/bulk-actions', {
    token: admin.token,
    body: { action: 'delete', userIds: [victim1._id], requestId: `smoke-delete-active-${RUN}` }
  })
  assert.equal(deleteActive.results[0].code, 'GAME_IN_PROGRESS')
  ok('进行中对局的玩家不会被删除')

  section('收尾')
  await apiOk('POST', '/api/game/destroy/auth', {
    token: owner.token,
    body: { roomId: roomB, gameId: gameBId, requestId: `smoke-destroy-b-${RUN}` }
  })
  ok('结束冒烟房 B 的对局')

  const gameBStatus = await games.findOne({ _id: new mongoose.Types.ObjectId(gameBId) })
  assert.equal(gameBStatus.status, 3, '结束游戏应标记 EXCEPTION')
  ok('gameDestroy 将进行中对局标记为 EXCEPTION')

  console.log(`\n全部通过：${passed} 项断言组`)
}

main()
  .catch((error) => {
    console.error('\n[冒烟失败]', error.message)
    console.error(error.stack)
    process.exitCode = 1
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {})
  })
