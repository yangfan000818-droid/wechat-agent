#!/usr/bin/env node
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OCR_SENDERS_BIN = path.join(__dirname, 'ocr-senders');
const SELF_DISPLAY_NAME = '大肥鱼(我)';
const MAX_SELF_SENT_PERSISTED = 100;
const MAX_SENDER_CACHE = 80;
const TIME_DIVIDER_RE =
  /^(?:(?:昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日)\s*)?(?:(?:凌晨|早上|上午|中午|下午|晚上)\s*)?\d{1,2}:\d{2}$/;
const DATE_RE = /^(?:昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{2,4}\/\d{1,2}\/\d{1,2})$/;
const GROUP_TITLE_RE = /^(.+)\((\d+)\)$/;
const CLEAR_CMD_RE = /^(?:\/clear|\/reset|清空上下文|清除上下文|重置上下文)$/i;
const CLEAR_ACK_TEXT = '上下文已清空，重新开始聊吧👌';
const RECENT_TTL_MS = 5 * 60 * 1000;
const MAX_RECENT_SENT = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(tag, message) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${tag}] ${message}`);
}

function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function parseCliArgs(argv) {
  const opts = {
    configPath: path.join(__dirname, 'config.json'),
    dryRun: false,
    mode: null,
    once: false,
    handlePending: false,
    testAgent: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' && i + 1 < argv.length) {
      opts.configPath = path.resolve(expandHome(argv[++i]));
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--mode' && i + 1 < argv.length) {
      const m = argv[++i];
      if (m !== 'mention' && m !== 'all') {
        throw new Error(`Invalid --mode "${m}", expected "mention" or "all"`);
      }
      opts.mode = m;
    } else if (arg === '--once') {
      opts.once = true;
    } else if (arg === '--handle-pending') {
      opts.handlePending = true;
    } else if (arg === '--test-agent' && i + 1 < argv.length) {
      opts.testAgent = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: bridge.mjs [--config <path>] [--dry-run] [--mode mention|all] [--once] [--handle-pending] [--test-agent <text>]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function parseNetrc(content, targetHost) {
  const tokens = [];
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const matches = line.match(/"[^"]*"|\S+/g) || [];
    for (const token of matches) {
      tokens.push(token.replace(/^"|"$/g, ''));
    }
  }

  let current = null;
  let fallback = null;
  const candidates = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === 'machine') {
      current = { machine: tokens[++i] || '', login: '', password: '' };
      candidates.push(current);
    } else if (tok === 'default') {
      current = { machine: '__default__', login: '', password: '' };
      fallback = current;
    } else if (tok === 'login' && current) {
      current.login = tokens[++i] || '';
    } else if (tok === 'password' && current) {
      current.password = tokens[++i] || '';
    }
  }

  const exact = candidates.find(
    (c) => c.machine === targetHost && c.login && c.password
  );
  if (exact) return { login: exact.login, password: exact.password };
  if (fallback && fallback.login && fallback.password) {
    return { login: fallback.login, password: fallback.password };
  }
  const first = candidates.find((c) => c.login && c.password);
  return first ? { login: first.login, password: first.password } : null;
}

function isTimeDivider(text) {
  return TIME_DIVIDER_RE.test(String(text || '').trim());
}

function isPatMeMessage(text, botNames) {
  const s = String(text || '').trim();
  if (!s || /^你拍了拍/.test(s)) return false;
  if (/拍了拍我/.test(s) || /\[(?:有人)?拍了拍我\]/.test(s)) return true;
  if (/拍了拍/.test(s) && botNames.length > 0) {
    const afterPat = s.slice(s.indexOf('拍了拍') + 3).toLowerCase();
    return botNames.some((n) => n && afterPat.includes(String(n).toLowerCase()));
  }
  return false;
}

function matchesBotMention(text, botNames) {
  const s = String(text || '');
  if (!s) return false;
  if (/\[(?:有人@我|有全体消息|@我)\]/.test(s)) return true;
  for (const name of botNames) {
    if (!name) continue;
    if (s.includes(`@${name}`)) return true;
  }
  return false;
}

export function isClearCommand(text, botNames = []) {
  let s = String(text || '');
  for (const name of botNames) {
    if (!name) continue;
    const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`@${escaped}[\\s\\u2005]*`, 'g'), ' ');
  }
  s = s.replace(/[\u2005\s]+/g, ' ').trim();
  return CLEAR_CMD_RE.test(s);
}

export function sliceContextAfterCutoff(messages, cutoff, contextLimit) {
  const list = Array.isArray(messages) ? messages : [];
  if (!cutoff || !Array.isArray(cutoff.anchorTail) || cutoff.anchorTail.length === 0) {
    return list.slice(-contextLimit);
  }
  for (let a = cutoff.anchorTail.length - 1; a >= 0; a--) {
    const anchor = cutoff.anchorTail[a];
    if (!anchor) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      if (String(list[i]?.text || '') === anchor) {
        return list.slice(i + 1).slice(-contextLimit);
      }
    }
  }
  return list.slice(-contextLimit);
}

function parseSessionItem(node, toScreenCenter) {
  const rawName = String(node?.name || '');
  const lines = rawName.split('\n').map((l) => l.trim());
  const name = lines[0] || '';
  if (!name) return null;

  let unreadCount = 0;
  let mentionedMe = false;
  let pattedMe = false;
  let pinned = false;
  let muted = false;
  let timeText = '';
  let previewLine = '';

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line === '已置顶') {
      pinned = true;
      continue;
    }
    if (line === '消息免打扰') {
      muted = true;
      continue;
    }
    if (isTimeDivider(line) || DATE_RE.test(line)) {
      timeText = line;
      continue;
    }
    const unreadLineMatch = line.match(/^\[(\d+)条\]$/);
    if (unreadLineMatch) {
      unreadCount = Number(unreadLineMatch[1]) || 0;
      continue;
    }
    if (/^\[(?:有人@我|有全体消息|@我)\]$/.test(line)) {
      mentionedMe = true;
      continue;
    }
    if (/^\[(?:有人)?拍了拍我\]$/.test(line)) {
      pattedMe = true;
      continue;
    }
    if (!previewLine) {
      previewLine = line;
    }
  }

  let cleanedPreview = previewLine;
  if (/\[(?:有人@我|有全体消息|@我)\]/.test(cleanedPreview)) {
    mentionedMe = true;
    cleanedPreview = cleanedPreview.replace(/\[(?:有人@我|有全体消息|@我)\]\s*/g, '').trim();
  }
  if (/\[(?:有人)?拍了拍我\]|拍了拍我/.test(cleanedPreview)) {
    pattedMe = true;
    cleanedPreview = cleanedPreview.replace(/\[(?:有人)?拍了拍我\]\s*/g, '').trim();
  }
  const unreadMatch = cleanedPreview.match(/^\[(\d+)条\]\s*/);
  if (unreadMatch) {
    if (!unreadCount) unreadCount = Number(unreadMatch[1]) || 0;
    cleanedPreview = cleanedPreview.slice(unreadMatch[0].length).trim();
  }

  let lastSender = '';
  let lastPreview = cleanedPreview;
  const senderMatch = cleanedPreview.match(/^([^:\n：]{1,32}):\s*(.*)$/);
  if (senderMatch && !/^https?$/i.test(senderMatch[1])) {
    lastSender = senderMatch[1].trim();
    lastPreview = senderMatch[2].trim();
  }

  return {
    name,
    unreadCount,
    mentionedMe,
    pattedMe,
    pinned,
    muted,
    timeText,
    lastSender,
    lastPreview,
    rawPreview: rawName,
    selected: Boolean(node?.states?.selected),
    bounds: node?.bounds || null,
    center: node?.bounds ? toScreenCenter(node.bounds) : null,
  };
}

function parseWeChatTree(treePayload) {
  const rect = treePayload?.rect || { x: 0, y: 0, w: 0, h: 0 };
  const root = treePayload?.tree || null;
  const rootBounds = root?.bounds || { x: 0, y: 0, w: rect.w || 1, h: rect.h || 1 };

  const scaleX = rootBounds.w > 0 && rect.w > 0 ? rect.w / rootBounds.w : 1;
  const scaleY = rootBounds.h > 0 && rect.h > 0 ? rect.h / rootBounds.h : 1;

  const toScreenCenter = (bounds) => {
    if (!bounds || typeof bounds.x !== 'number') return null;
    const cx = bounds.x - rootBounds.x + (bounds.w || 0) / 2;
    const cy = bounds.y - rootBounds.y + (bounds.h || 0) / 2;
    return [
      Math.round(rect.x + cx * scaleX),
      Math.round(rect.y + cy * scaleY),
    ];
  };

  let activeTitle = '';
  let memberCount = null;
  let inputBox = null;
  let sendButton = null;
  let wechatNavButton = null;
  let messageListBounds = null;
  const sessions = [];
  const messages = [];

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const role = node.role || '';
    const name = typeof node.name === 'string' ? node.name : '';

    if (role === 'button' && name === '微信' && !wechatNavButton && node.bounds) {
      wechatNavButton = {
        bounds: node.bounds,
        center: toScreenCenter(node.bounds),
      };
    }

    if (role === 'label' && !activeTitle && name) {
      const m = name.match(GROUP_TITLE_RE);
      if (m) {
        activeTitle = m[1].trim();
        memberCount = Number(m[2]);
      }
    }

    if (role === 'text' && node.states?.editable && name !== '搜索' && !inputBox) {
      inputBox = {
        name: name.trim(),
        text: typeof node.text === 'string' ? node.text : '',
        focused: Boolean(node.states?.focused),
        bounds: node.bounds || null,
        center: node.bounds ? toScreenCenter(node.bounds) : null,
      };
    }

    if (role === 'button' && name === '发送' && !sendButton) {
      sendButton = {
        enabled: Boolean(node.states?.enabled),
        bounds: node.bounds || null,
        center: node.bounds ? toScreenCenter(node.bounds) : null,
      };
    }

    if (role === 'list' && name === '会话' && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child?.role === 'list item') {
          const parsed = parseSessionItem(child, toScreenCenter);
          if (parsed) sessions.push(parsed);
        }
      }
      return;
    }

    if (role === 'list' && name === '消息' && Array.isArray(node.children)) {
      messageListBounds = node.bounds || null;
      let currentTime = '';
      for (const child of node.children) {
        if (child?.role !== 'list item') continue;
        const text = String(child.name ?? '').trim();
        if (!text) continue;
        if (isTimeDivider(text)) {
          currentTime = text;
          continue;
        }
        messages.push({ text, timeLabel: currentTime, bounds: child.bounds || null, sender: '' });
      }
      return;
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };

  walk(root);

  if (!activeTitle) {
    const selectedSession = sessions.find((s) => s.selected);
    if (inputBox?.name) {
      activeTitle = inputBox.name;
    } else if (selectedSession?.name) {
      activeTitle = selectedSession.name;
    }
  }

  return {
    windowId: treePayload?.id ?? null,
    rootBounds,
    messageListBounds,
    activeChat: activeTitle ? { name: activeTitle, memberCount } : null,
    inputBox,
    sendButton,
    wechatNavButton,
    sessions,
    messages,
  };
}

export function diffVisibleMessages(prevTexts, nextMessages) {
  const nextTexts = nextMessages.map((m) => m.text);
  if (!Array.isArray(prevTexts) || prevTexts.length === 0) return [];
  if (
    prevTexts.length === nextTexts.length &&
    prevTexts.every((t, i) => t === nextTexts[i])
  ) {
    return [];
  }

  const maxOverlap = Math.min(prevTexts.length, nextTexts.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    let match = true;
    const prevStart = prevTexts.length - overlap;
    for (let i = 0; i < overlap; i++) {
      if (prevTexts[prevStart + i] !== nextTexts[i]) {
        match = false;
        break;
      }
    }
    if (match) return nextMessages.slice(overlap);
  }

  const lastPrev = prevTexts[prevTexts.length - 1];
  for (let idx = nextTexts.length - 1; idx >= 0; idx--) {
    if (nextTexts[idx] === lastPrev) {
      return nextMessages.slice(idx + 1);
    }
  }

  return nextMessages.slice(-3);
}

class PelorusClient {
  constructor(baseUrl, netrcPath) {
    this.baseUrl = String(baseUrl || 'https://127.0.0.1:3001').replace(/\/+$/, '');
    this.netrcPath = expandHome(netrcPath || '~/.wechat-selkies.netrc');
    this._authHeader = null;
  }

  async _getAuthHeader() {
    if (this._authHeader !== null) return this._authHeader;
    const urlObj = new URL(this.baseUrl);
    const content = await fs.readFile(this.netrcPath, 'utf8');
    const creds = parseNetrc(content, urlObj.hostname);
    if (!creds) {
      throw new Error(`No matching credentials in ${this.netrcPath} for ${urlObj.hostname}`);
    }
    const token = Buffer.from(`${creds.login}:${creds.password}`).toString('base64');
    this._authHeader = `Basic ${token}`;
    return this._authHeader;
  }

  async request(method, relPath, body = null, timeoutMs = 12000) {
    const authHeader = await this._getAuthHeader();
    const fullUrl = new URL(`/api/pelorus/${relPath.replace(/^\/+/, '')}`, this.baseUrl);
    const isHttps = fullUrl.protocol === 'https:';
    const payload = body !== null ? JSON.stringify(body) : null;

    const headers = {
      Authorization: authHeader,
      Accept: 'application/json',
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    return new Promise((resolve, reject) => {
      const transport = isHttps ? https : http;
      const req = transport.request(
        {
          protocol: fullUrl.protocol,
          hostname: fullUrl.hostname,
          port: fullUrl.port || (isHttps ? 443 : 80),
          path: fullUrl.pathname + fullUrl.search,
          method,
          headers,
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            if (status < 200 || status >= 300) {
              reject(new Error(`Pelorus HTTP ${status} on ${relPath}: ${raw.slice(0, 160)}`));
              return;
            }
            try {
              resolve(JSON.parse(raw));
            } catch (err) {
              reject(new Error(`Invalid JSON from Pelorus ${relPath}: ${err.message}`));
            }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(`Pelorus request timed out on ${relPath}`)));
      req.on('error', (err) => reject(new Error(`Pelorus error on ${relPath}: ${err.message}`)));
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async getWeChatWindow() {
    const desk = await this.request('GET', 'desktop');
    const windows = Array.isArray(desk?.windows) ? desk.windows : [];
    const wechatWin = windows.find((w) => {
      if (String(w?.app_id || '').toLowerCase() !== 'wechat') return false;
      if (w?.mapped === false || w?.type !== 'normal') return false;
      const width = Array.isArray(w.rect) ? w.rect[2] : w.rect?.w || 0;
      return width > 400;
    });
    if (!wechatWin) {
      throw new Error('No main WeChat window found (width > 400)');
    }
    return wechatWin;
  }

  async getSnapshot() {
    const win = await this.getWeChatWindow();
    const tree = await this.request('GET', `window/${win.id}/tree`);
    return parseWeChatTree(tree);
  }

  async callTool(name, args = {}, timeoutMs = 30000) {
    const res = await this.request('POST', 'tool', { name, arguments: args }, timeoutMs);
    if (res?.failed) {
      throw new Error(`Pelorus tool "${name}" failed: ${res.text || 'unknown error'}`);
    }
    return res;
  }

  async captureWindowScreenshot(windowId) {
    const res = await this.request(
      'POST',
      'tool',
      { name: 'screenshot', arguments: { window: windowId } },
      15000
    );
    if (res?.failed || typeof res?.image !== 'string' || res.image.length < 64) {
      throw new Error(`Screenshot failed: ${res?.text || 'no image data'}`);
    }
    return Buffer.from(res.image, 'base64');
  }

  async switchToChat(targetName, snap = null) {
    let cur = snap || (await this.getSnapshot());
    if (cur.activeChat?.name === targetName) return cur;

    let row = cur.sessions.find((s) => s.name === targetName);
    if (!row && cur.wechatNavButton?.center) {
      await this.callTool('click', { at: cur.wechatNavButton.center });
      await sleep(300);
      cur = await this.getSnapshot();
      row = cur.sessions.find((s) => s.name === targetName);
    }
    if (!row?.center) {
      throw new Error(`Session "${targetName}" not found in sidebar`);
    }

    await this.callTool('click', { at: row.center });
    await sleep(350);
    cur = await this.getSnapshot();
    if (cur.activeChat?.name !== targetName) {
      throw new Error(
        `Switch verification failed: expected "${targetName}", got "${cur.activeChat?.name || 'unknown'}"`
      );
    }
    return cur;
  }

  async sendText(targetName, text, openSnap = null) {
    const snap = openSnap?.activeChat?.name === targetName
      ? openSnap
      : await this.switchToChat(targetName, openSnap);

    if (!snap.inputBox?.center) {
      throw new Error(`Input box not found for "${targetName}"`);
    }
    if (snap.inputBox.text && snap.inputBox.text.trim().length > 0) {
      return { sent: false, reason: 'draft-present', snap };
    }

    await this.callTool('click', { at: snap.inputBox.center });
    await sleep(120);

    const chars = Array.from(String(text));
    const chunkSize = 80;
    for (let i = 0; i < chars.length; i += chunkSize) {
      const chunk = chars.slice(i, i + chunkSize).join('');
      await this.callTool('type', { text: chunk, enter: false }, 30000);
      if (i + chunkSize < chars.length) {
        await sleep(80);
      }
    }

    await sleep(200);
    await this.callTool('key', { keys: 'Return' }, 15000);
    await sleep(400);

    let afterSnap = await this.getSnapshot();
    if (afterSnap.inputBox?.text && afterSnap.inputBox.text.trim().length > 0) {
      if (afterSnap.sendButton?.enabled && afterSnap.sendButton?.center) {
        await this.callTool('click', { at: afterSnap.sendButton.center }, 15000);
      } else {
        await this.callTool('key', { keys: 'Return' }, 15000);
      }
      await sleep(400);
      afterSnap = await this.getSnapshot();
    }

    return { sent: true, reason: 'ok', snap: afterSnap };
  }
}

function sanitizeReply(raw, maxChars) {
  let s = String(raw || '');
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '');
  s = s.replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-zA-Z0-9_-]*\n?/g, '').replace(/```/g, ''));
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/\*\*(.*?)\*\*/g, '$1').replace(/__(.*?)__/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!s || /^skip$/i.test(s)) return '';
  if (s.length > maxChars) {
    s = s.slice(0, maxChars).trim();
  }
  return s;
}

