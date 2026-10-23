import { User, Room, SystemConfig, UsernameReservation } from '../models/index.js'
import { Result } from '../utils/response.js'
import { io, isUserOnline } from '../state.js'
import { createPassword, isEmpty } from '../utils/helper.js'
import {
  ADMIN_USERS_DEFAULT_PAGE_SIZE,
  ADMIN_USERS_PAGE_SIZES,
  ROOM_CLOSE_REASON
} from '../config/constants.js'
import * as adminUserService from '../services/adminUserService.js'
import { revokeUserSessions } from '../services/sessionService.js'
import { closeRoom } from '../services/roomLifecycleService.js'

async function getOrCreateSystemConfig() {
  let config = await SystemConfig.findOne()
  if (!config) {
    config = await SystemConfig.create({})
  }
  return config
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Server-side paginated user list.
 * - `keyword` matches username OR nickname, always escaped (no regex injection).
 * - `pageSize` only accepts 20/50/100; an explicit illegal value is a 4xx-style
 *   error rather than a silent clamp.
 * - `online` is a live snapshot for the current page only; it is never persisted.
 */
export async function listUsers(ctx) {
  const { keyword, username, status, role } = ctx.query

  let pageSize = ADMIN_USERS_DEFAULT_PAGE_SIZE
  if (ctx.query.pageSize !== undefined && ctx.query.pageSize !== '') {
    const requestedSize = Number(ctx.query.pageSize)
    if (!ADMIN_USERS_PAGE_SIZES.includes(requestedSize)) {
      ctx.body = Result.fail(-1, `每页数量只支持 ${ADMIN_USERS_PAGE_SIZES.join('/')}`)
      return
    }
    pageSize = requestedSize
  }

  let page = 1
  if (ctx.query.page !== undefined && ctx.query.page !== '') {
    const requestedPage = Number(ctx.query.page)
    if (!Number.isInteger(requestedPage) || requestedPage < 1) {
      ctx.body = Result.fail(-1, '页码必须为正整数')
      return
    }
    page = requestedPage
  }

  const query = {}
  const searchText = (keyword ?? username ?? '').toString().trim()
  if (searchText.length > 50) {
    ctx.body = Result.fail(-1, '搜索关键词不能超过 50 个字符')
    return
  }
  if (searchText) {
    const pattern = new RegExp(escapeRegExp(searchText), 'i')
    query.$or = [{ username: pattern }, { name: pattern }]
  }
  if (status !== undefined && status !== '') {
    const statusValue = Number(status)
    if (![0, 1].includes(statusValue)) {
      ctx.body = Result.fail(-1, '无效的状态筛选')
      return
    }
    query.status = statusValue
  }
  if (role !== undefined && role !== '') {
    if (role !== 'admin' && role !== 'user') {
      ctx.body = Result.fail(-1, '无效的角色筛选')
      return
    }
    query.role = role
  }

  const total = await User.countDocuments(query)
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)
  // Deleting the last page's rows can leave the client asking for a page that no
  // longer exists; return the clamped page so the UI can correct itself.
  const safePage = totalPages === 0 ? 1 : Math.min(page, totalPages)
  const users = totalPages === 0
    ? []
    : await User.find(query)
      .select('-password')
      .sort({ createdAt: 1, _id: 1 })
      .skip((safePage - 1) * pageSize)
      .limit(pageSize)

  // Explicit field whitelist: never expose password hashes, authVersion or
  // internal fields to the admin list.
  const items = users.map((user) => ({
    _id: user._id,
    username: user.username,
    name: user.name,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    online: isUserOnline(user.username)
  }))

  ctx.body = Result.success({
    items,
    total,
    page: safePage,
    pageSize,
    totalPages,
    pageSizes: ADMIN_USERS_PAGE_SIZES
  })
}

export async function bulkUserAction(ctx) {
  const command = adminUserService.normalizeBulkCommand(ctx.request.body, ctx.userInfo)
  if (command.error) {
    ctx.body = Result.fail(-1, command.error)
    return
  }
  const outcome = await adminUserService.executeBulkUserAction(command)
  if (outcome.error) {
    ctx.body = Result.fail(outcome.code || -1, outcome.error)
    return
  }
  ctx.body = Result.success(outcome.operation)
}

export async function getBulkOperation(ctx) {
  const operation = await adminUserService.getOperationById(ctx.params.id)
  if (!operation) {
    ctx.body = Result.fail(-1, '操作记录不存在')
    return
  }
  ctx.body = Result.success(operation)
}

