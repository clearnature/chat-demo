import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useEffect, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCheckedOutline14,
  IconCloseFill14,
  IconLinkOutline16,
  IconRightUpOutline14,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconThinkOutline16,
} from '../base/icons.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import {
  getAreaTitle,
  isDeepSearchKind,
  isImageSearchKind,
  type FindStep,
  type OpenStep,
  type PageItem,
  type ReadLinkStep,
  type ReplyView,
  type SearchStep,
  type Source,
  type Step,
} from '../../services/chat/view.js'
import { Tooltip } from '../base/Tooltip.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { SandboxCard } from './SandboxCard.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { useArtifactCanvas } from '../artifact/canvasState.js'
import { useChatStore, sendMessage } from '../../services/chat/store.js'
import { setDraftText } from '../../services/chat/drafts.js'
import { showToast } from '../base/toastState.js'
import { approveResearchPlan } from '../../services/chat/tools.js'
import styles from './ReplyArea.module.css'
import './thinking.markdown.css'

/** 进行中时每秒刷新，用于思考用时与搜索词轮播 */
const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * 思考与工具步骤的时间线：
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒））；
 * 未开启时只有工具步骤（如普通搜索的「已阅读 N 个网页」）。
 */
export const ReplyArea = memo(function ReplyArea({
  message,
  view,
  streaming,
  hasResponse,
}: {
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  hasResponse: boolean
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const titleActive = streaming && !hasResponse
  useTicker(titleActive, 1000)
  if (view.steps.length === 0 && !(message.thinking && streaming)) {
    return null
  }
  // 未记录请求开关时，按是否有思考内容显示标题。
  const thinking = message.thinking ?? view.steps.some((step) => step.type === 'thinking')
  const title = thinking ? getAreaTitle(view, streaming, Date.now(), hasResponse) : null
  const stopped = !streaming && !hasResponse
  // 兜底：模型只输出文字声称“已渲染”，但本轮没有画布产物 → 给出画布入口
  const hasSandbox = view.steps.some((step) => step.type === 'sandbox')
  const claimText = view.answer?.text ?? ''
  const planOnlyStep = view.steps.find(
    (step): step is SearchStep => step.type === 'search' && step.planOnly === true
  )
  const missingCanvas =
    !streaming && !hasSandbox && /(已渲染|已生成页面|渲染出来|画布|Canvas)/.test(claimText)
  // 工具执行了但模型没有给文字总结（例如轮次预算耗尽）：给出可读提示，避免“只有思考没有输出”
  const sandboxWithoutAnswer = !streaming && hasSandbox && !view.answer?.text
  return (
    <div className={styles.area}>
      {title ? (
        <div className={styles.title} onClick={() => setOpen((value) => !value)}>
          <span className={clsx(styles.titleIcon, stopped && styles.stoppedIcon)}>
            <IconThinkOutline16 />
          </span>
          <span className={clsx(styles.titleText, titleActive && styles.shimmer)}>{title}</span>
          {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </div>
      ) : null}
      {planOnlyStep ? (
        <ResearchPlanConfirm
          question={planOnlyStep.queries[0] ?? ''}
          plans={planOnlyStep.plan ?? []}
          queries={planOnlyStep.researchQueries ?? []}
        />
      ) : null}
      {open || !title ? (
        <div className={styles.steps}>
          {view.steps.map((step, index) =>
            step.type === 'search' && step.planOnly ? null : (
              <StepItem
                key={stepKey(step, index)}
                step={step}
                message={message}
                sources={view.sources}
                streaming={streaming}
                isLast={index === view.steps.length - 1}
              />
            )
          )}
        </div>
      ) : null}
      {sandboxWithoutAnswer ? (
        <div className={styles.canvasHint}>
          <span>{t('sandboxOnlyResult')}</span>
        </div>
      ) : null}
      {missingCanvas ? (
        <div className={styles.canvasHint}>
          <span>{t('canvasHintText')}</span>
          <button
            type="button"
            className={styles.canvasHintButton}
            onClick={() => useArtifactCanvas.getState().openBlank()}
          >
            {t('topOpenCanvas')}
          </button>
        </div>
      ) : null}
    </div>
  )
})

/** 用户确认计划后：签发令牌、把计划与检索词发给模型执行 */
const confirmResearch = (question: string, plans: string[], queries: string[]): boolean => {
  const activeId = useChatStore.getState().activeId
  approveResearchPlan(question, plans)
  const text = `请按以下研究计划执行 retrieve_info：调用工具时原样传入 plan 与 queries 参数，执行检索并给出分步报告。\n研究问题：${question}\nplan：${JSON.stringify(plans)}\nqueries：${JSON.stringify(queries)}`
  setDraftText(activeId, text)
  if (sendMessage(activeId)) {
    return true
  }
  showToast({ key: 'planSendBusy', type: 'error' })
  return false
}

/** 折叠区外的研究计划确认卡片：不展开思考过程也能看到 */
const ResearchPlanConfirm = ({
  question,
  plans,
  queries,
}: {
  question: string
  plans: string[]
  queries: string[]
}) => {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [planDraft, setPlanDraft] = useState(() => plans.join('\n'))
  const [queriesDraft, setQueriesDraft] = useState(() => queries.join('\n'))

  if (editing) {
    return (
      <div className={styles.planEditor}>
        <div className={styles.planTitle}>{t('retrievePlanTitle')}</div>
        <label className={styles.planLabel}>
          {t('retrievePlanQuestions')}
          <textarea
            className={styles.planTextarea}
            value={planDraft}
            onChange={(event) => setPlanDraft(event.target.value)}
          />
        </label>
        <label className={styles.planLabel}>
          {t('retrievePlanQueries')}
          <textarea
            className={styles.planTextarea}
            value={queriesDraft}
            onChange={(event) => setQueriesDraft(event.target.value)}
          />
        </label>
        <div className={styles.planActions}>
          <button type="button" className={styles.planCancel} onClick={() => setEditing(false)}>
            {t('cancel')}
          </button>
          <button
            type="button"
            className={styles.planStart}
            onClick={() => {
              const nextPlans = planDraft.split('\n').map((line) => line.trim()).filter(Boolean)
              const nextQueries = queriesDraft.split('\n').map((line) => line.trim()).filter(Boolean)
              if (confirmResearch(question, nextPlans, nextQueries)) {
                setEditing(false)
              }
            }}
          >
            {t('retrievePlanStart')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.planCard}>
      <div className={styles.planConfirmTitle}>{t('retrievePlanPending')}</div>
      {plans.length > 0 ? (
        <ol className={styles.planConfirmList}>
          {plans.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ol>
      ) : null}
      {queries.length > 0 ? (
        <div className={styles.planConfirmQueries}>
          {t('retrievePlanQueriesLabel')}：{queries.join(' / ')}
        </div>
      ) : null}
      <div className={styles.planConfirmActions}>
        <button type="button" className={styles.planButton} onClick={() => setEditing(true)}>
          {t('retrievePlanEdit')}
        </button>
        <button
          type="button"
          className={styles.planStart}
          onClick={() => confirmResearch(question, plans, queries)}
        >
          {t('retrievePlanStartResearch')}
        </button>
      </div>
    </div>
  )
}

const stepKey = (step: Step, index: number) =>
  step.type === 'thinking' || step.type === 'text' || step.type === 'search' || step.type === 'sandbox'
    ? step.key
    : `${step.type}-${index}`

const StepItem = ({
  step,
  message,
  sources,
  streaming,
  isLast,
}: {
  step: Step
  message: AssistantMessage
  sources: Source[]
  streaming: boolean
  isLast: boolean
}) => {
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const thinking =
        streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      return (
        <ContentItem isLast={isLast} active={thinking}>
          <Markdown
            content={step.blocks.map((block) => block.thinking).join('')}
            loading={thinking}
            cacheKey={`${message.id}-${step.key}`}
            disableLink
          />
        </ContentItem>
      )
    }
    case 'text':
      return (
        <ContentItem isLast={isLast} active={false}>
          <Markdown
            content={step.markdown}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink={false}
            sources={sources}
          />
        </ContentItem>
      )
    case 'search':
      return <SearchRow step={step} message={message} streaming={streaming} isLast={isLast} />
    case 'open':
      return <OpenRow step={step} sources={sources} isLast={isLast} />
    case 'find':
      return <FindRow step={step} isLast={isLast} />
    case 'read_link':
      return <ReadLinkRow step={step} isLast={isLast} />
    case 'sandbox':
      return (
        <ContentItem isLast={isLast} active={step.part.status === 'running'}>
          <SandboxCard part={step.part} />
        </ContentItem>
      )
    default:
      return null
  }
}

/** 思考或过程性文字：左侧圆点 + 竖线，小号 markdown */
const ContentItem = ({
  children,
  active,
  isLast,
}: {
  children: ReactNode
  active: boolean
  isLast: boolean
}) => (
  <div className={clsx(styles.content, 'ds-think-content', isLast && styles.lastItem)}>
    <span className={styles.dot}>
      <span className={clsx(styles.dotInner, !active && styles.inactive)} />
    </span>
    {children}
  </div>
)

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果 */
const SearchRow = ({
  step,
  message,
  streaming,
  isLast,
}: {
  step: SearchStep
  message: AssistantMessage
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const [planOpen, setPlanOpen] = useState(false)
  const [planDraft, setPlanDraft] = useState('')
  const [queriesDraft, setQueriesDraft] = useState('')
  const wip = step.status === 'wip'
  const tick = useTicker(wip && step.queries.length > 1, 2000)
  const count = step.results.length
  const clickable = !wip && count > 0
  const panelEntry = `${message.id}-search-${step.key}`
  const failed = step.status === 'failed'
  const interrupted = failed && !streaming && message.status === 'stopped'
  const isRetrieve = step.sourceTool === 'retrieve_info'
  const planOnly = isRetrieve && step.planOnly === true
  const startResearch = (plans: string[], queries: string[]) => {
    const question = step.queries[0] ?? ''
    const activeId = useChatStore.getState().activeId
    approveResearchPlan(question, plans)
    const text = `请按以下研究计划执行 retrieve_info：调用工具时原样传入 plan 与 queries 参数，执行检索并给出分步报告。\n研究问题：${question}\nplan：${JSON.stringify(plans)}\nqueries：${JSON.stringify(queries)}`
    setDraftText(activeId, text)
    if (!sendMessage(activeId)) {
      showToast({ key: 'planSendBusy', type: 'error' })
    }
  }

  let body: ReactNode
  if (planOnly) {
    const plans = step.plan ?? []
    const queries = step.researchQueries ?? []
    body = (
      <div className={styles.planConfirm}>
        <div className={styles.planConfirmTitle}>{t('retrievePlanPending')}</div>
        {plans.length > 0 ? (
          <ol className={styles.planConfirmList}>
            {plans.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ol>
        ) : null}
        {queries.length > 0 ? (
          <div className={styles.planConfirmQueries}>
            {t('retrievePlanQueriesLabel')}：{queries.join(' / ')}
          </div>
        ) : null}
        <div className={styles.planConfirmActions}>
          <button
            type="button"
            className={styles.planButton}
            onClick={(event) => {
              event.stopPropagation()
              setPlanDraft(plans.join('\n'))
              setQueriesDraft(queries.join('\n'))
              setPlanOpen(true)
            }}
          >
            {t('retrievePlanEdit')}
          </button>
          <button
            type="button"
            className={styles.planStart}
            onClick={(event) => {
              event.stopPropagation()
              startResearch(plans, queries)
            }}
          >
            {t('retrievePlanStartResearch')}
          </button>
        </div>
      </div>
    )
  } else if (wip) {
    body =
      step.queries.length > 0 ? (
        <>
          <span className={styles.prefix}>
            {t(isRetrieve ? 'toolRetrieveIntro' : 'toolSearchIntro')}
          </span>
          <span className={styles.query} key={tick}>
            {step.queries[tick % step.queries.length]}
          </span>
        </>
      ) : (
        <span>
          {t(
            isRetrieve
              ? 'retrieveSearching'
              : isImageSearchKind(step.kind)
                ? 'imageSearching'
                : 'messageSearching'
          )}
        </span>
      )
  } else if (interrupted) {
    body = <span>{t(isRetrieve ? 'retrieveStopped' : 'searchStopped')}</span>
  } else if (failed) {
    body = <span>{t(isRetrieve ? 'retrieveFail' : 'toolSearchFail')}</span>
  } else if (count === 0) {
    body = (
      <span>
        {t(
          isRetrieve
            ? 'retrieveNoResult'
            : isDeepSearchKind(step.kind)
              ? 'toolSearchNoResult'
              : 'messageSearchNoResult'
        )}
      </span>
    )
  } else {
    const text = isRetrieve
      ? t(count === 1 ? 'retrieveResult1' : 'retrieveResults', { count })
      : t(
          isDeepSearchKind(step.kind)
            ? count === 1
              ? 'toolSearch1Result'
              : 'toolSearchResults'
            : count === 1
              ? 'messageSearchResult'
              : 'messageSearchResults',
          { count }
        )
    body = (
      <>
        <span className={styles.summary}>{text}</span>
        {isRetrieve && step.stats ? (
          <span className={styles.retrieveMeta}>
            {t('retrieveMeta', {
              steps: step.plan?.length ?? 0,
              rounds: step.rounds ?? 1,
              pages: step.stats.pages,
            })}
          </span>
        ) : null}
        {isRetrieve && step.plan && step.plan.length > 0 ? (
          <button
            type="button"
            className={styles.planButton}
            onClick={(event) => {
              event.stopPropagation()
              setPlanDraft(step.plan?.join('\n') ?? '')
              setQueriesDraft((step.researchQueries ?? []).join('\n'))
              setPlanOpen((value) => !value)
            }}
          >
            {t('retrievePlan')}
          </button>
        ) : null}
        <SiteThumbnails sources={step.results} />
      </>
    )
  }
  return (
    <>
      <div
        className={clsx(
          styles.row,
          !isLast && styles.withLine,
          clickable && styles.clickable,
          entry === panelEntry && styles.active
        )}
        onClick={clickable ? () => toggleSearchPanel(panelEntry, step.results) : undefined}
      >
        <span className={styles.rowIcon}>
          {failed ? <IconSearchWarningOutline16 /> : <IconSearchOutline16 />}
        </span>
        {body}
      </div>
      {isRetrieve && planOpen ? (
        <div className={styles.planEditor} onClick={(event) => event.stopPropagation()}>
          <div className={styles.planTitle}>{t('retrievePlanTitle')}</div>
          <label className={styles.planLabel}>
            {t('retrievePlanQuestions')}
            <textarea
              className={styles.planTextarea}
              value={planDraft}
              onChange={(event) => setPlanDraft(event.target.value)}
            />
          </label>
          <label className={styles.planLabel}>
            {t('retrievePlanQueries')}
            <textarea
              className={styles.planTextarea}
              value={queriesDraft}
              onChange={(event) => setQueriesDraft(event.target.value)}
            />
          </label>
          <div className={styles.planActions}>
            <button type="button" className={styles.planCancel} onClick={() => setPlanOpen(false)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className={styles.planStart}
              onClick={() => {
                const question = step.queries[0] ?? ''
                const plans = planDraft.split('\n').map((line) => line.trim()).filter(Boolean)
                const queries = queriesDraft.split('\n').map((line) => line.trim()).filter(Boolean)
                const activeId = useChatStore.getState().activeId
                approveResearchPlan(question, plans)
                const text = `请重新执行 retrieve_info 深度研究，并在调用工具时原样传入下面的 plan 与 queries 参数。\n研究问题：${question}\nplan：${JSON.stringify(plans)}\nqueries：${JSON.stringify(queries)}`
                setDraftText(activeId, text)
                if (sendMessage(activeId)) {
                  setPlanOpen(false)
                } else {
                  // 当前回复仍在生成：计划已写入输入框，结束后可再次点击发送
                  showToast({ key: 'planSendBusy', type: 'error' })
                }
              }}
            >
              {t('retrievePlanStart')}
            </button>
          </div>
        </div>
      ) : null}
    </>
  )
}

/** 工具行外壳：左侧图标，右侧可换行的内容 */
const ToolRow = ({
  icon,
  children,
  isLast,
}: {
  icon: ReactNode
  children: ReactNode
  isLast: boolean
}) => (
  <div className={clsx(styles.tool, !isLast && styles.withLine)}>
    <span className={clsx(styles.rowIcon, styles.toolIcon)}>{icon}</span>
    <div className={styles.toolBody}>{children}</div>
  </div>
)

const PageLink = ({ page, failedTip }: { page: PageItem; failedTip?: string }) => (
  <span
    className={clsx(
      styles.page,
      page.status === 'failed' || !page.url ? styles.pageFailed : styles.pageDone
    )}
  >
    {page.status === 'failed' ? (
      <Tooltip content={failedTip}>
        <span className={styles.pageText}>{page.title}</span>
      </Tooltip>
    ) : (
      <a className={styles.pageText} href={page.url} target="_blank" rel="noreferrer">
        {page.title}
      </a>
    )}
    <span className={styles.pageIcon}>
      <IconRightUpOutline14 />
    </span>
  </span>
)

/** 边想边搜打开的网页：「浏览 N 个页面」+ 最多 5 个页面 */
const OpenRow = ({
  step,
  sources,
  isLast,
}: {
  step: OpenStep
  sources: Source[]
  isLast: boolean
}) => {
  const t = useTranslate()
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  const intro = t(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count })
  const panelEntry = `open-${step.pages[0]?.id}`
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolOpenFail')
      ) : (
        <>
          <span className={styles.intro}>{intro}</span>
          {step.pages.slice(0, 5).map((page) => (
            <PageLink key={page.id} page={page} failedTip={t('toolOpenFailTooltip')} />
          ))}
          {count > 5 ? (
            <span
              className={styles.chip}
              onClick={() =>
                toggleSearchPanel(
                  panelEntry,
                  sources.filter((source) => step.pages.some((page) => page.url === source.url))
                )
              }
            >
              {t('toolOpenViewAll')}
            </span>
          ) : null}
        </>
      )}
    </ToolRow>
  )
}

/** 边想边搜的页内查找：「查找关键词」+ 关键词标签 */
const FindRow = ({ step, isLast }: { step: FindStep; isLast: boolean }) => {
  const t = useTranslate()
  const allFailed = step.patterns.every((item) => item.status === 'failed')
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolFindFail')
      ) : (
        <>
          <span className={styles.intro}>{t('toolFindIntro')}</span>
          {step.patterns.map((item) => (
            <Tooltip
              key={item.id}
              content={item.status === 'failed' ? t('toolFindFailTooltip') : null}
            >
              <span className={clsx(styles.chip, item.status === 'failed' && styles.chipFailed)}>
                {item.status === 'wip' ? null : (
                  <span className={styles.chipIcon}>
                    {item.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
                  </span>
                )}
                <span className={styles.chipText}>{item.pattern}</span>
              </span>
            </Tooltip>
          ))}
        </>
      )}
    </ToolRow>
  )
}

/** 阅读用户消息中的链接：视图只保留仍在读取的链接。 */
const ReadLinkRow = ({ step, isLast }: { step: ReadLinkStep; isLast: boolean }) => {
  const t = useTranslate()
  return (
    <ToolRow icon={<IconLinkOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, styles.shimmer)}>{t('readingLink')}</span>
      {step.links.map((link) => (
        <PageLink key={link.id} page={link} />
      ))}
    </ToolRow>
  )
}