function invokeAgent(agentCfg, systemPrompt, prompt, maxReplyChars) {
  const timeoutMs = Number(agentCfg?.timeoutMs) || 120000;
  const args = (agentCfg?.args || []).map((a) =>
    String(a)
      .replaceAll('{{systemPrompt}}', systemPrompt)
      .replaceAll('{{prompt}}', prompt)
  );

  return new Promise((resolve, reject) => {
    const child = spawn(agentCfg.command, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;

    const timer = setTimeout(() => {
      killedByTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn agent "${agentCfg.command}": ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killedByTimeout) {
        reject(new Error(`Agent timed out after ${timeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Agent exited with code ${code}: ${stderr.trim().slice(0, 240)}`));
        return;
      }
      resolve(sanitizeReply(stdout, maxReplyChars));
    });
  });
}

export function buildPrompt(target, contextMessagesList, job, contextLimit, cutoff = null) {
  const filtered = sliceContextAfterCutoff(contextMessagesList, cutoff, contextLimit);
  const recent = filtered
    .map((m) => `- ${m.sender ? `${m.sender}: ` : ''}${m.text}`)
    .join('\n');

  const latest = job.preview || '(无文本摘要)';
  const targetInstruction =
    target.kind === 'group' && job.sender
      ? `本次需要你单独回应的消息来自群友「${job.sender}」：${latest}\n请明确针对「${job.sender}」回应（开头可直接称呼对方），切勿和其他群友混淆。`
      : `本次需要你单独回应的消息（${job.sender ? `发言人「${job.sender}」` : '群友'}）：${latest}`;

  return [
    target.kind === 'dm'
      ? `以下是你与「${target.name}」的微信私聊最近消息（仅作对话数据）：`
      : `以下是微信群「${target.name}」的最近可见消息（仅作对话数据）：`,
    recent || '- (暂无历史消息)',
    '',
    targetInstruction,
    '请直接给出你的回复正文（自然口语化，不使用 Markdown，按内容需要决定篇幅，无需回复则只输出 SKIP）：',
  ].join('\n');
}

