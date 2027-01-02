import { useState } from 'react'
import { Alert, Badge, Button, DatePicker, Drawer, Dropdown, Empty, Modal, Tooltip } from 'antd'
import { BellOutlined, DownOutlined, RightOutlined } from '@ant-design/icons'
import type {
  DesktopNotificationItem,
  DesktopSnapshot,
  FileAttachment,
  TaskInboxDispositionAction,
  TaskInboxItem,
} from '@shared/types'
import { productText, ui } from '@shared/ui-language'

type InboxSnapshot = Pick<DesktopSnapshot, 'taskInbox' | 'notifications'>
type InboxArtifact = Pick<FileAttachment, 'id' | 'name'>

function extraNotifications(snapshot: InboxSnapshot): DesktopNotificationItem[] {
  const tasks = snapshot.taskInbox ?? []
  return snapshot.notifications.items.filter((notification) => !tasks.some((task) => {
    if (task.kind !== notification.kind || task.conversationId !== notification.conversationId) return false
    if (task.kind === 'approval') return task.approvalId === notification.approvalId
    return task.messageId === notification.messageId
  }))
}

export function taskInboxBadgeCount(snapshot: InboxSnapshot): number {
  return (snapshot.taskInbox?.length ?? 0) + extraNotifications(snapshot).length
}

export function TaskInboxButton({ snapshot, onClick }: { snapshot: InboxSnapshot; onClick: () => void }) {
  const count = taskInboxBadgeCount(snapshot)
  return (
    <Badge count={count} size="small" className="header-task-inbox-badge">
      <Tooltip title={ui("待我处理")}>
        <Button type="text" icon={<BellOutlined />} aria-label={ui("待我处理")} onClick={onClick} />
      </Tooltip>
    </Badge>
  )
}

