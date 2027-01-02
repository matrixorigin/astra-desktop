import { memo, useMemo, type KeyboardEvent, type ReactNode } from 'react'
import { Button, Tooltip } from 'antd'
import { ArrowDownOutlined, ArrowRightOutlined, ArrowUpOutlined, CloseOutlined, CopyOutlined, EditOutlined, FileTextOutlined, RollbackOutlined } from '@ant-design/icons'
import { ui } from '@shared/ui-language'
import type { ChatMessage, Conversation } from '@shared/types'
import { hasUsableTimeline, timelineText } from '@shared/turn-timeline'
import type { LinkAction, LinkActionContext } from './links'
import { MessageReferences, MessageView, type MessageTimelinePart } from './ChatContent'
import { buildTaskRecaps } from './task-recap'
import { TaskRecapCard } from './TaskRecapCard'
import { SideTaskContextCard } from './SideTaskContextCard'

function QueuedMessageView({
  message,
  submittingFirst = false,
  onEdit,
  onCopy,
  onCancel,
  onRecall,
}: {
  message: ChatMessage
  submittingFirst?: boolean
  onEdit: () => void
  onCopy: () => void
  onCancel: () => void
  onRecall?: () => void
}) {
  const label = message.interjection === true ? ui("插话") : submittingFirst ? ui("正在发送") : ui("等待发送")
  return (
    <article className="queued-message" aria-label={message.interjection === true ? ui("排队插话") : ui("排队消息")}>
      <div className="queued-message-meta">
        <span className="queued-message-label"><ArrowRightOutlined />{label}</span>
        <div className="queued-message-actions">
          <Tooltip title={ui`编辑${label}`}><Button type="text" size="small" icon={<EditOutlined />} aria-label={ui`编辑${label}`} onClick={onEdit} /></Tooltip>
          <Tooltip title={ui`复制${label}`}><Button type="text" size="small" icon={<CopyOutlined />} aria-label={ui`复制${label}`} onClick={onCopy} /></Tooltip>
          {onRecall && <Tooltip title={ui("撤回到草稿")}><Button type="text" size="small" icon={<RollbackOutlined />}
            aria-label={ui("撤回到草稿")} onClick={onRecall} /></Tooltip>}
          <Tooltip title={ui`取消${label}`}><Button type="text" size="small" icon={<CloseOutlined />} aria-label={ui`取消${label}`} onClick={onCancel} /></Tooltip>
        </div>
      </div>
      <MessageReferences references={message.conversationReferences} />
      {message.text && <div className="queued-message-text">{message.text}</div>}
      {Boolean(message.attachments?.length) && (
        <div className="queued-message-files">
          {(message.attachments || []).map((attachment) => <span key={attachment.id}><FileTextOutlined />{attachment.name}</span>)}
        </div>
      )}
    </article>
  )
}

function onPageButtonKeyDown(event: KeyboardEvent<HTMLElement>, activate: () => void) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  if (!event.repeat) activate()
}