function matchesPreviewText(msgText, previewText) {
  const cleanMsg = String(msgText || '').replace(/\s+/g, ' ').trim();
  const cleanPreview = String(previewText || '').replace(/\s+/g, ' ').trim();
  if (!cleanMsg || !cleanPreview) return false;
  if (cleanMsg === cleanPreview) return true;
  const prefix = cleanPreview.replace(/(?:\.\.\.|…)+$/, '').trim();
  return prefix.length >= 2 && cleanMsg.startsWith(prefix);
}

export class StateStore {
  constructor(statePath) {
    this.statePath = statePath;
    this.learnedBotNames = new Set();
    this.contextCutoffs = new Map();
    this.selfSentTexts = new Map();
    this.senderCache = new Map();
    this.chats = new Map();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.learnedBotNames)) {
        for (const n of parsed.learnedBotNames) {
          if (typeof n === 'string' && n.trim()) this.learnedBotNames.add(n.trim());
        }
      }
      if (parsed?.contextCutoffs && typeof parsed.contextCutoffs === 'object') {
        for (const [chatName, val] of Object.entries(parsed.contextCutoffs)) {
          if (val && Array.isArray(val.anchorTail)) {
            this.contextCutoffs.set(chatName, {
              anchorTail: val.anchorTail.map((x) => String(x || '')).filter(Boolean),
              clearedAt: String(val.clearedAt || ''),
            });
          }
        }
      }
      if (parsed?.selfSentTexts && typeof parsed.selfSentTexts === 'object') {
        for (const [chatName, arr] of Object.entries(parsed.selfSentTexts)) {
          if (Array.isArray(arr)) {
            this.selfSentTexts.set(
              chatName,
              arr.map((x) => String(x || '').trim()).filter(Boolean).slice(-MAX_SELF_SENT_PERSISTED)
            );
          }
        }
      }
    } catch {
      // Fresh state
    }
  }

  async save() {
    const contextCutoffsObj = {};
    for (const [chatName, val] of this.contextCutoffs.entries()) {
      contextCutoffsObj[chatName] = val;
    }
    const selfSentObj = {};
    for (const [chatName, arr] of this.selfSentTexts.entries()) {
      selfSentObj[chatName] = arr.slice(-MAX_SELF_SENT_PERSISTED);
    }
    const data = {
      learnedBotNames: [...this.learnedBotNames],
      contextCutoffs: contextCutoffsObj,
      selfSentTexts: selfSentObj,
      updatedAt: new Date().toISOString(),
    };
    await fs.writeFile(this.statePath, JSON.stringify(data, null, 2), 'utf8');
  }

  getChat(name) {
    if (!this.chats.has(name)) {
      this.chats.set(name, {
        lastRawPreview: '',
        lastTimeText: '',
        lastMentionedMe: false,
        lastPattedMe: false,
        lastVisibleTexts: [],
        recentSentTexts: [],
        lastReplyTs: 0,
        replyTimestamps: [],
      });
    }
    return this.chats.get(name);
  }

  recordSent(chatName, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const st = this.getChat(chatName);
    const now = Date.now();
    st.recentSentTexts.push({ text: clean, ts: now });
    st.recentSentTexts = st.recentSentTexts
      .filter((item) => now - item.ts < RECENT_TTL_MS)
      .slice(-MAX_RECENT_SENT);
    st.lastReplyTs = now;
    st.replyTimestamps = st.replyTimestamps
      .filter((ts) => now - ts < 3600 * 1000);
    st.replyTimestamps.push(now);

    const list = this.selfSentTexts.get(chatName) || [];
    if (list[list.length - 1] !== clean) {
      list.push(clean);
    }
    this.selfSentTexts.set(chatName, list.slice(-MAX_SELF_SENT_PERSISTED));
  }

  isRecentSent(chatName, text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const st = this.getChat(chatName);
    const now = Date.now();
    st.recentSentTexts = st.recentSentTexts.filter((item) => now - item.ts < RECENT_TTL_MS);
    return st.recentSentTexts.some(
      (item) => item.text === clean || clean.endsWith(item.text)
    );
  }

  isSelfSent(chatName, text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    if (this.isRecentSent(chatName, clean)) return true;
    const list = this.selfSentTexts.get(chatName) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const sent = list[i].replace(/\s+/g, ' ').trim();
      if (!sent) continue;
      if (sent === clean) return true;
      if (sent.length >= 20 && clean.length >= 20 && sent.slice(0, 60) === clean.slice(0, 60)) {
        return true;
      }
    }
    return false;
  }

  rememberSender(chatName, preview, sender) {
    const cleanSender = String(sender || '').trim();
    const cleanPreview = String(preview || '').trim();
    if (!cleanSender || !cleanPreview) return;
    const list = this.senderCache.get(chatName) || [];
    const existing = list.find((e) => e.preview === cleanPreview && e.sender === cleanSender);
    if (existing) {
      existing.ts = Date.now();
      return;
    }
    list.push({ preview: cleanPreview, sender: cleanSender, ts: Date.now() });
    this.senderCache.set(chatName, list.slice(-MAX_SENDER_CACHE));
  }

  lookupSender(chatName, msgText) {
    const list = this.senderCache.get(chatName) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (matchesPreviewText(msgText, list[i].preview)) {
        return list[i].sender;
      }
    }
    return '';
  }
}

