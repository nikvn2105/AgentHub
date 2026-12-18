import type { ChatMessage } from './types.js';

export function toSpokenText(markdown: string): string {
  const codeNotice = 'Em đã gửi đoạn mã trong AgentHub.';
  const lines = markdown.normalize('NFC')
    .replace(/^ {0,3}((`|~)\2{2,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1\2*[ \t]*\r?$|(?![\s\S]))/gm, codeNotice)
    .split(/\r?\n/);
  // A Markdown table has a separator row between its header and body.
  for (let row = 1; row < lines.length; row++) {
    if (!lines[row - 1].includes('|') || !lines[row].includes('|')) continue;
    const divider = lines[row].trim().replace(/^\||\|$/g, '');
    if (!/^\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*$/.test(divider)) continue;
    lines[row - 1] = lines[row] = '';
    while (lines[row + 1]?.includes('|')) lines[++row] = '';
  }
  const text = lines.join('\n')
    .replace(/^[ \t]*(?:>[ \t]*)*#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/gm, '$1')
    .replace(/^[ \t]*(?:>[ \t]*)*(?:[-+*][ \t]+|\d+[.)][ \t]+)?(?:\[[ x]\][ \t]+)?/gim, '')
    .replace(/^\s*\[[^\]\n]+\]:[^\n]*/gm, '')
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/!?\[([^\]\n]+)\](?:\[[^\]\n]*\])?/g, '$1')
    .replace(/<?(?:https?:\/\/|mailto:)[^\s<>]+>?/gi, '')
    .replace(/<\/?[a-z][^<>\n]*>/gi, '')
    .replace(/^[ \t]*(?:(?:[-*_][ \t]*){3,}|=+)[ \t]*$/gm, '')
    .replace(/[#*\d]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F]/gu, '')
    .replace(/[`*~]|(?<!\w)_+|_+(?!\w)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (text.length <= 600) return text;
  const suffix = '… Chi tiết trong AgentHub.';
  const limit = 600 - suffix.length;
  const prefix = text.slice(0, limit + 1);
  const boundary = [...prefix.matchAll(/[.!?…](?=\s)/g)].at(-1)?.index;
  const end = boundary === undefined ? prefix.lastIndexOf(' ') : boundary + 1;
  return `${prefix.slice(0, end > 0 ? end : limit).trimEnd()}${suffix}`;
}

export function toSpokenReply(message: Pick<ChatMessage, 'content' | 'questions'>): string {
  const questionText = message.questions?.map(({ question, options }) => {
    const labels = options.map(({ label }) => label);
    return `${question} Anh chọn: ${labels.slice(0, -1).join(', ')} hay ${labels.at(-1)}?`;
  }).join(' ');
  return toSpokenText(questionText || message.content);
}
