import fs from 'fs';
import path from 'path';
import http from 'http';
import vm from 'vm';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { chromium } from 'playwright';

const apiKey = process.env.NVIDIA_API_KEY;
const issueNumber = process.env.ISSUE_NUMBER || '';
const title = process.env.ISSUE_TITLE || '';
const body = process.env.ISSUE_BODY || '';

if (!apiKey) {
  console.error('Missing NVIDIA_API_KEY secret!');
  process.exit(1);
}

const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
const SUBPATH_PREFIX = '/app-preview';
const LOCAL_BASE = 'http://localhost:4173' + SUBPATH_PREFIX + '/';
const ROOT_DIR = process.cwd();

const CORE_FILES = new Set(['index.html', 'style.css', 'app.js']);
const BLOCKED_ROOT_FILES = new Set(['agent.mjs', 'package.json', 'package-lock.json', 'preview.png', 'build-log.md']);
const EXTRA_FILE_REGEX = /^[a-zA-Z0-9_-]+\.(js|json|svg)$/i;

const DEFAULT_MAX_TOKENS = 32768;
const IDLE_TIMEOUT_MS = 60000;
const MAX_CONTINUATIONS = 2;
const MAX_TECH_DEBUG_ATTEMPTS = 3;
const MAX_POST_REVIEW_DEBUG_ATTEMPTS = 2;

const FAST_NANO_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const SUPER_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const ULTRA_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const FLASH_MODELS = ['minimaxai/minimax-m3.1-flash', 'z-ai/glm-5.3-flash'];

const BOSS_MODELS = [ULTRA_MODEL, SUPER_MODEL, ...FLASH_MODELS];
const LUI_DESIGN_MODELS = [SUPER_MODEL, ULTRA_MODEL, ...FLASH_MODELS];
const LUI_VISION_MODEL = SUPER_MODEL;
const DAN_CODE_MODELS = [ULTRA_MODEL, SUPER_MODEL, ...FLASH_MODELS, FAST_NANO_MODEL];

const INFRA_RULES = [
  'TECHNICAL ENVIRONMENT CONSTRAINTS (runtime rules only — all visual style choices remain completely free):',
  '- Static site hosted on GitHub Pages under a subpath (e.g. /repo-name/). Use relative paths ONLY (href="style.css", src="app.js", src="./assets/...", fetch("./data.json")) — never leading "/".',
  '- Never put raw unencoded <svg ...> markup inside an HTML src attribute — use inline <svg>, <canvas>, or properly encoded data:image/svg+xml;charset=utf-8,...',
  '- Core root files are "index.html", "style.css", and "app.js" (additional root .js/.json/.svg files are allowed when genuinely needed).',
  '- Target mobile viewport is 390x844 portrait with zero horizontal overflow and no horizontally clipped visible buttons/controls.',
  '- Never use blocking browser dialogs (alert(), confirm(), prompt()).',
  '- On incremental updates, keep existing local ./assets/asset-* files intact unless asked to replace or remove them.',
  '- Optional pipeline capability: if you want the build pipeline to download a local real photo into ./assets/, you may reference src="photo://concise+english+keywords" (completely optional; ignore it when it does not fit).',
  '- Always output complete, working code without placeholders or truncation comments.'
].join('\n');

const CRAFT_STANDARDS = [
  'SHIPPED MOBILE PRODUCT CRAFT STANDARDS (style, palette, light/dark mode, mood, and typography are 100% FREE — these are universal usability & polish bars, NOT a visual template):',
  '- Spatial balance: Size the main workspace/canvas/content area to fill the 390x844 screen meaningfully; avoid giant empty/dead vertical voids above or below.',
  '- Overlay & handle precision: When drawing draggable handles, crop corners, pins, or selections over an image/canvas, place them directly on the ACTUAL target object coordinates (never stranded on the outer container border). Connect corner handles with crisp lines and a subtle dimmed mask outside the selection, and add enough inner padding around the image frame so edge handles never clip against the 390px screen sides.',
  '- Primary actions front and center: Place the user\'s most important actions (e.g., upload from gallery, camera capture, add/create, main CTA) directly on the main screen with crisp, single-line, typo-free labels — never bury primary actions inside a hidden menu. When both gallery upload and camera capture are requested on mobile, use TWO separate file inputs/buttons: gallery WITHOUT capture (`accept="image/*"`), and camera WITH `capture="environment"`.',
  '- Polished demo/sample states: Any built-in sample scene or preview graphic must look deliberate and realistic (subtle shadow, proper layout, crisp readable details) — never a crude 5-line wireframe and never text overlapping drawn lines or shapes.',
  '- Touch comfort & feedback: Give interactive targets comfortable tap areas (keep visual handles refined and clean rather than giant blobs that cover the target), and disable accidental page scroll during canvas drags (`touch-action: none`).',
  '- Language fidelity: Every user-facing UI label, button, tooltip, and sample text inside the app MUST match the target app language specified in the prompt (never leak Hebrew team-chat language into an English app, or vice versa).'
].join('\n');

const issueText = title + '\n' + body;
const followUpMatch = body.match(/=== FOLLOW-UP INSTRUCTION ===\s*([\s\S]*)$/i);
const rawFollowUpCmd = followUpMatch ? followUpMatch[1].trim() : '';
const cleanFollowUpCmd = rawFollowUpCmd.replace(/^(?:\/(?:update|fix)\b\s*)+/i, '').trim();
const scratchRegex = /\b(from\s+scratch|scratch\s+build|complete\s+rebuild|wipe\s+old|clean\s+slate)\b|מאפס|מ-0|מחדש\s+לגמרי/i;
const isScratchByRegex = followUpMatch ? scratchRegex.test(cleanFollowUpCmd) : scratchRegex.test(issueText);
const hasExistingCore = fs.existsSync('index.html') && fs.existsSync('app.js');
const isFollowUpCommand = Boolean(followUpMatch) && Boolean(cleanFollowUpCmd) && hasExistingCore;
const noDataRegex = /\b(no\s+data\.json|without\s+(?:any\s+)?(?:external\s+)?json|ignore\s+data\.json|remove\s+data\.json|do\s+not\s+(?:create|use|fetch)\s+(?:any\s+)?(?:external\s+)?json)\b|בלי\s+data\.json/i;
const explicitlyNoData = noDataRegex.test(followUpMatch ? cleanFollowUpCmd : issueText);
const explicitDataRequest = !explicitlyNoData && /\b(data\.json|quiz\s+bank|flashcards?\s+deck|trivia\s+database)\b|מאגר\s+שאלות|מאגר\s+כרטיסיות/i.test(followUpMatch ? cleanFollowUpCmd : issueText);
const regexExpectsJoystick = /\b(joystick|thumbstick|virtual\s*stick)\b|ג'ויסטיק|גויסטיק/i.test(issueText);

const workLog = [];
let summaryFinalized = false;

function shortModelName(modelId) {
  return String(modelId || 'unknown').split('/').pop();
}

function buildModelMeta(res) {
  return {
    model: res?.model || 'unknown',
    primaryModel: res?.primaryModel || res?.model || 'unknown',
    usedThinking: Boolean(res?.usedThinking),
    usedEffort: res?.usedEffort || (res?.usedThinking ? 'medium' : 'none'),
    fallbackEvents: Array.isArray(res?.fallbackEvents) ? res.fallbackEvents : []
  };
}

function formatModelBadge(meta) {
  if (!meta || !meta.model) return '`unknown`';
  const chosen = shortModelName(meta.model);
  const thinkLabel = meta.usedThinking ? 'think:' + meta.usedEffort : 'no-think';
  const events = Array.isArray(meta.fallbackEvents) ? meta.fallbackEvents : [];
  if (events.length === 0) {
    return '`' + chosen + '` (' + thinkLabel + ')';
  }
  const failedSummary = [...new Set(events.map(e => shortModelName(e.model) + ' [' + e.reason + ']'))];
  const switchedModel = meta.primaryModel && meta.primaryModel !== meta.model;
  const tag = switchedModel ? '⚠️ fallback' : '⚠️ retry';
  return '`' + chosen + '` (' + thinkLabel + ') · *' + tag + ' אחרי: ' + failedSummary.slice(0, 3).join('; ') + '*';
}

function formatDanModelsSummary(results) {
  const active = results.filter(r => r.modelMeta);
  if (active.length === 0) return '`unknown`';
  const uniqueBadges = [...new Set(active.map(r => formatModelBadge(r.modelMeta)))];
  if (uniqueBadges.length === 1) return uniqueBadges[0];
  return active.map(r => '`' + r.fileName + '`: ' + formatModelBadge(r.modelMeta)).join(' | ');
}

function translateErrorToHebrew(rawMsg) {
  const dupMatch = rawMsg.match(/Identifier\s+'([^']+)'\s+has\s+already\s+been\s+declared/i);
  if (dupMatch) {
    return 'שגיאת תחביר: המשתנה `' + dupMatch[1] + '` הוגדר פעמיים בקוד JavaScript.';
  }
  if (/Cannot read properties of null|addEventListener/i.test(rawMsg)) {
    return 'שגיאת ריצה ב-JavaScript: ניסיון להצמיד מאזין אירועים לאלמנט שלא נמצא ב-HTML.';
  }
  if (/SyntaxError/i.test(rawMsg)) {
    const detail = rawMsg.split('\n').find(l => /SyntaxError:/i.test(l)) || '';
    return 'שגיאת תחביר (SyntaxError) בקוד JavaScript' + (detail ? ' (' + detail.trim() + ')' : '') + '.';
  }
  if (/locator\.click|locator\.evaluate|Timeout/i.test(rawMsg)) {
    return 'לחיצה על כפתור בבדיקת הדפדפן התעכבה בזמן רינדור או גלילה של הממשק.';
  }
  if (/Clipped Button Bug/i.test(rawMsg)) {
    const detail = rawMsg.replace(/^Clipped Button Bug\s*\([^)]*\):\s*/i, '');
    return 'כפתור או פקד אינטראקטיבי נחתך לרוחב ב־390px: ' + detail;
  }
  if (/Horizontal overflow/i.test(rawMsg)) {
    return 'זוהתה חריגה לרוחב (גלילה אופקית) במסך מובייל ברוחב 390px.';
  }
  if (/Blank Screen Bug/i.test(rawMsg)) {
    return 'המסך הראשוני נטען ריק ללא אלמנטים גלויים למשתמש.';
  }
  if (/truncated/i.test(rawMsg)) {
    return 'הקוד שנוצר נקטע באמצע בגלל מגבלת אורך הפלט.';
  }
  if (/Dead Entry Button/i.test(rawMsg)) {
    return 'לחיצה על כפתור הכניסה הראשי לא שינתה את המסך.';
  }
  if (/Game loop frozen/i.test(rawMsg)) {
    return 'לולאת האנימציה של ה-canvas נראית קפואה או איטית מדי.';
  }
  return 'תקלה טכנית בבדיקות: ' + rawMsg.slice(0, 160);
}

function buildMarkdownSummary(statusLine) {
  const issueTag = issueNumber ? ' #' + issueNumber : '';
  const header = '### 🤖 יומן צוות אוטומטי (הבוס · לואי · דן) — ' + (title || 'עדכון אפליקציה') + issueTag + '\n\n';
  const bullets = workLog.map(item => '- ' + item).join('\n');
  return header + statusLine + '\n\n' + bullets + '\n';
}

function saveProgressLog() {
  if (summaryFinalized) return;
  try {
    const md = buildMarkdownSummary('**סטטוס ביניים:** ⏳ הריצה עדיין בתהליך...');
    fs.writeFileSync('build-log.md', md, 'utf8');
  } catch (_) {}
}

function logEvent(line) {
  workLog.push(line);
  saveProgressLog();
}

function writeWorkSummary(finalSuccess, cancelled = false) {
  if (summaryFinalized) return;
  summaryFinalized = true;

  const statusLine = cancelled
    ? '**סטטוס סופי:** ⚠️ הריצה נעצרה באמצע (חריגת זמן או ביטול ידני) — להלן כל מה שהושלם עד רגע העצירה.'
    : finalSuccess
      ? '**סטטוס סופי:** ✅ התהליך הסתיים בהצלחה — הבדיקות הטכניות, הביקורת המרוכזת ואישור הצוות עברו!'
      : '**סטטוס סופי:** ❌ הבנייה נכשלה לאחר מיצוי ניסיונות הדיבאג.';

  const markdown = buildMarkdownSummary(statusLine);

  try {
    fs.writeFileSync('build-log.md', markdown, 'utf8');
  } catch (_) {}

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n---\n', 'utf8');
    } catch (_) {}
  }
}

process.on('SIGTERM', () => {
  workLog.push('**עצירה:** התהליך קיבל SIGTERM (כנראה timeout או ביטול ידני ב-GitHub Actions).');
  writeWorkSummary(false, true);
  process.exit(143);
});

process.on('SIGINT', () => {
  workLog.push('**עצירה:** התהליך קיבל SIGINT.');
  writeWorkSummary(false, true);
  process.exit(130);
});

function isAllowedFile(fileName) {
  if (!fileName || BLOCKED_ROOT_FILES.has(fileName.toLowerCase())) return false;
  if (CORE_FILES.has(fileName)) return true;
  return EXTRA_FILE_REGEX.test(fileName);
}

function normalizeFileName(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
}

function getRepoFiles(dir = '.', fileList = {}) {
  const ignore = new Set(['.git', 'node_modules', '.github', 'assets', 'package.json', 'package-lock.json', 'agent.mjs', 'preview.png', 'build-log.md']);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignore.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      getRepoFiles(fullPath, fileList);
    } else if (/\.(html|css|js|mjs|json|svg)$/i.test(entry.name)) {
      fileList[fullPath.replace(/\\/g, '/')] = fs.readFileSync(fullPath, 'utf8');
    }
  }
  return fileList;
}

function getRepoImageAssets(dir = '.', assets = []) {
  const ignore = new Set(['.git', 'node_modules', '.github', 'preview.png']);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignore.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      getRepoImageAssets(fullPath, assets);
    } else if (/\.(png|jpg|jpeg|webp|gif)$/i.test(entry.name)) {
      assets.push('./' + fullPath.replace(/\\/g, '/'));
    }
  }
  return assets;
}

