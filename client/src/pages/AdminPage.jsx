import { useState, useEffect, useCallback, useRef } from 'react'
import { Tabs, Card, Button, Input, Modal, Select, Switch, Divider } from 'animal-island-ui'
import { useNavigate } from 'react-router-dom'
import {
  getUsers, updateUserRole, updateUserPassword, updateUserStatus, kickUser, deleteUser,
  createUser, batchCreateUsers, bulkUserAction,
  getSystemConfig, updateSystemConfig, adminDeleteRoom, adminCloseRoom
} from '../api/admin'
import { getRoomList } from '../api/room'
import { useAuthStore } from '../stores/useAuthStore'
import { useToast } from '../components/Toast'
import { isConfirmTextMatched } from '../utils/confirmText.js'

const ROLE_OPTIONS = [
  { key: 'admin', label: '管理员' },
  { key: 'user', label: '普通玩家' }
]

const ROOM_STATUS_TEXT = { 0: '等待中', 1: '游戏中', 2: '已关闭' }
const ROOM_STATUS_COLOR = { 0: 'app-yellow', 1: 'app-orange', 2: 'brown' }

// ─── 用户管理 Tab ────────────────────────────────────────────────
const BULK_ACTION_OPTIONS = [
  { key: 'disable', label: '批量禁用', confirmText: '禁用', danger: true },
  { key: 'kick', label: '批量踢下线', confirmText: '踢下线', danger: false },
  { key: 'delete', label: '批量删除', confirmText: '删除', danger: true }
]
const PAGE_SIZE_OPTIONS = [20, 50, 100]
const STATUS_FILTER_OPTIONS = [
  { key: '', label: '全部状态' },
  { key: '1', label: '启用' },
  { key: '0', label: '已禁用' }
]
const ROLE_FILTER_OPTIONS = [
  { key: '', label: '全部角色' },
  { key: 'admin', label: '管理员' },
  { key: 'user', label: '玩家' }
]

