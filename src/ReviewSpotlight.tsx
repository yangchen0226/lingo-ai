import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AiCitation,
  api,
  ReviewFinding,
  StreamReviewHistoryItem,
  StreamReviewMeta,
  WikiRetrievalStep
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';
import { SafeMarkdown } from './SafeMarkdown';

export interface ReviewSpotlightProps {
  projectId: string;
  projectName: string;
  lang: Lang;
  pagePath: string;
  scope: 'page' | 'project';
  focusSeq: number;
  onOpenPage(path: string): void;
  onOpenRule(code: string): void;
  onToast(message: string): void;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  steps?: WikiRetrievalStep[];
  stepsOpen?: boolean;
  thinking?: string;
  thinkingStartedAt?: number;
  thinkingMs?: number;
  thinkingDone?: boolean;
  thinkingOpen?: boolean;
  thinkingUserToggled?: boolean;
  citations?: AiCitation[];
  findings?: ReviewFinding[];
  meta?: StreamReviewMeta;
  status?: 'streaming' | 'done' | 'stopped' | 'error';
  errorText?: string;
}

function formatSeconds(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

function formatModelBadge(
  meta: StreamReviewMeta | null | undefined,
  lang: Lang
): { label: string; isFallback: boolean } | null {
  if (!meta) return null;
  const t = I18N[lang];
  if (meta.source === 'local_rules') {
    return { label: t.aiModelFallback, isFallback: true };
  }
  if (meta.model) {
    return {
      label: meta.degraded ? `${meta.model} · ${t.aiModelFallback}` : meta.model,
      isFallback: Boolean(meta.degraded)
    };
  }
  if (meta.degraded) {
    return { label: t.aiModelFallback, isFallback: true };
  }
  return null;
}

function WikiStepIcon({ type }: { type: WikiRetrievalStep['type'] }) {
  const paths: Record<WikiRetrievalStep['type'], React.ReactNode> = {
    wiki_index: (
      <>
        <path d="M4 6h16" />
        <path d="M4 12h16" />
        <path d="M4 18h10" />
      </>
    ),
    wiki_search: (
      <>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m20 20-3.8-3.8" />
      </>
    ),
    wiki_read: (
      <>
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21V5.5z" />
        <path d="M8 8h8" />
        <path d="M8 12h6" />
      </>
    ),
    wiki_links: (
      <>
        <path d="M10 13a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 0 0-5.66-5.66L11.5 5.84" />
        <path d="M14 11a4 4 0 0 0-5.66 0L5.51 13.83a4 4 0 1 0 5.66 5.66l1.33-1.33" />
      </>
    ),
    source_read: (
      <>
        <path d="m8 8-4 4 4 4" />
        <path d="m16 8 4 4-4 4" />
        <path d="m13.5 5-3 14" />
      </>
    )
  };
  return (
    <svg
      className="lg-ai-wiki-step-svg"
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths[type]}
    </svg>
  );
}

function getWikiStepTypeLabel(
  type: WikiRetrievalStep['type'],
  t: (typeof I18N)[Lang]
): string {
  switch (type) {
    case 'wiki_index':
      return t.aiWikiTypeIndex;
    case 'wiki_search':
      return t.aiWikiTypeSearch;
    case 'wiki_read':
      return t.aiWikiTypeRead;
    case 'wiki_links':
      return t.aiWikiTypeLinks;
    case 'source_read':
      return t.aiWikiTypeSource;
  }
}