export async function updateUserRole(ctx) {
  const { id } = ctx.params
  const { role } = ctx.request.body
  if (!['admin', 'user'].includes(role)) {
    ctx.body = Result.fail(-1, '无效的角色')
    return
  }
  const targetUser = await User.findById(id)
  if (!targetUser) {
    ctx.body = Result.fail(-1, '用户不存在')
    return
  }
  if (targetUser.username === ctx.userInfo.username) {
    ctx.body = Result.fail(-1, '不能修改自己的角色')
    return
  }
  targetUser.role = role
  await targetUser.save()
  ctx.body = Result.success('ok')
}

export async function updateUserPassword(ctx) {
  const { id } = ctx.params
  const { password } = ctx.request.body
  if (isEmpty(password)) {
    ctx.body = Result.fail(-1, '密码不能为空')
    return
  }
  const targetUser = await User.findById(id)
  if (!targetUser) {
    ctx.body = Result.fail(-1, '用户不存在')
    return
  }
  // Changing a password bumps authVersion and drops every session (all sockets),
  // not just the last one registered in the map.
  await User.updateOne(
    { _id: targetUser._id },
    { $set: { password: await createPassword(password) }, $inc: { authVersion: 1 } }
  )
  await revokeUserSessions(targetUser.username, { reason: 'password_changed', bumpVersion: false })
  ctx.body = Result.success('ok')
}

export async function updateUserStatus(ctx) {
  const { id } = ctx.params
  const status = Number(ctx.request.body?.status)
  if (![0, 1].includes(status)) {
    ctx.body = Result.fail(-1, '无效的状态')
    return
  }
  const targetUser = await User.findById(id)
  if (!targetUser) {
    ctx.body = Result.fail(-1, '用户不存在')
    return
  }
  if (targetUser.username === ctx.userInfo.username) {
    ctx.body = Result.fail(-1, '不能修改自己的状态')
    return
  }
  if (targetUser.role === 'admin' && status === 0) {
    ctx.body = Result.fail(-1, '管理员账号受保护，不能禁用')
    return
  }
  if (status === 0) {
    const result = await adminUserService.disableUser(targetUser)
    ctx.body = Result.success({ result: result.result, message: result.message })
    return
  }
  await User.updateOne({ _id: targetUser._id }, { $set: { status: 1 } })
  ctx.body = Result.success('ok')
}

export async function kickUser(ctx) {
  const { id } = ctx.params
  const targetUser = await User.findById(id).select('username name role status')
  if (!targetUser) {
    ctx.body = Result.fail(-1, '用户不存在')
    return
  }
  if (targetUser.username === ctx.userInfo.username) {
    ctx.body = Result.fail(-1, '不能踢自己下线')
    return
  }
  if (targetUser.role === 'admin') {
    ctx.body = Result.fail(-1, '管理员账号受保护')
    return
  }
  // Token-based revocation also covers accounts with a valid login token but no
  // live socket, which the old "not online" check wrongly reported as offline.
  const result = await adminUserService.kickUserSessions(targetUser)
  ctx.body = Result.success({ result: result.result, message: result.message })
}

export async function deleteUser(ctx) {
  const { id } = ctx.params
  const targetUser = await User.findById(id)
  if (!targetUser) {
    ctx.body = Result.fail(-1, '用户不存在')
    return
  }
  if (targetUser.username === ctx.userInfo.username) {
    ctx.body = Result.fail(-1, '不能删除自己')
    return
  }
  if (targetUser.role === 'admin') {
    ctx.body = Result.fail(-1, '管理员账号受保护，不能删除')
    return
  }
  const result = await adminUserService.deleteUserAccount(targetUser, ctx.userInfo.username)
  if (result.result === 'GAME_IN_PROGRESS') {
    ctx.body = Result.fail(-1, '该用户正在参与进行中的对局，请先结束游戏')
    return
  }
  if (!result.success) {
    ctx.body = Result.fail(-1, result.message || '删除失败')
    return
  }
  ctx.body = Result.success('ok')
}