function formatFilesContext(filesObj, includeDataJson = true) {
  const entries = Object.entries(filesObj)
    .filter(([file]) => includeDataJson || file !== 'data.json')
    .map(([file, content]) => '--- FILE: ' + file + ' ---\n' + content);
  return entries.length > 0 ? entries.join('\n\n') : '(Clean slate — no existing files)';
}

function stripThinkTags(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function hasUnclosedThinkTag(text) {
  const openCount = (String(text || '').match(/<think>/gi) || []).length;
  const closeCount = (String(text || '').match(/<\/think>/gi) || []).length;
  return openCount > closeCount;
}

function hasUnclosedFileTag(text) {
  const cleaned = stripThinkTags(text);
  const openTags = [...cleaned.matchAll(/<file\s+path=["']([^"']+)["']\s*>/gi)];
  if (openTags.length === 0) return false;
  const lastOpen = openTags[openTags.length - 1];
  return !cleaned.slice(lastOpen.index).includes('</file>');
}

function extractBalancedJson(rawText) {
  const cleaned = stripThinkTags(rawText)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fenceMatch ? [fenceMatch[1].trim(), cleaned] : [cleaned];

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (_) {}

    const startIdx = candidate.indexOf('{');
    if (startIdx === -1) continue;

    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = startIdx; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escapeNext) {
          escapeNext = false;
        } else if (ch === '\\') {
          escapeNext = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = candidate.slice(startIdx, i + 1);
          try {
            return JSON.parse(slice);
          } catch (_) {
            break;
          }
        }
      }
    }
  }

  return null;
}

function sanitizeJsStringNewlines(code) {
  const realNewlines = (code.match(/\n/g) || []).length;
  const literalNewlines = (code.match(/\\n/g) || []).length;
  if (realNewlines < 10 && literalNewlines > 20) {
    code = code
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'");
  }

  let out = '';
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }

    if (quote) {
      if (ch === '\\') {
        out += ch + (next || '');
        i++;
        continue;
      }
      if ((quote === '"' || quote === "'") && (ch === '\n' || ch === '\r')) {
        if (ch === '\r' && next === '\n') i++;
        out += '\\n';
        continue;
      }
      if (quote === "'" && ch === "'" && i > 0 && /[\u0590-\u05FF]/.test(code[i - 1]) && /[\u0590-\u05FF]/.test(next || '')) {
        out += "\\'";
        continue;
      }
      if (quote === '"' && ch === '"' && i > 0 && /[\u0590-\u05FF]/.test(code[i - 1]) && /[\u0590-\u05FF]/.test(next || '')) {
        out += '\\"';
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '//';
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    }
    out += ch;
  }

  return out;
}

function isEsModuleSource(code, fileName, htmlContent = '') {
  const escapedName = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scriptModuleTag = new RegExp(`<script[^>]*\\btype=["']module["'][^>]*\\bsrc=["'](?:\\.\\/)?${escapedName}["']`, 'i');
  const scriptModuleTagRev = new RegExp(`<script[^>]*\\bsrc=["'](?:\\.\\/)?${escapedName}["'][^>]*\\btype=["']module["']`, 'i');
  if (scriptModuleTag.test(htmlContent) || scriptModuleTagRev.test(htmlContent)) {
    return true;
  }

  let stripped = '';
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        stripped += '\n';
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        stripped += ' ';
        i++;
      } else if (ch === '\n') {
        stripped += '\n';
      }
      continue;
    }

    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        stripped += '""';
      } else if (ch === '\n') {
        stripped += '\n';
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }

    stripped += ch;
  }

  return /(?:^|[\n;])\s*(?:import\s+(?:[a-zA-Z_$*{]|"")|export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|async\b|\{|\*))/m.test(stripped);
}

function checkJsSyntax(code, fileName, htmlContent = '') {
  const isModule = isEsModuleSource(code, fileName, htmlContent);
  try {
    if (isModule) {
      execFileSync(process.execPath, ['--check', '--input-type=module'], { input: code, stdio: 'pipe' });
    } else {
      execFileSync(process.execPath, ['--check', '--input-type=commonjs'], { input: code, stdio: 'pipe' });
    }
    return { ok: true, error: '' };
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
    return { ok: false, error: stderr };
  }
}

function safeSanitizeJsForWrite(rawCode, fileName) {
  const htmlContent = fs.existsSync('index.html') ? fs.readFileSync('index.html', 'utf8') : '';
  const rawCheck = checkJsSyntax(rawCode, fileName, htmlContent);
  if (rawCheck.ok) return rawCode;

  const sanitized = sanitizeJsStringNewlines(rawCode);
  const sanitizedCheck = checkJsSyntax(sanitized, fileName, htmlContent);
  if (sanitizedCheck.ok) {
    console.log('🩹 Sanitized JS string escapes/newlines for ' + fileName);
    return sanitized;
  }
  return rawCode;
}

function mergeContinuation(prev, next) {
  if (!next) return prev;
  const cleanedNext = stripThinkTags(next);
  if (!cleanedNext) return prev;
  if (!prev.trim()) return cleanedNext;

  const maxCheck = Math.min(prev.length, cleanedNext.length, 500);
  for (let len = maxCheck; len >= 20; len--) {
    if (prev.endsWith(cleanedNext.slice(0, len))) {
      console.log('✂️ Trimmed ' + len + ' overlapping chars at continuation seam');
      return prev + cleanedNext.slice(len);
    }
  }

  return prev + cleanedNext;
}

async function streamModelTurn(model, messages, { maxTokens = DEFAULT_MAX_TOKENS, enableThinking = true, reasoningEffort = 'medium', temperature = 0.2, tag = '' } = {}) {
  const prefix = tag ? '[' + tag + '] ' : '';
  const controller = new AbortController();
  let idleTimer = setTimeout(() => controller.abort(new Error('Stalled for ' + (IDLE_TIMEOUT_MS / 1000) + 's')), IDLE_TIMEOUT_MS);
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error('Stalled for ' + (IDLE_TIMEOUT_MS / 1000) + 's')), IDLE_TIMEOUT_MS);
  };

  try {
    const requestBody = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
      ...(model.startsWith('nvidia/')
        ? {
            chat_template_kwargs: { enable_thinking: enableThinking },
            reasoning_effort: enableThinking ? reasoningEffort : 'none'
          }
        : {})
    };

    const response = await fetch(NVIDIA_BASE + '/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      throw new Error('HTTP ' + response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let rawContent = '';
    let reasoningChars = 0;
    let finishReason = null;
    let startedWriting = false;
    let contentChars = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdleTimer();

      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;

        try {
          const json = JSON.parse(payload);
          const choice = json.choices?.[0] || {};
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice.delta || {};
          if (delta.reasoning_content) {
            reasoningChars += delta.reasoning_content.length;
          }
          if (delta.content) {
            if (!startedWriting) {
              console.log('✍️ ' + prefix + 'Streaming output...');
              startedWriting = true;
            }
            rawContent += delta.content;
            contentChars += delta.content.length;
            if (contentChars % 5000 < delta.content.length) {
              console.log('   ' + prefix + '...' + contentChars + ' chars');
            }
          }
        } catch (_) {}
      }
    }

    return {
      rawContent,
      visibleContent: stripThinkTags(rawContent),
      reasoningChars,
      finishReason,
      unclosedThink: hasUnclosedThinkTag(rawContent)
    };
  } finally {
    clearTimeout(idleTimer);
  }
}

async function callModelWithAutoContinue(promptOrMessages, modelsOrder, {
  maxTokens = DEFAULT_MAX_TOKENS,
  enableThinking = true,
  reasoningEffort = 'medium',
  temperature = 0.2,
  tag = '',
  allowAutoContinue = false,
  checkUnclosedFile = false,
  maxContinuations = MAX_CONTINUATIONS
} = {}) {
  const prefix = tag ? '[' + tag + '] ' : '';
  const baseMessages = typeof promptOrMessages === 'string'
    ? [{ role: 'user', content: promptOrMessages }]
    : promptOrMessages;
  const primaryModel = modelsOrder[0] || 'unknown';
  const fallbackEvents = [];

  for (const model of modelsOrder) {
    const isNvidia = model.startsWith('nvidia/');
    const attemptsPlan = (isNvidia && enableThinking)
      ? [
          { enableThinking: true, reasoningEffort },
          ...(reasoningEffort !== 'low' ? [{ enableThinking: true, reasoningEffort: 'low' }] : []),
          { enableThinking: false, reasoningEffort: 'none' }
        ]
      : [{ enableThinking: isNvidia ? enableThinking : false, reasoningEffort: isNvidia ? reasoningEffort : 'none' }];

    for (let planIdx = 0; planIdx < attemptsPlan.length; planIdx++) {
      const cfg = attemptsPlan[planIdx];
      const retryNote = planIdx > 0 ? ' (retry #' + planIdx + ')' : '';
      console.log('\n🚀 ' + prefix + 'Trying ' + model + ' [thinking=' + cfg.enableThinking + ', effort=' + cfg.reasoningEffort + ']' + retryNote);

      try {
        const turn = await streamModelTurn(model, baseMessages, {
          maxTokens,
          enableThinking: cfg.enableThinking,
          reasoningEffort: cfg.reasoningEffort,
          temperature,
          tag
        });

        const exhaustedThinking = !turn.visibleContent && (turn.reasoningChars > 0 || turn.unclosedThink || turn.finishReason === 'length');
        if (exhaustedThinking) {
          const reason = 'exhausted thinking (finish=' + turn.finishReason + ', reasoningChars=' + turn.reasoningChars + ')';
          fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason });
          console.log('🟡 ' + prefix + 'Model ' + model + ' ' + reason);
          continue;
        }

        if (!turn.visibleContent) {
          fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason: 'empty content' });
          console.log('🟡 ' + prefix + 'Model ' + model + ' returned empty content, moving on...');
          break;
        }

        let accumulated = turn.visibleContent;
        let lastFinishReason = turn.finishReason;
        let continuationsUsed = 0;

        if (allowAutoContinue) {
          while (
            continuationsUsed < maxContinuations &&
            (lastFinishReason === 'length' || (checkUnclosedFile && hasUnclosedFileTag(accumulated)))
          ) {
            continuationsUsed++;
            console.log('🔁 ' + prefix + 'Auto-continue ' + continuationsUsed + '/' + maxContinuations + ' on ' + model + ' (finish_reason=' + lastFinishReason + ')...');

            const contMessages = [
              ...baseMessages,
              { role: 'assistant', content: accumulated },
              {
                role: 'user',
                content: 'Your previous output stopped before completing. Continue EXACTLY from the very last character above. Do NOT repeat lines already written, do NOT add commentary, and close any open tags (such as </file>) cleanly when finished.'
              }
            ];

            try {
              const contTurn = await streamModelTurn(model, contMessages, {
                maxTokens,
                enableThinking: false,
                reasoningEffort: 'none',
                temperature,
                tag: (tag ? tag + '-cont' + continuationsUsed : 'cont' + continuationsUsed)
              });

              if (!contTurn.visibleContent) {
                console.log('⚠️ ' + prefix + 'Continuation returned empty output, stopping continuation.');
                break;
              }

              accumulated = mergeContinuation(accumulated, contTurn.visibleContent);
              lastFinishReason = contTurn.finishReason;
            } catch (contErr) {
              console.log('⚠️ ' + prefix + 'Continuation failed: ' + contErr.message);
              break;
            }
          }
        }

        if (fallbackEvents.length > 0) {
          console.log('ℹ️ ' + prefix + 'Succeeded on ' + model + ' (thinking=' + cfg.enableThinking + ', effort=' + cfg.reasoningEffort + ') after ' + fallbackEvents.length + ' failed/retried attempt(s).');
        }

        return {
          text: accumulated,
          model,
          primaryModel,
          usedThinking: cfg.enableThinking,
          usedEffort: cfg.reasoningEffort,
          fallbackEvents,
          finishReason: lastFinishReason,
          continuationsUsed
        };
      } catch (err) {
        const isHttpParamError = /HTTP (400|422)/i.test(err.message);
        fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason: err.message });
        console.log('🔴 ' + prefix + 'Model ' + model + ' failed: ' + err.message);
        if (cfg.enableThinking && isHttpParamError) {
          const nonThinkingIdx = attemptsPlan.findIndex((a, idx) => idx > planIdx && !a.enableThinking);
          if (nonThinkingIdx !== -1) {
            console.log('🟡 ' + prefix + 'Model rejected thinking params (' + err.message + '), retrying ' + model + ' with thinking=false...');
            planIdx = nonThinkingIdx - 1;
            continue;
          }
        }
        break;
      }
    }
  }

  throw new Error(prefix + 'No working model produced output. Attempts: ' + fallbackEvents.map(e => shortModelName(e.model) + '=' + e.reason).join(', '));
}