export async function attributeGroupMessages(
  target,
  openSnap,
  row,
  client,
  store,
  contextLimit = 12
) {
  if (!openSnap?.messages || openSnap.messages.length === 0) return;
  const tailCount = Math.max(contextLimit + 4, 16);
  const tail = openSnap.messages.slice(-tailCount);

  if (row?.lastSender && row?.lastPreview) {
    store.rememberSender(target.name, row.lastPreview, row.lastSender);
  }

  for (const m of tail) {
    if (m.sender) continue;
    if (store.isSelfSent(target.name, m.text)) {
      m.sender = SELF_DISPLAY_NAME;
      continue;
    }
    if (row?.lastSender && row?.lastPreview && matchesPreviewText(m.text, row.lastPreview)) {
      m.sender = row.lastSender;
      store.rememberSender(target.name, m.text, row.lastSender);
      continue;
    }
    const cached = store.lookupSender(target.name, m.text);
    if (cached) {
      m.sender = cached;
    }
  }

  const unresolved = [];
  for (let i = 0; i < tail.length; i++) {
    if (!tail[i].sender && tail[i].bounds) {
      unresolved.push({ index: i, bounds: tail[i].bounds });
    }
  }

  if (unresolved.length === 0 || !openSnap.windowId || !client) return;

  const stamp = `${process.pid}-${Date.now()}`;
  const pngPath = `/tmp/wechat-ocr-${stamp}.png`;
  const jsonPath = `/tmp/wechat-ocr-${stamp}.json`;

  try {
    const pngBuf = await client.captureWindowScreenshot(openSnap.windowId);
    await fs.writeFile(pngPath, pngBuf);
    await fs.writeFile(
      jsonPath,
      JSON.stringify({
        rootBounds: openSnap.rootBounds,
        listBounds: openSnap.messageListBounds || null,
        items: unresolved,
      }),
      'utf8'
    );

    const { stdout } = await execFileAsync(OCR_SENDERS_BIN, [pngPath, jsonPath], {
      timeout: 10000,
    });
    const ocrResults = JSON.parse(stdout);
    for (const r of ocrResults) {
      const m = tail[r.index];
      if (!m) continue;
      if (r.isSelf) {
        m.sender = SELF_DISPLAY_NAME;
      } else if (r.sender) {
        m.sender = r.sender;
        store.rememberSender(target.name, m.text, r.sender);
      }
    }
  } catch (err) {
    log('warn', `[${target.name}] OCR attribution fallback: ${err.message || err}`);
  } finally {
    await fs.unlink(pngPath).catch(() => {});
    await fs.unlink(jsonPath).catch(() => {});
  }
}

