(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const BT = '\x60';
  // 仅用于 Gemini 富文本正文与思维链的非代码区间，防止裸露 HTML 标签破坏外层 <details>
  const escapeHtmlTags = (str) =>
    str.replace(/<(\/?[a-zA-Z][^>\n]*)>/g, '&lt;$1>');

  // 过滤思维链侧边栏中的标题与末尾模型落款（如：使用了“4 Neon High” / Used “...”）
  const isNoiseThoughtLine = (text) =>
    /^(?:思考步骤|Thinking Process|Show thinking)$/i.test(text) ||
    /^使用了\s*[“"「『]?[^”"」』\n]+[”"」』]?$/.test(text) ||
    /^Used\s*[“"「『][^”"」』\n]+[”"」』]$/i.test(text);

  const closeMenus = async () => {
    if (document.querySelector('gem-menu[role="menu"]')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      document.body.click();
      await sleep(100);
    }
  };

  const closeSidebar = async () => {
    const closeBtn = document.querySelector('context-sidebar .header button');
    if (closeBtn) {
      closeBtn.click();
      for (let i = 0; i < 20; i++) {
        await sleep(30);
        if (!document.querySelector('context-sidebar')) break;
      }
    }
  };

  await closeMenus();
  await closeSidebar();

  // 1. 提取用户提问：原样保留全部字符，使用动态长度反引号代码框彻底闭包（不可被内部 ``` 或 HTML/Markdown 穿透）
  const extractUserText = (userEl) => {
    let raw = '';
    const lines = Array.from(userEl.querySelectorAll('.query-text-line'))
      .map((el) => el.textContent.trim())
      .filter(Boolean);

    if (lines.length > 0) {
      raw = lines.join('\n');
    } else {
      const clone = userEl.cloneNode(true);
      clone
        .querySelectorAll('.cdk-visually-hidden, .screen-reader-user-query-label, [aria-hidden="true"], button, mat-icon')
        .forEach((n) => n.remove());
      raw = clone.textContent.trim();
    }

    const maxBt = (raw.match(/\x60+/g) || []).reduce((m, s) => Math.max(m, s.length), 2);
    const fence = BT.repeat(maxBt + 1);
    return `${fence}text\n${raw}\n${fence}`;
  };

  // 2. DOM -> 标准 Markdown 序列化器（用于 Gemini 富文本回复）
  const domToMarkdown = (root) => {
    const skipSelector = '.cdk-visually-hidden, .screen-reader-user-query-label, [aria-hidden="true"], button, mat-icon';

    const serializeInline = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return escapeHtmlTags(node.nodeValue);
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      if (node.matches(skipSelector)) return '';

      const tag = node.tagName.toLowerCase();
      if (tag === 'br') return '\n';

      if (tag === 'code') {
        const raw = node.textContent;
        if (!raw) return '';
        const maxBt = (raw.match(/\x60+/g) || []).reduce((m, s) => Math.max(m, s.length), 0);
        const fence = BT.repeat(maxBt + 1);
        const pad = raw.startsWith(BT) || raw.endsWith(BT) ? ' ' : '';
        return `${fence}${pad}${raw}${pad}${fence}`;
      }

      const inner = Array.from(node.childNodes).map(serializeInline).join('');
      if (!inner) return '';

      if (tag === 'strong' || tag === 'b') {
        const t = inner.trim();
        return t ? `**${t}**` : '';
      }
      if (tag === 'em' || tag === 'i') {
        const t = inner.trim();
        return t ? `*${t}*` : '';
      }
      if (tag === 'a') {
        const href = node.getAttribute('href');
        const label = inner.trim();
        return href && label ? `[${label}](${href})` : label;
      }
      return inner;
    };

    const serializeBlock = (node, listDepth = 0) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return escapeHtmlTags(node.nodeValue);
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      if (node.matches(skipSelector)) return '';

      const tag = node.tagName.toLowerCase();

      if (tag === 'code-block' || tag === 'pre') {
        const codeEl = node.querySelector('code') || node.querySelector('pre') || node;
        let lang = '';
        const langMatch = (codeEl.className || '').match(/language-([\w-]+)/i);
        if (langMatch) {
          lang = langMatch[1].toLowerCase();
        } else if (tag === 'code-block') {
          const headerLabel = node.querySelector('[class*="decoration"] span, [class*="header"] span');
          if (headerLabel) {
            const rawLang = headerLabel.textContent.trim().toLowerCase();
            if (rawLang && rawLang.length < 20) lang = rawLang === 'plaintext' ? 'text' : rawLang;
          }
        }
        const rawCode = codeEl.textContent.replace(/\n$/, '');
        const maxBt = (rawCode.match(/\x60+/g) || []).reduce((m, s) => Math.max(m, s.length), 2);
        const fence = BT.repeat(maxBt + 1);
        return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
      }

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const title = Array.from(node.childNodes).map(serializeInline).join('').trim();
        return title ? `\n\n${'#'.repeat(level)} ${title}\n\n` : '';
      }

      if (tag === 'p') {
        const text = Array.from(node.childNodes).map(serializeInline).join('').trim();
        return text ? `\n\n${text}\n\n` : '';
      }

      if (tag === 'hr') return '\n\n---\n\n';

      if (tag === 'blockquote') {
        const content = Array.from(node.childNodes)
          .map((c) => serializeBlock(c, listDepth))
          .join('')
          .trim();
        if (!content) return '';
        const quoted = content
          .split('\n')
          .map((l) => (l.trim() ? `> ${l}` : '>'))
          .join('\n');
        return `\n\n${quoted}\n\n`;
      }

      if (tag === 'ul' || tag === 'ol') {
        const isOrdered = tag === 'ol';
        const start = Number(node.getAttribute('start')) || 1;
        let idx = 0;
        const items = [];
        for (const child of Array.from(node.children)) {
          if (child.tagName.toLowerCase() !== 'li') continue;
          const marker = isOrdered ? `${start + idx}.` : '-';
          idx++;
          const indent = '  '.repeat(listDepth);
          const itemRaw = Array.from(child.childNodes)
            .map((c) => serializeBlock(c, listDepth + 1))
            .join('')
            .trim();
          if (itemRaw) {
            const indentedLines = itemRaw
              .split('\n')
              .map((line, lIdx) => (lIdx === 0 ? `${indent}${marker} ${line}` : line ? `${indent}  ${line}` : ''))
              .join('\n');
            items.push(indentedLines);
          }
        }
        return items.length ? `\n\n${items.join('\n')}\n\n` : '';
      }

      if (tag === 'table') {
        const rows = Array.from(node.querySelectorAll('tr')).map((tr) =>
          Array.from(tr.children).map((cell) =>
            Array.from(cell.childNodes).map(serializeInline).join('').trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')
          )
        );
        if (!rows.length) return '';
        const header = `| ${rows[0].join(' | ')} |`;
        const sep = `| ${rows[0].map(() => '---').join(' | ')} |`;
        const body = rows.slice(1).map((r) => `| ${r.join(' | ')} |`).join('\n');
        return `\n\n${header}\n${sep}${body ? '\n' + body : ''}\n\n`;
      }

      return Array.from(node.childNodes)
        .map((c) => serializeBlock(c, listDepth))
        .join('');
    };

    return serializeBlock(root)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const extractAnswerText = (respEl) => {
    const target = respEl.querySelector('message-content, .markdown') || respEl;
    return domToMarkdown(target);
  };

  // 3. 解析右侧 context-sidebar 中的结构化思考步骤（剔除标题与末尾模型标识）
  const parseSidebarThoughts = (sidebar) => {
    const container = sidebar.querySelector('.container') || sidebar;
    const blocks = [];
    for (const node of container.querySelectorAll('span, p')) {
      if (node.closest('.header, button, mat-icon')) continue;
      if (node.tagName.toLowerCase() === 'span' && (node.closest('p') || node.parentElement?.closest('span'))) continue;
      const rawText = node.textContent.trim();
      if (!rawText || isNoiseThoughtLine(rawText)) continue;
      const text = escapeHtmlTags(rawText);
      const formatted = node.tagName.toLowerCase() === 'span' ? `**${text}**` : text;
      if (blocks[blocks.length - 1] !== formatted) {
        blocks.push(formatted);
      }
    }
    if (blocks.length > 0) return blocks.join('\n\n');

    const fallback = sidebar.textContent
      .replace(/^(?:思考步骤|Thinking Process|Show thinking)\s*/i, '')
      .replace(/\s*(?:使用了\s*[“"「『]?[^”"」』\n]+[”"」』]?|Used\s*[“"「『][^”"」』\n]+[”"」』])\s*$/i, '')
      .trim();
    return escapeHtmlTags(fallback);
  };

  const turns = Array.from(document.querySelectorAll('user-query, model-response'));
  if (!turns.length) {
    console.warn('未匹配到对话节点，请确认当前处于 Gemini 对话页面。');
    return;
  }

  const cloakStyle = document.createElement('style');
  cloakStyle.textContent = `
    context-sidebar {
      position: fixed !important;
      left: -9999px !important;
      top: 0 !important;
      width: 420px !important;
      height: 800px !important;
      opacity: 0 !important;
      pointer-events: none !important;
      transition: none !important;
      animation: none !important;
    }
    gem-menu, .cdk-overlay-popover {
      opacity: 0 !important;
      pointer-events: none !important;
      transition: none !important;
      animation: none !important;
    }
  `;
  document.head.appendChild(cloakStyle);

  const results = [];
  let thoughtCount = 0;

  try {
    for (const el of turns) {
      if (el.tagName.toLowerCase() === 'user-query') {
        results.push(`### User\n\n${extractUserText(el)}`);
        continue;
      }

      const answerText = extractAnswerText(el);
      let thoughtText = '';

      const moreBtn =
        el.querySelector('.more-menu-button-container button') ||
        Array.from(el.querySelectorAll('button')).find(
          (btn) =>
            !btn.closest('message-content, .markdown') &&
            ['more_vert', 'more_horiz'].includes(btn.querySelector('mat-icon')?.textContent?.trim())
        );

      if (moreBtn) {
        moreBtn.click();

        let thoughtMenuItem = null;
        for (let w = 0; w < 30; w++) {
          await sleep(25);
          const menu = document.querySelector('gem-menu[role="menu"]');
          if (menu) {
            const items = Array.from(menu.querySelectorAll('gem-menu-item[role="menuitem"]'));
            if (items.length > 0) {
              thoughtMenuItem = items.find((item) => /显示思考步骤|Show thinking/i.test(item.textContent || ''));
              break;
            }
          }
        }

        if (thoughtMenuItem) {
          thoughtMenuItem.click();

          let lastSnapshot = '';
          let stableHits = 0;
          for (let t = 0; t < 35; t++) {
            await sleep(80);
            const sb = document.querySelector('context-sidebar');
            const cur = sb ? sb.textContent.trim() : '';
            if (cur && cur !== '思考步骤') {
              if (cur === lastSnapshot) {
                stableHits++;
                if (stableHits >= 2) {
                  thoughtText = parseSidebarThoughts(sb);
                  break;
                }
              } else {
                lastSnapshot = cur;
                stableHits = 0;
              }
            }
          }
          await closeSidebar();
        } else {
          await closeMenus();
        }
      }

      let block = `### Gemini\n\n`;
      if (thoughtText) {
        thoughtCount++;
        const quotedThought = thoughtText
          .split(/\n{2,}/)
          .map((para) =>
            para
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => `> ${line}`)
              .join('\n')
          )
          .filter(Boolean)
          .join('\n>\n');
        block += `<details>\n<summary>思维链（Thinking Process）</summary>\n\n${quotedThought}\n\n</details>\n\n`;
      }
      block += answerText;
      results.push(block);
    }
  } finally {
    cloakStyle.remove();
  }

  const md = results.join('\n\n---\n\n');
  if (typeof copy === 'function') copy(md);

  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gemini-clean-backup-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);

  console.log(`导出完成！共 ${turns.length} 个节点，成功提取 ${thoughtCount} 段思维链（已下载 .md 并复制到剪贴板）。`);
})();