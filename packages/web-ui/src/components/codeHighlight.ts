import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import 'highlight.js/styles/github-dark.css';

const languages = { bash, csharp, css, diff, go, javascript, json, markdown, powershell, python, rust, sql, typescript, xml, yaml };
for (const [name, grammar] of Object.entries(languages)) {
  hljs.registerLanguage(name, grammar);
}
hljs.registerAliases('shell', { languageName: 'bash' });

export function highlightCode(code: string, lang: string) {
  if (!lang) return hljs.highlightAuto(code);

  const language = lang.toLowerCase();
  if (hljs.getLanguage(language)) return hljs.highlight(code, { language });
  return undefined;
}