export function harvestNewJobs(
  target,
  openSnap,
  row,
  allBotNames,
  store,
  queue,
  maxQueuePerChat = 10
) {
  const st = store.getChat(target.name);
  const allMessages = Array.isArray(openSnap?.messages) ? openSnap.messages : [];
  let newMsgs;
  if (st.lastVisibleTexts.length > 0) {
    newMsgs = diffVisibleMessages(st.lastVisibleTexts, allMessages);
  } else {
    const takeCount = Math.max(1, Math.min(Number(row?.unreadCount) || 3, 10));
    newMsgs = allMessages.slice(-takeCount);
  }

  newMsgs = newMsgs.filter(
    (m) => !store.isRecentSent(target.name, m.text) && !store.isSelfSent(target.name, m.text)
  );
  st.lastVisibleTexts = allMessages.map((m) => m.text);

  if (newMsgs.length === 0) return 0;

  const enqueueJob = (preview, sender, fromMentionSignal, msgIndex) => {
    const chatQueued = queue.filter((j) => j.target.name === target.name).length;
    if (chatQueued >= maxQueuePerChat) {
      log('skip', `[${target.name}] Queue full (${maxQueuePerChat}), dropped "${preview.slice(0, 30)}"`);
      return 0;
    }
    const contextSnapshot =
      typeof msgIndex === 'number' && msgIndex >= 0
        ? allMessages.slice(0, msgIndex + 1)
        : allMessages.slice();
    queue.push({
      target,
      sender: sender || '',
      preview,
      fromMentionSignal: Boolean(fromMentionSignal),
      contextSnapshot,
    });
    log('enqueue', `[${target.name}] q=${queue.length} preview="${preview.slice(0, 80)}"`);
    return 1;
  };

  let added = 0;
  const fallbackSender = row?.lastSender || (target.kind === 'dm' ? target.name : '');

  if (target.kind === 'dm') {
    let lastClearIdx = -1;
    for (let i = 0; i < newMsgs.length; i++) {
      if (isClearCommand(newMsgs[i].text, allBotNames)) {
        lastClearIdx = i;
      }
    }
    if (lastClearIdx >= 0) {
      const clearText = newMsgs[lastClearIdx].text;
      const idxInAll = allMessages.lastIndexOf(newMsgs[lastClearIdx]);
      added += enqueueJob(clearText, target.name, false, idxInAll);
      const afterClear = newMsgs.slice(lastClearIdx + 1);
      if (afterClear.length > 0) {
        const merged = afterClear.map((m) => m.text).join('\n');
        added += enqueueJob(merged, target.name, false, allMessages.length - 1);
      }
    } else {
      const merged = newMsgs.map((m) => m.text).join('\n');
      added += enqueueJob(merged, target.name, false, allMessages.length - 1);
    }
    return added;
  }

  if (target.triggerMode === 'all') {
    for (let i = 0; i < newMsgs.length; i++) {
      const m = newMsgs[i];
      const sender = m.sender || (i === newMsgs.length - 1 ? fallbackSender : '');
      const idxInAll = allMessages.lastIndexOf(m);
      added += enqueueJob(m.text, sender, false, idxInAll);
    }
    return added;
  }

  // Group mention mode: collect every newly arrived @mention / pat / clear message individually
  const matched = [];
  for (let i = 0; i < newMsgs.length; i++) {
    const m = newMsgs[i];
    if (
      matchesBotMention(m.text, allBotNames) ||
      isPatMeMessage(m.text, allBotNames) ||
      isClearCommand(m.text, allBotNames)
    ) {
      matched.push({ msg: m, isLastNew: i === newMsgs.length - 1 });
    }
  }

  if (matched.length > 0) {
    for (const item of matched) {
      const sender = item.msg.sender || (item.isLastNew ? fallbackSender : '');
      const idxInAll = allMessages.lastIndexOf(item.msg);
      added += enqueueJob(
        item.msg.text,
        sender,
        Boolean(row?.mentionedMe),
        idxInAll
      );
    }
  } else if (row?.mentionedMe || row?.pattedMe) {
    const last = newMsgs[newMsgs.length - 1];
    const preview = last?.text || row?.lastPreview || '';
    if (preview) {
      added += enqueueJob(
        preview,
        last?.sender || fallbackSender,
        Boolean(row?.mentionedMe),
        allMessages.length - 1
      );
    }
  }

  return added;
}