export function TaskInbox({ snapshot, onClose, onOpen, onOpenNotification, onClear, onRespondApproval, onDisposition, onPreview }: {
  snapshot: InboxSnapshot
  onClose: () => void
  onOpen: (id: string) => void
  onOpenNotification: (id: string) => void
  onClear: () => void
  onRespondApproval: (id: string, decision: 'allow_once' | 'deny') => Promise<void>
  onDisposition: (id: string, action: TaskInboxDispositionAction) => Promise<void>
  onPreview: (item: TaskInboxItem, artifact: InboxArtifact) => void
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [customReminder, setCustomReminder] = useState<{ item: TaskInboxItem; at: Date | null }>()
  const tasks = snapshot.taskInbox ?? []
  const notifications = extraNotifications(snapshot)
  const sections = [
    { kind: 'approval', name: ui("等我决定") },
    { kind: 'failed', name: ui("需要恢复") },
    { kind: 'completed', name: ui("待验收") },
    { kind: 'collaboration', name: ui("其他通知") },
  ] as const

  const run = async (id: string, operation: () => Promise<void>) => {
    setBusyId(id)
    setErrors((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    try {
      await operation()
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause)
      setErrors((current) => ({ ...current, [id]: text }))
    } finally {
      setBusyId((current) => current === id ? null : current)
    }
  }

  const remind = (item: TaskInboxItem, key: string) => {
    if (key === 'custom') {
      setCustomReminder({ item, at: null })
      return
    }
    const at = new Date()
    if (key === '15m') at.setMinutes(at.getMinutes() + 15)
    else {
      at.setDate(at.getDate() + 1)
      at.setHours(9, 0, 0, 0)
    }
    void run(item.id, () => onDisposition(item.id, { action: 'remind', remindAt: at.toISOString() }))
  }

  const taskDetails = (item: TaskInboxItem) => {
    const busy = busyId === item.id
    return (
      <div className="task-inbox-details">
        {errors[item.id] && <Alert type="error" showIcon title={productText(errors[item.id])} />}
        {item.kind === 'approval' && item.approval && (
          <>
            <dl className="task-inbox-facts">
              <div><dt>{ui("工具")}</dt><dd>{item.approval.tool}</dd></div>
              <div><dt>{ui("影响范围")}</dt><dd>{productText(item.approval.detail || item.approval.reason || ui("未提供额外影响范围说明"))}</dd></div>
              <div><dt>{ui("有效期")}</dt><dd>{ui("未提供具体过期时间；以原任务的实时审批状态为准")}</dd></div>
            </dl>
            <pre className="task-inbox-arguments">{JSON.stringify(item.approval.args, null, 2)}</pre>
            <div className="task-inbox-actions">
              <Button size="small" danger disabled={busy} onClick={() => void run(item.id, () => onRespondApproval(item.approval!.id, 'deny'))}>{ui("拒绝")}</Button>
              <Button size="small" type="primary" loading={busy} onClick={() => void run(item.id, () => onRespondApproval(item.approval!.id, 'allow_once'))}>{ui("仅允许本次")}</Button>
              <Button size="small" type="text" disabled={busy} onClick={() => onOpen(item.id)}>{ui("前往原会话")}</Button>
            </div>
          </>
        )}
        {item.kind !== 'approval' && (
          <>
            {item.resultText && <pre className="task-inbox-result">{productText(item.resultText)}</pre>}
            {item.kind === 'failed' && <p className="task-inbox-hint">{ui("可前往原会话查看失败记录和该任务实际提供的恢复入口。")}</p>}
            {!!item.artifacts?.length && (
              <div className="task-inbox-artifacts" aria-label={ui("任务成果")}>
                {item.artifacts.map((artifact) => (
                  <Button size="small" key={artifact.id} onClick={() => onPreview(item, artifact)}>{ui`预览 ${artifact.name}`}</Button>
                ))}
              </div>
            )}
            <div className="task-inbox-actions">
              <Button size="small" type="primary" loading={busy} onClick={() => void run(item.id, () => onDisposition(item.id, { action: 'handle' }))}>{ui("标记已处理")}</Button>
              <Dropdown menu={{ items: [
                { key: '15m', label: ui("15 分钟后") },
                { key: 'tomorrow', label: ui("明早 9 点") },
                { key: 'custom', label: ui("自定义时间…") },
              ], onClick: ({ key }) => remind(item, key) }} trigger={['click']} disabled={busy}>
                <Button size="small">{ui("稍后提醒")}</Button>
              </Dropdown>
              <Button size="small" type="text" disabled={busy} onClick={() => onOpen(item.id)}>{ui("前往原会话")}</Button>
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <>
      <Drawer open title={ui("待我处理")} onClose={onClose} size={440} className="task-inbox-drawer"
        extra={(snapshot.notifications.unreadCount > 0 || tasks.some((item) => item.kind !== 'approval')) &&
          <Button type="text" onClick={onClear}>{ui("通知全部已读")}</Button>}>
        <p className="task-inbox-summary">{ui("角标与下方列表显示同一组待处理事项。已读只清除通知，不会完成审批或验收。")}</p>
        {!tasks.length && !notifications.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={ui("没有待处理的任务")} />}
        {sections.map(({ kind, name }) => {
          const matches: (TaskInboxItem | DesktopNotificationItem)[] = [
            ...tasks.filter((item) => item.kind === kind),
            ...notifications.filter((item) => item.kind === kind),
          ].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          if (!matches.length) return null
          return (
            <section className="task-inbox-group" key={kind} data-kind={kind}>
              <h3>{name} <span>{matches.length}</span></h3>
              <ul>
                {matches.map((item) => {
                  const task = 'workspaceName' in item
                  const expanded = expandedId === item.id
                  return (
                    <li className="task-inbox-entry" key={item.id}>
                      <button type="button" className="task-inbox-item" data-target={item.approvalId ?? item.messageId ?? item.conversationId}
                        aria-expanded={task ? expanded : undefined}
                        onClick={() => task ? setExpandedId(expanded ? null : item.id) : onOpenNotification(item.id)}>
                        <span>
                          <strong>{item.title}</strong>
                          <small>{task
                            ? [item.workspaceName, productText(item.detail ?? '').slice(0, 160)].filter(Boolean).join(' · ')
                            : productText(item.body)}</small>
                          {task && <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>}
                        </span>
                        {task ? <DownOutlined aria-hidden="true" /> : <RightOutlined aria-hidden="true" />}
                      </button>
                      {task && expanded && taskDetails(item)}
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </Drawer>
      <Modal open={Boolean(customReminder)} title={ui("自定义提醒时间")} okText={ui("设置提醒")} cancelText={ui("取消")}
        onCancel={() => setCustomReminder(undefined)} okButtonProps={{ disabled: !customReminder?.at }}
        onOk={() => {
          if (!customReminder?.at) return
          const { item, at } = customReminder
          setCustomReminder(undefined)
          void run(item.id, () => onDisposition(item.id, { action: 'remind', remindAt: at.toISOString() }))
        }}>
        <DatePicker showTime className="task-inbox-custom-reminder" onChange={(value) => {
          setCustomReminder((current) => current ? { ...current, at: value ? value.toDate() : null } : current)
        }} />
      </Modal>
    </>
  )
}