export async function createUser(ctx) {
  const { username, password, name, role } = ctx.request.body
  if (isEmpty(username) || isEmpty(password) || isEmpty(name)) {
    ctx.body = Result.fail(-1, '用户名、密码、昵称不能为空')
    return
  }
  const existing = await User.findOne({ username })
  if (existing) {
    ctx.body = Result.fail(-1, '用户名已存在')
    return
  }
  const reserved = await UsernameReservation.findOne({ username })
  if (reserved) {
    ctx.body = Result.fail(-1, '该用户名已被保留，不能再次使用')
    return
  }
  const validRole = ['admin', 'user'].includes(role) ? role : 'user'
  const hashedPassword = await createPassword(password)
  const user = await User.create({ username, password: hashedPassword, name, role: validRole, status: 1 })
  const userObj = user.toObject()
  delete userObj.password
  ctx.body = Result.success(userObj)
}

export async function batchCreateUsers(ctx) {
  const { users } = ctx.request.body
  if (!Array.isArray(users) || users.length === 0) {
    ctx.body = Result.fail(-1, '用户列表不能为空')
    return
  }
  if (users.length > 50) {
    ctx.body = Result.fail(-1, '单次最多导入 50 条')
    return
  }

  const errors = []
  const validUsers = []
  for (const u of users) {
    if (isEmpty(u.username) || isEmpty(u.password) || isEmpty(u.name)) {
      errors.push({ username: u.username || '(未知)', reason: '必填字段缺失' })
    } else {
      validUsers.push(u)
    }
  }

  const allUsernames = validUsers.map((u) => u.username)
  const existingUsers = await User.find({ username: { $in: allUsernames } }).select('username')
  const existingSet = new Set(existingUsers.map((u) => u.username))
  const reservations = await UsernameReservation.find({ username: { $in: allUsernames } }).select('username')
  const reservedSet = new Set(reservations.map((r) => r.username))

  const toCreate = []
  const skipped = []
  const seenInBatch = new Set()
  for (const u of validUsers) {
    if (existingSet.has(u.username)) {
      skipped.push({ username: u.username, reason: '用户名已存在' })
    } else if (reservedSet.has(u.username)) {
      skipped.push({ username: u.username, reason: '该用户名已被保留' })
    } else if (seenInBatch.has(u.username)) {
      skipped.push({ username: u.username, reason: '同一批次内用户名重复' })
    } else {
      seenInBatch.add(u.username)
      toCreate.push(u)
    }
  }

  const created = []
  for (const u of toCreate) {
    const validRole = ['admin', 'user'].includes(u.role) ? u.role : 'user'
    const hashedPassword = await createPassword(u.password)
    await User.create({ username: u.username, password: hashedPassword, name: u.name, role: validRole, status: 1 })
    created.push({ username: u.username, name: u.name })
  }

  ctx.body = Result.success({ created, skipped, errors })
}

export async function getSystemConfig(ctx) {
  const config = await getOrCreateSystemConfig()
  ctx.body = Result.success(config)
}

export async function updateSystemConfig(ctx) {
  const config = await getOrCreateSystemConfig()
  const allowedFields = ['registrationOpen']
  for (const key of allowedFields) {
    if (key in (ctx.request.body || {})) {
      config[key] = ctx.request.body[key]
    }
  }
  await config.save()
  ctx.body = Result.success(config)
}

export async function adminDeleteRoom(ctx) {
  const { id } = ctx.params
  const room = await Room.findById(id)
  if (!room) {
    ctx.body = Result.fail(-1, '房间不存在')
    return
  }
  // Stop the game/resources first, then hard delete.
  await closeRoom(id, ROOM_CLOSE_REASON.ADMIN_CLOSED, {
    username: ctx.userInfo.username,
    name: ctx.userInfo.name,
    kind: 'admin'
  })
  await Room.findByIdAndDelete(id)
  io?.to('room:' + id).emit('roomDeleted')
  io?.to('lobby').emit('refreshLobby')
  ctx.body = Result.success('ok')
}

export async function adminCloseRoom(ctx) {
  const { id } = ctx.params
  const room = await Room.findById(id)
  if (!room) {
    ctx.body = Result.fail(-1, '房间不存在')
    return
  }
  const outcome = await closeRoom(id, ROOM_CLOSE_REASON.ADMIN_CLOSED, {
    username: ctx.userInfo.username,
    name: ctx.userInfo.name,
    kind: 'admin'
  })
  if (!outcome.changed && outcome.reason !== 'already_closed') {
    ctx.body = Result.fail(-1, '房间关闭失败，请重试')
    return
  }
  ctx.body = Result.success('ok')
}