function extractFilesFromOutput(rawText) {
  const cleaned = stripThinkTags(rawText);
  const files = {};
  const fence = '```';

  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match;
  while ((match = xmlRegex.exec(cleaned)) !== null) {
    const fp = normalizeFileName(match[1]);
    const content = match[2].replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '').trim();
    if (fp && content) files[fp] = content;
  }

  const openTagMatches = [...cleaned.matchAll(/<file\s+path=["']([^"']+)["']\s*>/gi)];
  if (openTagMatches.length > 0) {
    const lastOpen = openTagMatches[openTagMatches.length - 1];
    const lastFp = normalizeFileName(lastOpen[1]);
    const afterLastOpen = cleaned.slice(lastOpen.index);
    if (!afterLastOpen.includes('</file>')) {
      console.log('⚠️ Truncated <file> tag detected for ' + lastFp);
      files.__truncatedFile = lastFp;
    }
  }
  if (Object.keys(files).length > 0) return files;

  const namedBlockRegex = /(?:^|\n)[^\n`]*?\b([a-zA-Z0-9_./-]+\.(?:html|css|js|mjs|json|svg))\b[^\n`]*\n+```[a-zA-Z]*\s*\n([\s\S]*?)```/gi;
  while ((match = namedBlockRegex.exec(cleaned)) !== null) {
    const fp = normalizeFileName(match[1]);
    const content = match[2].trim();
    if (fp && content) files[fp] = content;
  }

  const lastFenceIdx = cleaned.lastIndexOf(fence);
  if (lastFenceIdx !== -1) {
    const tail = cleaned.slice(lastFenceIdx);
    if (!tail.slice(3).includes(fence)) {
      const headerBeforeFence = cleaned.slice(0, lastFenceIdx).split('\n').slice(-3).join('\n');
      const fileHeaderMatch = headerBeforeFence.match(/\b([a-zA-Z0-9_./-]+\.(?:html|css|js|mjs|json|svg))\b/i);
      if (fileHeaderMatch) {
        const fp = normalizeFileName(fileHeaderMatch[1]);
        const content = tail.replace(/^```[a-zA-Z]*\s*\n?/, '').trim();
        if (content && !files[fp]) {
          console.log('⚠️ Truncated code fence detected for ' + fp);
          files.__truncatedFile = fp;
        }
      }
    }
  }
  if (Object.keys(files).length > 0 || files.__truncatedFile) return files;

  const langMap = { html: 'index.html', css: 'style.css', js: 'app.js', javascript: 'app.js', json: 'data.json', svg: 'graphic.svg' };
  const genericBlockRegex = /```(html|css|javascript|js|json|svg)\s*\n([\s\S]*?)```/gi;
  while ((match = genericBlockRegex.exec(cleaned)) !== null) {
    const lang = match[1].toLowerCase();
    const targetFile = langMap[lang];
    const content = match[2].trim();
    if (targetFile && content) files[targetFile] = content;
  }
  if (Object.keys(files).length > 0) return files;

  throw new Error('Could not extract files (len=' + cleaned.length + '). Preview: ' + cleaned.slice(0, 150).replace(/\n/g, ' '));
}

function extractDecisionsAndFiles(rawText) {
  const cleaned = stripThinkTags(rawText);
  let decisions = null;
  let withoutDecisions = cleaned;

  const decisionsMatch = cleaned.match(/<decisions>\s*([\s\S]*?)\s*<\/decisions>/i);
  if (decisionsMatch) {
    decisions = extractBalancedJson(decisionsMatch[1]);
    withoutDecisions = cleaned.replace(decisionsMatch[0], '').trim();
  } else if (/<decisions>/i.test(cleaned)) {
    const startIdx = cleaned.search(/<decisions>/i);
    const afterStart = cleaned.slice(startIdx + '<decisions>'.length);
    const nextFileIdx = afterStart.search(/<file\s+path=/i);
    const jsonSlice = nextFileIdx !== -1 ? afterStart.slice(0, nextFileIdx) : afterStart;
    decisions = extractBalancedJson(jsonSlice);
    withoutDecisions = (cleaned.slice(0, startIdx) + (nextFileIdx !== -1 ? afterStart.slice(nextFileIdx) : '')).trim();
  } else {
    const strippedFiles = cleaned
      .replace(/<file\s+path=["'][^"']+["']\s*>[\s\S]*?<\/file>/gi, '')
      .replace(/<file\s+path=["'][^"']+["']\s*>[\s\S]*$/gi, '')
      .trim();
    const maybeJson = extractBalancedJson(strippedFiles);
    if (maybeJson && (Array.isArray(maybeJson.itemDecisions) || typeof maybeJson.reply === 'string')) {
      decisions = maybeJson;
      withoutDecisions = cleaned.replace(strippedFiles, '').trim();
    }
  }

  let files = {};
  if (/<file\s+path=|```(?:html|css|javascript|js|svg)\b/i.test(withoutDecisions)) {
    try {
      files = extractFilesFromOutput(withoutDecisions);
    } catch (_) {
      files = {};
    }
  }

  return { decisions, files };
}

function extractSingleFileContent(rawText, targetFile) {
  const cleaned = stripThinkTags(rawText);
  if (/^`?NO_CHANGES`?$/i.test(cleaned.trim())) {
    return { noChanges: true, content: '', truncated: false };
  }

  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  const matches = [...cleaned.matchAll(xmlRegex)];
  if (matches.length > 0) {
    const exact = matches.find(m => normalizeFileName(m[1]) === targetFile) || matches[0];
    const content = exact[2].replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/i, '').trim();
    const truncated = targetFile === 'index.html' && !/<\/html>/i.test(content);
    return { noChanges: false, content, truncated };
  }

  const openMatches = [...cleaned.matchAll(/<file\s+path=["']([^"']+)["']\s*>/gi)];
  if (openMatches.length > 0) {
    const open = openMatches.find(m => normalizeFileName(m[1]) === targetFile) || openMatches[0];
    const inner = cleaned.slice(open.index + open[0].length).replace(/^```[a-z]*\s*/i, '').trim();
    return { noChanges: false, content: inner, truncated: true };
  }

  const fenceMatch = cleaned.match(/```[a-zA-Z]*\s*\n([\s\S]*?)```/);
  if (fenceMatch) {
    const content = fenceMatch[1].trim();
    const truncated = targetFile === 'index.html' && !/<\/html>/i.test(content);
    return { noChanges: false, content, truncated };
  }

  const lastFence = cleaned.lastIndexOf('```');
  if (lastFence !== -1) {
    const inner = cleaned.slice(lastFence).replace(/^```[a-zA-Z]*\s*\n?/, '').trim();
    if (inner) return { noChanges: false, content: inner, truncated: true };
  }

  const looksValid =
    (targetFile.endsWith('.html') && /<!doctype|<html|<head|<body|<div/i.test(cleaned)) ||
    (targetFile.endsWith('.css') && cleaned.includes('{') && cleaned.includes('}')) ||
    (targetFile.endsWith('.json') && /^[\[{]/.test(cleaned)) ||
    (targetFile.endsWith('.svg') && /<svg[\s>]/i.test(cleaned)) ||
    (targetFile.endsWith('.js') && /;|=>|\bfunction\b|\bconst\b|\blet\b|\bvar\b|document\.|window\.|\bimport\b|\bexport\b/.test(cleaned));

  if (looksValid) {
    const truncated = targetFile === 'index.html' && !/<\/html>/i.test(cleaned);
    return { noChanges: false, content: cleaned, truncated };
  }

  return { noChanges: false, content: '', truncated: true };
}

async function downloadTopicPhoto(rawQuery, relativeTargetPath) {
  const cleanQuery = decodeURIComponent(rawQuery.replace(/\+/g, ' ')).trim();
  const headers = { 'User-Agent': 'AppBuilderAgent/1.0 (https://github.com)' };
  const fullTargetPath = path.resolve(ROOT_DIR, relativeTargetPath);

  try {
    const apiUrl = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
      encodeURIComponent(cleanQuery + ' filetype:bitmap') +
      '&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url&iiurlwidth=640&format=json';
    const res = await fetch(apiUrl, { headers });
    if (res.ok) {
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {}).sort((a, b) => (a.index || 99) - (b.index || 99));
      for (const page of pages) {
        const pageTitle = (page?.title || '').toLowerCase();
        if (/(icon|logo|diagram|symbol|flag|map|emblem|pictogram|blank)/i.test(pageTitle)) continue;

        const imgUrl = page?.imageinfo?.[0]?.thumburl || page?.imageinfo?.[0]?.url;
        if (!imgUrl || !/\.(jpe?g|png|webp)(\?|$)/i.test(imgUrl)) continue;
        if (/(icon|logo|diagram|symbol|flag)/i.test(imgUrl)) continue;

        const imgRes = await fetch(imgUrl, { headers });
        if (imgRes.ok) {
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length > 6000) {
            fs.writeFileSync(fullTargetPath, buf);
            console.log('📸 Downloaded real photo for "' + cleanQuery + '" -> ./' + relativeTargetPath);
            return true;
          }
        }
      }
    }
  } catch (err) {
    console.log('⚠️ Wikimedia photo search failed for "' + cleanQuery + '": ' + err.message);
  }

  try {
    const fallbackUrl = 'https://picsum.photos/seed/' + encodeURIComponent(cleanQuery) + '/640/360';
    const fbRes = await fetch(fallbackUrl);
    if (fbRes.ok) {
      const buf = Buffer.from(await fbRes.arrayBuffer());
      if (buf.length > 4000) {
        fs.writeFileSync(fullTargetPath, buf);
        console.log('📸 Downloaded fallback photo for "' + cleanQuery + '" -> ./' + relativeTargetPath);
        return true;
      }
    }
  } catch (_) {}

  return false;
}

async function resolvePhotoPlaceholders(filesObj) {
  const tokenRegex = /photo:\/\/([^"'`\s<>()]+)/gi;
  const uniqueTokens = new Set();

  for (const content of Object.values(filesObj)) {
    for (const match of String(content || '').matchAll(tokenRegex)) {
      uniqueTokens.add(match[0]);
    }
  }

  if (uniqueTokens.size === 0) return filesObj;

  const assetsDir = path.join(ROOT_DIR, 'assets');
  if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
  }

  const replacementMap = new Map();
  for (const token of uniqueTokens) {
    const rawQuery = token.slice('photo://'.length);
    const hash = crypto.createHash('md5').update(rawQuery.toLowerCase()).digest('hex').slice(0, 8);
    const localFile = 'asset-' + hash + '.jpg';
    const relAssetPath = 'assets/' + localFile;
    const fullAssetPath = path.join(assetsDir, localFile);
    const legacyRootPath = path.join(ROOT_DIR, localFile);

    if (!fs.existsSync(fullAssetPath) && fs.existsSync(legacyRootPath)) {
      fs.renameSync(legacyRootPath, fullAssetPath);
      console.log('📁 Moved legacy root photo to ./' + relAssetPath);
    }

    const existsOnDisk = fs.existsSync(fullAssetPath);
    const ok = existsOnDisk || await downloadTopicPhoto(rawQuery, relAssetPath);
    if (ok) {
      replacementMap.set(token, './' + relAssetPath);
    }
  }

  for (const [fileName, content] of Object.entries(filesObj)) {
    let updated = content;
    for (const [token, localPath] of replacementMap.entries()) {
      updated = updated.split(token).join(localPath);
    }
    filesObj[fileName] = updated;
  }

  return filesObj;
}

function organizeAndCleanupUnusedAssets() {
  const assetsDir = path.join(ROOT_DIR, 'assets');
  const allCodeText = Object.values(getRepoFiles()).join('\n');

  for (const entry of fs.readdirSync(ROOT_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !/^asset-[a-f0-9]+\.(jpg|jpeg|png|webp)$/i.test(entry.name)) continue;
    const legacyPath = path.join(ROOT_DIR, entry.name);
    if (allCodeText.includes(entry.name)) {
      if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });
      const targetPath = path.join(assetsDir, entry.name);
      fs.renameSync(legacyPath, targetPath);
      for (const file of Object.keys(getRepoFiles())) {
        const content = fs.readFileSync(file, 'utf8');
        const updated = content.split('./' + entry.name).join('./assets/' + entry.name);
        if (updated !== content) fs.writeFileSync(file, updated, 'utf8');
      }
      console.log('📁 Organized root image into ./assets/' + entry.name);
    } else {
      fs.unlinkSync(legacyPath);
      console.log('🧹 Removed unused legacy root image: ' + entry.name);
    }
  }

  if (fs.existsSync(assetsDir)) {
    const latestCodeText = Object.values(getRepoFiles()).join('\n');
    for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^asset-[a-f0-9]+\.(jpg|jpeg|png|webp)$/i.test(entry.name)) continue;
      if (!latestCodeText.includes(entry.name)) {
        fs.unlinkSync(path.join(assetsDir, entry.name));
        console.log('🧹 Removed unused image from assets/: ' + entry.name);
      }
    }
  }
}

async function writeGeneratedFile(rawName, rawContent) {
  const fileName = normalizeFileName(rawName);
  if (!isAllowedFile(fileName)) return false;

  const targetPath = path.resolve(ROOT_DIR, fileName);
  if (!targetPath.startsWith(ROOT_DIR)) {
    throw new Error('Path traversal (' + rawName + ')');
  }

  const resolvedObj = { [fileName]: rawContent };
  await resolvePhotoPlaceholders(resolvedObj);
  let finalContent = resolvedObj[fileName];

  if (/\.js$/i.test(fileName)) {
    finalContent = safeSanitizeJsForWrite(finalContent, fileName);
  }

  if (CORE_FILES.has(fileName) && fs.existsSync(targetPath)) {
    const existingLen = fs.readFileSync(targetPath, 'utf8').length;
    if (existingLen > 800 && finalContent.length < 120) {
      console.warn('⚠️ Ignoring suspicious stub output for ' + fileName + ' (' + finalContent.length + ' bytes vs existing ' + existingLen + ')');
      return false;
    }
  }

  fs.writeFileSync(targetPath, finalContent, 'utf8');
  console.log('💾 Wrote ' + fileName + ' (' + finalContent.length + ' bytes)');
  return true;
}

