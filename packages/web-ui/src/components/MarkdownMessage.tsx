import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react';

async function copyTextFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

type Block =
  | { type: 'code'; lang: string; code: string; closed: boolean }
  | { type: 'heading'; level: number; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string };

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block ```lang
    const fenceMatch = trimmed.match(/^```\s*([^\s`]*)/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      const closed = i < lines.length;
      if (closed) i += 1; // skip closing ```
      blocks.push({ type: 'code', lang, code: codeLines.join('\n'), closed });
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Headings # .. ####
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: qLines });
      continue;
    }

    // Unordered or ordered list
    const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    const olMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const m = ordered ? cur.match(/^\d+[.)]\s+(.+)$/) : cur.match(/^[-*•]\s+(.+)$/);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Paragraph (absorb consecutive plain lines)
    const pLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (
        !nextTrim ||
        nextTrim.startsWith('```') ||
        /^#{1,4}\s+/.test(nextTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrim) ||
        nextTrim.startsWith('>') ||
        /^[-*•]\s+/.test(nextTrim) ||
        /^\d+[.)]\s+/.test(nextTrim) ||
        (nextTrim.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      pLines.push(next);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: pLines.join('\n') });
  }

  return blocks;
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Match inline code, bold, italic, or safe http(s) markdown link
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|(?<!\*)\*[^*\n]+\*(?!\*)|(?<!\w)_[^_\n]+_(?!\w))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const tok = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code
          key={k}
          className="px-1.5 py-0.5 rounded bg-black/45 border border-hub-border/70 font-mono text-[11px] text-sky-200 break-words"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if ((tok.startsWith('**') && tok.endsWith('**')) || (tok.startsWith('__') && tok.endsWith('__'))) {
      nodes.push(
        <strong key={k} className="font-semibold text-white">
          {renderInline(tok.slice(2, -2), `${k}-b`)}
        </strong>,
      );
    } else if (tok.startsWith('[')) {
      const m = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (m) {
        nodes.push(
          <a
            key={k}
            href={m[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-300 underline underline-offset-2 hover:text-blue-200 break-all"
          >
            {m[1]}
          </a>,
        );
      } else {
        nodes.push(tok);
      }
    } else if ((tok.startsWith('*') && tok.endsWith('*')) || (tok.startsWith('_') && tok.endsWith('_'))) {
      nodes.push(
        <em key={k} className="italic text-slate-200">
          {tok.slice(1, -1)}
        </em>,
      );
    } else {
      nodes.push(tok);
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

type CodeHighlighter = typeof import('./codeHighlight');
let highlighterPromise: Promise<CodeHighlighter> | undefined;
const MAX_HIGHLIGHT_LENGTH = 20_000;

const CodeBlockView: React.FC<{ lang: string; code: string; isStreaming: boolean; cursor?: React.ReactNode }> = ({
  lang,
  code,
  isStreaming,
  cursor,
}) => {
  const [copied, setCopied] = useState(false);
  const [highlighter, setHighlighter] = useState<CodeHighlighter>();

  useEffect(() => {
    highlighterPromise ??= import('./codeHighlight');
    void highlighterPromise.then(setHighlighter, () => undefined);
  }, []);

  const highlighted = useMemo(() => {
    if (isStreaming || code.length > MAX_HIGHLIGHT_LENGTH) return undefined;
    return highlighter?.highlightCode(code, lang);
  }, [code, lang, highlighter, isStreaming]);

  return (
    <div className="rounded-xl border border-hub-border bg-black/55 overflow-hidden my-1.5">
      <div className="flex items-center justify-between px-2.5 py-1 bg-slate-900/80 border-b border-hub-border/70 text-[10px]">
        <span className="font-mono text-slate-400 uppercase">{lang || highlighted?.language || 'code'}</span>
        <button
          type="button"
          onClick={() => {
            void copyTextFallback(code).then((ok) => {
              if (ok) {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1800);
              }
            });
          }}
          className="inline-flex items-center gap-1 text-slate-300 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-emerald-300" /> Đã chép
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" /> Chép
            </>
          )}
        </button>
      </div>
      <pre className="p-2.5 overflow-x-auto font-mono text-[11px] leading-relaxed text-slate-200">
        {highlighted ? (
          <code className="chat-code-highlight" dangerouslySetInnerHTML={{ __html: highlighted.value }} />
        ) : (
          <code>{code}</code>
        )}
        {cursor}
      </pre>
    </div>
  );
};

interface MarkdownMessageProps {
  content: string;
  isStreaming?: boolean;
  collapsible?: boolean;
  showCursor?: boolean;
}

const COLLAPSE_CHAR_LIMIT = 1800;
const COLLAPSE_LINE_LIMIT = 30;