export const MessageList = memo(function MessageList({
  conversation,
  start,
  end,
  onLoadEarlier,
  onLoadLater,
  onOpenLink,
  onOpenDocument,
  baseDirectory,
  onLinkAction,
  subagents,
  onEditMessage,
  onRegenerateMessage,
  onDiffCommentDraft,
  onQuoteReply,
  onRevealQuote,
  onRevealDiff,
  onRevealCheck,
  onPreviewTaskArtifact,
  onBranchMessage,
  onBookmarkMessage,
  bookmarkedIds,
  canRetry,
  submittingFirstId,
  onEditQueued,
  onCopyQueued,
  onCancelQueued,
  onRecallQueued,
}: {
  conversation: Conversation
  start: number
  end: number
  onLoadEarlier: () => void
  onLoadLater: () => void
  onOpenLink: (href: string, baseDirectory?: string) => void
  onOpenDocument: (path: string) => void
  baseDirectory: string
  onLinkAction: (action: LinkAction, context: LinkActionContext) => void
  subagents?: Conversation[]
  onEditMessage: (message: ChatMessage) => void
  bookmarkedIds?: ReadonlySet<string>
  onBookmarkMessage?: (messageId: string, saved: boolean) => void
  onDiffCommentDraft?: (text: string) => void
  onQuoteReply?: (messageId: string, text: string) => boolean
  onRevealQuote?: (messageId: string) => void
  onRevealDiff?: (id: string) => void
  onRevealCheck?: (id: string, stepId: string) => void
  onPreviewTaskArtifact?: (id: string, fileId: string) => void
  onRegenerateMessage: (message: ChatMessage) => void
  onBranchMessage: (message: ChatMessage) => void
  canRetry: boolean
  submittingFirstId?: string
  onEditQueued: (conversationId: string, message: ChatMessage) => void
  onCopyQueued: (message: ChatMessage) => void
  onCancelQueued: (conversationId: string, messageId: string) => void
  onRecallQueued?: (messageId: string) => void
}) {
  const messages = conversation.messages
  const recaps = useMemo(() => buildTaskRecaps(messages), [messages])
  const visibleMessages = useMemo(() => messages.slice(start, end), [messages, start, end])
  const renderMessage = (item: ChatMessage, recapCard: ReactNode, key: string, timelinePart?: MessageTimelinePart, anchor = true) => (
    <MessageView
      key={key}
      message={item}
      recapCard={recapCard}
      timelinePart={timelinePart}
      anchor={anchor}
      onOpenLink={onOpenLink}
      onOpenDocument={onOpenDocument}
      baseDirectory={baseDirectory}
      onLinkAction={onLinkAction}
      subagents={subagents}
      conversationId={conversation.id}
      onEditMessage={onEditMessage}
      onRegenerateMessage={onRegenerateMessage}
      onBookmarkMessage={onBookmarkMessage}
      bookmarked={bookmarkedIds?.has(item.id)}
      onDiffCommentDraft={onDiffCommentDraft}
      onQuoteReply={onQuoteReply}
      onRevealQuote={onRevealQuote}
      onRevealDiff={onRevealDiff}
      onBranchMessage={onBranchMessage}
      canRetry={canRetry}
    />
  )
  const renderedInterjections = new Set(visibleMessages.flatMap((item) => item.role === 'assistant' && hasUsableTimeline(item)
    ? item.timeline!.fragments.flatMap((fragment) => fragment.kind === 'interjection' ? [fragment.messageId] : [])
    : []))
  return (
    <>
      <SideTaskContextCard conversation={conversation} />
      {start > 0 && (
        <div className="message-list-load-earlier">
          <Button
            type="text"
            icon={<ArrowUpOutlined />}
            onClick={onLoadEarlier}
            onKeyDown={(event) => onPageButtonKeyDown(event, onLoadEarlier)}
            aria-label={ui("加载更早消息")}
          >
            {ui`加载更早消息（还有 ${start} 条）`}
          </Button>
        </div>
      )}
      {visibleMessages.map((item) => {
        if (item.role === 'user' && item.status === 'queued') {
          return (
            <QueuedMessageView
              key={item.id}
              message={item}
              submittingFirst={item.id === submittingFirstId}
              onEdit={() => onEditQueued(conversation.id, item)}
              onCopy={() => onCopyQueued(item)}
              onCancel={() => onCancelQueued(conversation.id, item.id)}
              onRecall={!item.collaborationTaskId && onRecallQueued && item.id !== submittingFirstId ? () => onRecallQueued(item.id) : undefined}
            />
          )
        }
        if (item.role === 'user' && renderedInterjections.has(item.id)) return null
        const recap = recaps.get(item.id)
        const recapCard = recap && onRevealDiff && onRevealCheck && onPreviewTaskArtifact ? (
          <TaskRecapCard recap={recap} onDiff={item.id === recap.sourceId ? undefined : onRevealDiff} onCheck={onRevealCheck} onArtifact={onPreviewTaskArtifact} />
        ) : undefined
        if (item.role === 'assistant' && hasUsableTimeline(item)) {
          const timeline = item.timeline!
          const outcomeFragmentId = timeline.finalFragmentId
            ?? (item.status !== 'streaming' ? timeline.fragments.at(-1)?.id : undefined)
          return (
            <div className="turn-timeline" key={item.id} id={`message-${item.id}`} data-message-id={item.id}>
              {timeline.fragments.map((fragment) => {
                if (fragment.kind === 'interjection') {
                  const interjection = messages.find((message) => message.id === fragment.messageId && message.role === 'user')
                  return interjection ? renderMessage(interjection, undefined, fragment.id) : null
                }
                if (fragment.kind === 'steps') {
                  const stepIds = new Set(fragment.stepIds)
                  const steps = (item.steps ?? []).filter((step) => stepIds.has(step.id))
                  if (!steps.length) return null
                  const outcome = outcomeFragmentId === fragment.id
                  return renderMessage(item, outcome ? recapCard : undefined, fragment.id, { id: fragment.id, kind: 'steps', steps, outcome }, false)
                }
                const text = timelineText(item, fragment)
                if (text === undefined) return null
                const outcome = outcomeFragmentId === fragment.id
                return renderMessage(item, outcome ? recapCard : undefined, fragment.id, { id: fragment.id, kind: 'text', text, outcome }, false)
              })}
            </div>
          )
        }
        return renderMessage(item, recapCard, item.id)
      })}
      {end < messages.length && (
        <div className="message-list-load-later">
          <Button
            type="text"
            icon={<ArrowDownOutlined />}
            onClick={onLoadLater}
            onKeyDown={(event) => onPageButtonKeyDown(event, onLoadLater)}
          >
            {ui("加载较新的消息")}
          </Button>
        </div>
      )}
    </>
  )
})