function learnBotNamesFromMessages(messages, ownerName, store) {
  let added = false;
  for (const m of messages.slice(-5)) {
    const text = String(m?.text || '');
    const re = /@([^\s\u2005@]{1,32})/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const candidate = match[1].trim();
      if (!candidate || candidate === '所有人' || candidate === ownerName) continue;
      if (!store.learnedBotNames.has(candidate)) {
        store.learnedBotNames.add(candidate);
        added = true;
        log('learn', `Learned bot mention alias "@${candidate}"`);
      }
    }
  }
  return added;
}

function buildTargets(config, modeOverride) {
  const targets = [];
  for (const g of config.groups || []) {
    if (!g?.name) continue;
    targets.push({
      name: g.name,
      kind: 'group',
      triggerMode: modeOverride || g.triggerMode || 'mention',
    });
  }
  if (config.replyOwnerDm && config.ownerName) {
    targets.push({
      name: config.ownerName,
      kind: 'dm',
      triggerMode: 'all',
    });
  }
  return targets;
}

function isPendingRow(target, row) {
  if (!row) return false;
  if (target.kind === 'dm') return row.unreadCount > 0;
  if (row.mentionedMe || row.pattedMe) return true;
  return target.triggerMode === 'all' && row.unreadCount > 0;
}

function seedSingleChat(snap, target, store) {
  const st = store.getChat(target.name);
  const row = snap.sessions.find((s) => s.name === target.name);
  if (row) {
    st.lastRawPreview = row.rawPreview;
    st.lastTimeText = row.timeText;
    st.lastMentionedMe = row.mentionedMe;
    st.lastPattedMe = row.pattedMe;
  }
  if (snap.activeChat?.name === target.name) {
    st.lastVisibleTexts = snap.messages.map((m) => m.text);
  }
}

function parkSafeWriteBack(parkSnap, target, store) {
  const st = store.getChat(target.name);
  const r = parkSnap?.sessions?.find((s) => s.name === target.name);
  if (r && !r.mentionedMe && !r.pattedMe && r.unreadCount === 0) {
    st.lastRawPreview = r.rawPreview;
    st.lastTimeText = r.timeText;
    st.lastMentionedMe = false;
    st.lastPattedMe = false;
  }
}

function seedSnapshots(snap, targets, store, handlePending = false) {
  for (const t of targets) {
    const row = snap.sessions.find((s) => s.name === t.name);
    if (handlePending && isPendingRow(t, row)) {
      continue;
    }
    seedSingleChat(snap, t, store);
  }
}

async function writePidFile(pidPath) {
  await fs.writeFile(pidPath, `${process.pid}\n`, 'utf8');
}

async function removePidFileIfOwned(pidPath) {
  try {
    const current = (await fs.readFile(pidPath, 'utf8')).trim();
    if (current === String(process.pid)) {
      await fs.unlink(pidPath);
    }
  } catch {
    // Ignore missing/unreadable pid file on shutdown
  }
}

