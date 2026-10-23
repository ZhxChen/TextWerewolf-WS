#!/usr/bin/env node
/**
 * 一次性迁移脚本：房间两小时寿命 / 一次性发言 / 胜利规则 / 会话版本号
 *
 * 默认只做 dry-run（只读，不写任何文档）；必须显式传 --apply 才会落库：
 *
 *   node scripts/migrate-2026-10-22.js              # dry-run，输出统计
 *   node scripts/migrate-2026-10-22.js --apply      # 执行迁移
 *   node scripts/migrate-2026-10-22.js --apply --verbose
 *
 * 迁移内容
 *   1. Room.expiresAt   缺失时按 createdAt + ROOM_LIFETIME_MS 补齐（绝不用 now 补）
 *   2. Room.singleSpeech 缺失时补 false —— 历史房间保持原有“可多次发言”行为
 *   3. Room.winCondition 缺失时补模式默认值（KILL_HALF_ROLE）
 *   4. Room.closedAt/closeReason 缺失且已 INVALID 时按 updatedAt 回填（仅用于 7 天清理）
 *   5. Game.singleSpeech 缺失时补 false；Game.stateVersion 缺失时补 0
 *   6. Game.speechTurnId 缺失时补 null（运行期由 recoverActiveGames 重新生成）
 *   7. User.authVersion 缺失时补 0
 *   8. 同步新建索引（含 ChatMessage 的 speechTurnId 部分唯一索引）
 *
 * 不会删除任何文档，也不会修改已有 expiresAt，因此可以重复执行。
 * 缺少 createdAt 的历史房间不猜测寿命起点，单独列出交由人工处理。
 */
import mongoose from 'mongoose'
import config from '../server/src/config/index.js'
import Room from '../server/src/models/Room.js'
import Game from '../server/src/models/Game.js'
import User from '../server/src/models/User.js'
import ChatMessage from '../server/src/models/ChatMessage.js'
import RoomEvent from '../server/src/models/RoomEvent.js'
import AdminUserOperation from '../server/src/models/AdminUserOperation.js'
import UsernameReservation from '../server/src/models/UsernameReservation.js'
import {
  ROOM_LIFETIME_MS,
  ROOM_STATUS,
  GAME_STATUS,
  GAME_WIN_CONDITION
} from '../server/src/config/constants.js'

const APPLY = process.argv.includes('--apply')
const VERBOSE = process.argv.includes('--verbose')

const report = {
  rooms: {},
  games: {},
  users: {},
  indexes: {},
  manual: []
}

function log(...args) {
  console.log(...args)
}

function section(title) {
  log(`\n=== ${title} ===`)
}

function describeDate(value) {
  if (!value) return 'null'
  return new Date(value).toISOString()
}

/**
 * 统计“缺 expiresAt 且按 createdAt 计算已经过期”的房间，
 * 以及这些房间中仍在进行的对局数量 —— 迁移前必须先看这两个数。
 */
