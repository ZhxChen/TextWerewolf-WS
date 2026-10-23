# 2026-10-22 功能批次：上线与迁移说明

本文件记录 `plan/feature-plan-2026-10-22.md` 六个功能落地后的运维要点。
代码改动集中在房间生命周期、一次性发言、房间公告、胜利规则与管理员用户管理。

## 1. 上线顺序

1. **先迁移数据，再切新代码**（或同时发布，但迁移必须在旧房间里还有进行中对局之前完成）。
2. dry-run 只读，不会写库：

   ```bash
   npm run migrate:2026-10-22
   ```

   输出中重点看四项：
   - `缺 createdAt（需人工处理）`：脚本不会猜寿命起点，需人工确认后补 `createdAt`；
   - `按新规则已到期`：迁移后会被清理任务关闭的房间数；
   - `上述房间中仍在进行的对局`：这些对局会被标记为 `EXCEPTION`，无胜方；
   - `缺 speechTurnId` 等历史字段数量。

3. 确认数字后正式执行：

   ```bash
   npm run migrate:2026-10-22:apply
   ```

4. 再次执行 dry-run，确认所有计数归零。
5. 构建前端产物（`client/dist` 在 Dockerfile 中被直接复制，仓库里该目录被 `.gitignore` 忽略，需要本地构建）：

   ```bash
   npm run build
   ```

## 2. 迁移脚本做了什么

只补字段、不改业务语义、不删文档，可重复执行：

| 集合 | 处理 |
| --- | --- |
| Room | `expiresAt` 缺失时按 `createdAt + 2h` 补齐；`singleSpeech` 补 `false`（历史房间保持可多次发言）；`winCondition` 补屠边；已关闭房间补 `closedAt`（仅用于 7 天清理） |
| Game | `singleSpeech` 补 `false`；`stateVersion` 补 `0`；`speechTurnId` 补 `null`（启动时由恢复流程按需生成） |
| User | `authVersion` 补 `0`，旧 token（无 `v`）按版本 0 校验，不会强制全员重新登录 |
| 索引 | `syncIndexes()`，包含 `ChatMessage { gameId, speechTurnId }` 的部分唯一索引 |

缺少 `createdAt` 的房间不会被写入 `expiresAt`，会单独列出。

## 3. 运行时行为变化

- **房间寿命**：`expiresAt = 创建时刻 + 2 小时`，与活跃度无关；重开、再来一局、聊天、重启服务都不会延长。
  到期会关闭房间、把进行中的对局标记为 `GAME_STATUS.EXCEPTION`（无胜方）、停计时、清缓存，并广播带原因的 `roomClosed`。
- **一次性发言**：仅对「公开频道 + 发言阶段 + 本局 `singleSpeech=true`」生效，每回合一条；
  遗言（`EXILE_FINISH_STAGE`）不受影响，仍走「遗言完毕」/ 30 秒计时。
  发消息必须带当前 `speechTurnId`，旧请求返回「发言回合已更新，请刷新页面后重试」。
- **房间公告**：房主/管理员的成功管理操作落库为 `RoomEvent` 并广播 `roomNotice`；
  到期关闭记为「系统」操作，不会显示成房主点击。自动推进（计时器、断线、玩家自己结束发言）不产生公告。
- **胜利规则**：创建房间可选屠边/屠城，房间保存默认值，开局快照到 `Game.winCondition`，重开沿用旧局值。
- **管理员用户管理**：`GET /api/admin/users` 改为服务端分页（`page` / `pageSize` / `keyword` / `status` / `role`），
  返回 `{ items, total, page, pageSize, totalPages, pageSizes }`；`pageSize` 只接受 20/50/100。
  批量接口 `POST /api/admin/users/bulk-actions`（`action` = `disable` / `kick` / `delete`），
  以 `requestId` 幂等，返回逐用户结果；可用 `GET /api/admin/user-operations/:id` 查询历史结果。
- **会话撤销**：踢下线/禁用/删除/修改密码会提升 `User.authVersion`，旧 JWT 在重启后依然失效；
  在线连接会收到 `accountSessionRevoked` 并断开。

## 4. 上线后检查

- 清理日志：`[roomCleanup]` 的关闭数量、失败数量；`[roomLifecycle] room ... closed (expired)`。
- 是否存在 `status=GOING` 但所属房间已 `INVALID` 的对局（应为 0，启动时由 `repairInterruptedState` 收敛）。
- `room_events` 是否只包含成功的管理操作；到期房间的公告 `actor.kind` 应为 `system`。
- 管理员页面：搜索、翻页、全选当前页、批量禁用/踢下线/删除的逐条结果与计数一致；
  自己与管理员账号不可被选中，删除进行中对局参与者会返回 `GAME_IN_PROGRESS`。

## 5. 测试

```bash
npm test            # server/test 下的纯逻辑用例（不连数据库）
npm run lint --workspace=client
npm run build
```

`server/test` 覆盖：房间寿命与边界判定、关闭原因文案、房间级串行队列、
批量命令参数校验、公告文案归属、token 版本校验、一次性发言的回合判定。

### 端到端冒烟（需要运行中的 server + 可写的测试库）

```bash
# 终端 1：测试实例（务必使用独立数据库）
cd server
MONGODB_URI="mongodb://localhost:27018/smoke" PORT=6200 \
JWT_SECRET=smoke CRYPTO_SECRET=smoke NODE_ENV=production node src/app.js

# 终端 2：
BASE_URL=http://localhost:6200 MONGO_URI=mongodb://localhost:27018/smoke npm run smoke:e2e
```

脚本会创建 `smoke_<run>_*` 账号、两个 6 人房间并真实开局（等待夜晚自动推进，
约 3 分钟），覆盖 29 组断言：房主昵称、屠城/屠边快照、一次性发言的推进/旧回合/并发、
管理公告与 requestId 去重、关闭一次性发言后同回合多条、房间到期关闭与 `roomClosed`、
管理员分页参数校验与关键词、批量禁用/踢下线/删除、自我保护/管理员保护/进行中跳过、
删除后用户名保留。请勿指向生产库。

## 6. 本次已实测通过的项目

| 项目 | 结果 |
| --- | --- |
| 迁移 dry-run → apply → 再 dry-run | 5 个历史房间补齐 `expiresAt=createdAt+2h`（差值精确 7200000ms）、`singleSpeech=false`、`winCondition=1`、已关闭房间补 `closedAt`；缺 `createdAt` 的房间被单独列出且未补 `expiresAt`；重复执行计数归零 |
| 部分唯一索引 | `chat_messages` 生成 `{gameId:1, speechTurnId:1}`（partial: `speechTurnId` 为 string 且 `channel='public'`） |
| 端到端冒烟 | 29 组断言全部通过（见上） |
| 重启恢复 | 把进行中房间的 `expiresAt` 改到过去后重启服务：启动即关闭房间、对局置 `EXCEPTION`、写入 `system` 归属的关闭公告，之后才清理大厅座位 |
| 多端会话撤销 | 同一账号两个 socket 同时在线时踢下线：两个连接都收到 `accountSessionRevoked` 并被断开，旧 token 立刻返回 -3 |

未实测：真实浏览器交互（本轮只做接口/WebSocket 层验证）、多实例部署（设计上只支持单实例）。