function UsersTab() {
  const { showToast } = useToast()
  const currentUser = useAuthStore((s) => s.user)
  // Login responses carry username, not _id — compare by username.
  const currentUsername = currentUser?.username
  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(false)
  // Server-side pagination state
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0])
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [searchKeyword, setSearchKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [roleFilter, setRoleFilter] = useState('')
  // Guard against out-of-order responses when paging/searching quickly
  const requestSeqRef = useRef(0)
  // Multi-select (current page only)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [bulkConfirm, setBulkConfirm] = useState(null)
  const [bulkResult, setBulkResult] = useState(null)
  const [bulkSubmitting, setBulkSubmitting] = useState(false)
  const [bulkConfirmText, setBulkConfirmText] = useState('')
  const [confirmModal, setConfirmModal] = useState(null)
  const [confirmSubmitting, setConfirmSubmitting] = useState(false)
  const [roleModal, setRoleModal] = useState(null)
  const [pwdModal, setPwdModal] = useState(null)
  const [newRole, setNewRole] = useState('user')
  const [newPassword, setNewPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // Add account state
  const [addModal, setAddModal] = useState(false)
  const [addForm, setAddForm] = useState({ username: '', password: '', name: '', role: 'user' })
  const [addError, setAddError] = useState('')
  const [addSubmitting, setAddSubmitting] = useState(false)

  // Batch import state
  const fileInputRef = useRef(null)
  const [batchModal, setBatchModal] = useState(false)
  const [batchPhase, setBatchPhase] = useState(0) // 0: upload, 1: preview, 2: result
  const [batchRows, setBatchRows] = useState([])
  const [batchError, setBatchError] = useState('')
  const [batchResult, setBatchResult] = useState(null)
  const [batchSubmitting, setBatchSubmitting] = useState(false)

  const fetchUsers = useCallback(async (overridePage) => {
    const seq = requestSeqRef.current + 1
    requestSeqRef.current = seq
    setLoading(true)
    try {
      const data = await getUsers({
        page: overridePage || page,
        pageSize,
        keyword: appliedKeyword || undefined,
        status: statusFilter || undefined,
        role: roleFilter || undefined
      })
      // Ignore a stale response that lost the race with a newer request.
      if (requestSeqRef.current !== seq) return
      setUsers(data?.items || [])
      setTotal(data?.total || 0)
      setTotalPages(data?.totalPages || 1)
      if (data?.page && data.page !== page) {
        // Server clamped the page (e.g. last page emptied by a delete).
        setSelectedIds(new Set())
        setPage(data.page)
      }
    } catch (e) {
      if (requestSeqRef.current !== seq) return
      showToast(e.errorMessage || '获取用户列表失败', 'error')
    } finally {
      if (requestSeqRef.current === seq) setLoading(false)
    }
  }, [appliedKeyword, page, pageSize, roleFilter, showToast, statusFilter])

  useEffect(() => {
    const timer = setTimeout(() => fetchUsers(), 0)
    return () => clearTimeout(timer)
  }, [fetchUsers])

  // Any page/filter/size change clears the selection so a bulk action can never
  // hit rows that are no longer visible.
  const clearSelection = () => setSelectedIds(new Set())

  const goToPage = (nextPage) => {
    clearSelection()
    setPage(nextPage)
  }

  const changePageSize = (nextSize) => {
    clearSelection()
    setPageSize(Number(nextSize) || PAGE_SIZE_OPTIONS[0])
    setPage(1)
  }

  const changeStatusFilter = (value) => {
    clearSelection()
    setStatusFilter(value)
    setPage(1)
  }

  const changeRoleFilter = (value) => {
    clearSelection()
    setRoleFilter(value)
    setPage(1)
  }

  const submitSearch = () => {
    clearSelection()
    setPage(1)
    setAppliedKeyword(searchKeyword.trim())
  }

  const clearFilters = () => {
    clearSelection()
    setSearchKeyword('')
    setAppliedKeyword('')
    setStatusFilter('')
    setRoleFilter('')
    setPage(1)
  }

  const selectableUsers = users.filter((u) => u.username !== currentUsername && u.role !== 'admin')
  const allPageSelected = selectableUsers.length > 0 && selectableUsers.every((u) => selectedIds.has(u._id))
  const somePageSelected = selectableUsers.some((u) => selectedIds.has(u._id)) && !allPageSelected
  const selectedUsers = users.filter((u) => selectedIds.has(u._id))

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allPageSelected) selectableUsers.forEach((u) => next.delete(u._id))
      else selectableUsers.forEach((u) => next.add(u._id))
      return next
    })
  }

  const toggleSelectOne = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const deleteConfirmPhrase = bulkConfirm?.action === 'delete'
    ? `删除 ${bulkConfirm.users.length} 个用户`
    : ''
  const deleteConfirmMatched = !deleteConfirmPhrase
    || isConfirmTextMatched(bulkConfirmText, deleteConfirmPhrase)

  const openBulkConfirm = (action) => {
    if (selectedUsers.length === 0) {
      showToast('请先选择要操作的用户', 'error')
      return
    }
    setBulkConfirmText('')
    setBulkConfirm({ action, users: selectedUsers })
  }

  const runBulkAction = async () => {
    if (!bulkConfirm) return
    if (bulkConfirm.action === 'delete' && !deleteConfirmMatched) {
      showToast(`请先输入「${deleteConfirmPhrase}」以确认`, 'error')
      return
    }
    setBulkSubmitting(true)
    try {
      // requestId is stable per confirmation so a double-click cannot run twice.
      const requestId = `bulk-${bulkConfirm.action}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const result = await bulkUserAction({
        action: bulkConfirm.action,
        userIds: bulkConfirm.users.map((u) => u._id),
        requestId
      })
      setBulkResult(result)
      setBulkConfirm(null)
      setSelectedIds(new Set())
      const summary = `成功 ${result.successCount}，跳过 ${result.skippedCount}，失败 ${result.failedCount}`
      showToast(summary, result.failedCount > 0 ? 'error' : 'success')
      fetchUsers()
    } catch (e) {
      showToast(e.errorMessage || '批量操作失败', 'error')
    } finally {
      setBulkSubmitting(false)
    }
  }

  const handleToggleStatus = async (user) => {
    const newStatus = user.status === 1 ? 0 : 1
    try {
      await updateUserStatus(user._id, { status: newStatus })
      setUsers((prev) => prev.map((u) => u._id === user._id ? { ...u, status: newStatus } : u))
    } catch (e) {
      showToast(e.errorMessage || '操作失败', 'error')
    }
  }

  const handleKick = (user) => {
    setConfirmModal({
      title: '确认踢出用户',
      message: `确认踢出 ${user.name}（${user.username}）下线？`,
      okText: '踢下线',
      onOk: async () => {
        setConfirmSubmitting(true)
        try {
          await kickUser(user._id)
          setConfirmModal(null)
          showToast('已踢出下线', 'success')
        } catch (e) {
          showToast(e.errorMessage || '操作失败', 'error')
        } finally {
          setConfirmSubmitting(false)
        }
      }
    })
  }

  const handleDelete = (user) => {
    setConfirmModal({
      title: '确认删除账号',
      message: `确认删除账号 ${user.name}（${user.username}）？此操作不可撤销。`,
      okText: '删除账号',
      onOk: async () => {
        setConfirmSubmitting(true)
        try {
          await deleteUser(user._id)
          setConfirmModal(null)
          showToast('账号已删除', 'success')
          clearSelection()
          fetchUsers()
        } catch (e) {
          showToast(e.errorMessage || '操作失败', 'error')
        } finally {
          setConfirmSubmitting(false)
        }
      }
    })
  }

  const handleRoleSubmit = async () => {
    if (!roleModal) return
    setSubmitting(true)
    try {
      await updateUserRole(roleModal.user._id, { role: newRole })
      setUsers((prev) => prev.map((u) => u._id === roleModal.user._id ? { ...u, role: newRole } : u))
      setRoleModal(null)
      showToast('角色已修改', 'success')
    } catch (e) {
      showToast(e.errorMessage || '操作失败', 'error')
    } finally {
      setSubmitting(false)
    }
  }

  const handlePwdSubmit = async () => {
    if (!pwdModal || !newPassword) return
    setSubmitting(true)
    try {
      await updateUserPassword(pwdModal.user._id, { password: newPassword })
      setPwdModal(null)
      setNewPassword('')
      showToast('密码已修改', 'success')
    } catch (e) {
      showToast(e.errorMessage || '操作失败', 'error')
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddSubmit = async () => {
    const { username, password, name, role } = addForm
    if (!username.trim() || !password.trim() || !name.trim()) {
      setAddError('用户名、密码、昵称不能为空')
      return
    }
    if (name.trim().length < 2 || name.trim().length > 12) {
      setAddError('昵称需 2-12 个字符')
      return
    }
    setAddSubmitting(true)
    setAddError('')
    try {
      await createUser({ username: username.trim(), password: password.trim(), name: name.trim(), role })
      setAddModal(false)
      fetchUsers()
      showToast('添加成功', 'success')
    } catch (e) {
      setAddError(e.errorMessage || '添加失败')
    } finally {
      setAddSubmitting(false)
    }
  }

  const handleFileChange = (e) => {
    const file = e.target.files[0]
    if (!file) return
    setBatchError('')
    const reader = new FileReader()
    reader.onload = (evt) => {
      const lines = evt.target.result.split('\n').filter((l) => l.trim())
      if (lines.length > 50) {
        setBatchError('超过 50 条限制，请减少后重新上传')
        e.target.value = ''
        return
      }
      const rows = lines.map((line) => {
        const parts = line.split(',').map((s) => s.trim())
        const role = ['admin', 'user'].includes(parts[3]) ? parts[3] : 'user'
        return { username: parts[0] || '', password: parts[1] || '', name: parts[2] || '', role }
      })
      setBatchRows(rows)
      setBatchPhase(1)
      e.target.value = ''
    }
    reader.readAsText(file)
  }

  const handleBatchSubmit = async () => {
    setBatchSubmitting(true)
    setBatchError('')
    try {
      const result = await batchCreateUsers({ users: batchRows })
      setBatchResult(result)
      setBatchPhase(2)
    } catch (e) {
      setBatchError(e.errorMessage || '导入失败')
    } finally {
      setBatchSubmitting(false)
    }
  }

  const handleBatchClose = () => {
    setBatchModal(false)
    if (batchPhase === 2) fetchUsers()
  }

  return (
    <div>
      <div className="flex justify-between items-center mb-4" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span style={{ color: '#725d42', fontWeight: 600 }}>
          共 {total} 个账号{totalPages > 1 ? ` · 第 ${page}/${totalPages} 页` : ''}
        </span>
        <div className="flex gap-8" style={{ flexWrap: 'wrap' }}>
          <Button
            size="small"
            type="primary"
            onClick={() => { setAddForm({ username: '', password: '', name: '', role: 'user' }); setAddError(''); setAddModal(true) }}
          >
            + 添加账号
          </Button>
          <Button
            size="small"
            onClick={() => { setBatchPhase(0); setBatchRows([]); setBatchError(''); setBatchResult(null); setBatchModal(true) }}
          >
            📥 批量导入
          </Button>
          <Button size="small" onClick={() => fetchUsers()} loading={loading}>刷新</Button>
        </div>
      </div>

      {/* Search / filter toolbar */}
      <div className="admin-users-toolbar">
        <div className="admin-users-toolbar-field" style={{ flex: 2, minWidth: 180 }}>
          <Input
            placeholder="按用户名搜索"
            value={searchKeyword}
            allowClear
            onChange={(e) => setSearchKeyword(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submitSearch() }}
          />
        </div>
        <div className="admin-users-toolbar-field" style={{ minWidth: 130 }}>
          <Select value={statusFilter} onChange={changeStatusFilter} options={STATUS_FILTER_OPTIONS} />
        </div>
        <div className="admin-users-toolbar-field" style={{ minWidth: 130 }}>
          <Select value={roleFilter} onChange={changeRoleFilter} options={ROLE_FILTER_OPTIONS} />
        </div>
        <Button size="small" type="primary" onClick={submitSearch} loading={loading}>搜索</Button>
        <Button size="small" onClick={clearFilters}>重置</Button>
        <div className="admin-users-toolbar-field" style={{ minWidth: 110 }}>
          <Select
            value={String(pageSize)}
            onChange={changePageSize}
            options={PAGE_SIZE_OPTIONS.map((size) => ({ key: String(size), label: `${size} 条/页` }))}
          />
        </div>
      </div>

      {/* Bulk action bar */}
      <div className="admin-users-bulkbar">
        <label className="admin-users-checkbox">
          <input
            type="checkbox"
            checked={allPageSelected}
            ref={(el) => { if (el) el.indeterminate = somePageSelected }}
            onChange={toggleSelectAll}
            disabled={selectableUsers.length === 0}
            aria-label="全选当前页可操作账号"
          />
          <span>全选本页</span>
        </label>
        <span style={{ fontSize: '0.8rem', opacity: 0.75 }}>
          已选 {selectedUsers.length} 个（管理员与自己不可选择）
        </span>
        <div className="flex gap-8" style={{ flexWrap: 'wrap', marginLeft: 'auto' }}>
          {BULK_ACTION_OPTIONS.map((option) => (
            <Button
              key={option.key}
              size="small"
              danger={option.danger}
              disabled={selectedUsers.length === 0}
              onClick={() => openBulkConfirm(option.key)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {users.length === 0 && !loading && (
          <div style={{ textAlign: 'center', color: '#9a835a', padding: 32 }}>没有符合条件的账号</div>
        )}
        {users.map((u) => {
          const isSelf = u.username === currentUsername
          const isProtected = isSelf || u.role === 'admin'
          return (
            <Card key={u._id} color={u.status === 0 ? 'brown' : u.role === 'admin' ? 'purple' : 'default'}>
              <div className="flex justify-between items-center" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div className="flex items-center" style={{ gap: 8, flex: 1, minWidth: 160 }}>
                  <input
                    type="checkbox"
                    className="admin-users-checkbox-input"
                    checked={selectedIds.has(u._id)}
                    disabled={isProtected}
                    onChange={() => toggleSelectOne(u._id)}
                    aria-label={`选择 ${u.name}`}
                  />
                  <div>
                    <span style={{ fontWeight: 600 }}>{u.name}</span>
                    <span style={{ opacity: 0.6, marginLeft: 8, fontSize: '0.85rem' }}>@{u.username}</span>
                    <span className={u.role === 'admin' ? 'badge-admin' : 'badge-player'} style={{ marginLeft: 8 }}>
                      {u.role === 'admin' ? '管理员' : '玩家'}
                    </span>
                    {u.status === 0 && (
                      <span className="badge-disabled" style={{ marginLeft: 6 }}>已禁用</span>
                    )}
                    {isSelf && (
                      <span className="badge-player" style={{ marginLeft: 6 }}>当前账号</span>
                    )}
                    <span
                      className={`admin-users-online${u.online ? ' online' : ''}`}
                      style={{ marginLeft: 6 }}
                      title={u.online ? '当前在线' : '当前离线'}
                    >
                      {u.online ? '● 在线' : '○ 离线'}
                    </span>
                  </div>
                </div>
                <div className="flex gap-8 items-center" style={{ flexWrap: 'wrap' }}>
                  <Switch
                    checked={u.status === 1}
                    checkedChildren="启用"
                    unCheckedChildren="禁用"
                    disabled={isSelf || u.role === 'admin'}
                    onChange={() => handleToggleStatus(u)}
                  />
                  <Button size="small" onClick={() => { setNewRole(u.role); setRoleModal({ user: u }) }}>
                    改角色
                  </Button>
                  <Button size="small" onClick={() => { setNewPassword(''); setPwdModal({ user: u }) }}>
                    改密码
                  </Button>
                  <Button size="small" danger disabled={isProtected} onClick={() => handleKick(u)}>
                    踢下线
                  </Button>
                  <Button size="small" danger disabled={isProtected} onClick={() => handleDelete(u)}>
                    删除
                  </Button>
                </div>
              </div>
            </Card>
          )
        })}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="admin-users-pagination">
          <Button size="small" disabled={page <= 1 || loading} onClick={() => goToPage(1)}>首页</Button>
          <Button size="small" disabled={page <= 1 || loading} onClick={() => goToPage(page - 1)}>上一页</Button>
          <span style={{ fontSize: '0.85rem', color: '#725d42' }}>{page} / {totalPages}</span>
          <Button size="small" disabled={page >= totalPages || loading} onClick={() => goToPage(page + 1)}>下一页</Button>
          <Button size="small" disabled={page >= totalPages || loading} onClick={() => goToPage(totalPages)}>末页</Button>
        </div>
      )}

      {/* Bulk confirmation */}
      <Modal
        open={!!bulkConfirm}
        title="确认批量操作"
        onClose={() => !bulkSubmitting && setBulkConfirm(null)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setBulkConfirm(null)} disabled={bulkSubmitting}>取消</Button>
            <Button
              type="primary"
              danger
              loading={bulkSubmitting}
              disabled={bulkSubmitting || (bulkConfirm?.action === 'delete' && !deleteConfirmMatched)}
              onClick={runBulkAction}
            >
              {BULK_ACTION_OPTIONS.find((o) => o.key === bulkConfirm?.action)?.confirmText || '确认'}
            </Button>
          </>
        )}
      >
        <div className="confirm-modal-message">
          <div>
            将对 <strong>{bulkConfirm?.users?.length || 0}</strong> 个账号执行「
            {BULK_ACTION_OPTIONS.find((o) => o.key === bulkConfirm?.action)?.label || ''}」：
          </div>
          <div style={{ marginTop: 8, fontSize: '0.85rem', maxHeight: 180, overflow: 'auto' }}>
            {(bulkConfirm?.users || []).map((u) => (
              <div key={u._id}>· {u.name}（@{u.username}）</div>
            ))}
          </div>
          {bulkConfirm?.action === 'delete' && (
            <>
              <div className="form-error" style={{ marginTop: 10 }}>
                删除不可恢复，正在参与进行中对局的账号会被跳过。
              </div>
              <div style={{ marginTop: 12 }}>
                <div className="form-label" style={{ marginBottom: 6 }}>
                  为防止误删，请输入下面这句话（空格可有可无）：
                </div>
                <div className="bulk-confirm-phrase">
                  <code>{deleteConfirmPhrase}</code>
                  <Button size="small" onClick={() => setBulkConfirmText(deleteConfirmPhrase)}>填入</Button>
                </div>
                <Input
                  allowClear
                  status={bulkConfirmText && !deleteConfirmMatched ? 'error' : undefined}
                  value={bulkConfirmText}
                  onChange={(e) => setBulkConfirmText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && deleteConfirmMatched && !bulkSubmitting) runBulkAction()
                  }}
                  placeholder={deleteConfirmPhrase}
                />
                {bulkConfirmText && !deleteConfirmMatched && (
                  <div className="form-error" style={{ marginTop: 6 }}>
                    内容不一致，请按上面的句子完整输入（空格不影响）
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </Modal>

      {/* Bulk results */}
      <Modal
        open={!!bulkResult}
        title="批量操作结果"
        onClose={() => setBulkResult(null)}
        typewriter={false}
        footer={<Button type="primary" onClick={() => setBulkResult(null)}>关闭</Button>}
      >
        <div style={{ maxHeight: 320, overflow: 'auto' }}>
          <div style={{ marginBottom: 8, color: '#725d42', fontSize: '0.9rem' }}>
            成功 {bulkResult?.successCount ?? 0} · 跳过 {bulkResult?.skippedCount ?? 0} · 失败 {bulkResult?.failedCount ?? 0}
            {bulkResult?.duplicateCount > 0 ? ` · 重复 ID ${bulkResult.duplicateCount} 个已合并` : ''}
          </div>
          {(bulkResult?.results || []).map((r) => (
            <div key={r.userId} style={{ fontSize: '0.85rem', padding: '4px 0', borderBottom: '1px dashed rgba(114,93,66,0.2)' }}>
              <span style={{ color: r.outcome === 'success' ? '#2e7d32' : r.outcome === 'failed' ? '#c0392b' : '#9a835a' }}>
                {r.outcome === 'success' ? '✔' : r.outcome === 'failed' ? '✖' : '•'}
              </span>{' '}
              {r.name || r.username || r.userId}
              {r.username ? `（@${r.username}）` : ''} — {r.message}
              {r.code ? <span style={{ opacity: 0.55 }}>（{r.code}）</span> : null}
            </div>
          ))}
        </div>
      </Modal>

      <Modal
        open={!!confirmModal}
        title={confirmModal?.title || '确认操作'}
        onClose={() => !confirmSubmitting && setConfirmModal(null)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setConfirmModal(null)} disabled={confirmSubmitting}>取消</Button>
            <Button type="primary" danger loading={confirmSubmitting} onClick={confirmModal?.onOk}>
              {confirmModal?.okText || '确认'}
            </Button>
          </>
        )}
      >
        <div className="confirm-modal-message">{confirmModal?.message}</div>
      </Modal>

      {/* 修改角色 Modal */}
      <Modal
        open={!!roleModal}
        title={`修改角色 — ${roleModal?.user?.name}`}
        onClose={() => setRoleModal(null)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setRoleModal(null)}>取消</Button>
            <Button type="primary" loading={submitting} onClick={handleRoleSubmit}>确认</Button>
          </>
        )}
      >
        <div style={{ padding: '8px 0' }}>
          <div className="form-label" style={{ marginBottom: 8 }}>新角色</div>
          <Select
            value={newRole}
            onChange={setNewRole}
            options={ROLE_OPTIONS}
          />
        </div>
      </Modal>

      {/* 修改密码 Modal */}
      <Modal
        open={!!pwdModal}
        title={`修改密码 — ${pwdModal?.user?.name}`}
        onClose={() => setPwdModal(null)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setPwdModal(null)}>取消</Button>
            <Button type="primary" loading={submitting} onClick={handlePwdSubmit}>确认</Button>
          </>
        )}
      >
        <div style={{ padding: '8px 0' }}>
          <div className="form-label" style={{ marginBottom: 8 }}>新密码</div>
          <Input
            type="password"
            placeholder="请输入新密码"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            allowClear
          />
        </div>
      </Modal>

      {/* 添加账号 Modal */}
      <Modal
        open={addModal}
        title="添加账号"
        onClose={() => setAddModal(false)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setAddModal(false)}>取消</Button>
            <Button type="primary" loading={addSubmitting} onClick={handleAddSubmit}>添加</Button>
          </>
        )}
      >
        <div style={{ padding: '8px 0', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div className="form-label">用户名 *</div>
            <Input
              placeholder="登录账号（唯一）"
              value={addForm.username}
              onChange={(e) => setAddForm((f) => ({ ...f, username: e.target.value }))}
              allowClear
            />
          </div>
          <div>
            <div className="form-label">密码 *</div>
            <Input
              type="password"
              placeholder="请输入密码"
              value={addForm.password}
              onChange={(e) => setAddForm((f) => ({ ...f, password: e.target.value }))}
              allowClear
            />
          </div>
          <div>
            <div className="form-label">昵称 *（2-12 字符）</div>
            <Input
              placeholder="显示名称"
              value={addForm.name}
              onChange={(e) => setAddForm((f) => ({ ...f, name: e.target.value }))}
              allowClear
            />
          </div>
          <div>
            <div className="form-label">角色</div>
            <Select
              value={addForm.role}
              onChange={(v) => setAddForm((f) => ({ ...f, role: v }))}
              options={ROLE_OPTIONS}
            />
          </div>
          {addError && <div className="form-error">{addError}</div>}
        </div>
      </Modal>

      {/* 批量导入 Modal */}
      <Modal
        open={batchModal}
        title="批量导入账号"
        onClose={handleBatchClose}
        typewriter={false}
        footer={(
          <>
            {batchPhase === 0 && <Button onClick={handleBatchClose}>取消</Button>}
            {batchPhase === 1 && (
              <>
                <Button onClick={() => setBatchPhase(0)}>返回</Button>
                <Button type="primary" loading={batchSubmitting} onClick={handleBatchSubmit}>确认导入</Button>
              </>
            )}
            {batchPhase === 2 && <Button type="primary" onClick={handleBatchClose}>关闭</Button>}
          </>
        )}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv"
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />

        {/* 阶段 0: 上传 */}
        {batchPhase === 0 && (
          <div style={{ padding: '8px 0' }}>
            <div style={{ fontSize: '0.875rem', color: '#725d42', marginBottom: 16, lineHeight: 1.8 }}>
              <strong>CSV 格式：</strong>用户名,密码,昵称,角色(可选)<br />
              角色可选值：<code>user</code> / <code>admin</code>，不填默认为 user<br />
              单次最多导入 <strong>50</strong> 条
            </div>
            <Button onClick={() => fileInputRef.current?.click()}>选择 CSV 文件</Button>
            {batchError && <div className="form-error" style={{ marginTop: 8 }}>{batchError}</div>}
          </div>
        )}

        {/* 阶段 1: 预览 */}
        {batchPhase === 1 && (
          <div style={{ padding: '8px 0' }}>
            <div style={{ marginBottom: 8, color: '#725d42', fontSize: '0.875rem' }}>
              共 <strong>{batchRows.length}</strong> 条记录，确认后开始导入
            </div>
            <div className="batch-table-wrapper" style={{ maxHeight: 300, overflowY: 'auto', border: '1px solid #e5d9c8', borderRadius: 6 }}>
              <table className="batch-table">
                <thead>
                  <tr>
                    <th>用户名</th>
                    <th>密码</th>
                    <th>昵称</th>
                    <th>角色</th>
                  </tr>
                </thead>
                <tbody>
                  {batchRows.map((row, i) => (
                    <tr key={i}>
                      <td>{row.username || <span className="form-error">（空）</span>}</td>
                      <td>{row.password ? '•'.repeat(Math.min(row.password.length, 8)) : <span className="form-error">（空）</span>}</td>
                      <td>{row.name || <span className="form-error">（空）</span>}</td>
                      <td>{row.role === 'admin' ? '管理员' : '普通玩家'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {batchError && <div className="form-error" style={{ marginTop: 8 }}>{batchError}</div>}
          </div>
        )}

        {/* 阶段 2: 结果 */}
        {batchPhase === 2 && batchResult && (
          <div style={{ padding: '8px 0' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12, fontSize: '0.875rem' }}>
              <div>✅ 成功创建：<strong>{batchResult.created.length}</strong> 个</div>
              <div>⏭️ 跳过（重复）：<strong>{batchResult.skipped.length}</strong> 个</div>
              <div>❌ 失败：<strong>{batchResult.errors.length}</strong> 个</div>
            </div>
            {batchResult.skipped.length > 0 && (
              <details style={{ marginBottom: 8, fontSize: '0.875rem' }}>
                <summary style={{ cursor: 'pointer', color: '#725d42', padding: '4px 0' }}>
                  查看跳过的用户（{batchResult.skipped.length} 个）
                </summary>
                <ul style={{ margin: '6px 0 0 16px', lineHeight: 1.8 }}>
                  {batchResult.skipped.map((s, i) => (
                    <li key={i}><code>{s.username}</code> — {s.reason}</li>
                  ))}
                </ul>
              </details>
            )}
            {batchResult.errors.length > 0 && (
              <details style={{ fontSize: '0.875rem' }}>
                <summary style={{ cursor: 'pointer', color: '#e05a5a', padding: '4px 0' }}>
                  查看失败的条目（{batchResult.errors.length} 个）
                </summary>
                <ul style={{ margin: '6px 0 0 16px', lineHeight: 1.8 }}>
                  {batchResult.errors.map((err, i) => (
                    <li key={i}><code>{err.username}</code> — {err.reason}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}

// ─── 系统配置 Tab ────────────────────────────────────────────────
function ConfigTab() {
  const { showToast } = useToast()
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  const fetchConfig = useCallback(async () => {
    setLoading(true)
    try {
      const data = await getSystemConfig()
      setConfig(data || {})
    } catch (e) {
      showToast(e.errorMessage || '获取配置失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => {
    const timer = setTimeout(() => fetchConfig(), 0)
    return () => clearTimeout(timer)
  }, [fetchConfig])

  const handleToggleRegistration = async (checked) => {
    setSaving(true)
    try {
      const data = await updateSystemConfig({ registrationOpen: checked })
      setConfig(data || { registrationOpen: checked })
      showToast('配置已保存', 'success')
    } catch (e) {
      showToast(e.errorMessage || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div style={{ color: '#9a835a', padding: 20 }}>加载中…</div>

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Card color="app-teal">
        <div className="flex justify-between items-center">
          <div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>开放注册</div>
            <div style={{ fontSize: '0.8rem', opacity: 0.7 }}>关闭后新用户无法注册账号</div>
          </div>
          <Switch
            checked={config?.registrationOpen !== false}
            loading={saving}
            checkedChildren="开放"
            unCheckedChildren="关闭"
            onChange={handleToggleRegistration}
          />
        </div>
      </Card>
    </div>
  )
}

// ─── 房间管理 Tab ────────────────────────────────────────────────
function RoomsTab() {
  const { showToast } = useToast()
  const [rooms, setRooms] = useState([])
  const [loading, setLoading] = useState(false)
  const [confirmModal, setConfirmModal] = useState(null)
  const [confirmSubmitting, setConfirmSubmitting] = useState(false)

  const fetchRooms = useCallback(async () => {
    setLoading(true)
    try {
      const data = await getRoomList()
      setRooms(data || [])
    } catch (e) {
      showToast(e.errorMessage || '获取房间列表失败', 'error')
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => {
    const timer = setTimeout(() => fetchRooms(), 0)
    return () => clearTimeout(timer)
  }, [fetchRooms])

  const handleClose = (room) => {
    setConfirmModal({
      title: '确认关闭房间',
      message: `确认关闭房间「${room.name}」？游戏将强制结束。`,
      okText: '关闭房间',
      onOk: async () => {
        setConfirmSubmitting(true)
        try {
          await adminCloseRoom(room._id)
          await fetchRooms()
          setConfirmModal(null)
          showToast('房间已关闭', 'success')
        } catch (e) {
          showToast(e.errorMessage || '操作失败', 'error')
        } finally {
          setConfirmSubmitting(false)
        }
      }
    })
  }

  const handleDelete = (room) => {
    setConfirmModal({
      title: '确认删除房间',
      message: `确认删除房间「${room.name}」？此操作不可恢复。`,
      okText: '删除房间',
      onOk: async () => {
        setConfirmSubmitting(true)
        try {
          await adminDeleteRoom(room._id)
          setRooms((prev) => prev.filter((r) => r._id !== room._id))
          setConfirmModal(null)
          showToast('房间已删除', 'success')
        } catch (e) {
          showToast(e.errorMessage || '操作失败', 'error')
        } finally {
          setConfirmSubmitting(false)
        }
      }
    })
  }

  return (
    <div>
      <div className="flex justify-between items-center mb-4">
        <span style={{ color: '#725d42', fontWeight: 600 }}>共 {rooms.length} 个房间</span>
        <Button size="small" onClick={fetchRooms} loading={loading}>刷新</Button>
      </div>
      {rooms.length === 0 && !loading && (
        <div style={{ color: '#9a835a', textAlign: 'center', padding: 40 }}>暂无房间</div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {rooms.map((room) => (
          <Card key={room._id} color={ROOM_STATUS_COLOR[room.status] || 'default'}>
            <div className="flex justify-between items-center" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 160 }}>
                <span style={{ fontWeight: 600 }}>{room.name}</span>
                <span style={{ marginLeft: 8, opacity: 0.6, fontSize: '0.85rem' }}>
                  {ROOM_STATUS_TEXT[room.status]} · 房主: {room.owner}
                </span>
                <span style={{ marginLeft: 8, fontSize: '0.8rem', opacity: 0.7 }}>
                  {room.seats?.filter((s) => s.player).length || 0}/{room.count} 人
                </span>
              </div>
              <div className="flex gap-8">
                {room.status !== 2 && (
                  <Button size="small" danger onClick={() => handleClose(room)}>关闭房间</Button>
                )}
                <Button size="small" danger onClick={() => handleDelete(room)}>删除</Button>
              </div>
            </div>
          </Card>
        ))}
      </div>

      <Modal
        open={!!confirmModal}
        title={confirmModal?.title || '确认操作'}
        onClose={() => !confirmSubmitting && setConfirmModal(null)}
        typewriter={false}
        footer={(
          <>
            <Button onClick={() => setConfirmModal(null)} disabled={confirmSubmitting}>取消</Button>
            <Button type="primary" danger loading={confirmSubmitting} onClick={confirmModal?.onOk}>
              {confirmModal?.okText || '确认'}
            </Button>
          </>
        )}
      >
        <div className="confirm-modal-message">{confirmModal?.message}</div>
      </Modal>
    </div>
  )
}

// ─── 主页面 ────────────────────────────────────────────────────
export default function AdminPage() {
  const navigate = useNavigate()
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)

  const tabs = [
    { key: 'users', label: '👥 用户管理', children: <UsersTab /> },
    { key: 'config', label: '⚙️ 系统配置', children: <ConfigTab /> },
    { key: 'rooms', label: '🏠 房间管理', children: <RoomsTab /> }
  ]

  return (
    <div className="page-wrapper" style={{ maxWidth: 960, margin: '0 auto' }}>
      <div className="page-header mb-4">
        <div className="page-title">🛡️ 管理后台</div>
        <div className="page-header-actions">
          <span style={{ color: '#725d42' }}>👤 {user?.name || user?.username}</span>
          <Button onClick={() => navigate('/')}>返回大厅</Button>
          <Button type="text" onClick={() => { logout(); navigate('/login') }}>退出</Button>
        </div>
      </div>
      <Divider />
      <div style={{ marginTop: 16 }}>
        <Tabs items={tabs} defaultActiveKey="users" />
      </div>
    </div>
  )
}