async function inspectRooms() {
  section('Room')

  const total = await Room.countDocuments({})
  const missingExpiresAt = await Room.countDocuments({ expiresAt: { $exists: false } })
  const missingCreatedAt = await Room.collection
    .find({ $or: [{ createdAt: { $exists: false } }, { createdAt: null }] })
    .project({ _id: 1, name: 1, owner: 1, status: 1 })
    .limit(50)
    .toArray()

  const now = Date.now()
  const expiredUnderNewRule = missingCreatedAt.length >= 50
    ? await Room.collection.countDocuments({
      expiresAt: { $exists: false },
      createdAt: { $type: 'date' },
      $expr: { $lte: ['$createdAt', new Date(now - ROOM_LIFETIME_MS)] }
    })
    : (await Room.collection
      .find({
        expiresAt: { $exists: false },
        createdAt: { $type: 'date' }
      })
      .project({ _id: 1, createdAt: 1 })
      .toArray()).filter((room) => new Date(room.createdAt).getTime() + ROOM_LIFETIME_MS <= now).length

  const expiredRoomIds = (await Room.collection
    .find({
      expiresAt: { $exists: false },
      createdAt: { $type: 'date' },
      $expr: { $lte: ['$createdAt', new Date(now - ROOM_LIFETIME_MS)] }
    })
    .project({ _id: 1 })
    .toArray()).map((room) => room._id)

  const activeGamesInExpiredRooms = expiredRoomIds.length > 0
    ? await Game.countDocuments({ roomId: { $in: expiredRoomIds.map(String) }, status: GAME_STATUS.GOING })
    : 0

  const missingSingleSpeech = await Room.countDocuments({ singleSpeech: { $exists: false } })
  const missingWinCondition = await Room.countDocuments({ winCondition: { $exists: false } })
  const invalidWithoutClosedAt = await Room.countDocuments({
    status: ROOM_STATUS.INVALID,
    closedAt: { $exists: false }
  })
  // 仍在服务中的房间缺 closedAt 是正常的；这里只关注“已关闭但没记录时间”的。
  const goingWithoutExpiresAt = await Room.countDocuments({ status: ROOM_STATUS.GOING, expiresAt: { $exists: false } })

  report.rooms = {
    total,
    missingExpiresAt,
    expiredUnderNewRule,
    activeGamesInExpiredRooms,
    missingSingleSpeech,
    missingWinCondition,
    invalidWithoutClosedAt,
    goingWithoutExpiresAt,
    missingCreatedAt: missingCreatedAt.length
  }

  log(`房间总数                        : ${total}`)
  log(`缺 expiresAt                    : ${missingExpiresAt}`)
  log(`缺 createdAt（需人工处理）      : ${missingCreatedAt.length}`)
  log(`按新规则已到期（缺 expiresAt）  : ${expiredUnderNewRule}`)
  log(`上述房间中仍在进行的对局        : ${activeGamesInExpiredRooms}`)
  log(`缺 singleSpeech                 : ${missingSingleSpeech}`)
  log(`缺 winCondition                 : ${missingWinCondition}`)
  log(`已关闭但缺 closedAt             : ${invalidWithoutClosedAt}`)
  log(`GOING 但缺 expiresAt            : ${goingWithoutExpiresAt}`)

  if (missingCreatedAt.length > 0) {
    log('\n[人工处理] 以下房间缺少 createdAt，不会自动补 expiresAt：')
    for (const room of missingCreatedAt) {
      log(`  - _id=${room._id} name=${room.name || '(空)'} owner=${room.owner || '(空)'} status=${room.status}`)
      report.manual.push({ type: 'room_missing_created_at', id: String(room._id) })
    }
  }

  if (expiredUnderNewRule > 0) {
    log(`\n注意：迁移后这 ${expiredUnderNewRule} 个房间会被清理任务按过期关闭（进行中的对局将标记为 EXCEPTION）。`)
  }
}

async function inspectGames() {
  section('Game')

  const total = await Game.countDocuments({})
  const missingSingleSpeech = await Game.countDocuments({ singleSpeech: { $exists: false } })
  const missingStateVersion = await Game.countDocuments({ stateVersion: { $exists: false } })
  const missingSpeechTurnId = await Game.countDocuments({ speechTurnId: { $exists: false } })
  const goingMissingSpeechTurnId = await Game.countDocuments({
    status: GAME_STATUS.GOING,
    speechTurnId: { $exists: false }
  })

  report.games = { total, missingSingleSpeech, missingStateVersion, missingSpeechTurnId, goingMissingSpeechTurnId }

  log(`对局总数                        : ${total}`)
  log(`缺 singleSpeech                 : ${missingSingleSpeech}`)
  log(`缺 stateVersion                 : ${missingStateVersion}`)
  log(`缺 speechTurnId                 : ${missingSpeechTurnId}`)
  log(`进行中且缺 speechTurnId         : ${goingMissingSpeechTurnId}`)
}

async function inspectUsers() {
  section('User')

  const total = await User.countDocuments({})
  const missingAuthVersion = await User.countDocuments({ authVersion: { $exists: false } })
  report.users = { total, missingAuthVersion }

  log(`账号总数                        : ${total}`)
  log(`缺 authVersion                  : ${missingAuthVersion}`)
}

async function inspectIndexes() {
  section('Index')
  for (const model of [Room, Game, User, ChatMessage, RoomEvent, AdminUserOperation, UsernameReservation]) {
    report.indexes[model.modelName] = model.schema.indexes().length
    log(`${model.modelName.padEnd(20)} 索引定义 ${model.schema.indexes().length} 个`)
  }
}