// =========================
// STEP 1: BOSS (BRIEF)
// =========================
async function runBossBrief() {
  const initialRepoFiles = isScratchByRegex ? {} : getRepoFiles();
  const existingImages = isScratchByRegex ? [] : getRepoImageAssets();

  let existingHtmlLang = '';
  if (hasExistingCore && !isScratchByRegex) {
    try {
      const htmlHead = fs.readFileSync('index.html', 'utf8').slice(0, 500);
      const langM = htmlHead.match(/<html[^>]*\blang=["']([a-zA-Z-]+)["']/i);
      if (langM) existingHtmlLang = langM[1].toLowerCase();
    } catch (_) {}
  }

  const rawIntentText = isFollowUpCommand ? cleanFollowUpCmd : (title + '\n' + body);
  const issueHasHebrew = /[\u0590-\u05FF]/.test(rawIntentText);
  const defaultLang = (!isScratchByRegex && existingHtmlLang.startsWith('he'))
    ? 'he'
    : (!isScratchByRegex && existingHtmlLang.startsWith('en'))
      ? 'en'
      : (issueHasHebrew ? 'he' : 'en');

  const prompt = [
    'You are "הבוס" (The Boss), a sharp product lead who turns natural, informal GitHub issues into clear product briefs for two teammates:',
    '- Lui (lui): UI/UX designer who has total creative freedom over aesthetic style while upholding shipped-app craft standards.',
    '- Dan (dan): Software engineer who writes the actual files one by one based on your brief and Lui\'s design contract.',
    '',
    'Issue Title: ' + title,
    'Issue Body / Follow-up:',
    body,
    '',
    'Mode hint: ' + (isFollowUpCommand ? 'Incremental follow-up update/fix on existing app' : (isScratchByRegex ? 'Clean-slate build from scratch' : (hasExistingCore ? 'Existing repo present' : 'New app from scratch'))),
    'Detected app UI language hint: ' + (defaultLang === 'he' ? 'Hebrew ("he")' : 'English ("en")'),
    'Existing repository files:',
    formatFilesContext(initialRepoFiles, explicitDataRequest),
    existingImages.length > 0 ? '\nExisting local images: ' + existingImages.join(', ') : '',
    '',
    'Think freely like a real product owner. Do NOT micromanage colors, fonts, or CSS aesthetics — leave all visual decisions to Lui.',
    'If the issue is short or casual, infer smart, cohesive product requirements that actually make the app feel complete and delightful.',
    'Note: team communication fields ("summary", "messageToTeam") should be in Hebrew, while "appLanguage" reflects the language the generated APP UI itself should use.',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "summary": "Short Hebrew summary of what we are building or changing",',
    '  "userGoal": "Clear explanation of the true user intent and core experience",',
    '  "appLanguage": "' + defaultLang + '",',
    '  "requirements": ["Concrete product/functional requirement 1", "..."],',
    '  "preserveExisting": ["On updates: things NOT to break or remove. Empty array on scratch builds"],',
    '  "isScratch": false,',
    '  "needsDataJson": false,',
    '  "filesToWrite": ["index.html", "style.css", "app.js"],',
    '  "extraFiles": [],',
    '  "expectsJoystick": false,',
    '  "messageToTeam": "Natural 1-2 sentence kickoff message in Hebrew to Lui and Dan"',
    '}'
  ].join('\n');

  console.log('\n👔 [Boss] Thinking and writing product brief...');
  const res = await callModelWithAutoContinue(prompt, BOSS_MODELS, {
    maxTokens: 16384,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Boss-Brief'
  });

  const parsed = extractBalancedJson(res.text) || {};
  const isScratch = isScratchByRegex || !hasExistingCore || (!isFollowUpCommand && Boolean(parsed.isScratch));
  const shouldModifyData = !explicitlyNoData && (explicitDataRequest || Boolean(parsed.needsDataJson));
  const expectsJoystick = regexExpectsJoystick || Boolean(parsed.expectsJoystick);

  const rawLang = String(parsed.appLanguage || '').toLowerCase();
  const appLanguage = rawLang.startsWith('he') ? 'he' : rawLang.startsWith('en') ? 'en' : defaultLang;
  const appDir = appLanguage === 'he' ? 'rtl' : 'ltr';
  const appLanguageName = appLanguage === 'he' ? 'Hebrew' : 'English';

  let filesToWrite = Array.isArray(parsed.filesToWrite)
    ? parsed.filesToWrite.map(normalizeFileName).filter(f => CORE_FILES.has(f))
    : [];

  if (isScratch || filesToWrite.length === 0) {
    filesToWrite = ['index.html', 'style.css', 'app.js'];
  }
  for (const core of CORE_FILES) {
    if (!fs.existsSync(core) && !filesToWrite.includes(core)) {
      filesToWrite.push(core);
    }
  }

  const extraFiles = Array.isArray(parsed.extraFiles)
    ? parsed.extraFiles
        .map(normalizeFileName)
        .filter(f => isAllowedFile(f) && !CORE_FILES.has(f) && f !== 'data.json')
    : [];

  const modelMeta = buildModelMeta(res);
  const brief = {
    summary: parsed.summary || title || 'בניית אפליקציה לפי ה-Issue',
    userGoal: parsed.userGoal || (title + '\n' + (cleanFollowUpCmd || body)).trim(),
    appLanguage,
    appDir,
    appLanguageName,
    requirements: Array.isArray(parsed.requirements) && parsed.requirements.length > 0
      ? parsed.requirements
      : [title || 'Implement the requested app completely'],
    preserveExisting: (!isScratch && Array.isArray(parsed.preserveExisting)) ? parsed.preserveExisting : [],
    isScratch,
    shouldModifyData,
    filesToWrite,
    extraFiles,
    expectsJoystick,
    messageToTeam: parsed.messageToTeam || 'בואו ניגש לעבודה — לואי מתכנן את החוויה והעיצוב, דן מממש בקוד, ואז נבדוק ונאשר בצורה מרוכזת.',
    modelMeta
  };

  if (brief.isScratch && fs.existsSync('data.json') && !brief.shouldModifyData) {
    fs.writeFileSync('data.json', '{}', 'utf8');
    console.log('🧹 Scratch build: reset legacy data.json to {}');
  }

  console.log('👔 [Boss] Brief ready | lang=' + appLanguage + ' | scratch=' + brief.isScratch + ' | data.json=' + brief.shouldModifyData + ' | files=[' + brief.filesToWrite.join(', ') + ']');
  logEvent('**👔 הבוס (' + formatModelBadge(modelMeta) + '):** ' + brief.messageToTeam + ' — *סיכום משימה:* ' + brief.summary + (brief.isScratch ? ' (בנייה מאפס' : ' (עדכון אינקרמנטלי') + ', שפת ממשק: `' + appLanguage + '`)');
  return brief;
}

// =========================
// STEP 2: LUI (UI/UX DESIGN CONTRACT)
// =========================
async function runLuiDesignContract(bossBrief) {
  const repoFiles = bossBrief.isScratch ? {} : getRepoFiles();
  const existingImages = bossBrief.isScratch ? [] : getRepoImageAssets();

  const prompt = [
    'You are "לואי" (lui), a world-class UI/UX designer and creative director.',
    'You have COMPLETE creative freedom over aesthetic style — NO forced theme, palette, font, or light/dark mode. Invent the exact visual language that fits THIS app.',
    'However, freedom of style is NOT an excuse for vague specs or wireframe quality. Your handoff to Dan MUST be concrete, spatially exact, and meet shipped mobile app craft standards on 390x844.',
    '',
    'Original Issue Title: ' + title,
    'Original Issue Body:',
    body,
    '',
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '"`). Specify all in-app UI button/label text in ' + bossBrief.appLanguageName + '. (Team notes like "concept" and "messageToDan" stay in Hebrew.)',
    '',
    'Boss Product Brief:',
    JSON.stringify({
      summary: bossBrief.summary,
      userGoal: bossBrief.userGoal,
      requirements: bossBrief.requirements,
      preserveExisting: bossBrief.preserveExisting,
      isScratch: bossBrief.isScratch
    }, null, 2),
    '',
    'Current repository files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    existingImages.length > 0 ? '\nExisting local images (keep unless replacing was requested): ' + existingImages.join(', ') : '',
    '',
    INFRA_RULES,
    '',
    CRAFT_STANDARDS,
    '',
    'In "contractForDan", DO NOT write vague mood prose alone. Explicitly specify:',
    '- Vertical screen budget for 390x844 (header, main workspace/canvas height, control bars) so there are no giant empty voids.',
    '- Exact primary actions placed directly on the main screen (never buried in menus).',
    '- For any interactive overlays/handles/markers: pixel dimensions, inner padding so nothing clips on the edges, connecting outlines/masks, and exact alignment onto the target object.',
    '- For any built-in sample/demo view: realistic visual details and exact placement so no text collides with drawn lines.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "concept": "Short Hebrew explanation of your creative direction and why it fits this app",',
    '  "visualDirection": "Specific palette, mood, typography, surface hierarchy, iconography/imagery choices you decided on",',
    '  "layoutAndFlows": "Screen-by-screen mobile layout, vertical proportions, navigation, states, interactions, and motion details",',
    '  "contractForDan": "Concrete engineering & pixel-level UI handoff for Dan covering DOM structure, exact visible primary buttons, IDs/classes/states, padding/alignment/overlays, demo rendering details, and empty/loading/error states",',
    '  "designChecklist": [',
    '    { "id": "C1", "item": "Concrete, verifiable UI/UX requirement", "severity": "BLOCKER" },',
    '    { "id": "C2", "item": "Nice-to-have detail", "severity": "POLISH" }',
    '  ],',
    '  "messageToDan": "Natural 1-2 sentence handoff note in Hebrew to Dan"',
    '}',
    '',
    'Keep designChecklist focused (6 to 10 concrete items). Mark truly important UX/visual/functional items as "BLOCKER" and minor refinements as "POLISH".'
  ].join('\n');

  console.log('\n🎨 [Lui] Designing UI/UX concept and concrete contract for Dan...');
  const res = await callModelWithAutoContinue(prompt, LUI_DESIGN_MODELS, {
    maxTokens: 16384,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Lui-Design'
  });

  const modelMeta = buildModelMeta(res);
  const parsed = extractBalancedJson(res.text);
  let design;
  if (parsed) {
    const checklist = Array.isArray(parsed.designChecklist)
      ? parsed.designChecklist.map((c, idx) => ({
          id: c?.id || ('C' + (idx + 1)),
          item: String(c?.item || c || '').trim(),
          severity: String(c?.severity || 'BLOCKER').toUpperCase() === 'POLISH' ? 'POLISH' : 'BLOCKER'
        })).filter(c => c.item)
      : [];

    design = {
      concept: parsed.concept || 'כיוון עיצובי מותאם לאופי האפליקציה',
      visualDirection: parsed.visualDirection || '',
      layoutAndFlows: parsed.layoutAndFlows || '',
      contractForDan: parsed.contractForDan || JSON.stringify(parsed, null, 2),
      designChecklist: checklist.length > 0
        ? checklist
        : bossBrief.requirements.map((r, i) => ({ id: 'C' + (i + 1), item: r, severity: 'BLOCKER' })),
      messageToDan: parsed.messageToDan || 'הכנתי עבורך חוזה עיצוב וצ\'קליסט מפורט — שים לב לאיזון המסך, פעולות ראשיות גלויות ויישור מדויק במובייל.',
      modelMeta
    };
  } else {
    design = {
      concept: 'חוזה עיצוב חופשי שנבנה על ידי לואי',
      visualDirection: '',
      layoutAndFlows: '',
      contractForDan: stripThinkTags(res.text),
      designChecklist: bossBrief.requirements.map((r, i) => ({ id: 'C' + (i + 1), item: r, severity: 'BLOCKER' })),
      messageToDan: 'העברתי לדן את כיוון העיצוב והזרימה המבוקשת.',
      modelMeta
    };
  }

  const blockerCount = design.designChecklist.filter(c => c.severity === 'BLOCKER').length;
  console.log('🎨 [Lui] Contract ready | checklist=' + design.designChecklist.length + ' items (' + blockerCount + ' BLOCKER)');
  logEvent('**🎨 לואי (' + formatModelBadge(modelMeta) + '):** ' + design.messageToDan + ' — *כיוון עיצובי:* ' + design.concept + ' (' + design.designChecklist.length + ' סעיפי בדיקה, מתוכם ' + blockerCount + ' מהותיים).');
  return design;
}

// =========================
// STEP 3: DAN (FILE-BY-FILE CODE GENERATION + AUTO-CONTINUE)
// =========================
function buildDanWriteOrder(bossBrief, requestedFiles = null) {
  const targetSet = new Set();

  if (requestedFiles && requestedFiles.length > 0) {
    for (const f of requestedFiles) {
      const n = normalizeFileName(f);
      if (isAllowedFile(n)) {
        if (n === 'data.json' && !bossBrief.shouldModifyData) continue;
        targetSet.add(n);
      }
    }
  } else {
    if (bossBrief.shouldModifyData) targetSet.add('data.json');
    for (const f of bossBrief.filesToWrite) targetSet.add(f);
    for (const f of bossBrief.extraFiles) targetSet.add(f);
  }

  const ordered = [];
  if (targetSet.has('data.json')) ordered.push('data.json');
  if (targetSet.has('index.html')) ordered.push('index.html');
  if (targetSet.has('style.css')) ordered.push('style.css');

  for (const f of targetSet) {
    if (!ordered.includes(f) && f !== 'app.js') ordered.push(f);
  }
  if (targetSet.has('app.js')) ordered.push('app.js');

  return ordered;
}

async function generateSingleFileWithDan(fileName, { bossBrief, luiDesign, reason = 'initial', extraContext = '', allowNoChanges = false }) {
  const currentRepo = bossBrief.isScratch && reason === 'initial'
    ? Object.fromEntries(
        Object.entries(getRepoFiles()).filter(([f]) => f !== fileName && (bossBrief.shouldModifyData || f !== 'data.json'))
      )
    : getRepoFiles();
  const existingImages = getRepoImageAssets();

  const checklistText = luiDesign.designChecklist
    .map(c => `- [${c.id}] (${c.severity}) ${c.item}`)
    .join('\n');

  const prompt = [
    'You are "דן" (dan), a senior web/mobile software engineer implementing an app file-by-file.',
    'You are currently writing EXACTLY ONE FILE: "' + fileName + '".',
    '',
    'Original Issue Title: ' + title,
    'Original Issue Body:',
    body,
    '',
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`<html lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '">`). All visible UI strings inside the app MUST be in ' + bossBrief.appLanguageName + ' even if team contract notes are in Hebrew.',
    '',
    'Boss Product Brief:',
    JSON.stringify({
      summary: bossBrief.summary,
      userGoal: bossBrief.userGoal,
      requirements: bossBrief.requirements,
      preserveExisting: bossBrief.preserveExisting
    }, null, 2),
    '',
    'Lui\'s UI/UX Design Contract:',
    'Concept: ' + luiDesign.concept,
    luiDesign.visualDirection ? 'Visual direction: ' + luiDesign.visualDirection : '',
    luiDesign.layoutAndFlows ? 'Layout & flows: ' + luiDesign.layoutAndFlows : '',
    'Contract for Dan:',
    luiDesign.contractForDan,
    '',
    'Lui\'s Verification Checklist (Lui will strictly inspect BOTH your code and the real 390x844 mobile screenshot against this and shipped-product craft standards):',
    checklistText,
    extraContext ? '\nSPECIFIC INSTRUCTIONS FOR THIS UPDATE:\n' + extraContext : '',
    '',
    'Current repository files (including any files you already generated in this run — match IDs, classes, exports, and data schemas 100%):',
    formatFilesContext(currentRepo, bossBrief.shouldModifyData),
    existingImages.length > 0 ? '\nExisting local images: ' + existingImages.join(', ') : '',
    '',
    INFRA_RULES,
    '',
    CRAFT_STANDARDS,
    '',
    'STRICT OUTPUT RULE:',
    '- Output ONLY the complete content of "' + fileName + '" wrapped like this:',
    '<file path="' + fileName + '">',
    '...complete file content...',
    '</file>',
    '- Do NOT output any other file.',
    allowNoChanges && fs.existsSync(fileName)
      ? '- If "' + fileName + '" genuinely requires ZERO changes for this task, output strictly: NO_CHANGES'
      : ''
  ].filter(Boolean).join('\n');

  console.log('\n💻 [Dan] Writing "' + fileName + '" (' + reason + ')...');
  const result = await callModelWithAutoContinue(prompt, DAN_CODE_MODELS, {
    maxTokens: DEFAULT_MAX_TOKENS,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Dan-' + fileName,
    allowAutoContinue: true,
    checkUnclosedFile: true,
    maxContinuations: MAX_CONTINUATIONS
  });

  const modelMeta = buildModelMeta(result);
  const extracted = extractSingleFileContent(result.text, fileName);
  if (extracted.noChanges) {
    console.log('⏭️ [Dan] No changes needed for "' + fileName + '"');
    return { fileName, wrote: false, noChanges: true, truncated: false, continuationsUsed: result.continuationsUsed, modelMeta };
  }

  let content = extracted.content;
  let truncated = extracted.truncated;

  if (fileName.endsWith('.json') && content) {
    try {
      JSON.parse(content);
    } catch (jsonErr) {
      console.log('⚠️ [Dan] Invalid JSON in "' + fileName + '" (' + jsonErr.message + '), retrying once...');
      const fixRes = await callModelWithAutoContinue(
        'The JSON for "' + fileName + '" failed JSON.parse with: ' + jsonErr.message + '\n\nBroken output:\n' + content + '\n\nReturn ONLY the complete valid JSON wrapped in <file path="' + fileName + '">...</file>.',
        DAN_CODE_MODELS,
        { maxTokens: DEFAULT_MAX_TOKENS, enableThinking: false, tag: 'Dan-JSON-Fix', allowAutoContinue: true, checkUnclosedFile: true }
      );
      const retryExtracted = extractSingleFileContent(fixRes.text, fileName);
      if (retryExtracted.content) {
        content = retryExtracted.content;
        truncated = retryExtracted.truncated;
      }
    }
  }

  let wrote = false;
  if (content) {
    wrote = await writeGeneratedFile(fileName, content);
  }

  return {
    fileName,
    wrote,
    noChanges: false,
    truncated,
    continuationsUsed: result.continuationsUsed,
    modelMeta
  };
}

async function runDanFileByFile(writeOrder, { bossBrief, luiDesign, reason = 'initial', extraContext = '', allowNoChanges = false }) {
  const results = [];
  for (const fileName of writeOrder) {
    const res = await generateSingleFileWithDan(fileName, { bossBrief, luiDesign, reason, extraContext, allowNoChanges });
    results.push(res);
  }
  organizeAndCleanupUnusedAssets();
  return results;
}

function summarizeDanWrites(results) {
  const written = results.filter(r => r.wrote);
  const contTotal = results.reduce((sum, r) => sum + (r.continuationsUsed || 0), 0);
  const truncFiles = results.filter(r => r.truncated).map(r => r.fileName);
  const fileList = written.length > 0 ? written.map(r => '`' + r.fileName + '`').join(', ') : 'ללא שינוי בקבצים';
  const extras = [];
  if (contTotal > 0) extras.push('בוצעו ' + contTotal + ' המשכי auto-continue');
  if (truncFiles.length > 0) extras.push('קטיעה שזוהתה ב-' + truncFiles.map(f => '`' + f + '`').join(', '));
  return { fileList, extras, truncFiles, modelsSummary: formatDanModelsSummary(results) };
}

// =========================
// STEP 4: TECHNICAL DEBUG VERIFICATION
// =========================
function startLocalServer(port = 4173) {
  const mime = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp'
  };
  const server = http.createServer((req, res) => {
    const cleanUrl = req.url.split('?')[0];
    if (!cleanUrl.startsWith(SUBPATH_PREFIX)) {
      res.writeHead(404);
      return res.end('404 Root Path Access Denied (' + cleanUrl + ')');
    }
    const rel = cleanUrl.slice(SUBPATH_PREFIX.length).replace(/^\//, '') || 'index.html';
    const safePath = path.resolve(ROOT_DIR, rel);
    if (!safePath.startsWith(ROOT_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(safePath);
    const contentType = ['.html', '.js', '.mjs', '.css', '.json', '.svg'].includes(ext)
      ? mime[ext] + '; charset=utf-8'
      : (mime[ext] || 'application/octet-stream');
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(safePath).pipe(res);
  });
  return new Promise(resolve => server.listen(port, () => resolve(server)));
}

async function waitForAppReady(page, { domTimeout = 8000, loadTimeout = 3000, idleTimeout = 2500, settleMs = 250 } = {}) {
  await page.goto(LOCAL_BASE, { waitUntil: 'domcontentloaded', timeout: domTimeout }).catch(() => {});
  await page.waitForLoadState('load', { timeout: loadTimeout }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: idleTimeout }).catch(() => {});
  await page.waitForTimeout(settleMs);
}

async function fillVisibleInputs(page) {
  const visibleInputs = page.locator('input:visible:not([disabled])');
  const inputCount = await visibleInputs.count();
  for (let k = 0; k < inputCount; k++) {
    const inp = visibleInputs.nth(k);
    const type = (await inp.getAttribute('type')) || 'text';
    if (['text', 'search', ''].includes(type)) {
      const val = await inp.inputValue();
      if (!val.trim()) await inp.fill('Test');
    }
  }
}

async function verifyDynamicInteractions(page, contextLabel, checkLayoutAndErrors, expectsJoystick, isInitialScreen = false) {
  const frameStats = await Promise.race([
    page.evaluate(() => new Promise(resolve => {
      if (document.querySelectorAll('canvas').length === 0) return resolve({ frames: 10, hasCanvas: false });
      let frames = 0;
      const start = performance.now();
      function tick(now) {
        frames++;
        if (now - start >= 250) resolve({ frames, hasCanvas: true });
        else requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    })),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Browser main thread froze during ' + contextLabel)), 1800))
  ]);

  if (frameStats.hasCanvas && frameStats.frames < 3) {
    throw new Error('Game loop frozen in ' + contextLabel + ': Only ' + frameStats.frames + ' frames in 250ms.');
  }
  if (isInitialScreen) return;

  const sliders = page.locator('input[type="range"]:visible:not([disabled])');
  const sliderCount = await sliders.count();
  for (let s = 0; s < sliderCount; s++) {
    const slider = sliders.nth(s);
    const box = await slider.boundingBox();
    if (box && box.width > 10) {
      await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
      await checkLayoutAndErrors(contextLabel + ' (slider #' + (s + 1) + ')');
    }
  }

  if (expectsJoystick) {
    const zone = page.locator('[id*="joystick" i]:visible, [class*="joystick" i]:visible').first();
    if (await zone.count() > 0) {
      const box = await zone.boundingBox();
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.2, { steps: 3 });
        await page.mouse.up();
        await checkLayoutAndErrors(contextLabel + ' (joystick)');
      }
    }
  }
}

async function verifyTechnical(expectsJoystick) {
  for (const requiredFile of CORE_FILES) {
    if (!fs.existsSync(requiredFile)) throw new Error('Missing required core file: ' + requiredFile);
  }

  const html = fs.readFileSync('index.html', 'utf8');
  if (!/<\/html>/i.test(html)) throw new Error('Truncated index.html: missing closing </html> tag.');
  if (/(?:href|src)\s*=\s*["']\/(?!\/)(?:style\.css|app\.js|data\.json|assets\/)/i.test(html)) {
    throw new Error('GitHub Pages subpath bug in index.html: Use relative paths without leading "/".');
  }

  const rootEntries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (!entry.isFile() || BLOCKED_ROOT_FILES.has(entry.name.toLowerCase())) continue;
    if (/\.json$/i.test(entry.name)) {
      JSON.parse(fs.readFileSync(entry.name, 'utf8'));
    }
    if (/\.js$/i.test(entry.name)) {
      const jsSource = fs.readFileSync(entry.name, 'utf8');
      if (/fetch\s*\(\s*['"`]\/data\.json['"`]/i.test(jsSource)) {
        throw new Error('Subpath bug in ' + entry.name + ': Use \'./data.json\' instead of \'/data.json\'.');
      }
      const syntax = checkJsSyntax(jsSource, entry.name, html);
      if (!syntax.ok) {
        throw new Error('SyntaxError in ' + entry.name + ':\n' + syntax.error);
      }
    }
  }

  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((m, idx) => {
    const attrs = m[1] || '';
    const typeMatch = attrs.match(/\btype=["']([^"']+)["']/i);
    const scriptType = typeMatch ? typeMatch[1].toLowerCase() : '';
    if (scriptType && !['text/javascript', 'application/javascript', 'module'].includes(scriptType)) return;
    if (scriptType === 'module') {
      const modCheck = checkJsSyntax(m[2], 'inline-script-' + idx + '.js', '<script type="module" src="inline-script-' + idx + '.js">');
      if (!modCheck.ok) throw new Error('SyntaxError in inline module script #' + idx + ':\n' + modCheck.error);
    } else {
      new vm.Script(m[2], { filename: 'inline-script-' + idx + '.js' });
    }
  });

  const server = await startLocalServer(4173);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true
    });
    const page = await context.newPage();
    const errors = [];

    page.on('pageerror', err => {
      const stackFirstLine = (err.stack || '').split('\n').slice(0, 3).join(' | ');
      errors.push('PageError: ' + (stackFirstLine || err.message));
    });
    page.on('response', res => {
      const url = res.url();
      if (url.startsWith('http://localhost:4173') && !url.endsWith('/favicon.ico') && res.status() >= 400) {
        errors.push('HTTP ' + res.status() + ' on ' + url);
      }
    });
    page.on('dialog', async dialog => {
      errors.push('Blocking dialog used: ' + dialog.message());
      await dialog.dismiss();
    });

    await waitForAppReady(page, { domTimeout: 8000, loadTimeout: 3000, idleTimeout: 2500, settleMs: 250 });

    const screenHealth = await page.evaluate(() => {
      const textLen = (document.body.innerText || '').trim().length;
      const interactiveControls = [...document.querySelectorAll('button, [role="button"], a[href], input, select, canvas')].filter(el => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.05 && rect.width > 16 && rect.height > 16;
      });
      const visibleElements = [...document.querySelectorAll('body *')].filter(el => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.05 && rect.width > 10 && rect.height > 10;
      });
      return {
        textLen,
        interactiveCount: interactiveControls.length,
        visibleCount: visibleElements.length
      };
    });

    const hasValidStartScreen = screenHealth.interactiveCount >= 1 || (screenHealth.textLen >= 3 && screenHealth.visibleCount >= 1);
    if (!hasValidStartScreen) {
      throw new Error('Blank Screen Bug: Initial page has zero visible controls, text, or canvas.');
    }

    const checkLayoutAndErrors = async (contextLabel) => {
      const layoutIssues = await page.evaluate(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const hasOverflow = document.documentElement.scrollWidth > vw + 2;
        const clipped = [];
        const candidates = [...document.querySelectorAll('button, [role="button"], a[href], input:not([type="file"]):not([type="hidden"]), select')];

        for (const el of candidates) {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) <= 0.05) continue;
          if (style.pointerEvents === 'none') continue;
          if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') continue;

          const rect = el.getBoundingClientRect();
          if (rect.width <= 12 || rect.height <= 12) continue;
          if (rect.bottom <= 2 || rect.top >= vh - 2) continue;

          let skipElement = false;
          let clipReason = null;

          if (style.position !== 'fixed') {
            let parent = el.parentElement;
            while (parent && parent !== document.body && parent !== document.documentElement) {
              const pStyle = window.getComputedStyle(parent);
              const ox = pStyle.overflowX;
              if (ox === 'auto' || ox === 'scroll') {
                skipElement = true;
                break;
              }
              if (ox === 'hidden' || ox === 'clip') {
                const pRect = parent.getBoundingClientRect();
                const intersectsParent = rect.right > pRect.left + 2 && rect.left < pRect.right - 2;
                if (!intersectsParent) {
                  skipElement = true;
                  break;
                }
                if (rect.left < pRect.left - 3 || rect.right > pRect.right + 3) {
                  clipReason = 'clipped by container (' + Math.round(rect.left) + '..' + Math.round(rect.right) + ' inside ' + Math.round(pRect.left) + '..' + Math.round(pRect.right) + ')';
                  break;
                }
              }
              parent = parent.parentElement;
            }
          }
          if (skipElement) continue;

          const partiallyVisible = rect.right > 2 && rect.left < vw - 2;
          if (!clipReason && partiallyVisible && (rect.left < -3 || rect.right > vw + 3)) {
            clipReason = 'clipped by ' + vw + 'px viewport (left=' + Math.round(rect.left) + ', right=' + Math.round(rect.right) + ')';
          }

          if (clipReason) {
            const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.id || el.tagName)
              .trim()
              .replace(/\s+/g, ' ')
              .slice(0, 40);
            clipped.push('"' + label + '" ' + clipReason);
          }
        }

        return { hasOverflow, scrollWidth: document.documentElement.scrollWidth, vw, clipped };
      });

      if (layoutIssues.hasOverflow) {
        throw new Error('Mobile layout bug (' + contextLabel + '): Horizontal overflow on ' + layoutIssues.vw + 'px screen (scrollWidth=' + layoutIssues.scrollWidth + ').');
      }
      if (layoutIssues.clipped.length > 0) {
        throw new Error('Clipped Button Bug (' + contextLabel + '): ' + layoutIssues.clipped.slice(0, 3).join(' | '));
      }
      if (errors.length > 0) {
        throw new Error('Runtime errors (' + contextLabel + '): ' + errors.join(' | '));
      }
    };

    await checkLayoutAndErrors('initial screen');
    await verifyDynamicInteractions(page, 'initial screen', checkLayoutAndErrors, expectsJoystick, true);

    const btnSelector = 'button:visible:not([disabled]), [role="button"]:visible:not([aria-disabled="true"]), .mode-card:visible, .card:visible, [data-card]:visible';
    const initialCount = await page.locator(btnSelector).count();
    const maxBranches = Math.min(initialCount, 4);
    console.log('🔍 [Tech Debug] Detected ' + initialCount + ' controls. Testing ' + maxBranches + ' branches...');

    const globalTestedTransitions = new Set();
    for (let branchIdx = 0; branchIdx < maxBranches; branchIdx++) {
      await waitForAppReady(page, { domTimeout: 8000, loadTimeout: 3000, idleTimeout: 2000, settleMs: 250 });
      await fillVisibleInputs(page);

      const entryBtns = page.locator(btnSelector);
      if (branchIdx >= await entryBtns.count()) break;

      const entryBtn = entryBtns.nth(branchIdx);
      let entryInfo = null;
      try {
        entryInfo = await entryBtn.evaluate((el, idx) => ({
          sig: el.tagName + '|' + el.id + '|' + el.className + '|' + el.innerText.trim().slice(0, 25) + '|' + idx,
          text: el.innerText.trim().slice(0, 30)
        }), branchIdx, { timeout: 1500 });
      } catch (_) {
        continue;
      }
      if (!entryInfo) continue;

      const beforeEntryDOM = await page.innerHTML('body');
      try {
        await entryBtn.click({ timeout: 2500, force: true });
      } catch (_) {
        continue;
      }
      await page.waitForTimeout(150);
      const afterEntryDOM = await page.innerHTML('body');

      if (/הבא|המשך|התחל|שחק|next|start|play/i.test(entryInfo.text) && beforeEntryDOM === afterEntryDOM) {
        throw new Error('Dead Entry Button: Clicking "' + entryInfo.text + '" did not change the screen.');
      }
      await checkLayoutAndErrors('branch ' + (branchIdx + 1));
      await verifyDynamicInteractions(page, 'branch ' + (branchIdx + 1), checkLayoutAndErrors, expectsJoystick, false);

      const branchClicked = new Set([entryInfo.sig]);
      for (let step = 0; step < 4; step++) {
        const visibleButtons = page.locator(btnSelector);
        const count = await visibleButtons.count();
        if (count === 0) break;

        let targetBtn = null;
        let targetInfo = null;
        for (let i = 0; i < count; i++) {
          const candidate = visibleButtons.nth(i);
          let info = null;
          try {
            info = await candidate.evaluate((el, idx) => ({
              sig: el.tagName + '|' + el.id + '|' + el.className + '|' + el.innerText.trim().slice(0, 25) + '|' + idx,
              text: el.innerText.trim().slice(0, 30)
            }), i, { timeout: 1500 });
          } catch (_) {
            continue;
          }
          if (!info) continue;
          if (step < 2 && /חזור|ביטול|סגור|back|close|cancel/i.test(info.text)) continue;
          const transitionKey = branchIdx + ':' + info.sig;
          if (!branchClicked.has(info.sig) && !globalTestedTransitions.has(transitionKey)) {
            targetBtn = candidate;
            targetInfo = info;
            branchClicked.add(info.sig);
            globalTestedTransitions.add(transitionKey);
            break;
          }
        }
        if (!targetBtn) break;

        try {
          await targetBtn.click({ timeout: 2500, force: true });
        } catch (_) {
          break;
        }
        await page.waitForTimeout(150);
        await checkLayoutAndErrors('branch "' + entryInfo.text + '" -> "' + targetInfo.text + '"');
      }
    }

    await waitForAppReady(page, { domTimeout: 8000, loadTimeout: 3000, idleTimeout: 2500, settleMs: 600 });
    await page.screenshot({ path: 'preview.png', fullPage: false });
    console.log('📸 Captured mobile preview screenshot (preview.png)');

    return { ok: true, branchesTested: maxBranches, controlsCount: initialCount };
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
  }
}