export const MarkdownMessage: React.FC<MarkdownMessageProps> = ({
  content,
  isStreaming = false,
  collapsible = true,
  showCursor = false,
}) => {
  const [expanded, setExpanded] = useState(false);

  const lineCount = useMemo(() => content.split('\n').length, [content]);
  const isLong =
    collapsible &&
    !isStreaming &&
    (content.length > COLLAPSE_CHAR_LIMIT || lineCount > COLLAPSE_LINE_LIMIT);

  const displayedText = useMemo(() => {
    if (!isLong || expanded) return content;
    const lines = content.split('\n');
    if (lines.length > 22) {
      return `${lines.slice(0, 22).join('\n')}\n…`;
    }
    return `${content.slice(0, 1400)}…`;
  }, [content, isLong, expanded]);

  const blocks = useMemo(() => parseBlocks(displayedText), [displayedText]);
  const cursor = isStreaming && showCursor && (
    <span aria-hidden="true" className="inline-block h-[1em] w-0.5 ml-0.5 align-middle bg-sky-300 motion-safe:animate-[chat-cursor-blink_1s_step-end_infinite]" />
  );
  const lastBlockType = blocks.at(-1)?.type;

  return (
    <div className="space-y-2 text-xs sm:text-sm leading-relaxed break-words">
      {blocks.map((block, bIdx) => {
        const bk = `b-${bIdx}`;
        const endCursor = bIdx === blocks.length - 1 ? cursor : null;
        switch (block.type) {
          case 'code':
            return (
              <CodeBlockView
                key={bk}
                lang={block.lang}
                code={block.code}
                isStreaming={isStreaming && !block.closed}
                cursor={endCursor}
              />
            );
          case 'hr':
            return <hr key={bk} className="border-hub-border/70 my-2" />;
          case 'heading': {
            const cls =
              block.level === 1
                ? 'text-sm sm:text-base font-bold text-white pt-1'
                : block.level === 2
                  ? 'text-xs sm:text-sm font-bold text-blue-200 pt-1'
                  : 'text-xs sm:text-sm font-semibold text-slate-100 pt-0.5';
            return (
              <div key={bk} className={cls}>
                {renderInline(block.text, bk)}
                {endCursor}
              </div>
            );
          }
          case 'blockquote':
            return (
              <blockquote
                key={bk}
                className="border-l-2 border-blue-400/60 pl-2.5 py-0.5 text-slate-300 bg-hub-bg/40 rounded-r-lg space-y-1"
              >
                {block.lines.map((l, li) => (
                  <p key={`${bk}-q-${li}`}>
                    {renderInline(l, `${bk}-q-${li}`)}
                    {li === block.lines.length - 1 && endCursor}
                  </p>
                ))}
              </blockquote>
            );
          case 'list':
            if (block.ordered) {
              return (
                <ol key={bk} className="list-decimal pl-5 space-y-1 text-slate-100">
                  {block.items.map((item, ii) => (
                    <li key={`${bk}-ol-${ii}`}>
                      {renderInline(item, `${bk}-ol-${ii}`)}
                      {ii === block.items.length - 1 && endCursor}
                    </li>
                  ))}
                </ol>
              );
            }
            return (
              <ul key={bk} className="list-disc pl-5 space-y-1 text-slate-100">
                {block.items.map((item, ii) => (
                  <li key={`${bk}-ul-${ii}`}>
                    {renderInline(item, `${bk}-ul-${ii}`)}
                    {ii === block.items.length - 1 && endCursor}
                  </li>
                ))}
              </ul>
            );
          case 'table':
            return (
              <div
                key={bk}
                className="overflow-x-auto rounded-lg border border-hub-border bg-black/35 my-1"
              >
                <table className="w-full border-collapse text-[11px] sm:text-xs">
                  <thead>
                    <tr className="bg-slate-900/80 border-b border-hub-border text-left text-slate-200">
                      {block.headers.map((h, hi) => (
                        <th key={`${bk}-th-${hi}`} className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
                          {renderInline(h, `${bk}-th-${hi}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={`${bk}-tr-${ri}`} className="border-b border-hub-border/50 last:border-0">
                        {row.map((cell, ci) => (
                          <td key={`${bk}-td-${ri}-${ci}`} className="px-2.5 py-1.5 text-slate-200 align-top">
                            {renderInline(cell, `${bk}-td-${ri}-${ci}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'paragraph':
          default:
            return (
              <p key={bk} className="whitespace-pre-wrap">
                {renderInline(block.text, bk)}
                {endCursor}
              </p>
            );
        }
      })}
      {(!lastBlockType || lastBlockType === 'table' || lastBlockType === 'hr') && cursor}

      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-hub-bg/80 border border-hub-border hover:border-blue-500/50 text-[11px] text-blue-300 font-medium"
        >
          {expanded ? (
            <>
              <ChevronUp className="w-3 h-3" /> Thu gọn bớt
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3" /> Xem đầy đủ ({lineCount} dòng)
            </>
          )}
        </button>
      )}
    </div>
  );
};