async function applyRooms() {
  section('Room 迁移')

  // createdAt 是寿命起点，缺失时绝不用 now/updatedAt 猜。
  const expiresResult = await Room.collection.updateMany(
    {
      expiresAt: { $exists: false },
      createdAt: { $type: 'date' }
    },
    [
      {
        $set: {
          expiresAt: { $add: ['$createdAt', ROOM_LIFETIME_MS] }
        }
      }
    ]
  )
  log(`补齐 expiresAt（createdAt + 2h）: ${expiresResult.modifiedCount}`)

  // 历史房间保持老行为：默认“不启用一次性发言”。
  const singleSpeechResult = await Room.collection.updateMany(
    { singleSpeech: { $exists: false } },
    { $set: { singleSpeech: false } }
  )
  log(`补齐 singleSpeech=false         : ${singleSpeechResult.modifiedCount}`)

  const winConditionResult = await Room.collection.updateMany(
    { winCondition: { $exists: false } },
    { $set: { winCondition: GAME_WIN_CONDITION.KILL_HALF_ROLE } }
  )
  log(`补齐 winCondition=KILL_HALF_ROLE: ${winConditionResult.modifiedCount}`)

  // 仅用于 7 天清理的兜底时间，不参与业务判断。
  const closedAtResult = await Room.collection.updateMany(
    { status: ROOM_STATUS.INVALID, closedAt: { $exists: false } },
    [{ $set: { closedAt: { $ifNull: ['$updatedAt', '$createdAt'] } } }]
  )
  log(`回填已关闭房间 closedAt         : ${closedAtResult.modifiedCount}`)

  return {
    expiresAt: expiresResult.modifiedCount,
    singleSpeech: singleSpeechResult.modifiedCount,
    winCondition: winConditionResult.modifiedCount,
    closedAt: closedAtResult.modifiedCount
  }
}

async function applyGames() {
  section('Game 迁移')

  const singleResult = await Game.collection.updateMany(
    { singleSpeech: { $exists: false } },
    { $set: { singleSpeech: false } }
  )
  log(`补齐 singleSpeech=false         : ${singleResult.modifiedCount}`)

  const versionResult = await Game.collection.updateMany(
    { stateVersion: { $exists: false } },
    { $set: { stateVersion: 0 } }
  )
  log(`补齐 stateVersion=0             : ${versionResult.modifiedCount}`)

  const turnResult = await Game.collection.updateMany(
    { speechTurnId: { $exists: false } },
    { $set: { speechTurnId: null } }
  )
  log(`补齐 speechTurnId=null          : ${turnResult.modifiedCount}`)
  log('（进行中对局的 speechTurnId 由服务启动时的 recoverActiveGames 按需生成）')

  return {
    singleSpeech: singleResult.modifiedCount,
    stateVersion: versionResult.modifiedCount,
    speechTurnId: turnResult.modifiedCount
  }
}

async function applyUsers() {
  section('User 迁移')
  const result = await User.collection.updateMany(
    { authVersion: { $exists: false } },
    { $set: { authVersion: 0 } }
  )
  log(`补齐 authVersion=0              : ${result.modifiedCount}`)
  return { authVersion: result.modifiedCount }
}

async function applyIndexes() {
  section('Index 同步')
  const models = [Room, Game, User, ChatMessage, RoomEvent, AdminUserOperation, UsernameReservation]
  for (const model of models) {
    if (VERBOSE) log(`syncIndexes: ${model.modelName}`)
    await model.syncIndexes()
  }
  log('索引已同步（含 ChatMessage.speechTurnId 部分唯一索引）')
}

async function main() {
  log(`模式: ${APPLY ? 'APPLY（会写入数据库）' : 'DRY-RUN（只读）'}`)
  log(`MongoDB: ${String(config.mongodb.uri).replace(/\/\/[^@]*@/, '//***@')}`)

  await mongoose.connect(config.mongodb.uri, { serverSelectionTimeoutMS: 8000 })
  log('连接成功')

  await inspectRooms()
  await inspectGames()
  await inspectUsers()
  await inspectIndexes()

  if (!APPLY) {
    section('总结')
    log('这是 dry-run，未写入任何文档。')
    log('确认上面的数字后，重新执行并加上 --apply。')
    log(JSON.stringify(report, null, 2))
    return
  }

  const rooms = await applyRooms()
  const games = await applyGames()
  const users = await applyUsers()
  await applyIndexes()

  section('总结')
  log(JSON.stringify({ rooms, games, users }, null, 2))
  log('迁移完成。建议再次 dry-run 确认所有计数归零。')
}

main()
  .catch((error) => {
    console.error('\n[迁移失败]', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {})
  })