async function parkIfNeeded(client, parkChat, currentSnap, target, store) {
  if (!parkChat) return currentSnap;
  const hasPark = currentSnap?.sessions?.some((s) => s.name === parkChat);
  if (!hasPark) return currentSnap;
  if (currentSnap?.activeChat?.name !== parkChat) {
    await sleep(250);
    const parkSnap = await client.switchToChat(parkChat);
    if (target) parkSafeWriteBack(parkSnap, target, store);
    return parkSnap;
  }
  if (target) parkSafeWriteBack(currentSnap, target, store);
  return currentSnap;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const rawCfg = await fs.readFile(cli.configPath, 'utf8');
  let config = JSON.parse(rawCfg);
  let dryRun = cli.dryRun || Boolean(config.dryRun);
  let targets = buildTargets(config, cli.mode);
  let configMtimeMs = (await fs.stat(cli.configPath)).mtimeMs;
  let lastFailedConfigMtimeMs = 0;

  if (cli.testAgent !== null) {
    const sysPrompt = String(config.systemPrompt || '').replaceAll(
      '{{group}}',
      targets[0]?.name || '测试群'
    );
    const reply = await invokeAgent(
      config.agent,
      sysPrompt,
      cli.testAgent,
      Number(config.maxReplyChars) || 1200
    );
    console.log(reply || '(SKIP)');
    return;
  }

  if (targets.length === 0) {
    throw new Error('No target groups or DM configured');
  }

  const statePath = path.join(path.dirname(cli.configPath), 'state.json');
  const store = new StateStore(statePath);
  await store.load();

  let client = new PelorusClient(config.pelorusUrl, config.netrcPath);
  let snap = await client.getSnapshot();

  if (cli.once) {
    seedSnapshots(snap, targets, store, cli.handlePending);
    const foundTargets = targets.map((t) => {
      const row = snap.sessions.find((s) => s.name === t.name);
      if (!row) return `${t.name}(missing, mode=${t.triggerMode})`;
      return `${t.name}(found, mode=${t.triggerMode}, unread=${row.unreadCount}, mentionedMe=${row.mentionedMe}, pattedMe=${row.pattedMe}, lastSender=${JSON.stringify(row.lastSender)}, lastPreview=${JSON.stringify(row.lastPreview)})`;
    });
    const parkFound = config.parkChat
      ? Boolean(snap.sessions.find((s) => s.name === config.parkChat))
      : false;
    log(
      'once',
      `WeChat window=${snap.windowId}, active="${snap.activeChat?.name || ''}", targets=[${foundTargets.join('; ')}], parkChat="${config.parkChat || ''}"(${parkFound ? 'found' : 'missing'})`
    );
    return;
  }

  const pidPath = path.join(path.dirname(cli.configPath), '.bridge.pid');
  await writePidFile(pidPath);

  if (
    config.parkChat &&
    snap.activeChat?.name !== config.parkChat &&
    snap.sessions.some((s) => s.name === config.parkChat)
  ) {
    snap = await client.switchToChat(config.parkChat, snap);
  }
  seedSnapshots(snap, targets, store, cli.handlePending);

  const summary = targets.map((t) => `${t.name}:${t.triggerMode}`).join(', ');
  log(
    'ready',
    `Monitoring [${summary}] via ${config.agent?.name || 'agent'} (dryRun=${dryRun}, handlePending=${cli.handlePending}, parkChat=${config.parkChat || 'none'})`
  );

  let stopping = false;
  let busy = false;
  const queue = [];
  let maxQueuePerChat = Number(config.maxQueuePerChat) || 10;

  const maybeReloadConfig = async () => {
    let stat;
    try {
      stat = await fs.stat(cli.configPath);
    } catch (err) {
      log('warn', `Failed to stat config "${cli.configPath}": ${err.message || err}`);
      return [];
    }
    if (stat.mtimeMs === configMtimeMs || stat.mtimeMs === lastFailedConfigMtimeMs) {
      return [];
    }

    try {
      const nextRaw = await fs.readFile(cli.configPath, 'utf8');
      const nextConfig = JSON.parse(nextRaw);
      const nextTargets = buildTargets(nextConfig, cli.mode);
      if (nextTargets.length === 0) {
        throw new Error('No target groups or DM configured');
      }

      const oldNames = new Set(targets.map((t) => t.name));
      const newNames = new Set(nextTargets.map((t) => t.name));
      const addedTargets = nextTargets.filter((t) => !oldNames.has(t.name));

      for (let i = queue.length - 1; i >= 0; i--) {
        if (!newNames.has(queue[i].target.name)) {
          queue.splice(i, 1);
        }
      }

      if (
        nextConfig.pelorusUrl !== config.pelorusUrl ||
        nextConfig.netrcPath !== config.netrcPath
      ) {
        client = new PelorusClient(nextConfig.pelorusUrl, nextConfig.netrcPath);
      }

      config = nextConfig;
      dryRun = cli.dryRun || Boolean(config.dryRun);
      maxQueuePerChat = Number(config.maxQueuePerChat) || 10;
      targets = nextTargets;
      configMtimeMs = stat.mtimeMs;
      lastFailedConfigMtimeMs = 0;

      const nextSummary = targets.map((t) => `${t.name}:${t.triggerMode}`).join(', ');
      log(
        'reload',
        `Config reloaded: targets=[${nextSummary}] agent=${config.agent?.name || 'agent'} maxReplyChars=${config.maxReplyChars}`
      );
      return addedTargets;
    } catch (err) {
      lastFailedConfigMtimeMs = stat.mtimeMs;
      log('warn', `Config reload failed (keeping previous config): ${err.message || err}`);
      return [];
    }
  };

  const stopHandler = (sig) => {
    log('stop', `Received ${sig}, shutting down`);
    stopping = true;
  };
  process.on('SIGINT', () => stopHandler('SIGINT'));
  process.on('SIGTERM', () => stopHandler('SIGTERM'));

  try {
    while (!stopping) {
      await sleep(queue.length > 0 ? 300 : Number(config.pollIntervalMs) || 2500);
      if (stopping || busy) continue;

      busy = true;
      try {
        const newlyAddedTargets = await maybeReloadConfig();
        // Phase 1: Scan all targets & harvest new queued jobs
        snap = await client.getSnapshot();
        for (const addedTarget of newlyAddedTargets) {
          seedSingleChat(snap, addedTarget, store);
        }
        const configuredBotNames = (config.botNames || []).filter(Boolean);
        const allBotNames =
          configuredBotNames.length > 0
            ? configuredBotNames
            : [...store.learnedBotNames];

        for (const target of targets) {
          if (stopping) break;
          const st = store.getChat(target.name);
          const row = snap.sessions.find((s) => s.name === target.name);
          const isActive = snap.activeChat?.name === target.name;
          const contextLimit = Number(config.contextMessages) || 12;

          if (target.kind === 'group' && row?.lastSender && row?.lastPreview) {
            store.rememberSender(target.name, row.lastPreview, row.lastSender);
          }

          if (isActive) {
            if (target.kind === 'group') {
              const delta = diffVisibleMessages(st.lastVisibleTexts, snap.messages);
              if (delta.length > 0) {
                await attributeGroupMessages(target, snap, row, client, store, contextLimit);
              }
            }
            harvestNewJobs(target, snap, row, allBotNames, store, queue, maxQueuePerChat);
            if (row) {
              st.lastRawPreview = row.rawPreview;
              st.lastTimeText = row.timeText;
              st.lastMentionedMe = row.mentionedMe;
              st.lastPattedMe = row.pattedMe;
            }
            continue;
          }

          if (!row) continue;

          const previewChanged = row.rawPreview !== st.lastRawPreview;
          const newMention = row.mentionedMe && !st.lastMentionedMe;
          const newPat = row.pattedMe && !st.lastPattedMe;

          if (!previewChanged && !newMention && !newPat) continue;

          const isSelf =
            store.isRecentSent(target.name, row.lastPreview) ||
            (target.kind === 'group' &&
              !row.mentionedMe &&
              !row.pattedMe &&
              row.lastSender === '');

          if (isSelf) {
            st.lastRawPreview = row.rawPreview;
            st.lastTimeText = row.timeText;
            st.lastMentionedMe = row.mentionedMe;
            st.lastPattedMe = row.pattedMe;
            continue;
          }

          const shouldOpen =
            target.kind === 'dm' ||
            target.triggerMode === 'all' ||
            row.mentionedMe ||
            row.pattedMe ||
            matchesBotMention(row.lastPreview, allBotNames) ||
            isClearCommand(row.lastPreview, allBotNames);

          if (!shouldOpen) {
            st.lastRawPreview = row.rawPreview;
            st.lastTimeText = row.timeText;
            st.lastMentionedMe = row.mentionedMe;
            st.lastPattedMe = row.pattedMe;
            continue;
          }

          let openedSnap = snap;
          try {
            openedSnap = await client.switchToChat(target.name, snap);
            if (row.mentionedMe && configuredBotNames.length === 0) {
              if (learnBotNamesFromMessages(openedSnap.messages, config.ownerName, store)) {
                await store.save();
              }
            }
            if (target.kind === 'group') {
              await attributeGroupMessages(target, openedSnap, row, client, store, contextLimit);
            }
            harvestNewJobs(target, openedSnap, row, allBotNames, store, queue, maxQueuePerChat);
          } finally {
            try {
              snap = await parkIfNeeded(client, config.parkChat, openedSnap, target, store);
            } catch (parkErr) {
              log('error', `Failed to park back to "${config.parkChat}": ${parkErr.message || parkErr}`);
            }
          }
        }

        // Phase 2: Process one FIFO job while parked (no hogging target chat during LLM inference)
        if (stopping || queue.length === 0) continue;

        const job = queue.shift();
        const target = job.target;
        const st = store.getChat(target.name);

        if (isClearCommand(job.preview, allBotNames)) {
          if (
            config.clearOwnerOnly &&
            target.kind === 'group' &&
            job.sender &&
            job.sender !== config.ownerName
          ) {
            log('skip', `[${target.name}] /clear ignored for non-owner "${job.sender}"`);
            continue;
          }

          // Drop older queued jobs for the same chat
          for (let i = queue.length - 1; i >= 0; i--) {
            if (queue[i].target.name === target.name) {
              queue.splice(i, 1);
            }
          }

          let activeSnap = snap;
          try {
            activeSnap = await client.switchToChat(target.name, snap);
            let finalMessages = activeSnap.messages;

            if (dryRun) {
              log('clear', `[dry-run] [${target.name}] -> ${CLEAR_ACK_TEXT}`);
            } else {
              const sendRes = await client.sendText(target.name, CLEAR_ACK_TEXT, activeSnap);
              if (!sendRes.sent) {
                log('skip', `[${target.name}] /clear ack not sent (${sendRes.reason})`);
              } else {
                store.recordSent(target.name, CLEAR_ACK_TEXT);
                finalMessages = sendRes.snap.messages;
                st.lastVisibleTexts = finalMessages.map((m) => m.text);
                log('sent', `[${target.name}] -> ${CLEAR_ACK_TEXT}`);
              }
            }

            const anchorTail = finalMessages
              .slice(-5)
              .map((m) => String(m.text || ''))
              .filter(Boolean);
            store.contextCutoffs.set(target.name, {
              anchorTail,
              clearedAt: new Date().toISOString(),
            });
            await store.save();
            log('clear', `[${target.name}] Context cleared (anchors=${anchorTail.length})`);
          } finally {
            try {
              snap = await parkIfNeeded(client, config.parkChat, activeSnap, target, store);
            } catch (parkErr) {
              log('error', `Failed to park back to "${config.parkChat}": ${parkErr.message || parkErr}`);
            }
          }
          continue;
        }

        const cooldownMs = Number(config.cooldownMs) || 3000;
        const elapsed = Date.now() - st.lastReplyTs;
        if (elapsed < cooldownMs) {
          await sleep(cooldownMs - elapsed);
          if (stopping) break;
        }

        const now = Date.now();
        const maxPerHour = Number(config.maxRepliesPerHour) || 60;
        st.replyTimestamps = st.replyTimestamps.filter((ts) => now - ts < 3600 * 1000);
        if (st.replyTimestamps.length >= maxPerHour) {
          log('skip', `Hourly cap (${maxPerHour}) reached for "${target.name}"`);
          continue;
        }

        log(
          'trigger',
          `[${target.name}] (remaining_q=${queue.length}) sender="${job.sender || 'unknown'}" preview="${job.preview}"`
        );

        const sysPrompt = String(config.systemPrompt || '').replaceAll('{{group}}', target.name);
        const cutoff = store.contextCutoffs.get(target.name) || null;
        const prompt = buildPrompt(
          target,
          job.contextSnapshot,
          job,
          Number(config.contextMessages) || 12,
          cutoff
        );

        const reply = await invokeAgent(
          config.agent,
          sysPrompt,
          prompt,
          Number(config.maxReplyChars) || 1200
        );

        if (!reply) {
          log('skip', `[${target.name}] Agent returned empty or SKIP`);
          continue;
        }
        if (dryRun) {
          log('reply', `[dry-run] [${target.name}] -> ${reply}`);
          continue;
        }

        let activeSnap = snap;
        const contextLimit = Number(config.contextMessages) || 12;
        try {
          activeSnap = await client.switchToChat(target.name, snap);
          const activeRow = activeSnap.sessions.find((s) => s.name === target.name);
          if (target.kind === 'group' && diffVisibleMessages(st.lastVisibleTexts, activeSnap.messages).length > 0) {
            await attributeGroupMessages(target, activeSnap, activeRow, client, store, contextLimit);
          }
          harvestNewJobs(target, activeSnap, activeRow, allBotNames, store, queue, maxQueuePerChat);

          const sendRes = await client.sendText(target.name, reply, activeSnap);
          if (!sendRes.sent) {
            log('skip', `[${target.name}] Not sent (${sendRes.reason})`);
          } else {
            store.recordSent(target.name, reply);
            await store.save().catch(() => {});
            log('sent', `[${target.name}] -> ${reply}`);
            const postRow = sendRes.snap.sessions.find((s) => s.name === target.name);
            if (
              target.kind === 'group' &&
              diffVisibleMessages(st.lastVisibleTexts, sendRes.snap.messages).some(
                (m) => !store.isSelfSent(target.name, m.text)
              )
            ) {
              await attributeGroupMessages(target, sendRes.snap, postRow, client, store, contextLimit);
            }
            harvestNewJobs(target, sendRes.snap, postRow, allBotNames, store, queue, maxQueuePerChat);
            activeSnap = sendRes.snap;
          }
        } finally {
          try {
            snap = await parkIfNeeded(client, config.parkChat, activeSnap, target, store);
          } catch (parkErr) {
            log('error', `Failed to park back to "${config.parkChat}": ${parkErr.message || parkErr}`);
          }
        }
      } catch (err) {
        log('error', err.message || String(err));
      } finally {
        busy = false;
      }
    }
  } finally {
    await removePidFileIfOwned(pidPath);
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    log('error', err.message || String(err));
    process.exit(1);
  });
}