async function runTechnicalDebugLoop({ bossBrief, luiDesign, initialTruncatedFiles = [], maxFixAttempts = MAX_TECH_DEBUG_ATTEMPTS, label = 'דיבאג טכני' }) {
  let pendingTruncated = [...initialTruncatedFiles];

  for (let fixRound = 0; fixRound <= maxFixAttempts; fixRound++) {
    try {
      if (pendingTruncated.length > 0) {
        const list = pendingTruncated.join(', ');
        pendingTruncated = [];
        throw new Error('File(s) truncated during generation: ' + list);
      }

      const verify = await verifyTechnical(bossBrief.expectsJoystick);
      logEvent('**🧪 ' + label + ':** עבר תקין (`' + verify.branchesTested + '` מסלולי לחיצה ב־`390×844`, ללא שגיאות קונסול, גלילה אופקית או כפתורים חתוכים) + הופק `preview.png`.');
      return { ok: true, verify };
    } catch (err) {
      const hebrewErr = translateErrorToHebrew(err.message);
      console.error('❌ [' + label + '] Attempt ' + (fixRound + 1) + ' failed: ' + err.message);
      logEvent('**🧪 ' + label + ' (סבב ' + (fixRound + 1) + '):** נמצאה תקלה — *' + hebrewErr + '*');

      if (fixRound >= maxFixAttempts) {
        return { ok: false, error: err.message };
      }

      const missingCore = [...CORE_FILES].filter(f => !fs.existsSync(f));
      if (missingCore.length > 0 || /truncated/i.test(err.message)) {
        const toComplete = missingCore.length > 0 ? missingCore : ['app.js'];
        console.log('🔧 [Dan] Completing missing/truncated file(s): [' + toComplete.join(', ') + ']');
        const results = await runDanFileByFile(toComplete, {
          bossBrief,
          luiDesign,
          reason: 'debug-complete',
          extraContext: 'Previous generation was missing or truncated: ' + err.message
        });
        pendingTruncated = results.filter(r => r.truncated).map(r => r.fileName);
        const s = summarizeDanWrites(results);
        logEvent('**💻 דן (תיקון קטיעה · ' + s.modelsSummary + '):** השלים את ' + s.fileList + (s.extras.length ? ' (' + s.extras.join(', ') + ')' : '') + '.');
        continue;
      }

      const latestFiles = getRepoFiles();
      const fixPrompt = [
        'You are "דן" (dan). Technical verification failed on the app you built.',
        '',
        'FAILURE DETAILS:',
        err.message,
        '',
        'Current repository files:',
        formatFilesContext(latestFiles, bossBrief.shouldModifyData),
        '',
        INFRA_RULES,
        '',
        'PRESERVE QUALITY RULE:',
        '- Fix the root cause cleanly WITHOUT stripping down UI polish, realistic demo drawings, handle alignments, or visible primary controls.',
        '- For example, if an SVG image URL caused an HTTP 404, encode it properly as data:image/svg+xml;charset=utf-8,... or render it with inline <svg>/<canvas> — do NOT replace it with a crude wireframe placeholder.',
        '- Output ONLY the file(s) you actually need to modify, each wrapped in complete <file path="filename">...</file> tags (no placeholders).'
      ].join('\n');

      console.log('🔧 [Dan] Fixing technical bug (attempt ' + (fixRound + 1) + '/' + maxFixAttempts + ')...');
      const fixRes = await callModelWithAutoContinue(fixPrompt, DAN_CODE_MODELS, {
        maxTokens: DEFAULT_MAX_TOKENS,
        enableThinking: true,
        reasoningEffort: 'medium',
        tag: 'Dan-Debug-' + (fixRound + 1),
        allowAutoContinue: true,
        checkUnclosedFile: true,
        maxContinuations: MAX_CONTINUATIONS
      });
      const fixModelMeta = buildModelMeta(fixRes);

      let parsed = {};
      try {
        parsed = extractFilesFromOutput(fixRes.text);
      } catch (parseErr) {
        console.log('⚠️ Could not extract multi-file fix (' + parseErr.message + '), retrying file-by-file on app.js...');
        const singleResults = await runDanFileByFile(['app.js'], {
          bossBrief,
          luiDesign,
          reason: 'debug-fix',
          extraContext: 'Fix this technical failure cleanly without degrading visuals:\n' + err.message
        });
        pendingTruncated = singleResults.filter(r => r.truncated).map(r => r.fileName);
        const s = summarizeDanWrites(singleResults);
        logEvent('**💻 דן (דיבאג · ' + s.modelsSummary + '):** עדכן את ' + s.fileList + ' (retry קובץ-בודד).');
        continue;
      }

      const truncFile = parsed.__truncatedFile || null;
      delete parsed.__truncatedFile;

      const written = [];
      for (const [rawName, content] of Object.entries(parsed)) {
        const cleanName = normalizeFileName(rawName);
        if (cleanName === 'data.json' && !bossBrief.shouldModifyData) continue;
        if (await writeGeneratedFile(cleanName, content)) {
          written.push('`' + cleanName + '`');
        }
      }
      organizeAndCleanupUnusedAssets();

      if (truncFile && isAllowedFile(truncFile) && (truncFile !== 'data.json' || bossBrief.shouldModifyData)) {
        console.log('🔁 [Dan] Re-generating truncated fix file "' + truncFile + '" standalone...');
        const single = await generateSingleFileWithDan(truncFile, {
          bossBrief,
          luiDesign,
          reason: 'debug-trunc-fix',
          extraContext: 'Previous fix attempt was truncated while fixing:\n' + err.message
        });
        if (single.wrote && !written.includes('`' + truncFile + '`')) written.push('`' + truncFile + '`');
        if (single.truncated) pendingTruncated.push(truncFile);
      }

      logEvent('**💻 דן (דיבאג · ' + formatModelBadge(fixModelMeta) + '):** עדכן את ' + (written.join(', ') || 'הקוד') + (fixRes.continuationsUsed > 0 ? ' (כולל ' + fixRes.continuationsUsed + ' auto-continue)' : '') + ' כדי לפתור את התקלה.');
    }
  }

  return { ok: false, error: 'Exhausted debug attempts' };
}

