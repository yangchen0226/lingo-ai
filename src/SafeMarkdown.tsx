import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

export interface SafeMarkdownProps {
  text: string;
  lang?: Lang;
  className?: string;
  headingIdPrefix?: string;
}

export interface MarkdownHeadingItem {
  index: number;
  id: string;
  text: string;
}

type TableAlign = 'left' | 'center' | 'right';

interface ListItemNode {
  content: string;
  childKind: 'ul' | 'ol' | null;
  children: string[];
}

function sanitizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

const MAX_BLOCK_DEPTH = 4;
const MAX_INLINE_DEPTH = 4;
const MAX_MARKDOWN_LENGTH = 100_000;
const MAX_BLOCKS = 600;
const MAX_INLINE_LENGTH = 8_000;
const MAX_INLINE_NODES = 500;

async function copyCodeText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function CodeBlock({
  language,
  code,
  uiLang
}: {
  language: string;
  code: string;
  uiLang: Lang;
}) {
  const t = I18N[uiLang];
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyCodeText(code);
    if (!ok || !mountedRef.current) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1600);
  };

  return (
    <div className="lg-md-pre-wrap">
      <div className="lg-md-pre-head">
        <span className="lg-md-pre-lang">{language || 'code'}</span>
        <button
          type="button"
          className={`lg-md-pre-copy ${copied ? 'is-copied' : ''}`}
          onClick={handleCopy}
        >
          <Icon name={copied ? 'check' : 'copy'} size={11} />
          <span>{copied ? t.aiCopiedCode : t.aiCopyCode}</span>
        </button>
      </div>
      <pre className="lg-md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Single-pass streaming-safe inline parser with linear-time guards.
 * Unclosed markers (**, *, `, [) degrade gracefully to literal text without O(N^2) rescanning.
 */
function buildMatchingMap(
  input: string,
  fromIdx: number,
  openCh: string,
  closeCh: string
): Map<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let j = fromIdx; j < input.length; j++) {
    if (input[j] === '\\') {
      j += 1;
      continue;
    }
    if (input[j] === openCh) {
      stack.push(j);
    } else if (input[j] === closeCh && stack.length > 0) {
      const openPos = stack.pop()!;
      map.set(openPos, j);
    }
  }
  return map;
}

function parseInline(
  input: string,
  keyPrefix: string,
  allowLinks = true,
  inlineDepth = 0
): React.ReactNode[] {
  if (!input) return [];
  if (input.length > MAX_INLINE_LENGTH || inlineDepth >= MAX_INLINE_DEPTH) {
    return [input];
  }

  const nodes: React.ReactNode[] = [];
  let buf = '';
  let i = 0;
  let seq = 0;
  let noCloseBacktickAfter = Infinity;
  let noCloseBoldAfter = Infinity;
  let noCloseItalicAfter = Infinity;
  let bracketMatchMap: Map<number, number> | null = null;
  let parenMatchMap: Map<number, number> | null = null;

  const flush = () => {
    if (buf) {
      nodes.push(buf);
      buf = '';
    }
  };

  while (i < input.length) {
    if (nodes.length >= MAX_INLINE_NODES) {
      buf += input.slice(i);
      break;
    }

    const ch = input[i];

    // Escaped markdown punctuation
    if (ch === '\\' && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!|]/.test(input[i + 1])) {
      buf += input[i + 1];
      i += 2;
      continue;
    }

    // Inline code: `code`
    if (ch === '`') {
      if (i < noCloseBacktickAfter) {
        const close = input.indexOf('`', i + 1);
        if (close === -1) {
          noCloseBacktickAfter = i;
        } else if (close > i + 1) {
          flush();
          const codeStr = input.slice(i + 1, close);
          nodes.push(
            <code key={`${keyPrefix}-c-${seq++}`} className="lg-md-code">
              {codeStr}
            </code>
          );
          i = close + 1;
          continue;
        }
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Bold: **text**
    if (ch === '*' && input[i + 1] === '*') {
      if (i < noCloseBoldAfter) {
        const close = input.indexOf('**', i + 2);
        if (close === -1) {
          noCloseBoldAfter = i;
        } else if (close > i + 2) {
          const inner = input.slice(i + 2, close);
          if (inner.trim().length > 0) {
            flush();
            const k = `${keyPrefix}-b-${seq++}`;
            nodes.push(
              <strong key={k}>{parseInline(inner, k, allowLinks, inlineDepth + 1)}</strong>
            );
            i = close + 2;
            continue;
          }
        }
      }
      buf += '**';
      i += 2;
      continue;
    }

    // Italic: *text* (skip ** and leading whitespace)
    if (ch === '*' && input[i + 1] !== '*' && input[i + 1] !== ' ' && i + 1 < input.length) {
      if (i < noCloseItalicAfter) {
        let close = -1;
        let searchFrom = i + 1;
        while (searchFrom < input.length) {
          const idx = input.indexOf('*', searchFrom);
          if (idx === -1) break;
          if (input[idx + 1] === '*') {
            searchFrom = idx + 2;
            continue;
          }
          if (idx > i + 1 && input[idx - 1] !== ' ') {
            close = idx;
            break;
          }
          searchFrom = idx + 1;
        }
        if (close === -1) {
          noCloseItalicAfter = i;
        } else if (close > i + 1) {
          flush();
          const k = `${keyPrefix}-em-${seq++}`;
          const inner = input.slice(i + 1, close);
          nodes.push(<em key={k}>{parseInline(inner, k, allowLinks, inlineDepth + 1)}</em>);
          i = close + 1;
          continue;
        }
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Link: [label](url)
    if (ch === '[' && allowLinks) {
      if (!bracketMatchMap) {
        bracketMatchMap = buildMatchingMap(input, i, '[', ']');
      }
      const closeBracket = bracketMatchMap.get(i) ?? -1;
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        if (!parenMatchMap) {
          parenMatchMap = buildMatchingMap(input, i, '(', ')');
        }
        const closeParen = parenMatchMap.get(closeBracket + 1) ?? -1;
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const rawUrl = input.slice(closeBracket + 2, closeParen).trim();
          const safeUrl = sanitizeHttpUrl(rawUrl);
          flush();
          const k = `${keyPrefix}-a-${seq++}`;
          if (safeUrl) {
            nodes.push(
              <a
                key={k}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="lg-md-link"
              >
                {label ? parseInline(label, k, false, inlineDepth + 1) : safeUrl}
              </a>
            );
          } else {
            // Non-http(s) protocol: render safely as plain text (no <a>)
            nodes.push(
              <React.Fragment key={k}>
                {label ? parseInline(label, k, false, inlineDepth + 1) : rawUrl}
              </React.Fragment>
            );
          }
          i = closeParen + 1;
          continue;
        }
      }
      buf += ch;
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  flush();
  return nodes;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HR_RE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const HEADING_RE = /^ {0,3}(#{1,4})\s+(.+?)\s*#*$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;
const TOP_UL_RE = /^ {0,1}[-*+]\s+(.*)$/;
const TOP_OL_RE = /^ {0,1}(\d+)\.\s+(.*)$/;
const NESTED_UL_RE = /^(?: {2,}|\t+)[-*+]\s+(.*)$/;
const NESTED_OL_RE = /^(?: {2,}|\t+)\d+\.\s+(.*)$/;
const TASK_ITEM_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function stripInlineSyntax(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
    .trim();
}

export function extractMarkdownH2Headings(
  markdown: string,
  idPrefix = 'prd-doc-h2'
): MarkdownHeadingItem[] {
  if (!markdown || markdown.length > MAX_MARKDOWN_LENGTH) return [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const headings: MarkdownHeadingItem[] = [];
  let idx = 0;
  let h2Seq = 0;
  let approxBlocks = 0;

  while (idx < lines.length && approxBlocks < MAX_BLOCKS) {
    const line = lines[idx];
    if (!line.trim()) {
      idx += 1;
      continue;
    }
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const closeRe = new RegExp(`^ {0,3}${markerChar === '`' ? '`' : '~'}{${markerLen},}\\s*$`);
      idx += 1;
      while (idx < lines.length && !closeRe.test(lines[idx])) {
        idx += 1;
      }
      if (idx < lines.length && closeRe.test(lines[idx])) {
        idx += 1;
      }
      approxBlocks += 1;
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      if (headingMatch[1].length === 2) {
        const cleanText = stripInlineSyntax(headingMatch[2]);
        if (cleanText) {
          headings.push({
            index: h2Seq,
            id: `${idPrefix}-${h2Seq}`,
            text: cleanText
          });
          h2Seq += 1;
        }
      }
      approxBlocks += 1;
      idx += 1;
      continue;
    }
    approxBlocks += 1;
    idx += 1;
    while (idx < lines.length && lines[idx].trim() && !HEADING_RE.test(lines[idx]) && !FENCE_OPEN_RE.test(lines[idx])) {
      idx += 1;
    }
  }

  return headings;
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const header = lines[idx];
  const sep = lines[idx + 1];
  if (!header.includes('|') || !sep.includes('-')) return false;
  if (!TABLE_SEP_RE.test(sep)) return false;
  // Require at least one pipe in separator or >= 2 header columns so plain "---" never matches
  if (!sep.includes('|') && splitTableCells(header).length < 2) return false;
  const sepCells = splitTableCells(sep);
  return sepCells.length > 0 && sepCells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function parseTableAlignments(sepLine: string): TableAlign[] {
  return splitTableCells(sepLine).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function isBlockBoundary(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (TOP_UL_RE.test(line) || TOP_OL_RE.test(line)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

function renderPlainParagraphs(markdown: string, keyPrefix: string): React.ReactNode[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let paraLines: string[] = [];
  let seq = 0;

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const pKey = `${keyPrefix}-plain-${seq++}`;
    const snapshot = paraLines;
    paraLines = [];
    blocks.push(
      <p key={pKey} className="lg-md-p">
        {snapshot.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {pl}
          </React.Fragment>
        ))}
      </p>
    );
  };

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) {
      flushPara();
      continue;
    }
    if (blocks.length >= MAX_BLOCKS) {
      flushPara();
      blocks.push(
        <p key={`${keyPrefix}-plain-tail-${seq++}`} className="lg-md-p" style={{ whiteSpace: 'pre-wrap' }}>
          {lines.slice(i).join('\n')}
        </p>
      );
      return blocks;
    }
    paraLines.push(lines[i]);
  }
  flushPara();
  return blocks;
}

function renderBlocks(
  markdown: string,
  uiLang: Lang,
  keyPrefix: string,
  depth = 0,
  headingIdPrefix?: string
): React.ReactNode[] {
  if (depth >= MAX_BLOCK_DEPTH || markdown.length > MAX_MARKDOWN_LENGTH) {
    return renderPlainParagraphs(markdown, keyPrefix);
  }

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let idx = 0;
  let seq = 0;
  let h2Seq = 0;

  while (idx < lines.length) {
    if (blocks.length >= MAX_BLOCKS) {
      const rest = lines.slice(idx).join('\n').trim();
      if (rest) {
        blocks.push(
          <p key={`${keyPrefix}-overflow-${seq++}`} className="lg-md-p" style={{ whiteSpace: 'pre-wrap' }}>
            {rest}
          </p>
        );
      }
      break;
    }

    const line = lines[idx];

    if (!line.trim()) {
      idx += 1;
      continue;
    }

    // 1. Fenced code block (unclosed fences render gracefully while streaming)
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const language = fenceMatch[2].trim().split(/\s+/)[0] || '';
      const closeRe = new RegExp(`^ {0,3}${markerChar === '`' ? '`' : '~'}{${markerLen},}\\s*$`);
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !closeRe.test(lines[idx])) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length && closeRe.test(lines[idx])) {
        idx += 1;
      }
      blocks.push(
        <CodeBlock
          key={`${keyPrefix}-code-${seq++}`}
          language={language}
          code={codeLines.join('\n')}
          uiLang={uiLang}
        />
      );
      continue;
    }

    // 2. Table
    if (isTableStart(lines, idx)) {
      const headers = splitTableCells(lines[idx]);
      const aligns = parseTableAlignments(lines[idx + 1]);
      idx += 2;
      const rows: string[][] = [];
      while (idx < lines.length) {
        const rowLine = lines[idx];
        if (!rowLine.trim() || !rowLine.includes('|') || FENCE_OPEN_RE.test(rowLine)) break;
        rows.push(splitTableCells(rowLine));
        idx += 1;
      }
      const tblKey = `${keyPrefix}-tbl-${seq++}`;
      blocks.push(
        <div key={tblKey} className="lg-md-table-wrap">
          <table className="lg-md-table">
            <thead>
              <tr>
                {headers.map((cell, ci) => (
                  <th key={ci} style={{ textAlign: aligns[ci] || 'left' }}>
                    {parseInline(cell, `${tblKey}-h-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, ri) => (
                  <tr key={ri}>
                    {headers.map((_, ci) => (
                      <td key={ci} style={{ textAlign: aligns[ci] || 'left' }}>
                        {parseInline(row[ci] ?? '', `${tblKey}-r-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${seq++}`} className="lg-md-hr" />);
      idx += 1;
      continue;
    }

    // 4. Headings (# .. ####)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const k = `${keyPrefix}-h-${seq++}`;
      const children = parseInline(text, k);
      if (level === 1) {
        blocks.push(<h1 key={k} className="lg-md-h1">{children}</h1>);
      } else if (level === 2) {
        const cleanText = stripInlineSyntax(text);
        const headingId =
          depth === 0 && headingIdPrefix && cleanText
            ? `${headingIdPrefix}-${h2Seq++}`
            : undefined;
        blocks.push(
          <h2 key={k} id={headingId} className="lg-md-h2">
            {children}
          </h2>
        );
      } else if (level === 3) {
        blocks.push(<h3 key={k} className="lg-md-h3">{children}</h3>);
      } else {
        blocks.push(<h4 key={k} className="lg-md-h4">{children}</h4>);
      }
      idx += 1;
      continue;
    }

    // 5. Blockquote
    const quoteMatch = line.match(QUOTE_RE);
    if (quoteMatch) {
      const quoteLines: string[] = [];
      while (idx < lines.length) {
        const qm = lines[idx].match(QUOTE_RE);
        if (!qm) break;
        quoteLines.push(qm[1]);
        idx += 1;
      }
      const k = `${keyPrefix}-q-${seq++}`;
      blocks.push(
        <blockquote key={k} className="lg-md-quote">
          {renderBlocks(quoteLines.join('\n'), uiLang, k, depth + 1)}
        </blockquote>
      );
      continue;
    }

    // 6. Lists (UL / OL with 1-level nesting)
    const ulMatch = line.match(TOP_UL_RE);
    const olMatch = !ulMatch ? line.match(TOP_OL_RE) : null;
    if (ulMatch || olMatch) {
      const kind: 'ul' | 'ol' = ulMatch ? 'ul' : 'ol';
      const startNum = olMatch ? Number.parseInt(olMatch[1], 10) || 1 : 1;
      const items: ListItemNode[] = [];

      while (idx < lines.length) {
        const curLine = lines[idx];
        if (!curLine.trim()) break;

        const nextTop = kind === 'ul' ? curLine.match(TOP_UL_RE) : curLine.match(TOP_OL_RE);
        if (nextTop) {
          items.push({
            content: kind === 'ul' ? nextTop[1] : nextTop[2],
            childKind: null,
            children: []
          });
          idx += 1;
          continue;
        }

        const nestedUl = curLine.match(NESTED_UL_RE);
        const nestedOl = !nestedUl ? curLine.match(NESTED_OL_RE) : null;
        if ((nestedUl || nestedOl) && items.length > 0) {
          const parent = items[items.length - 1];
          if (!parent.childKind) {
            parent.childKind = nestedUl ? 'ul' : 'ol';
          }
          parent.children.push((nestedUl ? nestedUl[1] : nestedOl![1]) || '');
          idx += 1;
          continue;
        }

        // Indented continuation line for previous list item
        if (/^(?: {2,}|\t+)\S/.test(curLine) && items.length > 0 && !FENCE_OPEN_RE.test(curLine)) {
          const parent = items[items.length - 1];
          if (parent.children.length > 0) {
            parent.children[parent.children.length - 1] += ` ${curLine.trim()}`;
          } else {
            parent.content += ` ${curLine.trim()}`;
          }
          idx += 1;
          continue;
        }

        break;
      }

      const renderListContent = (rawText: string, k: string, isUl: boolean) => {
        if (isUl) {
          const taskMatch = rawText.match(TASK_ITEM_RE);
          if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === 'x';
            return {
              isTask: true,
              node: (
                <span className="lg-md-task-row">
                  <span
                    className={`lg-md-check${checked ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {checked ? '✓' : ''}
                  </span>
                  <span className={`lg-md-task-text${checked ? ' is-checked' : ''}`}>
                    {parseInline(taskMatch[2], k)}
                  </span>
                </span>
              )
            };
          }
        }
        return { isTask: false, node: parseInline(rawText, k) };
      };

      const listKey = `${keyPrefix}-${kind}-${seq++}`;
      let hasTaskItems = false;
      const renderedItems = items.map((item, ii) => {
        const ik = `${listKey}-i-${ii}`;
        const parsed = renderListContent(item.content, ik, kind === 'ul');
        if (parsed.isTask) hasTaskItems = true;
        return (
          <li key={ik} className={parsed.isTask ? 'lg-md-task-item' : undefined}>
            {parsed.node}
            {item.children.length > 0 &&
              (item.childKind === 'ol' ? (
                <ol className="lg-md-ol lg-md-nested">
                  {item.children.map((sub, si) => (
                    <li key={si}>{parseInline(sub, `${ik}-s-${si}`)}</li>
                  ))}
                </ol>
              ) : (
                <ul className="lg-md-ul lg-md-nested">
                  {item.children.map((sub, si) => {
                    const subParsed = renderListContent(sub, `${ik}-s-${si}`, true);
                    return (
                      <li key={si} className={subParsed.isTask ? 'lg-md-task-item' : undefined}>
                        {subParsed.node}
                      </li>
                    );
                  })}
                </ul>
              ))}
          </li>
        );
      });

      if (kind === 'ol') {
        blocks.push(
          <ol key={listKey} className="lg-md-ol" start={startNum !== 1 ? startNum : undefined}>
            {renderedItems}
          </ol>
        );
      } else {
        blocks.push(
          <ul key={listKey} className={`lg-md-ul${hasTaskItems ? ' is-task-list' : ''}`}>
            {renderedItems}
          </ul>
        );
      }
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    idx += 1;
    while (idx < lines.length && !isBlockBoundary(lines, idx)) {
      paraLines.push(lines[idx]);
      idx += 1;
    }
    const pKey = `${keyPrefix}-p-${seq++}`;
    blocks.push(
      <p key={pKey} className="lg-md-p">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {parseInline(pl, `${pKey}-l-${pi}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return blocks;
}

export const SafeMarkdown = memo(
  function SafeMarkdown({ text, lang = 'zh', className, headingIdPrefix }: SafeMarkdownProps) {
    const rendered = useMemo(() => {
      if (!text) return null;
      return renderBlocks(text, lang, 'md', 0, headingIdPrefix);
    }, [text, lang, headingIdPrefix]);

    if (!rendered) return null;

    return <div className={`lg-md${className ? ` ${className}` : ''}`}>{rendered}</div>;
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.lang === next.lang &&
    prev.className === next.className &&
    prev.headingIdPrefix === next.headingIdPrefix
);