function WikiRetrievalBlock({
  steps,
  isRetrieving,
  isOpen,
  lang,
  onToggle
}: {
  steps: WikiRetrievalStep[];
  isRetrieving: boolean;
  isOpen: boolean;
  lang: Lang;
  onToggle: () => void;
}) {
  const t = I18N[lang];
  if (!steps || steps.length === 0) return null;

  const latest = steps[steps.length - 1];
  const liveLabel = latest
    ? `${t.aiWikiSearching}${latest.label}${latest.target ? ` ${latest.target}` : ''}…`
    : t.aiWikiTitle;
  const doneLabel = `${t.aiWikiDonePrefix}${steps.length}${
    steps.length === 1 ? t.aiWikiStepSingle : t.aiWikiStepUnit
  }`;

  return (
    <div
      className={`lg-ai-wiki-box ${isRetrieving ? 'is-active' : ''} ${isOpen ? 'is-open' : ''}`}
    >
      <button
        type="button"
        className="lg-ai-wiki-toggle"
        aria-expanded={isOpen}
        onClick={onToggle}
      >
        <span className="lg-ai-wiki-left">
          <span
            className={isRetrieving ? 'lg-ai-breath-dot' : 'lg-ai-done-dot'}
            aria-hidden="true"
          />
          <span className="lg-ai-wiki-title">{t.aiWikiTitle}</span>
          <span className="lg-ai-wiki-sep" aria-hidden="true">
            ·
          </span>
          <span className="lg-ai-wiki-summary-text" title={isRetrieving ? liveLabel : doneLabel}>
            {isRetrieving ? liveLabel : doneLabel}
          </span>
        </span>
        <span className="lg-ai-think-arrow" aria-hidden="true">
          {isOpen ? '▾' : '▸'}
        </span>
      </button>

      {isOpen && (
        <div className="lg-ai-wiki-body">
          <ol className="lg-ai-wiki-list">
            {steps.map(step => (
              <li key={step.id} className="lg-ai-wiki-step">
                <span className={`lg-ai-wiki-badge is-${step.type}`}>
                  <WikiStepIcon type={step.type} />
                  <span>{getWikiStepTypeLabel(step.type, t)}</span>
                </span>
                <div className="lg-ai-wiki-step-main">
                  <div className="lg-ai-wiki-step-top">
                    <span className="lg-ai-wiki-step-label">{step.label}</span>
                    {step.target && (
                      <code className="lg-ai-wiki-target" title={step.target}>
                        {step.target}
                      </code>
                    )}
                  </div>
                  {step.summary && (
                    <div className="lg-ai-wiki-step-summary">{step.summary}</div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({
  thinking,
  isThinking,
  startedAt,
  durationMs,
  isOpen,
  lang,
  onToggle
}: {
  thinking: string;
  isThinking: boolean;
  startedAt?: number;
  durationMs?: number;
  isOpen: boolean;
  lang: Lang;
  onToggle: () => void;
}) {
  const t = I18N[lang];
  const [liveMs, setLiveMs] = useState<number>(() =>
    startedAt ? Math.max(0, Date.now() - startedAt) : durationMs ?? 0
  );

  useEffect(() => {
    if (!isThinking || !startedAt) return;
    setLiveMs(Math.max(0, Date.now() - startedAt));
    const timer = window.setInterval(() => {
      setLiveMs(Math.max(0, Date.now() - startedAt));
    }, 100);
    return () => window.clearInterval(timer);
  }, [isThinking, startedAt]);

  if (!thinking) return null;

  const shownMs = isThinking ? liveMs : durationMs ?? liveMs;
  const secLabel = formatSeconds(shownMs);

  return (
    <div className={`lg-ai-think-box ${isThinking ? 'is-thinking' : ''} ${isOpen ? 'is-open' : ''}`}>
      <button
        type="button"
        className="lg-ai-think-toggle"
        aria-expanded={isOpen}
        onClick={onToggle}
      >
        <span className="lg-ai-think-left">
          <span
            className={isThinking ? 'lg-ai-breath-dot' : 'lg-ai-done-dot'}
            aria-hidden="true"
          />
          <span className="lg-ai-think-label">
            {isThinking ? `${t.aiThinkingNow} ${secLabel}…` : `${t.aiThoughtDone} ${secLabel}`}
          </span>
        </span>
        <span className="lg-ai-think-arrow" aria-hidden="true">
          {isOpen ? '▾' : '▸'}
        </span>
      </button>

      {isOpen && (
        <div className="lg-ai-think-body">
          <div className="lg-ai-think-text">{thinking}</div>
        </div>
      )}
    </div>
  );
}

export function ReviewSpotlight({
  projectId,
  projectName,
  lang,
  pagePath,
  scope,
  focusSeq,
  onOpenPage,
  onOpenRule,
  onToast
}: ReviewSpotlightProps) {
  const t = I18N[lang];

  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [barHidden, setBarHidden] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeMeta, setActiveMeta] = useState<StreamReviewMeta | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const activeMsgIdRef = useRef<string | null>(null);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const barHiddenRef = useRef(barHidden);
  barHiddenRef.current = barHidden;
  const reqSeqRef = useRef(0);
  const msgCounterRef = useRef(0);
  const lastFocusSeqRef = useRef(0);
  const focusTimerRef = useRef<number | null>(null);
  const collapseTimersRef = useRef<Map<string, number>>(new Map());

  const clearFocusTimer = useCallback(() => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  const scheduleInputFocus = useCallback(() => {
    clearFocusTimer();
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      if (!expandedRef.current || barHiddenRef.current) return;
      inputRef.current?.focus();
    }, 40);
  }, [clearFocusTimer]);

  const collapseDrawer = useCallback(() => {
    clearFocusTimer();
    expandedRef.current = false;
    setExpanded(false);
    inputRef.current?.blur();
  }, [clearFocusTimer]);

  const hideSpotlightBar = useCallback(() => {
    clearFocusTimer();
    expandedRef.current = false;
    barHiddenRef.current = true;
    setExpanded(false);
    setBarHidden(true);
    inputRef.current?.blur();
  }, [clearFocusTimer]);

  const clearCollapseTimer = useCallback((msgId: string) => {
    const timer = collapseTimersRef.current.get(msgId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      collapseTimersRef.current.delete(msgId);
    }
  }, []);

  const clearAllCollapseTimers = useCallback(() => {
    for (const timer of collapseTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    collapseTimersRef.current.clear();
  }, []);

  const scheduleAutoCollapseThinking = useCallback(
    (msgId: string) => {
      if (collapseTimersRef.current.has(msgId)) return;
      const timer = window.setTimeout(() => {
        collapseTimersRef.current.delete(msgId);
        setMessages(prev =>
          prev.map(msg =>
            msg.id === msgId && !msg.thinkingUserToggled
              ? { ...msg, thinkingOpen: false }
              : msg
          )
        );
      }, 400);
      collapseTimersRef.current.set(msgId, timer);
    },
    []
  );

  // Abort in-flight request & clear timers on unmount (e.g. project switch)
  useEffect(() => {
    return () => {
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      clearFocusTimer();
      clearAllCollapseTimers();
    };
  }, [clearFocusTimer, clearAllCollapseTimers]);

  // Open & focus when parent increments focusSeq (⌘J or iframe LINGO_OPEN_REVIEW)
  useEffect(() => {
    if (focusSeq > 0 && focusSeq !== lastFocusSeqRef.current) {
      lastFocusSeqRef.current = focusSeq;
      barHiddenRef.current = false;
      expandedRef.current = true;
      setBarHidden(false);
      setExpanded(true);
      scheduleInputFocus();
    }
  }, [focusSeq, scheduleInputFocus]);

  // Esc collapses expanded drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        clearFocusTimer();
        if (expandedRef.current) {
          collapseDrawer();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clearFocusTimer, collapseDrawer]);

  // Auto-scroll to bottom while streaming unless user scrolled up
  useEffect(() => {
    if (!expanded || !stickToBottomRef.current) return;
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, expanded]);

  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom < 48;
  };

  const handleToggleSteps = useCallback((msgId: string) => {
    setMessages(prev =>
      prev.map(msg =>
        msg.id === msgId
          ? {
              ...msg,
              stepsOpen: !msg.stepsOpen
            }
          : msg
      )
    );
  }, []);

  const handleToggleThinking = useCallback(
    (msgId: string) => {
      clearCollapseTimer(msgId);
      setMessages(prev =>
        prev.map(msg =>
          msg.id === msgId
            ? {
                ...msg,
                thinkingUserToggled: true,
                thinkingOpen: !msg.thinkingOpen
              }
            : msg
        )
      );
    },
    [clearCollapseTimer]
  );

  const handleStop = useCallback(() => {
    reqSeqRef.current += 1;
    const controller = abortRef.current;
    abortRef.current = null;
    if (controller) {
      controller.abort();
    }
    const stoppedId = activeMsgIdRef.current;
    activeMsgIdRef.current = null;
    setIsStreaming(false);

    if (stoppedId) {
      clearCollapseTimer(stoppedId);
      setMessages(prev =>
        prev.map(msg => {
          if (msg.id !== stoppedId) return msg;
          const now = Date.now();
          const thinkingMs =
            msg.thinking && !msg.thinkingDone && msg.thinkingStartedAt
              ? now - msg.thinkingStartedAt
              : msg.thinkingMs;
          return {
            ...msg,
            status: 'stopped',
            thinkingDone: msg.thinking ? true : msg.thinkingDone,
            thinkingMs
          };
        })
      );
    }
  }, [clearCollapseTimer]);

  const handleClearChat = useCallback(() => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    activeMsgIdRef.current = null;
    clearAllCollapseTimers();
    setIsStreaming(false);
    setActiveMeta(null);
    setMessages([]);
    stickToBottomRef.current = true;
    inputRef.current?.focus();
  }, [clearAllCollapseTimers]);

  const handleSend = useCallback(
    async (rawText?: string, options?: { checkup?: boolean }) => {
      if (isStreaming) return;

      const sourceText = (rawText ?? input).trim();
      const isCheckup = Boolean(options?.checkup || !sourceText);
      const focus = sourceText || t.ownerReviewQuick;

      // Build multi-turn history: at most last 12 messages (6 rounds), complete user/assistant turns only
      const history: StreamReviewHistoryItem[] = messagesRef.current
        .filter(msg => {
          if (msg.content.trim().length === 0) return false;
          if (msg.role === 'user') return true;
          return msg.role === 'assistant' && msg.status === 'done' && !msg.meta?.interrupted;
        })
        .map(msg => ({ role: msg.role, content: msg.content }))
        .slice(-12);

      const userMsgId = `u-${++msgCounterRef.current}`;
      const assistantMsgId = `a-${++msgCounterRef.current}`;

      const userMsg: ChatMessage = {
        id: userMsgId,
        role: 'user',
        content: focus
      };
      const assistantMsg: ChatMessage = {
        id: assistantMsgId,
        role: 'assistant',
        content: '',
        status: 'streaming'
      };

      if (rawText === undefined) {
        setInput('');
      }
      setBarHidden(false);
      setExpanded(true);
      stickToBottomRef.current = true;
      setMessages(prev => [...prev, userMsg, assistantMsg]);

      const reqSeq = ++reqSeqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      activeMsgIdRef.current = assistantMsgId;
      setIsStreaming(true);

      let sawThinking = false;
      let firstDeltaHandled = false;

      await api.streamReview(
        projectId,
        {
          focus,
          lang,
          pagePath: scope === 'page' ? pagePath : undefined,
          ...(history.length > 0 ? { history } : {}),
          stream: true,
          ...(isCheckup ? { checkup: true } : {})
        },
        {
          onMeta: meta => {
            if (reqSeqRef.current !== reqSeq) return;
            setActiveMeta(meta);
            setMessages(prev =>
              prev.map(msg =>
                msg.id === assistantMsgId
                  ? {
                      ...msg,
                      meta,
                      ...(meta.citations && meta.citations.length > 0 && !msg.citations?.length
                        ? { citations: meta.citations }
                        : {})
                    }
                  : msg
              )
            );
          },
          onStep: step => {
            if (reqSeqRef.current !== reqSeq) return;
            setMessages(prev =>
              prev.map(msg => {
                if (msg.id !== assistantMsgId) return msg;
                const existing = msg.steps || [];
                const idx = existing.findIndex(item => item.id === step.id);
                const nextSteps =
                  idx >= 0
                    ? existing.map((item, i) => (i === idx ? step : item))
                    : [...existing, step];
                return {
                  ...msg,
                  steps: nextSteps
                };
              })
            );
          },
          onThinking: chunk => {
            if (reqSeqRef.current !== reqSeq || !chunk) return;
            sawThinking = true;
            const now = Date.now();
            setMessages(prev =>
              prev.map(msg => {
                if (msg.id !== assistantMsgId) return msg;
                const startedAt = msg.thinkingStartedAt ?? now;
                return {
                  ...msg,
                  thinking: (msg.thinking || '') + chunk,
                  thinkingStartedAt: startedAt,
                  thinkingDone: false,
                  thinkingOpen: msg.thinkingUserToggled ? msg.thinkingOpen : true
                };
              })
            );
          },
          onDelta: chunk => {
            if (reqSeqRef.current !== reqSeq || !chunk) return;
            const now = Date.now();
            const isFirstDelta = !firstDeltaHandled;
            if (isFirstDelta) firstDeltaHandled = true;

            setMessages(prev =>
              prev.map(msg => {
                if (msg.id !== assistantMsgId) return msg;
                const hadThinking = Boolean(msg.thinking);
                let nextThinkingDone = msg.thinkingDone;
                let nextThinkingMs = msg.thinkingMs;

                if (isFirstDelta && hadThinking && !msg.thinkingDone) {
                  nextThinkingDone = true;
                  nextThinkingMs = msg.thinkingStartedAt ? now - msg.thinkingStartedAt : 0;
                }

                return {
                  ...msg,
                  content: msg.content + chunk,
                  thinkingDone: nextThinkingDone,
                  thinkingMs: nextThinkingMs
                };
              })
            );

            if (isFirstDelta && sawThinking) {
              scheduleAutoCollapseThinking(assistantMsgId);
            }
          },
          onDone: done => {
            if (reqSeqRef.current !== reqSeq) return;
            const now = Date.now();
            if (done.meta) {
              setActiveMeta(done.meta);
            }

            const isInterrupted = Boolean(done.meta?.interrupted);
            const interruptedErrorText =
              lang === 'zh'
                ? '流式连接意外中断，请稍后重试'
                : 'Stream connection interrupted unexpectedly';
            const existingMsg = messagesRef.current.find(m => m.id === assistantMsgId);
            const hasFinalContent = Boolean((done.answer || existingMsg?.content || '').trim());

            setMessages(prev =>
              prev.map(msg => {
                if (msg.id !== assistantMsgId) return msg;
                const finalContent = done.answer || msg.content;
                const finalThinking = done.thinking || msg.thinking || '';
                const hasThinking = Boolean(finalThinking);
                const finalThinkingMs =
                  hasThinking && !msg.thinkingDone
                    ? msg.thinkingStartedAt
                      ? now - msg.thinkingStartedAt
                      : msg.thinkingMs ?? 0
                    : msg.thinkingMs;
                const mergedMeta = done.meta
                  ? { ...(msg.meta || {}), ...done.meta }
                  : msg.meta;

                const dedupeSteps = (list: WikiRetrievalStep[] | undefined): WikiRetrievalStep[] | undefined => {
                  if (!list || list.length === 0) return undefined;
                  const out: WikiRetrievalStep[] = [];
                  for (const step of list) {
                    const idx = out.findIndex(item => item.id === step.id);
                    if (idx >= 0) out[idx] = step;
                    else out.push(step);
                  }
                  return out;
                };
                const finalSteps = dedupeSteps(
                  done.steps && done.steps.length > 0 ? done.steps : msg.steps
                );

                if (isInterrupted && finalContent.trim().length === 0) {
                  return {
                    ...msg,
                    content: '',
                    ...(finalSteps && finalSteps.length > 0 ? { steps: finalSteps } : {}),
                    thinking: finalThinking || undefined,
                    thinkingDone: hasThinking ? true : msg.thinkingDone,
                    thinkingMs: finalThinkingMs,
                    citations: done.citations,
                    findings: done.findings,
                    meta: { ...(mergedMeta || {}), interrupted: true },
                    status: 'error',
                    errorText: interruptedErrorText
                  };
                }

                return {
                  ...msg,
                  content: finalContent,
                  ...(finalSteps && finalSteps.length > 0 ? { steps: finalSteps } : {}),
                  thinking: finalThinking || undefined,
                  thinkingDone: hasThinking ? true : msg.thinkingDone,
                  thinkingMs: finalThinkingMs,
                  citations: done.citations,
                  findings: done.findings,
                  meta: mergedMeta,
                  status: isInterrupted ? 'stopped' : 'done'
                };
              })
            );

            if (isInterrupted && !hasFinalContent && !expandedRef.current) {
              onToast(interruptedErrorText);
            }

            if (sawThinking && !firstDeltaHandled) {
              scheduleAutoCollapseThinking(assistantMsgId);
            }
            if (abortRef.current === controller) {
              abortRef.current = null;
            }
            if (activeMsgIdRef.current === assistantMsgId) {
              activeMsgIdRef.current = null;
            }
            setIsStreaming(false);
          },
          onError: err => {
            if (reqSeqRef.current !== reqSeq) return;
            const now = Date.now();
            const isStreamInterrupted = err.error === 'STREAM_INTERRUPTED';
            const interruptedErrorText =
              lang === 'zh'
                ? '流式连接意外中断，请稍后重试'
                : 'Stream connection interrupted unexpectedly';
            const message = isStreamInterrupted
              ? interruptedErrorText
              : err.message || err.error || t.aiErrorDefault;
            const existingMsg = messagesRef.current.find(m => m.id === assistantMsgId);
            const keepPartialOnInterrupt =
              isStreamInterrupted && Boolean(existingMsg?.content.trim());

            setMessages(prev =>
              prev.map(msg => {
                if (msg.id !== assistantMsgId) return msg;
                const thinkingMs =
                  msg.thinking && !msg.thinkingDone && msg.thinkingStartedAt
                    ? now - msg.thinkingStartedAt
                    : msg.thinkingMs;
                if (isStreamInterrupted && msg.content.trim().length > 0) {
                  return {
                    ...msg,
                    thinkingDone: msg.thinking ? true : msg.thinkingDone,
                    thinkingMs,
                    meta: { ...(msg.meta || {}), interrupted: true },
                    status: 'stopped'
                  };
                }
                return {
                  ...msg,
                  thinkingDone: msg.thinking ? true : msg.thinkingDone,
                  thinkingMs,
                  ...(isStreamInterrupted
                    ? { meta: { ...(msg.meta || {}), interrupted: true } }
                    : {}),
                  status: 'error',
                  errorText: message
                };
              })
            );
            if (!keepPartialOnInterrupt && !expandedRef.current) {
              onToast(message);
            }
            if (abortRef.current === controller) {
              abortRef.current = null;
            }
            if (activeMsgIdRef.current === assistantMsgId) {
              activeMsgIdRef.current = null;
            }
            setIsStreaming(false);
          }
        },
        controller.signal
      );

      if (reqSeqRef.current === reqSeq && abortRef.current === controller) {
        abortRef.current = null;
        if (activeMsgIdRef.current === assistantMsgId) {
          activeMsgIdRef.current = null;
        }
        setIsStreaming(false);
      }
    },
    [
      input,
      isStreaming,
      lang,
      onToast,
      pagePath,
      projectId,
      scheduleAutoCollapseThinking,
      scope,
      t.aiErrorDefault,
      t.ownerReviewQuick
    ]
  );

  const modelBadge = formatModelBadge(activeMeta, lang);

  const quickPrompts = [
    { label: t.ownerReviewQuick, checkup: true },
    { label: t.aiQuickFlowGaps, checkup: false },
    { label: t.aiQuickPrdCheck, checkup: false }
  ];

  if (barHidden) {
    return (
      <button
        type="button"
        className="lg-spotlight-fab"
        title={t.aiShowBarTip}
        onClick={e => {
          e.stopPropagation();
          barHiddenRef.current = false;
          expandedRef.current = true;
          setBarHidden(false);
          setExpanded(true);
          scheduleInputFocus();
        }}
      >
        <Icon name="sparkles" size={14} className="lg-ai-spark-icon" />
        <span>{t.ownerReviewTitle}</span>
      </button>
    );
  }

  return (
    <>
      {expanded && (
        <div
          className="lg-spotlight-backdrop"
          aria-hidden="true"
          onPointerDown={e => {
            if (e.pointerType !== 'touch') e.preventDefault();
            e.stopPropagation();
          }}
          onMouseDown={e => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={e => {
            e.preventDefault();
            e.stopPropagation();
            collapseDrawer();
          }}
        />
      )}

      <div className="lg-spotlight-dock">
        {expanded && (
          <div
            className="lg-ai-answer-bubble lg-ai-chat-drawer"
            role="region"
            aria-label={`${t.ownerReviewTitle} — ${projectName}`}
            onPointerDown={e => e.stopPropagation()}
            onMouseDown={e => e.stopPropagation()}
            onClick={e => e.stopPropagation()}
          >
            <div className="lg-ai-answer-head">
              <div className="lg-drawer-title">
                <Icon name="sparkles" size={14} className="lg-ai-spark-icon" />
                <strong>{t.ownerReviewTitle}</strong>
                <span className="lg-scope-pill" title={scope === 'page' ? pagePath : projectName}>
                  {scope === 'page' ? `${t.aiScopePage}: ${pagePath}` : t.aiScopeProject}
                </span>
                {modelBadge && (
                  <span
                    className={`lg-ai-model-badge ${modelBadge.isFallback ? 'is-fallback' : ''}`}
                    title={modelBadge.label}
                  >
                    {modelBadge.label}
                  </span>
                )}
              </div>

              <div className="lg-ai-head-actions">
                <button
                  type="button"
                  className="lg-ai-head-btn"
                  disabled={isStreaming}
                  onClick={() => handleSend(t.ownerReviewQuick, { checkup: true })}
                >
                  {t.aiCheckupBtn}
                </button>
                {messages.length > 0 && (
                  <button
                    type="button"
                    className="lg-ai-head-btn"
                    onClick={handleClearChat}
                  >
                    {t.aiNewChat}
                  </button>
                )}
                <button
                  type="button"
                  className="lg-icon-btn lg-bubble-close"
                  aria-label={t.closeBtn}
                  onClick={collapseDrawer}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>

            <div
              ref={bodyRef}
              className="lg-ai-answer-body"
              onScroll={handleBodyScroll}
            >
              {messages.length === 0 ? (
                <div className="lg-ai-empty">
                  <p className="lg-ai-empty-hint">{t.aiEmptyHint}</p>
                  <div className="lg-ai-quick-row">
                    {quickPrompts.map((item, idx) => (
                      <button
                        key={idx}
                        type="button"
                        className="lg-recent-pill"
                        disabled={isStreaming}
                        onClick={() => handleSend(item.label, { checkup: item.checkup })}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="lg-ai-chat-list">
                  {messages.map(msg => {
                    if (msg.role === 'user') {
                      return (
                        <div key={msg.id} className="lg-ai-msg is-user">
                          <div className="lg-ai-user-bubble">{msg.content}</div>
                        </div>
                      );
                    }

                    const msgStreaming = msg.status === 'streaming';
                    const hasSteps = Boolean(msg.steps && msg.steps.length > 0);
                    const isRetrievingActive =
                      msgStreaming && hasSteps && !msg.thinking && !msg.content;
                    const isThinkingActive =
                      msgStreaming && Boolean(msg.thinking) && !msg.thinkingDone;
                    const showConnecting =
                      msgStreaming && !hasSteps && !msg.thinking && !msg.content;

                    return (
                      <div key={msg.id} className="lg-ai-msg is-assistant">
                        {showConnecting && (
                          <div className="lg-ai-connecting">
                            <span className="lg-ai-breath-dot" aria-hidden="true" />
                            <span>{t.aiConnecting}</span>
                          </div>
                        )}

                        {hasSteps && msg.steps && (
                          <WikiRetrievalBlock
                            steps={msg.steps}
                            isRetrieving={isRetrievingActive}
                            isOpen={Boolean(msg.stepsOpen)}
                            lang={lang}
                            onToggle={() => handleToggleSteps(msg.id)}
                          />
                        )}

                        {msg.thinking && (
                          <ThinkingBlock
                            thinking={msg.thinking}
                            isThinking={isThinkingActive}
                            startedAt={msg.thinkingStartedAt}
                            durationMs={msg.thinkingMs}
                            isOpen={Boolean(msg.thinkingOpen)}
                            lang={lang}
                            onToggle={() => handleToggleThinking(msg.id)}
                          />
                        )}

                        {msg.content && (
                          <div className="lg-ai-assistant-body">
                            <SafeMarkdown text={msg.content} lang={lang} />
                            {msgStreaming && (
                              <span className="lg-ai-stream-cursor" aria-hidden="true" />
                            )}
                          </div>
                        )}

                        {msg.status === 'stopped' && (
                          <div className="lg-ai-status-tag">
                            {msg.meta?.interrupted
                              ? lang === 'zh'
                                ? '流式连接意外中断（已保留部分内容）'
                                : 'Stream interrupted unexpectedly (partial content kept)'
                              : t.aiStoppedTag}
                          </div>
                        )}

                        {msg.status === 'error' && msg.errorText && (
                          <div className="lg-ai-error-box" role="alert">
                            {msg.errorText}
                          </div>
                        )}

                        {msg.findings && msg.findings.length > 0 && (
                          <details className="lg-ai-findings-details">
                            <summary className="lg-ai-findings-summary">
                              <span>
                                {t.ownerReviewFindings} ({msg.findings.length})
                              </span>
                            </summary>
                            <ul className="lg-ai-findings-list">
                              {msg.findings.map((finding, fIdx) => (
                                <li key={fIdx}>{lang === 'zh' ? finding.zh : finding.en}</li>
                              ))}
                            </ul>
                          </details>
                        )}

                        {msg.citations && msg.citations.length > 0 && (
                          <div className="lg-ai-citations">
                            {msg.citations.map((citation, cIdx) => {
                              const citeType =
                                citation.type ||
                                (citation.ruleCode
                                  ? 'rule'
                                  : citation.pagePath
                                    ? 'page'
                                    : citation.slug
                                      ? 'wiki'
                                      : 'page');
                              const canNavigate = Boolean(citation.ruleCode || citation.pagePath);
                              const typeBadge =
                                citeType === 'wiki'
                                  ? 'Wiki'
                                  : citeType === 'source'
                                    ? lang === 'zh'
                                      ? '源码'
                                      : 'Src'
                                    : citeType === 'pin'
                                      ? lang === 'zh'
                                        ? '批注'
                                        : 'Pin'
                                      : citeType === 'rule'
                                        ? 'PRD'
                                        : null;
                              if (!canNavigate) {
                                return (
                                  <span
                                    key={cIdx}
                                    className={`lg-recent-pill lg-cite-pill is-static is-type-${citeType}`}
                                    title={citation.slug || citation.label}
                                  >
                                    {typeBadge && (
                                      <span className="lg-cite-type">{typeBadge}</span>
                                    )}
                                    <span>{citation.label}</span>
                                  </span>
                                );
                              }
                              return (
                                <button
                                  key={cIdx}
                                  type="button"
                                  className={`lg-recent-pill lg-cite-pill is-type-${citeType}`}
                                  title={citation.slug || citation.pagePath || citation.ruleCode || citation.label}
                                  onClick={() => {
                                    if (citation.ruleCode) {
                                      collapseDrawer();
                                      onOpenRule(citation.ruleCode);
                                      return;
                                    }
                                    if (citation.pagePath) {
                                      collapseDrawer();
                                      onOpenPage(citation.pagePath);
                                    }
                                  }}
                                >
                                  {typeBadge ? (
                                    <span className="lg-cite-type">{typeBadge}</span>
                                  ) : (
                                    <Icon name="external" size={11} />
                                  )}
                                  <span>{citation.label}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        <form
          className="lg-spotlight-bar"
          onPointerDown={e => e.stopPropagation()}
          onMouseDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          onSubmit={e => {
            e.preventDefault();
            if (!isStreaming) {
              handleSend();
            }
          }}
        >
          <Icon name="sparkles" size={15} className="lg-ai-spark-icon" />
          <input
            ref={inputRef}
            className="lg-spotlight-input"
            placeholder={t.ownerReviewPlaceholder}
            value={input}
            onFocus={() => setExpanded(true)}
            onClick={() => setExpanded(true)}
            onChange={e => setInput(e.target.value)}
          />
          <span className="lg-kbd">⌘J</span>
          {isStreaming ? (
            <button
              type="button"
              className="lg-spotlight-stop"
              onClick={handleStop}
            >
              <span className="lg-ai-stop-square" aria-hidden="true" />
              <span>{t.aiStopBtn}</span>
            </button>
          ) : (
            <button
              type="submit"
              className="lg-btn-primary lg-spotlight-submit"
            >
              {t.ownerReviewBtn}
            </button>
          )}
          <button
            type="button"
            className="lg-icon-btn lg-bar-close"
            title={t.aiHideBar}
            aria-label={t.aiHideBar}
            onClick={hideSpotlightBar}
          >
            <Icon name="close" size={13} />
          </button>
        </form>
      </div>
    </>
  );
}