// =========================
// STEP 5A: LUI LOCKED PUNCH LIST (STRICT PRODUCT-GRADE VISION REVIEW)
// =========================
async function runLuiPunchList(bossBrief, luiDesign) {
  const repoFiles = getRepoFiles();
  const hasScreenshot = fs.existsSync('preview.png');
  const base64Image = hasScreenshot ? fs.readFileSync('preview.png').toString('base64') : null;

  const checklistText = luiDesign.designChecklist
    .map(c => `- [${c.id}] (${c.severity}) ${c.item}`)
    .join('\n');

  const reviewInstructions = [
    'You are "לואי" (lui), a ruthless senior product & UI/UX designer reviewing the built mobile app before shipping.',
    'Do NOT rubber-stamp barebones prototypes! Judge preview.png strictly like a real user opening this app on their phone for the first time.',
    'This is your SINGLE CONSOLIDATED PUNCH-LIST REVIEW — list EVERY real BLOCKER defect right now in one batch so Dan can respond and fix ALL of them at once (no ping-pong).',
    hasScreenshot
      ? 'You are looking at BOTH Dan\'s actual code AND the real 390x844 mobile screenshot (preview.png) rendered by Playwright.'
      : 'No screenshot is available; review Dan\'s code directly.',
    '',
    'Boss Product Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Expected App UI Language: ' + bossBrief.appLanguageName + ' (`' + bossBrief.appLanguage + '`, `dir="' + bossBrief.appDir + '"`).',
    'Your Original Design Concept: ' + luiDesign.concept,
    'Your Design Checklist:',
    checklistText,
    '',
    CRAFT_STANDARDS,
    '',
    'Current code files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    'STRICT VISUAL INSPECTION — actively look for these real-world defects in preview.png (DO NOT miss them):',
    '1. MISALIGNED OR CLIPPED HANDLES/CONTROLS: Are draggable handles/corners/pins actually sitting ON the target shape corners, connected by clear lines/masks? Are ANY circles, buttons, labels, or icons clipped at the left/right edges of 390px?',
    '2. DEAD VERTICAL SPACE: Are there giant empty voids squeezing the main workspace or demo into a tiny strip?',
    '3. HIDDEN PRIMARY ACTIONS: Are core user actions (such as gallery upload, camera capture, main CTA) clearly visible on the main screen — or buried behind a generic "Menu" button? If both gallery & camera are needed, verify there are separate inputs (gallery WITHOUT `capture`, camera WITH `capture="environment"`).',
    '4. PRIMITIVE DEMO OR BROKEN GRAPHICS: Does the demo/sample look like a crude 5-line wireframe, missing artwork, broken image, or have text overlapping drawn lines?',
    '5. BUTTON WRAPPING, TYPOS & LANGUAGE: Do toolbar buttons awkwardly wrap to 2 lines, have spelling typos, or use the wrong UI language?',
    '6. SHIPPED-PRODUCT BAR: Would a real user say "this looks polished and ready to use" or "this looks like an unfinished student wireframe"? If it looks unfinished or fails ANY item above, set "approved": false and list concrete, pixel-actionable fixes in "punchList".',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "approved": false,',
    '  "visualSummary": "Honest 1-2 sentences describing literally what you see in preview.png (where elements sit, empty space, visible buttons, demo quality)",',
    '  "visualAudit": {',
    '    "looksLikeShippedApp": false,',
    '    "deadSpaceIssue": "None OR exact description",',
    '    "alignmentAndHandlesIssue": "None OR exact description",',
    '    "primaryActionsVisible": true,',
    '    "demoAndTextQuality": "None OR exact description"',
    '  },',
    '  "checklistResults": [',
    '    { "id": "C1", "status": "PASS", "severity": "BLOCKER", "note": "Brief reason" }',
    '  ],',
    '  "punchList": [',
    '    { "id": "A1", "checklistId": "C2", "file": "style.css", "issue": "Concrete defect", "fix": "Exact actionable change Dan should make" }',
    '  ],',
    '  "polishNotes": ["Optional tiny subjective tweaks (non-blocking)"],',
    '  "messageToDan": "Short honest Hebrew message to Dan"',
    '}'
  ].join('\n');

  console.log('\n👁️ [Lui] Running strict single consolidated punch-list review (vision + thinking)...');

  let res = null;
  let usedVision = false;
  let visionError = '';

  if (base64Image) {
    try {
      const visionMessages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: reviewInstructions },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64Image } }
          ]
        }
      ];
      res = await callModelWithAutoContinue(visionMessages, [LUI_VISION_MODEL], {
        maxTokens: 12288,
        enableThinking: true,
        reasoningEffort: 'medium',
        temperature: 0.15,
        tag: 'Lui-PunchList-Vision'
      });
      usedVision = true;
    } catch (err) {
      visionError = err.message;
      console.log('⚠️ [Lui] Vision punch-list failed (' + err.message + '), falling back to code-only review...');
    }
  }

  if (!res) {
    res = await callModelWithAutoContinue(reviewInstructions, LUI_DESIGN_MODELS, {
      maxTokens: 12288,
      enableThinking: true,
      reasoningEffort: 'medium',
      temperature: 0.15,
      tag: 'Lui-PunchList-Code'
    });
  }

  const modelMeta = buildModelMeta(res);
  const parsed = extractBalancedJson(res.text) || {};
  const checklistResults = Array.isArray(parsed.checklistResults)
    ? parsed.checklistResults.map((r, i) => ({
        id: r?.id || ('C' + (i + 1)),
        status: String(r?.status || 'PASS').toUpperCase(),
        severity: String(r?.severity || 'BLOCKER').toUpperCase() === 'POLISH' ? 'POLISH' : 'BLOCKER',
        note: String(r?.note || '')
      }))
    : [];

  const failedBlockers = checklistResults.filter(r => r.severity === 'BLOCKER' && r.status !== 'PASS');

  const rawAudit = parsed.visualAudit && typeof parsed.visualAudit === 'object' ? parsed.visualAudit : null;
  const visualAudit = rawAudit
    ? {
        looksLikeShippedApp: rawAudit.looksLikeShippedApp !== false,
        deadSpaceIssue: String(rawAudit.deadSpaceIssue || '').trim(),
        alignmentAndHandlesIssue: String(rawAudit.alignmentAndHandlesIssue || '').trim(),
        primaryActionsVisible: rawAudit.primaryActionsVisible !== false,
        demoAndTextQuality: String(rawAudit.demoAndTextQuality || '').trim()
      }
    : null;

  let punchList = Array.isArray(parsed.punchList)
    ? parsed.punchList.map((item, idx) => ({
        id: String(item?.id || ('A' + (idx + 1))).trim(),
        checklistId: item?.checklistId ? String(item.checklistId).trim() : '',
        file: normalizeFileName(item?.file || ''),
        issue: String(item?.issue || '').trim(),
        fix: String(item?.fix || '').trim()
      })).filter(item => item.issue || item.fix)
    : [];

  if (punchList.length === 0 && failedBlockers.length > 0) {
    punchList = failedBlockers.map((fb, idx) => ({
      id: 'A' + (idx + 1),
      checklistId: fb.id,
      file: '',
      issue: fb.note || ('Checklist item ' + fb.id + ' failed'),
      fix: 'Resolve checklist item ' + fb.id
    }));
  }

  // Prevent contradictory rubber-stamp approvals when visualAudit itself flagged a failure
  if (punchList.length === 0 && visualAudit && (!visualAudit.looksLikeShippedApp || !visualAudit.primaryActionsVisible)) {
    const reasons = [visualAudit.deadSpaceIssue, visualAudit.alignmentAndHandlesIssue, visualAudit.demoAndTextQuality]
      .filter(s => s && !/^none\b/i.test(s));
    if (!visualAudit.primaryActionsVisible) {
      punchList.push({
        id: 'A1',
        checklistId: '',
        file: 'index.html',
        issue: 'Primary user actions are hidden or not directly reachable on the main screen.',
        fix: 'Expose primary actions directly on the main screen with crisp labels (separate gallery and camera inputs when relevant).'
      });
    }
    if (!visualAudit.looksLikeShippedApp) {
      punchList.push({
        id: 'A' + (punchList.length + 1),
        checklistId: '',
        file: 'style.css',
        issue: reasons.join('; ') || 'The UI still looks like a barebones prototype instead of a shipped mobile app.',
        fix: 'Fix spatial balance, handle/overlay alignment, demo fidelity, and control polish across 390x844.'
      });
    }
  }

  const approved = Boolean(parsed.approved) && punchList.length === 0 && failedBlockers.length === 0;
  const review = {
    approved,
    usedVision,
    visionError,
    modelMeta,
    visualSummary: parsed.visualSummary || '',
    visualAudit,
    checklistResults,
    punchList,
    polishNotes: Array.isArray(parsed.polishNotes) ? parsed.polishNotes.filter(Boolean) : [],
    messageToDan: parsed.messageToDan || (approved ? 'נראה ברמה של מוצר מוגמר! אין חוסמים — מאשר להעלות לאתר.' : 'ריכזתי את כל הליקויים המהותיים ברשימה אחת כדי שתטפל בהכל בבת אחת.')
  };

  console.log('👁️ [Lui] Punch list verdict: ' + (review.approved ? 'APPROVED' : 'PUNCH_LIST (' + review.punchList.length + ' items)') + ' (vision=' + usedVision + ', model=' + modelMeta.model + ')');
  const modeNote = usedVision
    ? 'עם ראייה על `preview.png`'
    : 'בדיקת קוד בלבד (fallback' + (visionError ? ': ' + visionError.slice(0, 80) : '') + ')';
  const auditNote = visualAudit
    ? ' · *ביקורת מוצר:* ' + (visualAudit.looksLikeShippedApp ? 'מוצר מוכן' : 'נראה כמו אבטיפוס') + ', פעולות ראשיות גלויות: ' + (visualAudit.primaryActionsVisible ? 'כן' : 'לא')
    : '';
  const itemsPreview = review.punchList.length > 0
    ? ' — *רשימת ליקויים נעולה:* ' + review.punchList.map(it => '`' + it.id + '` ' + (it.issue || it.fix)).join(' | ')
    : '';
  logEvent('**🎨 לואי — דוח ליקויים מרוכז (' + modeNote + ' · ' + formatModelBadge(modelMeta) + '):** ' + review.messageToDan + auditNote + itemsPreview);
  return review;
}

// =========================
// STEP 5B: DAN CONSOLIDATED RESPONSE + FIX (ONE PASS)
// =========================
async function runDanConsolidatedFix(bossBrief, luiDesign, punchListReview) {
  const repoFiles = getRepoFiles();
  const punchList = punchListReview.punchList;

  const prompt = [
    'You are "דן" (dan), the senior engineer responding to Lui\'s consolidated punch list AND applying all agreed fixes in ONE SINGLE PASS.',
    '',
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`<html lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '">`).',
    '',
    'Boss Product Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Lui\'s Visual Summary of preview.png: ' + (punchListReview.visualSummary || '(none)'),
    'Lui\'s Locked Punch List (address EVERY item by ID):',
    JSON.stringify(punchList, null, 2),
    '',
    'Current repository files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    INFRA_RULES,
    '',
    CRAFT_STANDARDS,
    '',
    'INSTRUCTIONS:',
    '1. First, output a <decisions>...</decisions> block containing a valid JSON object responding honestly to EVERY punch-list item:',
    '   - Use "FIX" for valid visual/UX/functional issues and apply them right now in the <file> blocks below.',
    '   - Use "DISPUTE" ONLY if an item genuinely contradicts the issue, breaks something technical, or is unrealistic (explain why concisely).',
    '2. Immediately after </decisions>, output the COMPLETE updated content (never placeholders) of ONLY the file(s) you modified to implement your "FIX" items, each wrapped in <file path="filename">...</file>.',
    '   (If you marked ALL items as "DISPUTE", output no <file> blocks.)',
    '',
    'EXACT FORMAT:',
    '<decisions>',
    '{',
    '  "reply": "Short natural Hebrew summary from Dan to Lui",',
    '  "itemDecisions": [',
    '    { "id": "A1", "action": "FIX", "reason": "Short reason / what you changed" }',
    '  ]',
    '}',
    '</decisions>',
    '<file path="style.css">',
    '...complete updated file...',
    '</file>'
  ].join('\n');

  console.log('\n💬💻 [Dan] Responding to full punch list and applying fixes in one pass...');
  const res = await callModelWithAutoContinue(prompt, DAN_CODE_MODELS, {
    maxTokens: DEFAULT_MAX_TOKENS,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Dan-PunchFix',
    allowAutoContinue: true,
    checkUnclosedFile: true,
    maxContinuations: MAX_CONTINUATIONS
  });
  const modelMeta = buildModelMeta(res);

  const { decisions, files } = extractDecisionsAndFiles(res.text);
  const truncFile = files.__truncatedFile || null;
  delete files.__truncatedFile;

  const writtenFiles = [];
  const truncatedFiles = [];

  for (const [rawName, content] of Object.entries(files)) {
    const cleanName = normalizeFileName(rawName);
    if (cleanName === 'data.json' && !bossBrief.shouldModifyData) continue;
    if (await writeGeneratedFile(cleanName, content)) {
      writtenFiles.push(cleanName);
    }
  }
  organizeAndCleanupUnusedAssets();

  if (truncFile && isAllowedFile(truncFile) && (truncFile !== 'data.json' || bossBrief.shouldModifyData)) {
    console.log('🔁 [Dan] Re-generating truncated punch-fix file "' + truncFile + '" standalone...');
    const single = await generateSingleFileWithDan(truncFile, {
      bossBrief,
      luiDesign,
      reason: 'punch-trunc-fix',
      extraContext: 'Complete the previous punch-list fix that got truncated. Punch list:\n' + JSON.stringify(punchList, null, 2)
    });
    if (single.wrote && !writtenFiles.includes(truncFile)) writtenFiles.push(truncFile);
    if (single.truncated) truncatedFiles.push(truncFile);
  }

  const rawItemDecisions = Array.isArray(decisions?.itemDecisions) ? decisions.itemDecisions : [];
  const decisionMap = new Map(
    rawItemDecisions.map(d => [
      String(d?.id || '').trim(),
      {
        id: String(d?.id || '').trim(),
        action: String(d?.action || 'FIX').toUpperCase() === 'DISPUTE' ? 'DISPUTE' : 'FIX',
        reason: String(d?.reason || '').trim()
      }
    ])
  );

  const itemDecisions = punchList.map(item =>
    decisionMap.get(item.id) || {
      id: item.id,
      action: writtenFiles.length > 0 ? 'FIX' : 'DISPUTE',
      reason: writtenFiles.length > 0 ? 'טופל במסגרת עדכון הקבצים.' : 'לא בוצע שינוי בקובץ.'
    }
  );

  const fixedItemIds = itemDecisions.filter(d => d.action === 'FIX').map(d => d.id);
  const disputedItems = itemDecisions
    .filter(d => d.action === 'DISPUTE')
    .map(d => {
      const orig = punchList.find(p => p.id === d.id);
      return { id: d.id, issue: orig?.issue || '', reason: d.reason };
    });

  if (fixedItemIds.length > 0 && writtenFiles.length === 0 && truncatedFiles.length === 0) {
    const targetHints = [...new Set(
      punchList
        .filter(p => fixedItemIds.includes(p.id) && p.file && isAllowedFile(p.file))
        .map(p => p.file)
    )];
    const fallbackTargets = buildDanWriteOrder(bossBrief, targetHints.length > 0 ? targetHints : ['style.css', 'app.js']);
    console.log('⚠️ [Dan] Marked FIX without outputting files — running file-by-file fallback on [' + fallbackTargets.join(', ') + ']');
    const fbResults = await runDanFileByFile(fallbackTargets, {
      bossBrief,
      luiDesign,
      reason: 'punch-fallback',
      extraContext: 'Apply these agreed punch-list fixes:\n' + JSON.stringify(punchList.filter(p => fixedItemIds.includes(p.id)), null, 2),
      allowNoChanges: true
    });
    for (const r of fbResults) {
      if (r.wrote && !writtenFiles.includes(r.fileName)) writtenFiles.push(r.fileName);
      if (r.truncated && !truncatedFiles.includes(r.fileName)) truncatedFiles.push(r.fileName);
    }
  }

  const reply = decisions?.reply || (writtenFiles.length > 0 ? 'קיבלתי את הרשימה של לואי וטיפלתי בסעיפים המוסכמים בבת אחת.' : 'חולק על הסעיפים ומעביר להכרעת הבוס.');
  const fileSummary = writtenFiles.length > 0 ? writtenFiles.map(f => '`' + f + '`').join(', ') : 'ללא עריכת קבצים';
  const decisionSummary = itemDecisions.map(d => '`' + d.id + '` ' + (d.action === 'FIX' ? '✅ FIX' : '⚖️ DISPUTE')).join(' | ');
  const contNote = res.continuationsUsed > 0 ? ' (כולל ' + res.continuationsUsed + ' auto-continue)' : '';

  logEvent('**💻 דן — תגובה ותיקון מרוכז (' + formatModelBadge(modelMeta) + '):** ' + reply + ' — *החלטות:* ' + decisionSummary + ' — *קבצים:* ' + fileSummary + contNote + '.');

  return {
    reply,
    itemDecisions,
    fixedItemIds,
    disputedItems,
    writtenFiles,
    truncatedFiles,
    modelMeta
  };
}

// =========================
// STEP 5C: LUI CLOSEOUT VERIFICATION (LOCKED TO FIXED ITEMS ONLY)
// =========================
async function runLuiCloseoutVerify(bossBrief, punchList, fixedItemIds, danFixResult) {
  const fixedItems = punchList.filter(item => fixedItemIds.includes(item.id));
  const repoFiles = getRepoFiles();
  const hasScreenshot = fs.existsSync('preview.png');
  const base64Image = hasScreenshot ? fs.readFileSync('preview.png').toString('base64') : null;

  const instructions = [
    'You are "לואי" (lui) performing a FINAL CLOSEOUT CHECK on the updated app.',
    'STRICT LOCK RULE: Verify ONLY the specific punch-list items listed below that Dan just fixed.',
    'DO NOT invent new unrelated design requests, and DO NOT reopen items outside this list.',
    'Only mark an item "STILL_OPEN" if the screenshot/code shows it was genuinely NOT fixed, and only flag "regressionFound": true if Dan\'s fix introduced a severe breakage (clipped controls, blank screen, overlapping unreadable UI, broken images, or lost core feature).',
    '',
    hasScreenshot
      ? 'Inspect the updated 390x844 mobile screenshot (preview.png) AND the updated code.'
      : 'No screenshot available; inspect the updated code.',
    '',
    'Punch-list items Dan claims to have fixed:',
    JSON.stringify(fixedItems, null, 2),
    '',
    'Dan\'s response:',
    danFixResult.reply,
    '',
    'Updated repository files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "allResolved": true,',
    '  "visualSummary": "1 sentence describing the updated preview.png",',
    '  "itemsStatus": [',
    '    { "id": "A1", "status": "RESOLVED", "note": "Brief verification note" }',
    '  ],',
    '  "regressionFound": false,',
    '  "regressionNote": "",',
    '  "messageToDan": "Short natural Hebrew closeout message to Dan"',
    '}'
  ].join('\n');

  console.log('\n👁️ [Lui] Running locked closeout check on ' + fixedItems.length + ' fixed item(s) (vision + thinking)...');

  let res = null;
  let usedVision = false;
  let visionError = '';

  if (base64Image) {
    try {
      const visionMessages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: instructions },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + base64Image } }
          ]
        }
      ];
      res = await callModelWithAutoContinue(visionMessages, [LUI_VISION_MODEL], {
        maxTokens: 8192,
        enableThinking: true,
        reasoningEffort: 'medium',
        temperature: 0.1,
        tag: 'Lui-Closeout-Vision'
      });
      usedVision = true;
    } catch (err) {
      visionError = err.message;
      console.log('⚠️ [Lui] Vision closeout failed (' + err.message + '), falling back to code-only check...');
    }
  }

  if (!res) {
    res = await callModelWithAutoContinue(instructions, LUI_DESIGN_MODELS, {
      maxTokens: 8192,
      enableThinking: true,
      reasoningEffort: 'medium',
      temperature: 0.1,
      tag: 'Lui-Closeout-Code'
    });
  }

  const modelMeta = buildModelMeta(res);
  const parsed = extractBalancedJson(res.text) || {};
  const itemsStatus = Array.isArray(parsed.itemsStatus)
    ? parsed.itemsStatus.map(s => ({
        id: String(s?.id || '').trim(),
        status: String(s?.status || 'RESOLVED').toUpperCase() === 'STILL_OPEN' ? 'STILL_OPEN' : 'RESOLVED',
        note: String(s?.note || '').trim()
      }))
    : fixedItems.map(fi => ({ id: fi.id, status: 'RESOLVED', note: '' }));

  const statusById = new Map(itemsStatus.map(s => [s.id, s]));
  const stillOpenItems = fixedItems
    .filter(fi => statusById.get(fi.id)?.status === 'STILL_OPEN')
    .map(fi => ({ ...fi, closeoutNote: statusById.get(fi.id)?.note || '' }));

  const regressionFound = Boolean(parsed.regressionFound);
  const regressionNote = String(parsed.regressionNote || '').trim();
  const allResolved = stillOpenItems.length === 0 && !regressionFound && parsed.allResolved !== false;

  if (!allResolved && stillOpenItems.length === 0 && !regressionFound) {
    stillOpenItems.push({
      id: 'CLOSEOUT',
      checklistId: '',
      file: '',
      issue: parsed.messageToDan || 'Lui did not confirm all fixes were resolved',
      fix: '',
      closeoutNote: parsed.visualSummary || ''
    });
  }

  const statusText = itemsStatus.map(s => '`' + s.id + '` ' + (s.status === 'RESOLVED' ? '✅' : '❌')).join(' | ');
  const modeNote = usedVision
    ? 'עם ראייה על `preview.png`'
    : 'בדיקת קוד בלבד (fallback' + (visionError ? ': ' + visionError.slice(0, 80) : '') + ')';
  const messageToDan = parsed.messageToDan || (allResolved ? 'התיקונים נראים טוב — סגרנו את כל הסעיפים!' : 'חלק מהסעיפים עדיין לא נסגרו או שנוצרה רגרסיה — מעביר להכרעת הבוס.');

  console.log('👁️ [Lui] Closeout verdict: ' + (allResolved ? 'RESOLVED' : 'OPEN (' + stillOpenItems.length + ' open, regression=' + regressionFound + ')'));
  logEvent('**🎨 לואי — אימות סגירה (' + modeNote + ' · ' + formatModelBadge(modelMeta) + '):** ' + messageToDan + (statusText ? ' — ' + statusText : '') + (regressionFound && regressionNote ? ' — *רגרסיה:* ' + regressionNote : ''));

  return {
    allResolved,
    regressionFound,
    regressionNote,
    itemsStatus,
    stillOpenItems,
    usedVision,
    modelMeta,
    visualSummary: parsed.visualSummary || '',
    messageToDan
  };
}

// =========================
// STEP 6: BOSS TIE-BREAKER (ONLY ON REAL DISPUTES / UNRESOLVED ITEMS)
// =========================
async function runBossTieBreaker(bossBrief, { disputedItems, stillOpenItems, regressionFound, regressionNote, lastVisualSummary, danReply }) {
  const repoFiles = getRepoFiles();
  const prompt = [
    'You are "הבוס" (The Boss) acting as the final tie-breaker ONLY for unresolved or disputed items between Lui and Dan.',
    '',
    'Your original brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Latest visual summary from Lui (preview.png): ' + (lastVisualSummary || '(none)'),
    'Items Dan disputed:',
    JSON.stringify(disputedItems, null, 2),
    'Items Lui marked STILL_OPEN after Dan\'s fix attempt:',
    JSON.stringify(stillOpenItems, null, 2),
    regressionFound ? 'Severe regression reported by Lui: ' + regressionNote : '',
    'Dan\'s response summary: ' + danReply,
    '',
    'Current files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    'Make a decisive, practical product ruling:',
    '- Choose "APPROVE" if the app already delivers the user goal well and remaining items are minor/debatable/low-impact.',
    '- Choose "FINAL_FIX" ONLY if there is a real, important flaw worth one last targeted fix by Dan.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "decision": "APPROVE",',
    '  "reason": "Concise Hebrew explanation of your ruling",',
    '  "finalInstructions": "Only if FINAL_FIX: concrete minimal instructions for Dan",',
    '  "filesToModify": []',
    '}'
  ].filter(Boolean).join('\n');

  console.log('\n⚖️ [Boss] Breaking the tie on disputed/unresolved items...');
  const res = await callModelWithAutoContinue(prompt, BOSS_MODELS, {
    maxTokens: 8192,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Boss-TieBreak'
  });
  const modelMeta = buildModelMeta(res);

  const parsed = extractBalancedJson(res.text) || {};
  const decision = String(parsed.decision || 'APPROVE').toUpperCase() === 'FINAL_FIX' ? 'FINAL_FIX' : 'APPROVE';
  const filesToModify = Array.isArray(parsed.filesToModify)
    ? parsed.filesToModify
        .map(normalizeFileName)
        .filter(f => isAllowedFile(f) && (f !== 'data.json' || bossBrief.shouldModifyData))
    : [];

  const ruling = {
    decision,
    reason: parsed.reason || (decision === 'APPROVE' ? 'האפליקציה עונה היטב על המטרה ועובדת טכנית, ולכן אישרתי העלאה.' : 'נדרש תיקון אחרון ממוקד לפני העלאה.'),
    finalInstructions: parsed.finalInstructions || '',
    filesToModify,
    modelMeta
  };

  console.log('⚖️ [Boss] Ruling: ' + ruling.decision + ' — ' + ruling.reason);
  logEvent('**⚖️ הכרעת הבוס (`' + ruling.decision + '` · ' + formatModelBadge(modelMeta) + '):** ' + ruling.reason);
  return ruling;
}

// =========================
// MAIN ORCHESTRATOR
// =========================
async function main() {
  console.log('🏗️ Starting team pipeline: Boss -> Lui (UI/UX + Craft) -> Dan (file-by-file) -> Tech Debug -> Strict Consolidated Punch List (Vision+Thinking) -> Dan Response+Fix -> Closeout -> Boss (only if disputed/unresolved)');
  saveProgressLog();

  // 1. Boss defines the brief
  const bossBrief = await runBossBrief();

  // 2. Lui designs the UI/UX contract & checklist
  const luiDesign = await runLuiDesignContract(bossBrief);

  // 3. Dan writes files one by one
  const initialWriteOrder = buildDanWriteOrder(bossBrief);
  console.log('\n💻 [Dan] Initial file-by-file build order: [' + initialWriteOrder.join(' -> ') + ']');
  const initialResults = await runDanFileByFile(initialWriteOrder, {
    bossBrief,
    luiDesign,
    reason: 'initial',
    allowNoChanges: !bossBrief.isScratch
  });
  const initSummary = summarizeDanWrites(initialResults);
  logEvent('**💻 דן (כתיבת קוד קובץ-אחר-קובץ · ' + initSummary.modelsSummary + '):** בנה את ' + initSummary.fileList + (initSummary.extras.length ? ' (' + initSummary.extras.join(', ') + ')' : '') + '.');

  // 4. Technical debug BEFORE Lui's consolidated punch-list review
  const techResult = await runTechnicalDebugLoop({
    bossBrief,
    luiDesign,
    initialTruncatedFiles: initSummary.truncFiles,
    maxFixAttempts: MAX_TECH_DEBUG_ATTEMPTS,
    label: 'דיבאג טכני'
  });

  if (!techResult.ok) {
    writeWorkSummary(false);
    console.error('Failed technical verification after debug loop.');
    process.exit(1);
  }

  // 5A. Lui's single consolidated punch-list review (with Vision + Thinking on preview.png)
  const punchListReview = await runLuiPunchList(bossBrief, luiDesign);

  if (punchListReview.approved) {
    logEvent('**🤝 הסכמה:** לואי אישר את האפליקציה כבר בביקורת המרוכזת הראשונה — עוברים להעלאה לאתר!');
  } else {
    // 5B. Dan responds AND fixes all agreed items in one single pass
    const danFix = await runDanConsolidatedFix(bossBrief, luiDesign, punchListReview);

    let closeout = {
      allResolved: true,
      regressionFound: false,
      regressionNote: '',
      stillOpenItems: [],
      visualSummary: punchListReview.visualSummary
    };

    if (danFix.writtenFiles.length > 0 || danFix.truncatedFiles.length > 0) {
      const postFixCheck = await runTechnicalDebugLoop({
        bossBrief,
        luiDesign,
        initialTruncatedFiles: danFix.truncatedFiles,
        maxFixAttempts: MAX_POST_REVIEW_DEBUG_ATTEMPTS,
        label: 'דיבאג חוזר אחרי תיקוני דן'
      });

      if (!postFixCheck.ok) {
        writeWorkSummary(false);
        console.error('Failed technical verification after consolidated fixes.');
        process.exit(1);
      }

      // 5C. Lui closeout verification locked strictly to fixed items
      closeout = await runLuiCloseoutVerify(bossBrief, punchListReview.punchList, danFix.fixedItemIds, danFix);
    }

    const needsBoss = danFix.disputedItems.length > 0 || !closeout.allResolved || closeout.regressionFound;

    if (!needsBoss) {
      logEvent('**🤝 הסכמה:** כל הסעיפים ברשימת הליקויים המרוכזת נסגרו ואומתו — עוברים להעלאה לאתר!');
    } else {
      // 6. Boss breaks the tie ONLY on real disputes, still-open items, or regression
      const ruling = await runBossTieBreaker(bossBrief, {
        disputedItems: danFix.disputedItems,
        stillOpenItems: closeout.stillOpenItems,
        regressionFound: closeout.regressionFound,
        regressionNote: closeout.regressionNote,
        lastVisualSummary: closeout.visualSummary || punchListReview.visualSummary,
        danReply: danFix.reply
      });

      if (ruling.decision === 'FINAL_FIX') {
        const targetFiles = ruling.filesToModify.length > 0 ? ruling.filesToModify : ['style.css', 'app.js'];
        const finalOrder = buildDanWriteOrder(bossBrief, targetFiles);
        const finalResults = await runDanFileByFile(finalOrder, {
          bossBrief,
          luiDesign,
          reason: 'boss-final-fix',
          extraContext: 'BOSS FINAL RULING INSTRUCTIONS:\n' + ruling.finalInstructions + '\nReason: ' + ruling.reason,
          allowNoChanges: true
        });
        const finalSummary = summarizeDanWrites(finalResults);
        logEvent('**💻 דן (ביצוע הכרעת הבוס · ' + finalSummary.modelsSummary + '):** עדכן את ' + finalSummary.fileList + (finalSummary.extras.length ? ' (' + finalSummary.extras.join(', ') + ')' : '') + '.');

        const finalTechCheck = await runTechnicalDebugLoop({
          bossBrief,
          luiDesign,
          initialTruncatedFiles: finalSummary.truncFiles,
          maxFixAttempts: MAX_POST_REVIEW_DEBUG_ATTEMPTS,
          label: 'דיבאג סופי אחרי הכרעת הבוס'
        });

        if (!finalTechCheck.ok) {
          writeWorkSummary(false);
          console.error('Failed technical verification after Boss final fix.');
          process.exit(1);
        }
      }
    }
  }

  writeWorkSummary(true);
  console.log('\n✅ Team pipeline completed successfully! Ready to commit & deploy.');
}

main().catch(err => {
  console.error('❌ Fatal pipeline error:', err);
  workLog.push('**שגיאה קריטית בתהליך:** ' + err.message);
  writeWorkSummary(false);
  process.exit(1);
});