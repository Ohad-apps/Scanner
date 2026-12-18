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
const MAX_CONCURRENCY = 3;
const MAX_CONTINUATIONS = 2;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_ALIGNMENT_ATTEMPTS = 2;
const MAX_TECH_DEBUG_ATTEMPTS = 3;
const MAX_TECH_DEBUG_BONUS_ROUNDS = 2;
const MAX_POST_REVIEW_DEBUG_ATTEMPTS = 2;
const MAX_CONTRACT_FILES = 5;
const MAX_CONTROL_TESTS = 18;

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
  '- Static site hosted on GitHub Pages under a subpath (e.g. /repo-name/). Use relative paths ONLY (href="style.css", src="app.js", src="./assets/...", fetch("./data.json"), import from "./module.js") — never leading "/".',
  '- Never put raw unencoded <svg ...> markup inside an HTML src attribute — use inline <svg>, <canvas>, a separate .svg file, or properly encoded data:image/svg+xml;charset=utf-8,...',
  '- Core root files are "index.html", "style.css", and "app.js" (additional root .js/.json/.svg modules are allowed and encouraged when logic is heavy, keeping files lean and readable).',
  '- If any JS file uses ES module import/export, load its entry script in index.html with type="module" and attach event listeners via addEventListener (never inline onclick="..." attributes calling module-scoped functions).',
  '- Keep index.html lean: never embed giant multi-kilobyte SVGs or base64 image blobs in index.html — draw sample/demo scenes procedurally on <canvas> or keep concise SVG markup.',
  '- Target mobile viewport is 390x844 portrait with zero horizontal overflow and no horizontally clipped visible buttons/controls.',
  '- Never use blocking browser dialogs (alert(), confirm(), prompt()).',
  '- Never swallow initialization or click errors silently with empty catch blocks; attach listeners cleanly with safe guards and log real failures clearly.',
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
  '- Touch comfort & feedback: Give interactive targets comfortable tap areas (keep visual handles refined and clean rather than giant blobs that cover the target), disable accidental page scroll during canvas drags (`touch-action: none`), and never block buttons behind transparent overlays (`pointer-events: none` on decorative layers).',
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
const explicitPwaRequest = /\b(pwa|service\s*worker|sw\.js|offline\s+(?:mode|support|app|first)|installable)\b|אופליין|שירות\s+וורקר|התקנה\s+למסך\s+הבית/i.test(followUpMatch ? cleanFollowUpCmd : issueText);

const workLog = [];
let summaryFinalized = false;
const inFlightPhotoDownloads = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

function formatWritesModelsSummary(results) {
  const active = results.filter(r => r.modelMeta);
  if (active.length === 0) return '`unknown`';
  const uniqueBadges = [...new Set(active.map(r => formatModelBadge(r.modelMeta)))];
  if (uniqueBadges.length === 1) return uniqueBadges[0];
  return active.map(r => '`' + r.fileName + '` (' + (r.owner || '?') + '): ' + formatModelBadge(r.modelMeta)).join(' | ');
}

async function runWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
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
  if (/Dead Button Bug/i.test(rawMsg)) {
    return 'כפתור פעיל במסך לא הגיב ללחיצה אמיתית: ' + rawMsg.replace(/^Dead Button Bug:\s*/i, '');
  }
  if (/Dead File Input Bug/i.test(rawMsg)) {
    return 'העלאת תמונה ל-`<input type="file">` לא יצרה שום שינוי בממשק: ' + rawMsg.replace(/^Dead File Input Bug:\s*/i, '');
  }
  if (/Blocked Click Bug/i.test(rawMsg)) {
    return 'שכבה או אלמנט אחר חסמו לחיצה אמיתית על כפתור: ' + rawMsg.replace(/^Blocked Click Bug:\s*/i, '');
  }
  if (/ConsoleError/i.test(rawMsg)) {
    return 'זוהתה שגיאת `console.error` בזמן ריצה: ' + rawMsg.slice(0, 180);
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
  if (/Contract mismatch/i.test(rawMsg)) {
    return 'אי־התאמה בחיווט בין הקבצים לחוזה: ' + rawMsg.slice(0, 180);
  }
  if (/truncated/i.test(rawMsg)) {
    return 'הקוד שנוצר נקטע באמצע בגלל מגבלת אורך הפלט.';
  }
  if (/Game loop frozen/i.test(rawMsg)) {
    return 'לולאת האנימציה של ה-canvas נראית קפואה או איטית מדי.';
  }
  return 'תקלה טכנית בבדיקות: ' + rawMsg.slice(0, 180);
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
      ? '**סטטוס סופי:** ✅ התהליך הסתיים בהצלחה — החוזה, בדיקת ההתאמות, Playwright המחמיר והביקורת הוויזואלית עברו!'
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

function cleanLegacyFilesForScratch(preserveDataJson = false) {
  for (const entry of fs.readdirSync(ROOT_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (BLOCKED_ROOT_FILES.has(name.toLowerCase())) continue;
    if (preserveDataJson && name === 'data.json') continue;
    if (isAllowedFile(name) || /^asset-[a-f0-9]+\.(jpg|jpeg|png|webp)$/i.test(name)) {
      try {
        fs.unlinkSync(path.join(ROOT_DIR, name));
      } catch (_) {}
    }
  }
  const assetsDir = path.join(ROOT_DIR, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const entry of fs.readdirSync(assetsDir, { withFileTypes: true })) {
      if (entry.isFile() && /^asset-[a-f0-9]+\.(jpg|jpeg|png|webp)$/i.test(entry.name)) {
        try {
          fs.unlinkSync(path.join(assetsDir, entry.name));
        } catch (_) {}
      }
    }
  }
  console.log('🧹 Cleared legacy root app files and generated assets for clean-slate scratch build.');
}

function compactCodeForReview(content) {
  return String(content || '')
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{300,}/g, (m) => m.slice(0, 60) + '...[base64 omitted]')
    .replace(/(\sd=["'])([^"']{400,})(["'])/gi, (_, pre, d, post) => pre + d.slice(0, 100) + '...[svg path omitted]' + post);
}

function formatFilesContext(filesObj, includeDataJson = true, { compactForReview = false } = {}) {
  const entries = Object.entries(filesObj)
    .filter(([file]) => includeDataJson || file !== 'data.json')
    .map(([file, content]) => '--- FILE: ' + file + ' ---\n' + (compactForReview ? compactCodeForReview(content) : content));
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

function hasUnclosedOutputTag(text) {
  const cleaned = stripThinkTags(text);
  for (const tagName of ['file', 'patch']) {
    const openTags = [...cleaned.matchAll(new RegExp('<' + tagName + '\\s+path=["\']([^"\']+)["\']\\s*>', 'gi'))];
    if (openTags.length > 0) {
      const lastOpen = openTags[openTags.length - 1];
      if (!cleaned.slice(lastOpen.index).includes('</' + tagName + '>')) {
        return true;
      }
    }
  }
  return false;
}

function extractBalancedJson(rawText) {
  const fence = '\x60\x60\x60';
  const cleaned = stripThinkTags(rawText)
    .replace(new RegExp('^' + fence + '(?:json)?\\s*', 'i'), '')
    .replace(new RegExp(fence + '\\s*$'), '')
    .trim();

  const fenceMatch = cleaned.match(new RegExp(fence + '(?:json)?\\s*([\\s\\S]*?)' + fence, 'i'));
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

function stripJsComments(code, preserveStrings = true) {
  let out = '';
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += ' ';
        i++;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }

    if (quote) {
      if (ch === '\\') {
        if (preserveStrings) out += ch + (next || '');
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += preserveStrings ? ch : '""';
      } else if (preserveStrings) {
        out += ch;
      } else if (ch === '\n') {
        out += '\n';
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
      if (preserveStrings) out += ch;
      continue;
    }

    out += ch;
  }

  return out;
}

function isEsModuleSource(code, fileName, htmlContent = '') {
  const escapedName = escapeRegExp(fileName);
  const scriptModuleTag = new RegExp(`<script[^>]*\\btype=["']module["'][^>]*\\bsrc=["'](?:\\.\\/)?${escapedName}["']`, 'i');
  const scriptModuleTagRev = new RegExp(`<script[^>]*\\bsrc=["'](?:\\.\\/)?${escapedName}["'][^>]*\\btype=["']module["']`, 'i');
  if (scriptModuleTag.test(htmlContent) || scriptModuleTagRev.test(htmlContent)) {
    return true;
  }
  const stripped = stripJsComments(code, false);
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
      const errBody = await response.text().catch(() => '');
      const snippet = errBody.replace(/\s+/g, ' ').trim().slice(0, 140);
      const err = new Error('HTTP ' + response.status + (snippet ? ': ' + snippet : ''));
      err.status = response.status;
      err.retryAfter = response.headers.get('retry-after') || '';
      throw err;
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
      let transientRetries = 0;

      while (true) {
        const retryNote = transientRetries > 0
          ? ' (backoff retry #' + transientRetries + ')'
          : (planIdx > 0 ? ' (retry #' + planIdx + ')' : '');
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
            break; // advance attemptsPlan
          }

          if (!turn.visibleContent) {
            fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason: 'empty content' });
            console.log('🟡 ' + prefix + 'Model ' + model + ' returned empty content, moving on...');
            planIdx = attemptsPlan.length; // move to next model
            break;
          }

          let accumulated = turn.visibleContent;
          let lastFinishReason = turn.finishReason;
          let continuationsUsed = 0;

          if (allowAutoContinue) {
            while (
              continuationsUsed < maxContinuations &&
              (lastFinishReason === 'length' || (checkUnclosedFile && hasUnclosedOutputTag(accumulated)))
            ) {
              continuationsUsed++;
              console.log('🔁 ' + prefix + 'Auto-continue ' + continuationsUsed + '/' + maxContinuations + ' on ' + model + ' (finish_reason=' + lastFinishReason + ')...');

              const contMessages = [
                ...baseMessages,
                { role: 'assistant', content: accumulated },
                {
                  role: 'user',
                  content: 'Your previous output stopped before completing. Continue EXACTLY from the very last character above. Do NOT repeat lines already written, do NOT add commentary, and close any open tags (such as </file> or </patch>) cleanly when finished.'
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
          const isTransient = err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504;
          const isHttpParamError = err.status === 400 || err.status === 422 || /HTTP (400|422)/i.test(err.message);

          if (isTransient && transientRetries < MAX_RATE_LIMIT_RETRIES) {
            transientRetries++;
            const headerSec = Number(err.retryAfter);
            const waitMs = Number.isFinite(headerSec) && headerSec > 0
              ? Math.min(headerSec * 1000, 30000)
              : Math.min(3500 * Math.pow(2, transientRetries - 1), 20000) + Math.floor(Math.random() * 1200);
            fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason: 'HTTP ' + err.status + ' backoff #' + transientRetries });
            console.log('⏳ ' + prefix + 'Transient ' + err.message + ' on ' + model + ' — waiting ' + Math.round(waitMs / 1000) + 's before retry...');
            await sleep(waitMs);
            continue;
          }

          fallbackEvents.push({ model, thinking: cfg.enableThinking, effort: cfg.reasoningEffort, reason: err.message.slice(0, 80) });
          console.log('🔴 ' + prefix + 'Model ' + model + ' failed: ' + err.message);

          if (cfg.enableThinking && isHttpParamError) {
            const nonThinkingIdx = attemptsPlan.findIndex((a, idx) => idx > planIdx && !a.enableThinking);
            if (nonThinkingIdx !== -1) {
              console.log('🟡 ' + prefix + 'Model rejected thinking params (' + err.message + '), retrying ' + model + ' with thinking=false...');
              planIdx = nonThinkingIdx - 1;
              break;
            }
          }

          planIdx = attemptsPlan.length; // move to next model
          break;
        }
      }
    }
  }

  throw new Error(prefix + 'No working model produced output. Attempts: ' + fallbackEvents.map(e => shortModelName(e.model) + '=' + e.reason).join(', '));
}

// =========================
// FILE & SEARCH/REPLACE PATCH PARSING
// =========================
function extractFilesFromOutput(rawText) {
  const cleaned = stripThinkTags(rawText);
  const files = {};
  const fence = '\x60\x60\x60';

  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match;
  while ((match = xmlRegex.exec(cleaned)) !== null) {
    const fp = normalizeFileName(match[1]);
    const content = match[2]
      .replace(new RegExp('^' + fence + '[a-zA-Z]*\\s*', 'i'), '')
      .replace(new RegExp(fence + '\\s*$'), '')
      .trim();
    if (fp && content) files[fp] = content;
  }

  const openTagMatches = [...cleaned.matchAll(/<file\s+path=["']([^"']+)["']\s*>/gi)];
  if (openTagMatches.length > 0) {
    const lastOpen = openTagMatches[openTagMatches.length - 1];
    const lastFp = normalizeFileName(lastOpen[1]);
    if (!cleaned.slice(lastOpen.index).includes('</file>')) {
      console.log('⚠️ Truncated <file> tag detected for ' + lastFp);
      files.__truncatedFile = lastFp;
    }
  }
  if (Object.keys(files).length > 0) return files;

  const namedBlockRegex = new RegExp('(?:^|\\n)[^\\n`]*?\\b([a-zA-Z0-9_./-]+\\.(?:html|css|js|mjs|json|svg))\\b[^\\n`]*\\n+' + fence + '[a-zA-Z]*\\s*\\n([\\s\\S]*?)' + fence, 'gi');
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
        const content = tail.replace(new RegExp('^' + fence + '[a-zA-Z]*\\s*\\n?'), '').trim();
        if (content && !files[fp]) {
          console.log('⚠️ Truncated code fence detected for ' + fp);
          files.__truncatedFile = fp;
        }
      }
    }
  }
  if (Object.keys(files).length > 0 || files.__truncatedFile) return files;

  const langMap = { html: 'index.html', css: 'style.css', js: 'app.js', javascript: 'app.js', json: 'data.json', svg: 'graphic.svg' };
  const genericBlockRegex = new RegExp(fence + '(html|css|javascript|js|json|svg)\\s*\\n([\\s\\S]*?)' + fence, 'gi');
  while ((match = genericBlockRegex.exec(cleaned)) !== null) {
    const lang = match[1].toLowerCase();
    const targetFile = langMap[lang];
    const content = match[2].trim();
    if (targetFile && content) files[targetFile] = content;
  }
  if (Object.keys(files).length > 0) return files;

  return files;
}

function extractPatchBlocks(rawText) {
  const cleaned = stripThinkTags(rawText);
  const patches = [];
  const emptyPatchFiles = [];
  let truncatedPatchFile = null;

  const patchRegex = /<patch\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/patch>/gi;
  let match;
  while ((match = patchRegex.exec(cleaned)) !== null) {
    const fp = normalizeFileName(match[1]);
    const bodyText = match[2];
    const hunks = [];
    const hunkRegex = /(?:^|\r?\n)[ \t]*<{4,}[ \t]*SEARCH[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*={4,}[ \t]*(?:\r?\n([\s\S]*?))?\r?\n[ \t]*>{4,}[ \t]*REPLACE/gi;
    let hm;
    while ((hm = hunkRegex.exec(bodyText)) !== null) {
      hunks.push({ search: hm[1], replace: hm[2] ?? '' });
    }
    if (fp && hunks.length > 0) {
      patches.push({ file: fp, hunks });
    } else if (fp) {
      emptyPatchFiles.push(fp);
    }
  }

  const openMatches = [...cleaned.matchAll(/<patch\s+path=["']([^"']+)["']\s*>/gi)];
  if (openMatches.length > 0) {
    const lastOpen = openMatches[openMatches.length - 1];
    if (!cleaned.slice(lastOpen.index).includes('</patch>')) {
      truncatedPatchFile = normalizeFileName(lastOpen[1]);
    }
  }

  return { patches, emptyPatchFiles, truncatedPatchFile };
}

function applyHunkToContent(sourceText, searchRaw, replaceRaw) {
  const src = sourceText.replace(/\r\n/g, '\n');
  const search = searchRaw.replace(/\r\n/g, '\n');
  const replace = replaceRaw.replace(/\r\n/g, '\n');

  if (!search) {
    return { ok: false, content: sourceText, reason: 'empty SEARCH block' };
  }

  const firstIdx = src.indexOf(search);
  if (firstIdx !== -1) {
    const secondIdx = src.indexOf(search, firstIdx + 1);
    if (secondIdx !== -1) {
      return { ok: false, content: sourceText, reason: 'ambiguous SEARCH block (matched multiple locations)' };
    }
    return { ok: true, content: src.slice(0, firstIdx) + replace + src.slice(firstIdx + search.length), reason: '' };
  }

  // Tolerant line-trimmed fallback (only if uniquely matched)
  const srcLines = src.split('\n');
  const searchLines = search.split('\n');
  const trimmedSearch = searchLines.map(l => l.trim());
  if (trimmedSearch.length === 0 || trimmedSearch.every(l => !l)) {
    return { ok: false, content: sourceText, reason: 'SEARCH block not found' };
  }

  const matches = [];
  for (let i = 0; i <= srcLines.length - trimmedSearch.length; i++) {
    let allMatch = true;
    for (let j = 0; j < trimmedSearch.length; j++) {
      if (srcLines[i + j].trim() !== trimmedSearch[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) matches.push(i);
  }

  if (matches.length === 1) {
    const startLine = matches[0];
    const updatedLines = [
      ...srcLines.slice(0, startLine),
      ...(replace === '' ? [] : [replace]),
      ...srcLines.slice(startLine + trimmedSearch.length)
    ];
    return { ok: true, content: updatedLines.join('\n'), reason: 'trimmed-line match' };
  }

  return {
    ok: false,
    content: sourceText,
    reason: matches.length > 1 ? 'ambiguous trimmed SEARCH block' : 'SEARCH block did not match current file'
  };
}

async function applyPatchesAndFiles(rawText, { bossBrief, allowedFiles = null } = {}) {
  const cleaned = stripThinkTags(rawText);
  const { patches, emptyPatchFiles, truncatedPatchFile } = extractPatchBlocks(cleaned);

  // Remove <patch> blocks before extracting any full <file> blocks
  const withoutPatches = cleaned
    .replace(/<patch\s+path=["'][^"']+["']\s*>[\s\S]*?<\/patch>/gi, '')
    .replace(/<patch\s+path=["'][^"']+["']\s*>[\s\S]*$/gi, '')
    .trim();

  const files = /<file\s+path=|\x60\x60\x60(?:html|css|javascript|js|json|svg)\b/i.test(withoutPatches)
    ? extractFilesFromOutput(withoutPatches)
    : {};
  const truncatedFile = files.__truncatedFile || null;
  delete files.__truncatedFile;

  const isPermitted = (fp) => {
    if (!isAllowedFile(fp)) return false;
    if (fp === 'data.json' && !bossBrief.shouldModifyData) return false;
    if (allowedFiles && !allowedFiles.has(fp)) return false;
    return true;
  };

  const patchedFiles = [];
  const writtenFiles = [];
  const failedPatches = [];
  const hunksAppliedCount = { total: 0 };

  for (const emptyFp of emptyPatchFiles) {
    if (!isPermitted(emptyFp)) continue;
    if (patches.some(p => normalizeFileName(p.file) === emptyFp)) {
      console.log('⚠️ Ignoring extra empty <patch> block for "' + emptyFp + '" (valid hunks exist for this file).');
    } else {
      const reason = 'patch block contained zero valid SEARCH/REPLACE hunks';
      failedPatches.push({ file: emptyFp, reason });
      console.log('⚠️ Failed patch on ' + emptyFp + ': ' + reason);
    }
  }

  for (const patch of patches) {
    const fp = normalizeFileName(patch.file);
    if (!isPermitted(fp)) continue;
    const targetPath = path.resolve(ROOT_DIR, fp);
    if (!fs.existsSync(targetPath)) {
      failedPatches.push({ file: fp, reason: 'file does not exist yet on disk for SEARCH/REPLACE' });
      continue;
    }

    const original = fs.readFileSync(targetPath, 'utf8');
    let working = original;
    let appliedHere = 0;
    let fileError = '';

    for (let hIdx = 0; hIdx < patch.hunks.length; hIdx++) {
      const hunk = patch.hunks[hIdx];
      const applied = applyHunkToContent(working, hunk.search, hunk.replace);
      if (!applied.ok) {
        fileError = 'hunk #' + (hIdx + 1) + ': ' + applied.reason;
        break;
      }
      working = applied.content;
      appliedHere++;
    }

    if (fileError) {
      failedPatches.push({ file: fp, reason: fileError });
      console.log('⚠️ Failed patch on ' + fp + ': ' + fileError);
      continue;
    }

    if (appliedHere > 0 && working !== original) {
      const resolvedObj = { [fp]: working };
      await resolvePhotoPlaceholders(resolvedObj);
      let finalContent = resolvedObj[fp];
      if (/\.js$/i.test(fp)) {
        const htmlContent = fs.existsSync('index.html') ? fs.readFileSync('index.html', 'utf8') : '';
        const syn = checkJsSyntax(finalContent, fp, htmlContent);
        if (!syn.ok) {
          const synReason = 'patch broke JS syntax: ' + syn.error.slice(0, 140);
          failedPatches.push({ file: fp, reason: synReason });
          console.log('⚠️ Failed patch on ' + fp + ': ' + synReason);
          continue;
        }
      }
      fs.writeFileSync(targetPath, finalContent, 'utf8');
      patchedFiles.push(fp);
      hunksAppliedCount.total += appliedHere;
      console.log('🩹 Patched ' + fp + ' (' + appliedHere + ' hunk(s), ' + original.length + ' -> ' + finalContent.length + ' bytes)');
    } else if (appliedHere > 0 && working === original) {
      console.log('ℹ️ Patch on ' + fp + ' made no changes (SEARCH === REPLACE).');
    }
  }

  for (const [rawName, content] of Object.entries(files)) {
    const fp = normalizeFileName(rawName);
    if (!isPermitted(fp)) continue;
    if (await writeGeneratedFile(fp, content)) {
      if (!writtenFiles.includes(fp)) writtenFiles.push(fp);
    }
  }

  const allModified = [...new Set([...patchedFiles, ...writtenFiles])];
  const truncatedFiles = [...new Set([truncatedPatchFile, truncatedFile].filter(f => f && isPermitted(f)))];

  return {
    patchedFiles,
    writtenFiles,
    allModified,
    failedPatches,
    truncatedFiles,
    hunksApplied: hunksAppliedCount.total
  };
}

function extractDecisionsAndRemainder(rawText) {
  const cleaned = stripThinkTags(rawText);
  let decisions = null;
  let remainder = cleaned;

  const decisionsMatch = cleaned.match(/<decisions>\s*([\s\S]*?)\s*<\/decisions>/i);
  if (decisionsMatch) {
    decisions = extractBalancedJson(decisionsMatch[1]);
    remainder = cleaned.replace(decisionsMatch[0], '').trim();
  } else if (/<decisions>/i.test(cleaned)) {
    const startIdx = cleaned.search(/<decisions>/i);
    const afterStart = cleaned.slice(startIdx + '<decisions>'.length);
    const nextTagIdx = afterStart.search(/<(?:patch|file)\s+path=/i);
    const jsonSlice = nextTagIdx !== -1 ? afterStart.slice(0, nextTagIdx) : afterStart;
    decisions = extractBalancedJson(jsonSlice);
    remainder = (cleaned.slice(0, startIdx) + (nextTagIdx !== -1 ? afterStart.slice(nextTagIdx) : '')).trim();
  }

  return { decisions, remainder };
}

function extractSingleFileContent(rawText, targetFile) {
  const cleaned = stripThinkTags(rawText);
  const fence = '\x60\x60\x60';
  if (/^`?NO_CHANGES`?$/i.test(cleaned.trim())) {
    return { noChanges: true, content: '', truncated: false };
  }

  const xmlRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  const matches = [...cleaned.matchAll(xmlRegex)];
  if (matches.length > 0) {
    const exact = matches.find(m => normalizeFileName(m[1]) === targetFile) || matches[0];
    const content = exact[2]
      .replace(new RegExp('^' + fence + '[a-zA-Z]*\\s*', 'i'), '')
      .replace(new RegExp(fence + '\\s*$'), '')
      .trim();
    const truncated = targetFile === 'index.html' && !/<\/html>/i.test(content);
    return { noChanges: false, content, truncated };
  }

  const openMatches = [...cleaned.matchAll(/<file\s+path=["']([^"']+)["']\s*>/gi)];
  if (openMatches.length > 0) {
    const open = openMatches.find(m => normalizeFileName(m[1]) === targetFile) || openMatches[0];
    const inner = cleaned.slice(open.index + open[0].length)
      .replace(new RegExp('^' + fence + '[a-zA-Z]*\\s*', 'i'), '')
      .trim();
    return { noChanges: false, content: inner, truncated: true };
  }

  const fenceMatch = cleaned.match(new RegExp(fence + '[a-zA-Z]*\\s*\\n([\\s\\S]*?)' + fence));
  if (fenceMatch) {
    const content = fenceMatch[1].trim();
    const truncated = targetFile === 'index.html' && !/<\/html>/i.test(content);
    return { noChanges: false, content, truncated };
  }

  const lastFence = cleaned.lastIndexOf(fence);
  if (lastFence !== -1) {
    const inner = cleaned.slice(lastFence).replace(new RegExp('^' + fence + '[a-zA-Z]*\\s*\\n?'), '').trim();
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

// =========================
// LOCAL PHOTO PLACEHOLDERS
// =========================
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

async function ensurePhotoDownloaded(rawQuery, relAssetPath, fullAssetPath) {
  if (fs.existsSync(fullAssetPath)) return true;
  if (inFlightPhotoDownloads.has(relAssetPath)) {
    return inFlightPhotoDownloads.get(relAssetPath);
  }
  const p = downloadTopicPhoto(rawQuery, relAssetPath).finally(() => {
    inFlightPhotoDownloads.delete(relAssetPath);
  });
  inFlightPhotoDownloads.set(relAssetPath, p);
  return p;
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
      try {
        fs.renameSync(legacyRootPath, fullAssetPath);
        console.log('📁 Moved legacy root photo to ./' + relAssetPath);
      } catch (_) {}
    }

    const ok = await ensurePhotoDownloaded(rawQuery, relAssetPath, fullAssetPath);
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
    'You are "הבוס" (The Boss), a sharp product lead turning natural GitHub issues into crisp product briefs for:',
    '- Lui (lui): UI/UX designer who proposes UX/visual direction and owns style.css.',
    '- Dan (dan): Software engineer who proposes architecture and owns index.html, app.js, and any extra .js/.json/.svg modules.',
    '',
    'Issue Title: ' + title,
    'Issue Body / Follow-up:',
    body,
    '',
    'Mode hint: ' + (isFollowUpCommand ? 'Incremental follow-up update/fix on existing app' : (isScratchByRegex ? 'Clean-slate build from scratch' : (hasExistingCore ? 'Existing repo present' : 'New app from scratch'))),
    'Detected app UI language hint: ' + (defaultLang === 'he' ? 'Hebrew ("he")' : 'English ("en")'),
    'Existing repository files:',
    formatFilesContext(initialRepoFiles, explicitDataRequest, { compactForReview: true }),
    existingImages.length > 0 ? '\nExisting local images: ' + existingImages.join(', ') : '',
    '',
    'Do NOT micromanage CSS colors/fonts here — Lui and Dan will each submit proposals, cross-review each other, and then you will finalize a locked Master Contract.',
    'Keep "summary" and "messageToTeam" in Hebrew, while "appLanguage" matches the target APP UI language.',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "summary": "Short Hebrew summary of what we are building or changing",',
    '  "userGoal": "Clear explanation of the true user intent and core experience",',
    '  "appLanguage": "' + defaultLang + '",',
    '  "requirements": ["Concrete product/functional requirement 1", "..."],',
    '  "preserveExisting": ["On updates: things NOT to break or remove. Empty array on scratch builds"],',
    '  "isScratch": false,',
    '  "needsDataJson": false,',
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
    expectsJoystick,
    messageToTeam: parsed.messageToTeam || 'לואי ודן — כל אחד מגיש הצעה קצרה, מעיר לשני, ואז אסגור חוזה נעול ונבנה במקביל!',
    modelMeta
  };

  console.log('👔 [Boss] Brief ready | lang=' + appLanguage + ' | scratch=' + brief.isScratch + ' | data.json=' + brief.shouldModifyData);
  logEvent('**👔 הבוס — בריף (' + formatModelBadge(modelMeta) + '):** ' + brief.messageToTeam + ' — *סיכום:* ' + brief.summary + (brief.isScratch ? ' (בנייה מאפס' : ' (עדכון אינקרמנטלי') + ', שפת ממשק: `' + appLanguage + '`).');
  return brief;
}

// =========================
// STEP 2: PARALLEL PROPOSALS (LUI || DAN)
// =========================
async function runParallelProposals(bossBrief) {
  const existingFiles = bossBrief.isScratch ? {} : getRepoFiles();
  const existingImages = bossBrief.isScratch ? [] : getRepoImageAssets();
  const repoCtx = formatFilesContext(existingFiles, bossBrief.shouldModifyData, { compactForReview: true });

  const luiPrompt = [
    'You are "לואי" (lui), UI/UX designer and creative director. You will own `style.css` when building in parallel.',
    'Submit a concise, concrete UX & visual proposal for this app so Dan can review it before the Boss locks the Master Contract.',
    '',
    'Issue: ' + title + '\n' + body,
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '"`).',
    'Boss Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements, preserveExisting: bossBrief.preserveExisting }, null, 2),
    'Existing files:\n' + repoCtx,
    existingImages.length > 0 ? 'Existing images: ' + existingImages.join(', ') : '',
    '',
    CRAFT_STANDARDS,
    '',
    'Output ONLY a valid JSON object (team notes in Hebrew, in-app labels in ' + bossBrief.appLanguageName + '):',
    '{',
    '  "concept": "Short Hebrew concept",',
    '  "visualDirection": "Palette, mood, typography, light/dark, surface hierarchy",',
    '  "layoutBudget390x844": "Exact vertical split (header, workspace, bottom bar, padding so nothing clips)",',
    '  "primaryActions": ["Visible action 1 (exact label)", "..."],',
    '  "screensAndStates": ["Screen or state names and visual transitions"],',
    '  "overlaysAndDemoPlan": "Exact handle/line/mask styling & realistic sample graphic concept",',
    '  "proposedCssVars": ["--bg", "--surface", "--accent", "..."],',
    '  "proposedStateClasses": ["is-hidden", "is-active", "..."],',
    '  "messageToDan": "Short Hebrew note to Dan"',
    '}'
  ].join('\n');

  const danPrompt = [
    'You are "דן" (dan), senior frontend engineer. You will own `index.html`, `app.js`, and any extra JS/JSON/SVG modules when building in parallel.',
    'Submit a concise, concrete technical architecture proposal so Lui can review it before the Boss locks the Master Contract.',
    '',
    'Issue: ' + title + '\n' + body,
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '"`).',
    'Boss Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements, preserveExisting: bossBrief.preserveExisting, needsDataJson: bossBrief.shouldModifyData }, null, 2),
    'Existing files:\n' + repoCtx,
    '',
    INFRA_RULES,
    '',
    'Propose lean, modular files — MAXIMUM ' + MAX_CONTRACT_FILES + ' files total (`index.html`, `style.css`, `app.js`, plus at most 2 focused helper `.js` modules; `data.json` only if requested). DO NOT propose `sw.js` or a Service Worker unless the user explicitly asked for PWA/offline support.',
    'Specify exact DOM IDs, separate `<input type="file">` elements (gallery without `capture` vs camera with `capture="environment"` when both are needed), how realistic demo rendering avoids 404/bloat, and how every button maps to real logic without silent error swallowing.',
    '',
    'Output ONLY a valid JSON object (team notes in Hebrew, IDs/code names in English):',
    '{',
    '  "architectureSummary": "Short Hebrew architecture summary",',
    '  "proposedFiles": [{ "path": "index.html", "purpose": "..." }],',
    '  "moduleExports": [{ "file": "scanner-core.js", "exports": ["fn1", "fn2"] }],',
    '  "proposedIds": ["id1", "id2"],',
    '  "fileInputs": [{ "id": "galleryInput", "accept": "image/*", "capture": "", "purpose": "Existing gallery photo" }],',
    '  "demoAndAssetStrategy": "How realistic sample renders safely with zero 404 and lean HTML",',
    '  "keyRisksAndEdgeCases": ["Engineering risks to guard against (e.g. pointer capture, CORS, subpath, clipping)"],',
    '  "messageToLui": "Short Hebrew note to Lui"',
    '}'
  ].join('\n');

  console.log('\n💡 [Lui || Dan] Submitting initial proposals in parallel...');
  const [luiRes, danRes] = await Promise.all([
    callModelWithAutoContinue(luiPrompt, LUI_DESIGN_MODELS, {
      maxTokens: 16384,
      enableThinking: true,
      reasoningEffort: 'medium',
      tag: 'Lui-Proposal'
    }),
    callModelWithAutoContinue(danPrompt, DAN_CODE_MODELS, {
      maxTokens: 16384,
      enableThinking: true,
      reasoningEffort: 'medium',
      tag: 'Dan-Proposal'
    })
  ]);

  const luiMeta = buildModelMeta(luiRes);
  const danMeta = buildModelMeta(danRes);
  const luiProposal = extractBalancedJson(luiRes.text) || { concept: stripThinkTags(luiRes.text).slice(0, 800) };
  const danProposal = extractBalancedJson(danRes.text) || { architectureSummary: stripThinkTags(danRes.text).slice(0, 800) };

  logEvent('**🎨 לואי — הצעת עיצוב (' + formatModelBadge(luiMeta) + '):** ' + (luiProposal.messageToDan || luiProposal.concept || 'הגיש כיוון עיצובי ותקציב מסך ל־`390×844`.'));
  logEvent('**💻 דן — הצעת ארכיטקטורה (' + formatModelBadge(danMeta) + '):** ' + (danProposal.messageToLui || danProposal.architectureSummary || 'הגיש חלוקת מודולים, מזהי DOM ומבנה העלאה/רינדור.'));

  return { luiProposal, danProposal };
}

// =========================
// STEP 3: PARALLEL CROSS-REVIEW (SINGLE LOCKED ROUND: LUI || DAN)
// =========================
async function runParallelCrossReview(bossBrief, luiProposal, danProposal) {
  const luiReviewPrompt = [
    'You are "לואי" (lui) reviewing Dan\'s technical architecture proposal before the Boss locks the Master Contract.',
    'Check specifically: are primary actions visible on the main screen (not buried in a menu), are gallery & camera separated cleanly, does the demo rendering strategy deliver realistic visuals, and do the proposed DOM IDs support every visual state and overlay?',
    '',
    'Boss Brief: ' + JSON.stringify({ summary: bossBrief.summary, requirements: bossBrief.requirements }),
    'Your Proposal: ' + JSON.stringify(luiProposal),
    'Dan\'s Proposal: ' + JSON.stringify(danProposal),
    '',
    'Output ONLY a valid JSON object (concise, in Hebrew where descriptive):',
    '{',
    '  "agreements": ["Short point"],',
    '  "requestedAdjustments": ["Specific adjustment Dan/Boss should include in the Master Contract"],',
    '  "missingIdsOrStates": ["Optional ID or stateClass needed by style.css"],',
    '  "message": "1-2 crisp Hebrew sentences to Dan and Boss"',
    '}'
  ].join('\n');

  const danReviewPrompt = [
    'You are "דן" (dan) reviewing Lui\'s UI/UX proposal before the Boss locks the Master Contract.',
    'Check specifically: padding so edge handles never clip at 390px, `touch-action: none` for drags, no transparent overlays blocking buttons, separate file inputs for gallery/camera, realistic lightweight canvas/SVG demo (zero HTML bloat), and clean CSS selectors matching real DOM.',
    '',
    'Boss Brief: ' + JSON.stringify({ summary: bossBrief.summary, requirements: bossBrief.requirements }),
    'Your Proposal: ' + JSON.stringify(danProposal),
    'Lui\'s Proposal: ' + JSON.stringify(luiProposal),
    '',
    'Output ONLY a valid JSON object (concise, in Hebrew where descriptive):',
    '{',
    '  "agreements": ["Short point"],',
    '  "engineeringFlags": ["Specific engineering safeguard or layout tweak Boss must lock into the Master Contract"],',
    '  "cssSelectorNeeds": ["Any CSS var or stateClass requirement needed by JS"],',
    '  "message": "1-2 crisp Hebrew sentences to Lui and Boss"',
    '}'
  ].join('\n');

  console.log('\n🔄 [Lui || Dan] Running single-round parallel cross-review...');
  const [luiRes, danRes] = await Promise.all([
    callModelWithAutoContinue(luiReviewPrompt, LUI_DESIGN_MODELS, {
      maxTokens: 12288,
      enableThinking: true,
      reasoningEffort: 'medium',
      tag: 'Lui-CrossReview'
    }),
    callModelWithAutoContinue(danReviewPrompt, DAN_CODE_MODELS, {
      maxTokens: 12288,
      enableThinking: true,
      reasoningEffort: 'medium',
      tag: 'Dan-CrossReview'
    })
  ]);

  const luiMeta = buildModelMeta(luiRes);
  const danMeta = buildModelMeta(danRes);
  const luiReview = extractBalancedJson(luiRes.text) || { message: stripThinkTags(luiRes.text).slice(0, 400) };
  const danReview = extractBalancedJson(danRes.text) || { message: stripThinkTags(danRes.text).slice(0, 400) };

  logEvent('**🗣️ לואי → דן (' + formatModelBadge(luiMeta) + '):** ' + (luiReview.message || 'סקר את הארכיטקטורה של דן והעלה הערות UX.'));
  logEvent('**🗣️ דן → לואי (' + formatModelBadge(danMeta) + '):** ' + (danReview.message || 'סקר את העיצוב של לואי והרים דגלים הנדסיים.'));

  return { luiReview, danReview };
}

// =========================
// STEP 4: BOSS MASTER CONTRACT (LOCKED SINGLE SOURCE OF TRUTH)
// =========================
function normalizeMasterContract(rawParsed, bossBrief, luiProposal, danProposal) {
  const parsed = rawParsed || {};

  // Build file list with guaranteed core ownership: Lui owns style.css, Dan owns HTML/JS/extra
  // Enforce a hard cap of MAX_CONTRACT_FILES (core 3 + up to 2 helper modules; data.json exempt if requested)
  // and omit sw.js / service-worker.js unless PWA/offline was explicitly requested.
  const maxHelperModules = Math.max(0, MAX_CONTRACT_FILES - 3);
  const droppedExtraFiles = [];
  const fileMap = new Map();
  const countHelperModules = () => {
    let count = 0;
    for (const key of fileMap.keys()) {
      if (!CORE_FILES.has(key) && key !== 'data.json') count++;
    }
    return count;
  };
  const addFile = (rawPath, defaultOwner, defaultPurpose, exportsArr = []) => {
    const fp = normalizeFileName(rawPath);
    if (!isAllowedFile(fp)) return;
    if (fp === 'data.json' && !bossBrief.shouldModifyData) return;
    if (!explicitPwaRequest && /^(?:sw|service-worker)\.js$/i.test(fp)) {
      droppedExtraFiles.push(fp + ' (no PWA/offline request)');
      return;
    }
    if (!fileMap.has(fp)) {
      if (!CORE_FILES.has(fp) && fp !== 'data.json' && countHelperModules() >= maxHelperModules) {
        droppedExtraFiles.push(fp + ' (over ' + MAX_CONTRACT_FILES + '-file cap)');
        return;
      }
      fileMap.set(fp, {
        path: fp,
        owner: fp === 'style.css' ? 'lui' : defaultOwner,
        purpose: String(defaultPurpose || ''),
        exports: Array.isArray(exportsArr) ? exportsArr.map(String).filter(Boolean) : []
      });
    }
  };

  if (Array.isArray(parsed.files)) {
    for (const f of parsed.files) {
      if (f && f.path) addFile(f.path, 'dan', f.purpose, f.exports);
    }
  }
  if (Array.isArray(danProposal?.proposedFiles)) {
    for (const f of danProposal.proposedFiles) {
      if (f && f.path && normalizeFileName(f.path) !== 'index.html' && normalizeFileName(f.path) !== 'app.js' && normalizeFileName(f.path) !== 'style.css') {
        if (!parsed.files || parsed.files.length === 0) addFile(f.path, 'dan', f.purpose);
      }
    }
  }

  addFile('index.html', 'dan', 'Lean semantic HTML shell with required IDs, file inputs, and script tag(s)');
  addFile('style.css', 'lui', 'Complete mobile-first styling, CSS variables, state classes, layout & handle polish');
  addFile('app.js', 'dan', 'UI state, event wiring, file input handlers, canvas/interaction orchestration');
  if (bossBrief.shouldModifyData) {
    addFile('data.json', 'dan', 'Structured app dataset');
  }

  if (droppedExtraFiles.length > 0) {
    console.log('✂️ [Contract Cap] Trimmed extra file(s): ' + droppedExtraFiles.join(', '));
  }

  const files = [...fileMap.values()];
  const allowedFileNames = new Set(files.map(f => f.path));
  const requiredIds = Array.isArray(parsed.requiredIds)
    ? parsed.requiredIds
        .map(it => ({
          id: String(typeof it === 'string' ? it : (it?.id || '')).replace(/^#/, '').trim(),
          tag: String(it?.tag || '').trim(),
          purpose: String(it?.purpose || '').trim(),
          dynamic: Boolean(it?.dynamic)
        }))
        .filter(it => /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(it.id))
    : [];

  const stateClasses = Array.isArray(parsed.stateClasses)
    ? parsed.stateClasses
        .map(it => ({
          name: String(typeof it === 'string' ? it : (it?.name || '')).replace(/^\./, '').trim(),
          purpose: String(it?.purpose || '').trim()
        }))
        .filter(it => /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(it.name))
    : [];

  const cssVariables = Array.isArray(parsed.cssVariables)
    ? parsed.cssVariables
        .map(it => ({
          name: String(typeof it === 'string' ? it : (it?.name || '')).trim(),
          valueHint: String(it?.valueHint || '').trim()
        }))
        .filter(it => /^--[a-zA-Z0-9_-]+$/.test(it.name))
    : [];

  const moduleExports = Array.isArray(parsed.moduleExports)
    ? parsed.moduleExports
        .map(m => ({
          file: normalizeFileName(m?.file || ''),
          exports: Array.isArray(m?.exports) ? m.exports.map(String).filter(Boolean) : []
        }))
        .filter(m => m.file && allowedFileNames.has(m.file) && m.exports.length > 0)
    : [];

  const fileInputs = Array.isArray(parsed.fileInputs)
    ? parsed.fileInputs
        .map(fi => ({
          id: String(fi?.id || '').replace(/^#/, '').trim(),
          accept: String(fi?.accept || 'image/*').trim(),
          capture: String(fi?.capture || '').trim(),
          purpose: String(fi?.purpose || '').trim()
        }))
        .filter(fi => /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(fi.id))
    : [];

  const actionsMap = Array.isArray(parsed.actionsMap)
    ? parsed.actionsMap
        .map(a => ({
          id: String(a?.id || '').replace(/^#/, '').trim(),
          label: String(a?.label || '').trim(),
          actionType: String(a?.actionType || 'dom_change').trim(),
          expectedEffect: String(a?.expectedEffect || '').trim(),
          inputId: String(a?.inputId || '').replace(/^#/, '').trim()
        }))
        .filter(a => a.id || a.label)
    : [];

  const checklist = Array.isArray(parsed.designChecklist)
    ? parsed.designChecklist
        .map((c, idx) => ({
          id: String(c?.id || ('C' + (idx + 1))).trim(),
          item: String(c?.item || c || '').trim(),
          severity: String(c?.severity || 'BLOCKER').toUpperCase() === 'POLISH' ? 'POLISH' : 'BLOCKER'
        }))
        .filter(c => c.item)
    : bossBrief.requirements.map((r, i) => ({ id: 'C' + (i + 1), item: r, severity: 'BLOCKER' }));

  const domSkeleton = String(parsed.domSkeleton || '').trim();
  const visualDirection = String(parsed.visualDirection || luiProposal?.visualDirection || '').trim();
  const layoutBudget = String(parsed.layoutBudget390x844 || luiProposal?.layoutBudget390x844 || '').trim();
  const demoPlan = String(parsed.demoPlan || luiProposal?.overlaysAndDemoPlan || danProposal?.demoAndAssetStrategy || '').trim();
  const useEsModules = files.some(f => f.path.endsWith('.js') && f.path !== 'app.js') || moduleExports.length > 0;

  return {
    files,
    requiredIds,
    stateClasses,
    cssVariables,
    moduleExports,
    fileInputs,
    actionsMap,
    domSkeleton,
    visualDirection,
    layoutBudget,
    demoPlan,
    useEsModules,
    designChecklist: checklist,
    messageToTeam: String(parsed.messageToTeam || 'סגרתי חוזה עבודה משותף ומפורט — לואי כותב עכשיו את `style.css` במקביל לדן שכותב את ה־HTML וה־JS.').trim()
  };
}

async function runBossMasterContract(bossBrief, luiProposal, danProposal, luiReview, danReview) {
  const prompt = [
    'You are "הבוס" (The Boss) finalizing the LOCKED MASTER CONTRACT so Lui and Dan can WRITE CODE IN PARALLEL with zero mismatches.',
    'Keep it compact, exact, and machine-checkable (NO long essays — crisp structured JSON!).',
    '',
    'Original Issue: ' + title + '\n' + body,
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`<html lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '">`). All visible UI labels inside `actionsMap` and `domSkeleton` must be in ' + bossBrief.appLanguageName + '.',
    'Boss Brief: ' + JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements, needsDataJson: bossBrief.shouldModifyData }),
    '',
    'Lui Proposal: ' + JSON.stringify(luiProposal),
    'Dan Proposal: ' + JSON.stringify(danProposal),
    'Lui Cross-Review of Dan: ' + JSON.stringify(luiReview),
    'Dan Cross-Review of Lui: ' + JSON.stringify(danReview),
    '',
    INFRA_RULES,
    '',
    CRAFT_STANDARDS,
    '',
    'FILE BUDGET & OWNERSHIP RULES:',
    '- HARD CAP: Output AT MOST ' + MAX_CONTRACT_FILES + ' files total: `index.html`, `style.css`, `app.js`, plus at most 2 logical helper `.js` modules (and `data.json` only when `needsDataJson` is true). Consolidate related logic instead of fragmenting into 6-9 tiny files — too many files bloat debug context and cause mismatches.',
    explicitPwaRequest
      ? '- PWA/offline was requested explicitly; `sw.js` is permitted only with relative subpath-safe paths.'
      : '- DO NOT include `sw.js` or any Service Worker — it is unnecessary and breaks GitHub Pages subpath caching unless the user explicitly asks for PWA/offline.',
    '- `style.css` MUST have `"owner": "lui"`.',
    '- `index.html`, `app.js`, and any extra `.js`/`.json`/`.svg` modules MUST have `"owner": "dan"`.',
    '- Every ID, CSS variable, state class, ES module export, and file input listed below will be AUTOMATICALLY VERIFIED by a strict Node checker immediately after parallel generation!',
    '- Keep CSS selectors in `domSkeleton` / `requiredIds` exact and clean so Lui and Dan agree 100% on every class/ID.',
    '- When both gallery upload and camera capture are requested, define TWO separate entries in `fileInputs`: gallery with `"capture": ""` and camera with `"capture": "environment"`.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "files": [',
    '    { "path": "index.html", "owner": "dan", "purpose": "...", "exports": [] },',
    '    { "path": "style.css", "owner": "lui", "purpose": "...", "exports": [] },',
    '    { "path": "app.js", "owner": "dan", "purpose": "...", "exports": [] }',
    '  ],',
    '  "useEsModules": true,',
    '  "domSkeleton": "Concise hierarchical HTML outline showing exact key IDs and class names (e.g. header.app-header > button#btnGallery.btn-secondary ...)",',
    '  "requiredIds": [{ "id": "btnGallery", "tag": "button", "purpose": "Open gallery file picker", "dynamic": false }],',
    '  "stateClasses": [{ "name": "is-hidden", "purpose": "Hide inactive views/modals" }],',
    '  "cssVariables": [{ "name": "--bg", "valueHint": "#0f172a" }],',
    '  "moduleExports": [{ "file": "scanner-core.js", "exports": ["warpPerspective", "detectEdges"] }],',
    '  "fileInputs": [{ "id": "galleryInput", "accept": "image/*", "capture": "", "purpose": "Pick existing image from gallery" }],',
    '  "actionsMap": [{ "id": "btnGallery", "label": "Gallery", "actionType": "filechooser", "expectedEffect": "Triggers #galleryInput click", "inputId": "galleryInput" }],',
    '  "visualDirection": "Concise locked visual language for Lui (style.css) and Dan (canvas/SVG colors)",',
    '  "layoutBudget390x844": "Vertical proportions & padding constraints so zero handles or buttons clip",',
    '  "demoPlan": "How realistic sample renders safely with zero 404/bloat and crisp geometry",',
    '  "designChecklist": [{ "id": "C1", "item": "Concrete verifiable check", "severity": "BLOCKER" }],',
    '  "messageToTeam": "Short Hebrew kickoff message locking the contract"',
    '}'
  ].join('\n');

  console.log('\n📋 [Boss] Locking Master Contract on Ultra-550B...');
  const res = await callModelWithAutoContinue(prompt, BOSS_MODELS, {
    maxTokens: DEFAULT_MAX_TOKENS,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Boss-MasterContract'
  });

  const modelMeta = buildModelMeta(res);
  const parsed = extractBalancedJson(res.text);
  const contract = normalizeMasterContract(parsed, bossBrief, luiProposal, danProposal);
  contract.modelMeta = modelMeta;

  const blockerCount = contract.designChecklist.filter(c => c.severity === 'BLOCKER').length;
  const filesSummary = contract.files.map(f => '`' + f.path + '`(' + f.owner + ')').join(', ');
  console.log('📋 [Boss] Master Contract locked | files=' + contract.files.length + ' | ids=' + contract.requiredIds.length + ' | stateClasses=' + contract.stateClasses.length + ' | fileInputs=' + contract.fileInputs.length);
  logEvent('**📋 הבוס — חוזה עבודה נעול (' + formatModelBadge(modelMeta) + '):** ' + contract.messageToTeam + ' — *קבצים:* ' + filesSummary + ' | `' + contract.requiredIds.length + '` מזהים, `' + contract.stateClasses.length + '` מחלקות מצב, `' + blockerCount + '` סעיפי ביקורת מהותיים.');
  return contract;
}

// =========================
// STEP 5: PARALLEL FILE GENERATION (LUI -> style.css || DAN -> index.html, app.js, modules)
// =========================
function formatContractForPrompt(contract, bossBrief) {
  return JSON.stringify({
    appLanguage: bossBrief.appLanguage,
    appDir: bossBrief.appDir,
    useEsModules: contract.useEsModules,
    files: contract.files,
    domSkeleton: contract.domSkeleton,
    requiredIds: contract.requiredIds,
    stateClasses: contract.stateClasses,
    cssVariables: contract.cssVariables,
    moduleExports: contract.moduleExports,
    fileInputs: contract.fileInputs,
    actionsMap: contract.actionsMap,
    visualDirection: contract.visualDirection,
    layoutBudget390x844: contract.layoutBudget,
    demoPlan: contract.demoPlan
  }, null, 2);
}

async function generateContractFile(fileSpec, { bossBrief, contract, reason = 'parallel-initial', extraContext = '' }) {
  const fileName = fileSpec.path;
  const isLui = fileSpec.owner === 'lui';
  const modelsOrder = isLui ? LUI_DESIGN_MODELS : DAN_CODE_MODELS;
  const persona = isLui
    ? 'You are "לואי" (lui), world-class UI/UX designer writing "' + fileName + '" IN PARALLEL while Dan writes HTML & JS against the exact same locked Master Contract.'
    : 'You are "דן" (dan), senior web/mobile engineer writing "' + fileName + '" IN PARALLEL while Lui writes style.css (and sibling modules are generated) against the exact same locked Master Contract.';

  const checklistText = contract.designChecklist
    .map(c => `- [${c.id}] (${c.severity}) ${c.item}`)
    .join('\n');

  const existingFiles = (bossBrief.isScratch && reason === 'parallel-initial') ? {} : getRepoFiles();
  const existingImages = bossBrief.isScratch ? [] : getRepoImageAssets();

  const fileSpecificHints = fileName === 'style.css'
    ? [
        'CSS CONTRACT MANDATES:',
        '- Define EVERY variable listed in `cssVariables` inside `:root`.',
        '- Define explicit CSS rules for EVERY class listed in `stateClasses` (e.g., `.is-hidden { display: none !important; }`).',
        '- Target the exact IDs and classes from `domSkeleton` and `requiredIds` (do NOT invent mismatched IDs).',
        '- Keep buttons crisp, single-line where appropriate (`white-space: nowrap` or compact padding/font-size so nothing wraps awkwardly or clips at 390px), keep `touch-action: none` on draggable canvases/overlay surfaces, and set `pointer-events: none` on decorative layers so clicks never get blocked.',
        '- Include comfortable horizontal padding around editor/canvas stages so corner handles never clip at 390px.'
      ].join('\n')
    : fileName === 'index.html'
      ? [
          'HTML CONTRACT MANDATES:',
          '- Include `<html lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '">` and viewport meta tag.',
          '- Link `<link rel="stylesheet" href="style.css">` (no leading "/").',
          contract.useEsModules
            ? '- Load the JS entry file with `<script type="module" src="app.js"></script>` (NO inline `onclick="..."` handlers).'
            : '- Load `<script src="app.js"></script>` (or `defer`).',
          '- Include EVERY non-dynamic ID from `requiredIds`, exact class names from `domSkeleton`, and EVERY `<input type="file">` from `fileInputs` (gallery WITHOUT `capture`, camera WITH `capture="environment"`).',
          '- Keep `index.html` lean (under ~10KB ideally) — draw complex sample/demo documents in `<canvas>` or a dedicated module, never giant inline SVG/base64 dumps.'
        ].join('\n')
      : [
          'JS/MODULE CONTRACT MANDATES:',
          '- Implement EVERY exact exported symbol listed for "' + fileName + '" in `moduleExports`, and import sibling modules strictly by their exact contract path (`./module.js`) and exact export names.',
          '- Wire EVERY button/action in `actionsMap` and EVERY `<input type="file">` in `fileInputs` with `addEventListener` (attach `change` listeners to file inputs, call `.click()` cleanly from Gallery/Camera buttons, never swallow errors silently!).',
          '- Never leave `document.getElementById("...")` pointing to an ID not in the contract (unless you create it dynamically).',
          '- Make sure initialization guards DOM-ready properly and never crashes early before binding remaining buttons.'
        ].join('\n');

  const prompt = [
    persona,
    'You are currently outputting EXACTLY ONE FILE: "' + fileName + '".',
    '',
    'Original Issue Title: ' + title,
    'Original Issue Body:\n' + body,
    '',
    'Boss Brief Summary: ' + bossBrief.summary,
    'Requirements:\n- ' + bossBrief.requirements.join('\n- '),
    '',
    reason === 'parallel-wave2'
      ? 'LOCKED MASTER CONTRACT (Wave 1 files are already written on disk below — verify exact exported names, class/object methods, and DOM IDs against the actual files):'
      : 'LOCKED MASTER CONTRACT (obey 100% — sibling files are written simultaneously using these exact IDs, classes, CSS variables, exports, and file inputs):',
    formatContractForPrompt(contract, bossBrief),
    '',
    'Design Checklist:\n' + checklistText,
    '',
    fileSpecificHints,
    reason === 'parallel-wave2'
      ? '\nWAVE 2 ORCHESTRATION:\nindex.html, style.css, and ALL helper modules from Wave 1 are already written on disk and shown below. Inspect their ACTUAL exported functions, class methods, constructor signatures, and DOM IDs — NEVER call a method name that does not literally exist in the written helper modules.'
      : '',
    extraContext ? '\nSPECIFIC INSTRUCTIONS:\n' + extraContext : '',
    Object.keys(existingFiles).length > 0
      ? '\nExisting repository files:\n' + formatFilesContext(existingFiles, bossBrief.shouldModifyData)
      : '',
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
    '- Do NOT output any other file.'
  ].filter(Boolean).join('\n');

  const roleTag = isLui ? 'Lui-' + fileName : 'Dan-' + fileName;
  console.log('\n' + (isLui ? '🎨' : '💻') + ' [' + (isLui ? 'Lui' : 'Dan') + '] Writing "' + fileName + '" (' + reason + ')...');
  const result = await callModelWithAutoContinue(prompt, modelsOrder, {
    maxTokens: DEFAULT_MAX_TOKENS,
    enableThinking: true,
    reasoningEffort: reason === 'debug-fallback' ? 'low' : 'medium',
    tag: roleTag,
    allowAutoContinue: true,
    checkUnclosedFile: true,
    maxContinuations: MAX_CONTINUATIONS
  });

  const modelMeta = buildModelMeta(result);
  const extracted = extractSingleFileContent(result.text, fileName);
  let content = extracted.content;
  let truncated = extracted.truncated;

  if (fileName.endsWith('.json') && content) {
    try {
      JSON.parse(content);
    } catch (jsonErr) {
      console.log('⚠️ [' + fileName + '] Invalid JSON (' + jsonErr.message + '), retrying once...');
      const fixRes = await callModelWithAutoContinue(
        'The JSON for "' + fileName + '" failed JSON.parse with: ' + jsonErr.message + '\n\nBroken output:\n' + content + '\n\nReturn ONLY valid JSON wrapped in <file path="' + fileName + '">...</file>.',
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
    owner: fileSpec.owner,
    wrote,
    truncated,
    continuationsUsed: result.continuationsUsed,
    modelMeta
  };
}

// =========================
// STEP 6: DETERMINISTIC CONTRACT & CROSS-FILE AUDIT (<1s, ZERO LLM)
// =========================
function extractCssSelectorIds(cssText) {
  const noComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectorIds = new Set();
  let inString = null;
  let buffer = '';
  let insideKeyframes = false;
  let keyframesDepth = 0;

  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '{') {
      const header = buffer.trim();
      buffer = '';
      if (/^@(?:-webkit-)?keyframes\b/i.test(header)) {
        insideKeyframes = true;
        keyframesDepth = 1;
        continue;
      }
      if (insideKeyframes) {
        keyframesDepth++;
        continue;
      }
      if (/^@(?:media|supports|layer|container|scope|document|page)\b/i.test(header)) {
        continue;
      }
      if (header.startsWith('@')) continue;

      for (const m of header.matchAll(/#([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
        selectorIds.add(m[1]);
      }
    } else if (ch === '}') {
      buffer = '';
      if (insideKeyframes) {
        keyframesDepth--;
        if (keyframesDepth <= 0) insideKeyframes = false;
      }
    } else if (ch === ';') {
      buffer = '';
    } else {
      buffer += ch;
    }
  }

  return selectorIds;
}

function extractJsExports(code) {
  const stripped = stripJsComments(code, true);
  const exportsSet = new Set();
  let hasStarReexport = false;

  if (/\bexport\s+default\b/.test(stripped)) exportsSet.add('default');
  if (/\bexport\s+\*\s+from\b/.test(stripped)) hasStarReexport = true;

  for (const m of stripped.matchAll(/\bexport\s+(?:async\s+)?function\*?\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g)) {
    exportsSet.add(m[1]);
  }
  for (const m of stripped.matchAll(/\bexport\s+(?:const|let|var|class)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g)) {
    exportsSet.add(m[1]);
  }
  for (const m of stripped.matchAll(/\bexport\s*\{([^}]+)\}(?:\s*from\s*['"][^'"]+['"])?/g)) {
    const items = m[1].split(',').map(s => s.trim()).filter(Boolean);
    for (const item of items) {
      const asMatch = item.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\s+as\s+([a-zA-Z_$][a-zA-Z0-9_$]*)$/);
      exportsSet.add(asMatch ? asMatch[2] : item);
    }
  }

  return { exportsSet, hasStarReexport };
}

function extractJsImports(code) {
  const stripped = stripJsComments(code, true);
  const imports = [];
  const importRegex = /(?:^|[\n;])\s*import\s+([\s\S]*?)\s+from\s+['"](\.[^'"]+)['"]/g;
  let m;
  while ((m = importRegex.exec(stripped)) !== null) {
    const clause = m[1].trim();
    const spec = m[2].trim();
    const names = [];
    if (clause.startsWith('*')) {
      imports.push({ spec, names: [], isNamespace: true });
      continue;
    }
    const braceMatch = clause.match(/\{([\s\S]*?)\}/);
    if (braceMatch) {
      const parts = braceMatch[1].split(',').map(s => s.trim()).filter(Boolean);
      for (const p of parts) {
        const asMatch = p.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\s+as\s+[a-zA-Z_$][a-zA-Z0-9_$]*$/);
        names.push(asMatch ? asMatch[1] : p);
      }
    }
    const withoutBrace = clause.replace(/\{[\s\S]*?\}/, '').replace(/,/g, '').trim();
    if (withoutBrace) names.push('default');
    imports.push({ spec, names, isNamespace: false });
  }
  for (const sm of stripped.matchAll(/(?:^|[\n;])\s*import\s+['"](\.[^'"]+)['"]/g)) {
    imports.push({ spec: sm[1].trim(), names: [], isNamespace: true });
  }
  return imports;
}

function runConsistencyAudit(contract) {
  const issues = [];
  const pushIssue = (file, message) => issues.push({ file, message });

  // 1. Core + contract files exist
  for (const reqFile of CORE_FILES) {
    if (!fs.existsSync(reqFile)) {
      pushIssue(reqFile, 'Missing required core file: ' + reqFile);
    }
  }
  for (const fSpec of (contract?.files || [])) {
    if (!fs.existsSync(fSpec.path)) {
      pushIssue(fSpec.path, 'Missing contract file: ' + fSpec.path);
    }
  }
  if (!fs.existsSync('index.html')) return issues;

  const html = fs.readFileSync('index.html', 'utf8');
  const css = fs.existsSync('style.css') ? fs.readFileSync('style.css', 'utf8') : '';

  // 2. HTML structural, subpath, and raw SVG checks
  if (!/<\/html>/i.test(html)) {
    pushIssue('index.html', 'Truncated index.html: missing closing </html> tag.');
  }
  if (/(?:href|src)\s*=\s*["']\/(?!\/)(?:style\.css|app\.js|data\.json|assets\/|[a-zA-Z0-9_-]+\.(?:js|css|svg|json))/i.test(html)) {
    pushIssue('index.html', 'GitHub Pages subpath bug in index.html: use relative paths without leading "/".');
  }
  if (/\bsrc\s*=\s*["']\s*<svg/i.test(html)) {
    pushIssue('index.html', 'Raw unencoded <svg> inside src attribute in index.html — causes HTTP 404.');
  }

  // 3. Parse root JSON & JS files
  const jsFiles = {};
  const rootEntries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (!entry.isFile() || BLOCKED_ROOT_FILES.has(entry.name.toLowerCase())) continue;
    if (/\.json$/i.test(entry.name)) {
      try {
        JSON.parse(fs.readFileSync(entry.name, 'utf8'));
      } catch (err) {
        pushIssue(entry.name, 'Invalid JSON syntax: ' + err.message);
      }
    }
    if (/\.js$/i.test(entry.name)) {
      const src = fs.readFileSync(entry.name, 'utf8');
      jsFiles[entry.name] = src;
      if (/fetch\s*\(\s*['"`]\/data\.json['"`]/i.test(src)) {
        pushIssue(entry.name, 'Subpath bug: use "./data.json" instead of "/data.json".');
      }
      const syn = checkJsSyntax(src, entry.name, html);
      if (!syn.ok) {
        pushIssue(entry.name, 'SyntaxError in ' + entry.name + ': ' + syn.error.slice(0, 200));
      }
    }
  }

  // Inline scripts syntax
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)];
  inlineScripts.forEach((m, idx) => {
    const attrs = m[1] || '';
    const typeMatch = attrs.match(/\btype=["']([^"']+)["']/i);
    const scriptType = typeMatch ? typeMatch[1].toLowerCase() : '';
    if (scriptType && !['text/javascript', 'application/javascript', 'module'].includes(scriptType)) return;
    try {
      if (scriptType === 'module') {
        const mc = checkJsSyntax(m[2], 'inline-script-' + idx + '.js', '<script type="module" src="inline-script-' + idx + '.js">');
        if (!mc.ok) pushIssue('index.html', 'SyntaxError in inline module script #' + idx + ': ' + mc.error.slice(0, 160));
      } else {
        new vm.Script(m[2], { filename: 'inline-script-' + idx + '.js' });
      }
    } catch (err) {
      pushIssue('index.html', 'SyntaxError in inline script #' + idx + ': ' + err.message);
    }
  });

  // 4. Module <script type="module"> & inline onclick check
  let hasModuleScriptInHtml = false;
  for (const sm of html.matchAll(/<script([^>]*)src=["'](?:\.\/)?([a-zA-Z0-9_-]+\.js)["']([^>]*)>/gi)) {
    const attrs = (sm[1] || '') + ' ' + (sm[3] || '');
    const srcFile = sm[2];
    const isTagModule = /\btype=["']module["']/i.test(attrs);
    if (isTagModule) hasModuleScriptInHtml = true;
    if (!jsFiles[srcFile]) {
      pushIssue('index.html', 'Script tag references missing file "' + srcFile + '".');
    } else if (!isTagModule && /\b(?:import|export)\b/.test(stripJsComments(jsFiles[srcFile], false))) {
      pushIssue('index.html', 'Script "' + srcFile + '" uses ES import/export so index.html must load it with type="module".');
    }
  }
  if (hasModuleScriptInHtml && /\son(?:click|change|input|submit)\s*=\s*["'][a-zA-Z_$][a-zA-Z0-9_$]*\s*\(/i.test(html)) {
    pushIssue('index.html', 'Inline on*="fn()" event handler found alongside ES module script — module functions are not global; use addEventListener in JS instead.');
  }

  // 5. ES import/export matching across JS files
  const exportsByFile = {};
  for (const [fn, code] of Object.entries(jsFiles)) {
    exportsByFile[fn] = extractJsExports(code);
  }
  for (const [fn, code] of Object.entries(jsFiles)) {
    const imports = extractJsImports(code);
    for (const imp of imports) {
      const targetName = normalizeFileName(imp.spec.endsWith('.js') ? imp.spec : imp.spec + '.js');
      if (!fs.existsSync(targetName)) {
        pushIssue(fn, 'Import "' + imp.spec + '" in ' + fn + ' points to missing file "' + targetName + '".');
        continue;
      }
      if (!imp.isNamespace && exportsByFile[targetName] && !exportsByFile[targetName].hasStarReexport) {
        const missing = imp.names.filter(n => !exportsByFile[targetName].exportsSet.has(n));
        if (missing.length > 0) {
          pushIssue(targetName, fn + ' imports [' + missing.join(', ') + '] from "' + targetName + '", but those symbols are not exported there.');
        }
      }
    }
  }

  // 6. DOM IDs & JS references
  const htmlIds = new Set([...html.matchAll(/\bid\s*=\s*["']([a-zA-Z_][a-zA-Z0-9_-]*)["']/gi)].map(m => m[1]));
  const allJsText = Object.values(jsFiles).join('\n');
  const allJsNoComments = Object.values(jsFiles).map(c => stripJsComments(c, true)).join('\n');

  const dynamicJsIds = new Set();
  for (const m of allJsNoComments.matchAll(/\bid\s*=\s*\\?["']([a-zA-Z_][a-zA-Z0-9_-]*)\\?["']/g)) {
    dynamicJsIds.add(m[1]);
  }
  for (const m of allJsNoComments.matchAll(/\.id\s*=\s*['"]([a-zA-Z_][a-zA-Z0-9_-]*)['"]/g)) {
    dynamicJsIds.add(m[1]);
  }
  for (const m of allJsNoComments.matchAll(/setAttribute\s*\(\s*['"]id['"]\s*,\s*['"]([a-zA-Z_][a-zA-Z0-9_-]*)['"]\s*\)/g)) {
    dynamicJsIds.add(m[1]);
  }
  const knownIds = new Set([...htmlIds, ...dynamicJsIds]);

  // Required contract IDs
  for (const req of (contract?.requiredIds || [])) {
    if (!knownIds.has(req.id)) {
      pushIssue(req.dynamic ? 'app.js' : 'index.html', 'Contract required ID "#' + req.id + '" is missing from index.html (and not created dynamically in JS).');
    }
  }

  // Missing getElementById / querySelector('#id') references
  for (const [fn, code] of Object.entries(jsFiles)) {
    const clean = stripJsComments(code, true);
    const missingRefs = new Set();
    for (const m of clean.matchAll(/getElementById\s*\(\s*['"]([a-zA-Z_][a-zA-Z0-9_-]*)['"]\s*\)/g)) {
      if (!knownIds.has(m[1])) missingRefs.add(m[1]);
    }
    for (const m of clean.matchAll(/querySelector(?:All)?\s*\(\s*['"]#([a-zA-Z_][a-zA-Z0-9_-]*)['"]\s*\)/g)) {
      if (!knownIds.has(m[1])) missingRefs.add(m[1]);
    }
    for (const mid of missingRefs) {
      pushIssue('index.html', fn + ' queries "#' + mid + '" which does not exist in index.html or dynamic JS.');
    }
  }

  // 7. File inputs checks
  const htmlFileInputs = [];
  for (const im of html.matchAll(/<input\b([^>]*\btype=["']file["'][^>]*)>/gi)) {
    const attrs = im[1];
    const idM = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
    const hasCapture = /\bcapture(?:\s*=|\s|>|$)/i.test(attrs);
    htmlFileInputs.push({ id: idM ? idM[1] : '', hasCapture, attrs });
  }
  for (const fi of (contract?.fileInputs || [])) {
    const found = htmlFileInputs.find(h => h.id === fi.id);
    if (!found) {
      pushIssue('index.html', 'Contract file input "#' + fi.id + '" is missing in index.html.');
    } else if (!fi.capture && found.hasCapture) {
      pushIssue('index.html', 'Gallery file input "#' + fi.id + '" MUST NOT have a "capture" attribute (it blocks choosing existing photos on mobile).');
    } else if (fi.capture && !found.hasCapture) {
      pushIssue('index.html', 'Camera file input "#' + fi.id + '" must have capture="' + fi.capture + '".');
    }
  }
  const hasAnyChangeListener = /addEventListener\s*\(\s*['"]change['"]|\.onchange\s*=/i.test(allJsNoComments);
  for (const hfi of htmlFileInputs) {
    if (hfi.id && !new RegExp('\\b' + escapeRegExp(hfi.id) + '\\b').test(allJsNoComments)) {
      pushIssue('app.js', 'File input "#' + hfi.id + '" in index.html is never referenced in JS.');
    }
  }
  if (htmlFileInputs.length > 0 && !hasAnyChangeListener) {
    pushIssue('app.js', 'index.html has <input type="file"> but JS has zero "change" event listeners wired.');
  }

  // 8. actionsMap wiring check
  for (const act of (contract?.actionsMap || [])) {
    if (!act.id) continue;
    const escapedId = escapeRegExp(act.id);
    const isLabelForFileInput = new RegExp('<label[^>]*\\bfor=["\']' + escapedId + '["\']', 'i').test(html) ||
      (act.inputId && new RegExp('for=["\']' + escapeRegExp(act.inputId) + '["\']', 'i').test(html));
    if (!isLabelForFileInput && !new RegExp('\\b' + escapedId + '\\b').test(allJsNoComments)) {
      if (knownIds.has(act.id)) {
        pushIssue('app.js', 'Action control "#' + act.id + '" ("' + act.label + '") exists in HTML but is never referenced in JS.');
      }
    }
  }

  // 9. CSS stateClasses, CSS variables, and selector ID sanity
  if (css) {
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

    for (const sc of (contract?.stateClasses || [])) {
      const clsRegex = new RegExp('\\.' + escapeRegExp(sc.name) + '(?![a-zA-Z0-9_-])');
      if (!clsRegex.test(cssNoComments)) {
        pushIssue('style.css', 'Contract state class ".' + sc.name + '" is missing from style.css.');
      }
    }

    const definedVars = new Set([...cssNoComments.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(m => m[1]));
    for (const m of allJsText.matchAll(/setProperty\s*\(\s*['"](--[a-zA-Z0-9_-]+)['"]/g)) {
      definedVars.add(m[1]);
    }
    const missingVars = new Set();
    for (const m of cssNoComments.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
      if (!definedVars.has(m[1])) missingVars.add(m[1]);
    }
    if (missingVars.size > 0) {
      pushIssue('style.css', 'Undefined CSS custom property/properties used without fallback: ' + [...missingVars].join(', '));
    }

    const cssSelIds = extractCssSelectorIds(cssNoComments);
    const orphanCssIds = [...cssSelIds].filter(id => !knownIds.has(id));
    if (orphanCssIds.length > 0) {
      pushIssue('style.css', 'style.css targets #ID selector(s) not present in index.html or dynamic JS: ' + orphanCssIds.slice(0, 8).map(i => '#' + i).join(', '));
    }
  }

  return issues;
}

async function runPatchForOwner(owner, ownerIssues, contract, bossBrief, tagPrefix) {
  const isLui = owner === 'lui';
  const modelsOrder = isLui ? LUI_DESIGN_MODELS : DAN_CODE_MODELS;
  const repoFiles = getRepoFiles();
  const targetFiles = [...new Set(ownerIssues.map(i => i.file))];
  const allowedSet = new Set(targetFiles);
  // Allow Dan to also inspect/patch any other contract file if cross-file fix is needed during alignment
  if (!isLui) {
    for (const fn of Object.keys(repoFiles)) {
      if (fn !== 'style.css' && isAllowedFile(fn) && (fn !== 'data.json' || bossBrief.shouldModifyData)) {
        allowedSet.add(fn);
      }
    }
  }

  const prompt = [
    'You are "' + (isLui ? 'לואי (lui)' : 'דן (dan)') + '". An automated contract & cross-file consistency check found mismatches in files you own.',
    '',
    'MISMATCHES TO FIX:',
    ownerIssues.map((it, i) => (i + 1) + '. [' + it.file + '] ' + it.message).join('\n'),
    '',
    'LOCKED MASTER CONTRACT (reference):',
    formatContractForPrompt(contract, bossBrief),
    '',
    'CURRENT REPOSITORY FILES:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    INFRA_RULES,
    '',
    'PREFER SURGICAL SEARCH/REPLACE PATCHES (much faster and safer than rewriting entire files!):',
    '<patch path="' + targetFiles[0] + '">',
    '<<<<<<< SEARCH',
    'exact existing lines copied verbatim from the file',
    '=======',
    'replacement lines',
    '>>>>>>> REPLACE',
    '</patch>',
    '(Only output full <file path="...">...</file> if a file does not exist yet or needs a complete rewrite.)',
    'Fix ONLY the listed mismatches cleanly without removing working features or breaking sibling IDs/exports.'
  ].join('\n');

  const res = await callModelWithAutoContinue(prompt, modelsOrder, {
    maxTokens: DEFAULT_MAX_TOKENS,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: tagPrefix + '-' + (isLui ? 'Lui' : 'Dan'),
    allowAutoContinue: true,
    checkUnclosedFile: true,
    maxContinuations: MAX_CONTINUATIONS
  });
  const modelMeta = buildModelMeta(res);
  const applied = await applyPatchesAndFiles(res.text, { bossBrief, allowedFiles: allowedSet });

  // Fallback for failed patches / truncated files: regenerate just that single file cleanly
  const retryFiles = [...new Set([...applied.failedPatches.map(f => f.file), ...applied.truncatedFiles])];
  for (const rf of retryFiles) {
    if (!allowedSet.has(rf)) continue;
    const reasonMsg = applied.failedPatches.find(f => f.file === rf)?.reason || 'truncated patch';
    console.log('🔁 [' + (isLui ? 'Lui' : 'Dan') + '] Patch failed on "' + rf + '" (' + reasonMsg + '), regenerating file cleanly...');
    const fSpec = (contract.files || []).find(f => f.path === rf) || { path: rf, owner: rf === 'style.css' ? 'lui' : 'dan' };
    const single = await generateContractFile(fSpec, {
      bossBrief,
      contract,
      reason: 'alignment-fallback',
      extraContext: 'Resolve these exact consistency mismatches:\n' + ownerIssues.filter(i => i.file === rf || !targetFiles.includes(i.file)).map(i => '- ' + i.message).join('\n')
    });
    if (single.wrote && !applied.allModified.includes(rf)) applied.allModified.push(rf);
  }

  return { owner, applied, modelMeta };
}

async function runConsistencyAlignmentLoop(contract, bossBrief, label = 'בדיקת חוזה והתאמות') {
  for (let round = 0; round <= MAX_ALIGNMENT_ATTEMPTS; round++) {
    const issues = runConsistencyAudit(contract);
    if (issues.length === 0) {
      logEvent('**🧩 ' + label + ':** עבר ירוק — כל ה־`id`ים, מחלקות המצב, משתני ה־CSS, ה־`import`/`export` ושדות הקבצים מסונכרנים!');
      return { ok: true };
    }

    console.log('⚠️ [' + label + '] Round ' + (round + 1) + ' found ' + issues.length + ' mismatch(es):');
    issues.forEach(it => console.log('   - [' + it.file + '] ' + it.message));
    logEvent('**🧩 ' + label + ' (סבב ' + (round + 1) + '):** נמצאו `' + issues.length + '` אי־התאמות — ' + issues.slice(0, 4).map(it => '`' + it.file + '`: ' + it.message.slice(0, 90)).join(' | '));

    if (round >= MAX_ALIGNMENT_ATTEMPTS) {
      return { ok: false, issues };
    }

    const luiIssues = issues.filter(i => i.file === 'style.css');
    const danIssues = issues.filter(i => i.file !== 'style.css');
    const tasks = [];
    if (luiIssues.length > 0) tasks.push(() => runPatchForOwner('lui', luiIssues, contract, bossBrief, 'Align-R' + (round + 1)));
    if (danIssues.length > 0) tasks.push(() => runPatchForOwner('dan', danIssues, contract, bossBrief, 'Align-R' + (round + 1)));

    const patchResults = await runWithConcurrency(tasks, 2, fn => fn());
    organizeAndCleanupUnusedAssets();

    const summaryParts = patchResults.map(pr => {
      const filesTxt = pr.applied.allModified.map(f => '`' + f + '`').join(', ') || 'ללא שינוי';
      const hunkTxt = pr.applied.hunksApplied > 0 ? ' (' + pr.applied.hunksApplied + ' patch hunks)' : '';
      return (pr.owner === 'lui' ? 'לואי' : 'דן') + ' ' + formatModelBadge(pr.modelMeta) + ': ' + filesTxt + hunkTxt;
    });
    logEvent('**🩹 התאמות מקבילות:** ' + summaryParts.join(' || '));
  }

  return { ok: false, issues: runConsistencyAudit(contract) };
}

// =========================
// STEP 7: HARDENED PLAYWRIGHT VERIFICATION (NO force:true, console.error, ALL buttons, real PNG upload)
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

async function waitForAppReady(page, { domTimeout = 5000, loadTimeout = 1500, idleTimeout = 600, settleMs = 180 } = {}) {
  await page.goto(LOCAL_BASE, { waitUntil: 'domcontentloaded', timeout: domTimeout }).catch(() => {});
  await page.waitForLoadState('load', { timeout: loadTimeout }).catch(() => {});
  if (idleTimeout > 0) {
    await page.waitForLoadState('networkidle', { timeout: idleTimeout }).catch(() => {});
  }
  await page.waitForTimeout(settleMs);
}

async function capturePageSnapshot(page) {
  return page.evaluate(() => {
    const canvases = [...document.querySelectorAll('canvas')].map(c => {
      try {
        const w = c.width;
        const h = c.height;
        const sample = c.toDataURL('image/png');
        return w + 'x' + h + ':' + sample.length + ':' + sample.slice(-40);
      } catch (_) {
        return c.width + 'x' + c.height + ':err';
      }
    });
    const imgs = [...document.querySelectorAll('img')].map(im => (im.currentSrc || im.src || '').slice(0, 60) + ':' + im.naturalWidth);
    const inputs = [...document.querySelectorAll('input, textarea, select')].map(el => el.type + ':' + (el.type === 'checkbox' || el.type === 'radio' ? el.checked : (el.value || '').slice(0, 30)));
    const html = document.body.innerHTML;
    let lsLen = 0;
    try { lsLen = JSON.stringify(localStorage).length; } catch (_) {}
    return {
      htmlLen: html.length,
      htmlSig: html.slice(0, 200) + '|' + html.slice(-200) + '|' + html.length,
      rawHtml: html,
      canvases: canvases.join('|'),
      imgs: imgs.join('|'),
      inputs: inputs.join('|'),
      scrollY: Math.round(window.scrollY),
      lsLen,
      activeId: document.activeElement?.id || document.activeElement?.tagName || ''
    };
  });
}

function didSnapshotChange(before, after) {
  return (
    before.rawHtml !== after.rawHtml ||
    before.canvases !== after.canvases ||
    before.imgs !== after.imgs ||
    before.inputs !== after.inputs ||
    before.scrollY !== after.scrollY ||
    before.lsLen !== after.lsLen
  );
}

async function createSyntheticTestPng(page) {
  const dataUrl = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 240;
    c.height = 320;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 0, c.width, c.height);
    // Skewed white document sheet
    ctx.fillStyle = '#f8fafc';
    ctx.beginPath();
    ctx.moveTo(42, 46);
    ctx.lineTo(205, 58);
    ctx.lineTo(192, 274);
    ctx.lineTo(28, 260);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 3;
    for (let y = 95; y < 235; y += 26) {
      ctx.beginPath();
      ctx.moveTo(58, y);
      ctx.lineTo(175, y + 6);
      ctx.stroke();
    }
    return c.toDataURL('image/png');
  });
  const base64 = dataUrl.split(',')[1];
  return Buffer.from(base64, 'base64');
}

async function verifyTechnical(bossBrief, contract) {
  // Fast static contract check right before spinning up Chromium
  const staticIssues = runConsistencyAudit(contract);
  if (staticIssues.length > 0) {
    throw new Error('Contract mismatch: ' + staticIssues.slice(0, 4).map(i => '[' + i.file + '] ' + i.message).join(' | '));
  }

  const server = await startLocalServer(4173);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      acceptDownloads: true
    });
    const page = await context.newPage();
    const errors = [];
    const pendingErrorTasks = [];

    const formatLocationUrl = (rawUrl) => {
      if (!rawUrl) return '';
      return String(rawUrl)
        .replace(/^https?:\/\/[^/]+\/app-preview\//i, '')
        .replace(/^https?:\/\/[^/]+\//i, '');
    };

    page.on('pageerror', err => {
      const stackLines = (err.stack || '').split('\n').slice(0, 6).join(' | ');
      if (errors.length < 8) {
        errors.push('PageError: ' + (stackLines || err.message).slice(0, 1200));
      }
    });
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const txt = msg.text() || '';
      // Ignore harmless external font/CDN or favicon offline failures in headless CI
      if (/favicon\.ico|fonts\.googleapis\.com|fonts\.gstatic\.com|net::ERR_INTERNET_DISCONNECTED/i.test(txt)) return;
      if (/Failed to load resource.*https?:\/\/(?!localhost)/i.test(txt)) return;
      if (errors.length >= 8) return;

      const loc = msg.location() || {};
      const locFile = formatLocationUrl(loc.url || '');
      const hasLine = typeof loc.lineNumber === 'number' && loc.lineNumber >= 0;
      const hasCol = typeof loc.columnNumber === 'number' && loc.columnNumber >= 0;
      const locStr = locFile
        ? locFile + (hasLine ? ':' + (loc.lineNumber + 1) + (hasCol ? ':' + (loc.columnNumber + 1) : '') : '')
        : '';

      const errIdx = errors.length;
      const baseMsg = 'ConsoleError: ' + txt.slice(0, 800) + (locStr ? ' [at ' + locStr + ']' : '');
      errors.push(baseMsg);

      const args = msg.args();
      if (args && args.length > 0) {
        const task = (async () => {
          const stackParts = [];
          for (let aIdx = 0; aIdx < args.length; aIdx++) {
            const arg = args[aIdx];
            try {
              if (aIdx >= 4) continue;
              let timer;
              const extracted = await Promise.race([
                arg.evaluate(v => {
                  if (v instanceof Error) {
                    return String(v.stack || (v.name + ': ' + v.message));
                  }
                  if (v && typeof v === 'object' && typeof v.stack === 'string') {
                    return v.stack;
                  }
                  return '';
                }),
                new Promise(resolve => { timer = setTimeout(() => resolve(''), 400); })
              ]).finally(() => clearTimeout(timer));
              if (extracted) {
                const compactStack = extracted.split('\n').slice(0, 6).join(' | ').slice(0, 700);
                stackParts.push(compactStack);
              }
            } catch (_) {
              // Ignore handles invalidated by navigation/close
            } finally {
              await arg.dispose().catch(() => {});
            }
          }
          if (stackParts.length > 0) {
            errors[errIdx] = baseMsg + ' | Stack: ' + stackParts.join(' || ');
          }
        })();
        pendingErrorTasks.push(task);
      }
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

    await waitForAppReady(page, { domTimeout: 7000, loadTimeout: 2500, idleTimeout: 1200, settleMs: 300 });

    const screenHealth = await page.evaluate(() => {
      const textLen = (document.body.innerText || '').trim().length;
      const interactiveControls = [...document.querySelectorAll('button, [role="button"], label[for], a[href], input, select, canvas')].filter(el => {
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
        const candidates = [...document.querySelectorAll('button, [role="button"], a[href], label[for], input:not([type="file"]):not([type="hidden"]), select')];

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
      if (pendingErrorTasks.length > 0) {
        await Promise.allSettled(pendingErrorTasks.splice(0, pendingErrorTasks.length));
      }
      if (errors.length > 0) {
        throw new Error('Runtime errors (' + contextLabel + '): ' + errors.slice(0, 4).join(' | '));
      }
    };

    await checkLayoutAndErrors('initial screen');

    // Canvas loop health check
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
      new Promise((_, reject) => setTimeout(() => reject(new Error('Browser main thread froze during initial screen')), 1800))
    ]);
    if (frameStats.hasCanvas && frameStats.frames < 3) {
      throw new Error('Game loop frozen: Only ' + frameStats.frames + ' frames in 250ms.');
    }

    // Exercise ALL visible interactive controls on the main screen (NO force: true!)
    const btnSelector = 'button:visible:not([disabled]), [role="button"]:visible:not([aria-disabled="true"]), label[for]:visible, .mode-card:visible, .card:visible, [data-card]:visible';
    const initialCount = await page.locator(btnSelector).count();
    const maxControls = Math.min(initialCount, MAX_CONTROL_TESTS);
    const deadControls = [];
    const testedLabels = [];
    const strictActionRegex = /\b(upload|gallery|camera|photo|snap|scan|straighten|auto|detect|load|import|choose|select|add|save|export|download|pdf|start|next|continue|play|menu|pages|docs|documents|settings|crop|filter|enhance)\b|גלריה|מצלמה|העלא|יישור|ישור|סריקה|זיהוי|הבא|המשך|התחל|שחק|הורד|שמור|תפריט|עמודים/i;

    console.log('🔍 [Tech Debug] Detected ' + initialCount + ' visible controls. Testing ' + maxControls + ' with real clicks (no force:true)...');

    for (let idx = 0; idx < maxControls; idx++) {
      await waitForAppReady(page, { domTimeout: 5000, loadTimeout: 1500, idleTimeout: 500, settleMs: 180 });
      const controls = page.locator(btnSelector);
      if (idx >= await controls.count()) break;

      const ctrl = controls.nth(idx);
      let info = null;
      try {
        info = await ctrl.evaluate(el => {
          const isActive =
            el.getAttribute('aria-pressed') === 'true' ||
            el.getAttribute('aria-selected') === 'true' ||
            /\b(?:is-active|active|selected|is-selected)\b/.test(el.className || '');
          const isFileLabel = el.tagName === 'LABEL' && Boolean(el.getAttribute('for')) && document.getElementById(el.getAttribute('for'))?.type === 'file';
          const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.id || el.tagName)
            .trim()
            .replace(/\s+/g, ' ')
            .slice(0, 40);
          return { label, id: el.id || '', isActive, isFileLabel, tag: el.tagName };
        }, { timeout: 1500 });
      } catch (_) {
        continue;
      }
      if (!info) continue;
      testedLabels.push(info.label || info.id);

      const beforeSnap = await capturePageSnapshot(page);
      const fcPromise = page.waitForEvent('filechooser', { timeout: 700 }).catch(() => null);
      const dlPromise = page.waitForEvent('download', { timeout: 700 }).catch(() => null);

      try {
        // Real click WITHOUT force: true — catches invisible overlays / z-index blockers!
        await ctrl.click({ timeout: 2500 });
      } catch (clickErr) {
        if (/intercepts pointer events/i.test(clickErr.message)) {
          throw new Error('Blocked Click Bug: Control "' + info.label + '" (' + (info.id || info.tag) + ') is covered by another element intercepting taps.');
        }
        if (/outside of the viewport|not visible/i.test(clickErr.message)) {
          continue;
        }
        throw new Error('Click failed on "' + info.label + '": ' + clickErr.message.slice(0, 140));
      }

      const [chooser, download] = await Promise.all([fcPromise, dlPromise]);
      await page.waitForTimeout(220);
      await checkLayoutAndErrors('click "' + info.label + '"');
      const afterSnap = await capturePageSnapshot(page);

      const changed = Boolean(chooser) || Boolean(download) || didSnapshotChange(beforeSnap, afterSnap);

      if (!changed && !info.isActive) {
        const isReset = /\breset\b|איפוס/i.test(info.label);
        const isContractAction = (contract?.actionsMap || []).some(a => a.id && a.id === info.id);
        if (!isReset && (isContractAction || strictActionRegex.test(info.label) || info.isFileLabel)) {
          deadControls.push('"' + info.label + '"' + (info.id ? ' (#' + info.id + ')' : ''));
        }
      }

      if (download) {
        await download.cancel().catch(() => {});
      }

      // Dynamic slider/joystick smoke test when visible after a click
      if (!chooser) {
        const sliders = page.locator('input[type="range"]:visible:not([disabled])');
        if (await sliders.count() > 0) {
          const box = await sliders.first().boundingBox();
          if (box && box.width > 10) {
            await page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
            await checkLayoutAndErrors('slider after "' + info.label + '"');
          }
        }
      }
    }

    if (deadControls.length > 0) {
      throw new Error('Dead Button Bug: Clicking these controls produced zero DOM/canvas/filechooser/download response: ' + deadControls.slice(0, 5).join(', '));
    }

    // Real PNG file upload test for every <input type="file">
    let uploadedInputsTested = 0;
    const testPngBuffer = await createSyntheticTestPng(page);
    const fileInputCount = await page.locator('input[type="file"]').count();
    for (let fIdx = 0; fIdx < fileInputCount; fIdx++) {
      await waitForAppReady(page, { domTimeout: 5000, loadTimeout: 1500, idleTimeout: 500, settleMs: 200 });
      const inp = page.locator('input[type="file"]').nth(fIdx);
      const inpId = (await inp.getAttribute('id')) || ('file-input-' + fIdx);
      const acceptAttr = ((await inp.getAttribute('accept')) || '').toLowerCase();
      if (acceptAttr && !/image|\*|\.png|\.jpe?g|\.webp/.test(acceptAttr)) {
        console.log('⏭️ [Tech Debug] Skipping synthetic PNG upload on "#' + inpId + '" (accept="' + acceptAttr + '")');
        continue;
      }
      const beforeSnap = await capturePageSnapshot(page);
      await inp.setInputFiles({ name: 'test-doc.png', mimeType: 'image/png', buffer: testPngBuffer });
      await page.waitForTimeout(550);
      await checkLayoutAndErrors('file upload #' + inpId);
      const afterSnap = await capturePageSnapshot(page);
      if (!didSnapshotChange(beforeSnap, afterSnap)) {
        throw new Error('Dead File Input Bug: Uploading test PNG to "#' + inpId + '" produced zero UI or canvas change.');
      }
      uploadedInputsTested++;
      console.log('📂 [Tech Debug] Verified real PNG upload on "#' + inpId + '"');
    }

    // Optional joystick drag check
    if (bossBrief.expectsJoystick) {
      await waitForAppReady(page, { domTimeout: 5000, loadTimeout: 1500, idleTimeout: 600, settleMs: 200 });
      const zone = page.locator('[id*="joystick" i]:visible, [class*="joystick" i]:visible').first();
      if (await zone.count() > 0) {
        const box = await zone.boundingBox();
        if (box) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.2, { steps: 3 });
          await page.mouse.up();
          await checkLayoutAndErrors('joystick drag');
        }
      }
    }

    // Fresh screenshot of default initial mobile screen
    await waitForAppReady(page, { domTimeout: 6000, loadTimeout: 2000, idleTimeout: 1000, settleMs: 450 });
    await page.screenshot({ path: 'preview.png', fullPage: false });
    console.log('📸 Captured mobile preview screenshot (preview.png)');

    return { ok: true, controlsTested: testedLabels.length, controlsCount: initialCount, uploadedInputsTested };
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
  }
}

function extractErrorTargetFiles(errorMsg, repoFiles) {
  const found = [];
  const matches = String(errorMsg || '').matchAll(/\b([a-zA-Z0-9_-]+\.(?:js|html|css|json|svg))(?::(\d+))?/gi);
  for (const m of matches) {
    const fn = normalizeFileName(m[1]);
    if (repoFiles[fn] && !found.includes(fn)) {
      found.push(fn);
    }
  }
  return found;
}

function formatDebugFilesContext(filesObj, errorMsg, includeDataJson = true) {
  const targetFiles = new Set(extractErrorTargetFiles(errorMsg, filesObj));
  const normalizedErr = String(errorMsg || '').toLowerCase().replace(/[-_]/g, '');
  const totalBytes = Object.values(filesObj).reduce((sum, c) => sum + c.length, 0);
  const shouldCompactOthers = totalBytes > 45000 && targetFiles.size > 0;
  const sigRegex = /^\s*(?:export\b|import\b|class\b|(?:async\s+)?function\*?\b|(?:static\s+|async\s+|get\s+|set\s+)?(?!(?:if|for|while|switch|catch|with|return|throw|new|typeof)\b)[a-zA-Z_$][a-zA-Z0-9_$]*\s*\([^)]*\)\s*\{|(?!(?:if|for|while|switch|catch|with|return|throw|new|typeof)\b)[a-zA-Z_$][a-zA-Z0-9_$]*\s*:\s*(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_$][a-zA-Z0-9_$]*)\s*=>)/;

  const entries = Object.entries(filesObj)
    .filter(([file]) => includeDataJson || file !== 'data.json')
    .map(([file, content]) => {
      const stem = path.basename(file, path.extname(file)).toLowerCase().replace(/[-_]/g, '');
      const isMentionedByStem = stem.length >= 4 && normalizedErr.includes(stem);
      const isPrimary = targetFiles.has(file) || file === 'index.html' || isMentionedByStem;
      if (isPrimary) {
        const numbered = content
          .split('\n')
          .map((line, i) => String(i + 1).padStart(4, ' ') + ' | ' + line)
          .join('\n');
        return '--- FILE (PRIMARY — reference line numbers only; DO NOT include line numbers in SEARCH/REPLACE): ' + file + ' ---\n' + numbered;
      }
      if (shouldCompactOthers && file.endsWith('.js') && content.length > 8000) {
        const sigLines = content.split('\n').filter(l => sigRegex.test(l));
        if (sigLines.length > 0) {
          return '--- FILE (SUMMARY SIGNATURES — full file on disk): ' + file + ' ---\n' + sigLines.join('\n');
        }
      }
      return '--- FILE: ' + file + ' ---\n' + compactCodeForReview(content);
    });

  return entries.length > 0 ? entries.join('\n\n') : '(No files)';
}

function computeErrorSignature(rawMsg) {
  return String(rawMsg || '')
    .toLowerCase()
    .replace(/https?:\/\/[^\s)]+/g, '<url>')
    .replace(/:\d+(?::\d+)?/g, ':<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function rotateModelsForRetry(baseModels, repeatCount) {
  if (repeatCount <= 0 || baseModels.length <= 1) return [...baseModels];
  const tail = baseModels.filter(m => m === FAST_NANO_MODEL);
  const head = baseModels.filter(m => m !== FAST_NANO_MODEL);
  if (head.length <= 1) return [...baseModels];
  const shift = repeatCount % head.length;
  return [...head.slice(shift), ...head.slice(0, shift), ...tail];
}

async function runTechnicalDebugLoop({ bossBrief, contract, initialTruncatedFiles = [], maxFixAttempts = MAX_TECH_DEBUG_ATTEMPTS, label = 'דיבאג טכני (Playwright)' }) {
  let pendingTruncated = [...initialTruncatedFiles];
  const hardMaxAttempts = maxFixAttempts + MAX_TECH_DEBUG_BONUS_ROUNDS;
  let allowedFixAttempts = maxFixAttempts;
  let bonusRoundsGranted = 0;
  let prevSignature = '';
  let repeatCount = 0;
  let lastModifiedFiles = [];

  for (let fixRound = 0; fixRound <= allowedFixAttempts; fixRound++) {
    try {
      if (pendingTruncated.length > 0) {
        const list = pendingTruncated.join(', ');
        pendingTruncated = [];
        throw new Error('File(s) truncated during generation: ' + list);
      }

      const verify = await verifyTechnical(bossBrief, contract);
      const uploadNote = verify.uploadedInputsTested > 0 ? ', בדיקת העלאת PNG עברה על `' + verify.uploadedInputsTested + '` שדות' : '';
      logEvent('**🧪 ' + label + ':** עבר תקין (`' + verify.controlsTested + '/' + verify.controlsCount + '` כפתורים נלחצו אמיתית ללא `force:true`, ללא שגיאות `console.error`/קליפינג/גלילה' + uploadNote + ') + הופק `preview.png`.');
      return { ok: true, verify };
    } catch (err) {
      const hebrewErr = translateErrorToHebrew(err.message);
      const isTruncationErr = /truncated/i.test(err.message);
      const currentSig = isTruncationErr ? '' : computeErrorSignature(err.message);
      const isRepeat = Boolean(currentSig && prevSignature && currentSig === prevSignature);
      const isProgress = Boolean(currentSig && prevSignature && currentSig !== prevSignature);

      if (isRepeat) {
        repeatCount++;
      } else if (currentSig) {
        repeatCount = 0;
        if (isProgress && bonusRoundsGranted < MAX_TECH_DEBUG_BONUS_ROUNDS && allowedFixAttempts < hardMaxAttempts) {
          bonusRoundsGranted++;
          allowedFixAttempts++;
          console.log('🎯 [' + label + '] Progress detected (new error signature) — granting bonus fix round ' + bonusRoundsGranted + '/' + MAX_TECH_DEBUG_BONUS_ROUNDS + ' (budget now ' + allowedFixAttempts + ').');
          logEvent('**🎯 התקדמות בדיבאג:** השגיאה הקודמת נפתרה ועברנו לשגיאה חדשה — נוסף סבב בונוס (`' + bonusRoundsGranted + '/' + MAX_TECH_DEBUG_BONUS_ROUNDS + '`).');
        }
      }

      console.error('❌ [' + label + '] Attempt ' + (fixRound + 1) + ' failed: ' + err.message);
      logEvent('**🧪 ' + label + ' (סבב ' + (fixRound + 1) + '):** נמצאה תקלה — *' + hebrewErr + '*' + (isRepeat ? ' *(שגיאה חוזרת #' + repeatCount + ' — מחליף מודל)*' : ''));

      if (fixRound >= allowedFixAttempts) {
        return { ok: false, error: err.message };
      }

      if (currentSig) {
        prevSignature = currentSig;
      }

      const missingCore = [...CORE_FILES].filter(f => !fs.existsSync(f));
      if (missingCore.length > 0 || /truncated/i.test(err.message)) {
        const toComplete = missingCore.length > 0 ? missingCore : ['app.js'];
        const completionResults = await runWithConcurrency(toComplete, MAX_CONCURRENCY, async (fn) => {
          const spec = (contract.files || []).find(f => f.path === fn) || { path: fn, owner: fn === 'style.css' ? 'lui' : 'dan' };
          return generateContractFile(spec, {
            bossBrief,
            contract,
            reason: 'debug-complete',
            extraContext: 'Previous generation was missing or truncated: ' + err.message
          });
        });
        pendingTruncated = completionResults.filter(r => r.truncated).map(r => r.fileName);
        logEvent('**💻 תיקון קטיעה (' + formatWritesModelsSummary(completionResults) + '):** השלים את ' + completionResults.map(r => '`' + r.fileName + '`').join(', ') + '.');
        continue;
      }

      const latestFiles = getRepoFiles();
      const errorTargets = extractErrorTargetFiles(err.message, latestFiles);
      const fixModelsOrder = rotateModelsForRetry(DAN_CODE_MODELS, repeatCount);
      const fixPrompt = [
        'You are "דן" (dan). Strict technical verification failed on the app.',
        '',
        'FAILURE DETAILS:',
        err.message,
        errorTargets.length > 0 ? 'LIKELY TARGET FILE(S): ' + errorTargets.join(', ') : '',
        isRepeat
          ? 'WARNING — REPEATED FAILURE (repeat #' + repeatCount + '): The previous patch attempt (modified: ' + (lastModifiedFiles.join(', ') || 'none') + ') did NOT resolve this exact error! Do NOT repeat the same partial tweak — trace the full root cause across helper modules, async/await return types, canvas/drawImage input types, and caller/callee signatures.'
          : '',
        '',
        'Current repository files:',
        formatDebugFilesContext(latestFiles, err.message, bossBrief.shouldModifyData),
        '',
        INFRA_RULES,
        '',
        'PRESERVE QUALITY & USE SURGICAL PATCHES:',
        '- Prefer compact <patch path="filename"> SEARCH/REPLACE blocks (do NOT rewrite whole 30KB-60KB files for a small fix!).',
        '- NEVER include the reference line numbers ("  196 | ") inside your SEARCH or REPLACE blocks — copy exact raw code lines only.',
        '  Format:',
        '  <patch path="' + (errorTargets[0] || 'app.js') + '">',
        '  <<<<<<< SEARCH',
        '  exact existing lines',
        '  =======',
        '  fixed lines',
        '  >>>>>>> REPLACE',
        '  </patch>',
        '- Fix the root cause cleanly WITHOUT stripping down UI polish, realistic demo drawings, handle alignments, or visible primary controls.',
        '- Only output full <file path="filename">...</file> if a SEARCH/REPLACE patch cannot express the fix.'
      ].filter(Boolean).join('\n');

      console.log('🔧 [Dan] Patching technical bug (attempt ' + (fixRound + 1) + '/' + allowedFixAttempts + (isRepeat ? ', rotated model -> ' + shortModelName(fixModelsOrder[0]) : '') + ')...');
      const fixRes = await callModelWithAutoContinue(fixPrompt, fixModelsOrder, {
        maxTokens: DEFAULT_MAX_TOKENS,
        enableThinking: true,
        reasoningEffort: 'low',
        tag: 'Dan-Debug-' + (fixRound + 1),
        allowAutoContinue: true,
        checkUnclosedFile: true,
        maxContinuations: MAX_CONTINUATIONS
      });
      const fixModelMeta = buildModelMeta(fixRes);
      const applied = await applyPatchesAndFiles(fixRes.text, { bossBrief });
      organizeAndCleanupUnusedAssets();

      if (applied.allModified.length === 0) {
        const snippet = stripThinkTags(fixRes.text).replace(/\s+/g, ' ').slice(0, 260);
        console.log('⚠️ [Dan] Debug attempt produced ZERO file modifications. Failed patches=' + applied.failedPatches.length + '. Output snippet: ' + snippet);
      }

      // Fallback for failed patches, truncated outputs, OR silent zero-modification responses
      const retryFiles = [...new Set([
        ...applied.failedPatches.map(f => f.file),
        ...applied.truncatedFiles,
        ...(applied.allModified.length === 0 ? (errorTargets.length > 0 ? [errorTargets[0]] : ['app.js']) : [])
      ])];
      for (const rf of retryFiles) {
        const failReason = applied.failedPatches.find(f => f.file === rf)?.reason
          || (applied.allModified.length === 0 ? 'zero edits extracted from model output' : 'truncated output');
        console.log('🔁 [Dan] Debug patch fallback on "' + rf + '" (' + failReason + ')...');
        const spec = (contract.files || []).find(f => f.path === rf) || { path: rf, owner: rf === 'style.css' ? 'lui' : 'dan' };
        const single = await generateContractFile(spec, {
          bossBrief,
          contract,
          reason: 'debug-fallback',
          extraContext: 'Fix this technical verification failure cleanly without degrading visuals:\n' + err.message
        });
        if (single.wrote && !applied.allModified.includes(rf)) applied.allModified.push(rf);
        if (single.truncated) pendingTruncated.push(rf);
      }

      lastModifiedFiles = [...applied.allModified];
      const fileSummary = applied.allModified.length > 0 ? applied.allModified.map(f => '`' + f + '`').join(', ') : 'ללא שינוי';
      const hunkNote = applied.hunksApplied > 0 ? ' · ' + applied.hunksApplied + ' patch hunks' : '';
      const contNote = fixRes.continuationsUsed > 0 ? ' · ' + fixRes.continuationsUsed + ' auto-continue' : '';
      logEvent('**💻 דן (דיבאג · ' + formatModelBadge(fixModelMeta) + '):** עדכן את ' + fileSummary + hunkNote + contNote + ' כדי לפתור את התקלה.');
    }
  }

  return { ok: false, error: 'Exhausted debug attempts' };
}

// =========================
// STEP 8A: LUI LOCKED PUNCH LIST (VISION + THINKING)
// =========================
async function runLuiPunchList(bossBrief, contract) {
  const repoFiles = getRepoFiles();
  const hasScreenshot = fs.existsSync('preview.png');
  const base64Image = hasScreenshot ? fs.readFileSync('preview.png').toString('base64') : null;

  const checklistText = contract.designChecklist
    .map(c => `- [${c.id}] (${c.severity}) ${c.item}`)
    .join('\n');

  const reviewInstructions = [
    'You are "לואי" (lui), a ruthless senior product & UI/UX designer reviewing the built mobile app before shipping.',
    'Do NOT rubber-stamp barebones prototypes! Judge preview.png strictly like a real user opening this app on their phone for the first time.',
    'This is your SINGLE CONSOLIDATED PUNCH-LIST REVIEW — list EVERY real BLOCKER defect right now in one batch so Dan can patch ALL of them at once.',
    hasScreenshot
      ? 'You are looking at BOTH the actual code (with huge SVG paths/base64 compacted) AND the real 390x844 mobile screenshot (preview.png) rendered by Playwright.'
      : 'No screenshot is available; review the code directly.',
    '',
    'Boss Product Brief: ' + JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }),
    'Expected App UI Language: ' + bossBrief.appLanguageName + ' (`' + bossBrief.appLanguage + '`, `dir="' + bossBrief.appDir + '"`).',
    'Visual Direction: ' + contract.visualDirection,
    'Design Checklist:\n' + checklistText,
    '',
    CRAFT_STANDARDS,
    '',
    'Current code files (read-only view, large SVGs/base64 compacted):',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData, { compactForReview: true }),
    '',
    'STRICT VISUAL INSPECTION — actively look for these defects in preview.png:',
    '1. MISALIGNED OR CLIPPED HANDLES/CONTROLS: Are draggable handles/corners/pins actually sitting ON the target shape corners, connected by clear lines/masks? Are ANY circles, buttons, labels, or icons clipped at the left/right edges of 390px?',
    '2. DEAD VERTICAL SPACE: Are there giant empty voids squeezing the main workspace or demo into a tiny strip?',
    '3. HIDDEN PRIMARY ACTIONS: Are core user actions (gallery upload, camera capture, main CTA) clearly visible on the main screen — or buried behind a generic "Menu" button?',
    '4. PRIMITIVE DEMO OR BROKEN GRAPHICS: Does the demo/sample look like a crude 5-line wireframe, missing artwork, broken image, or have text overlapping drawn lines?',
    '5. BUTTON WRAPPING, TYPOS & LANGUAGE: Do toolbar buttons awkwardly wrap to 2 lines, have spelling typos, or use the wrong UI language?',
    '6. SHIPPED-PRODUCT BAR: Would a real user say "this looks polished and ready to use" or "this looks like an unfinished student wireframe"?',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "approved": false,',
    '  "visualSummary": "Honest 1-2 sentences describing literally what you see in preview.png",',
    '  "visualAudit": {',
    '    "looksLikeShippedApp": false,',
    '    "deadSpaceIssue": "None OR exact description",',
    '    "alignmentAndHandlesIssue": "None OR exact description",',
    '    "primaryActionsVisible": true,',
    '    "demoAndTextQuality": "None OR exact description"',
    '  },',
    '  "checklistResults": [{ "id": "C1", "status": "PASS", "severity": "BLOCKER", "note": "Brief reason" }],',
    '  "punchList": [{ "id": "A1", "checklistId": "C2", "file": "style.css", "issue": "Concrete defect", "fix": "Exact actionable fix" }],',
    '  "polishNotes": ["Optional minor subjective tweaks (non-blocking)"],',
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

  if (punchList.length === 0 && visualAudit && (!visualAudit.looksLikeShippedApp || !visualAudit.primaryActionsVisible)) {
    const reasons = [visualAudit.deadSpaceIssue, visualAudit.alignmentAndHandlesIssue, visualAudit.demoAndTextQuality]
      .filter(s => s && !/^none\b/i.test(s));
    if (!visualAudit.primaryActionsVisible) {
      punchList.push({
        id: 'A1',
        checklistId: '',
        file: 'index.html',
        issue: 'Primary user actions are hidden or not directly reachable on the main screen.',
        fix: 'Expose primary actions directly on the main screen with crisp labels.'
      });
    }
    if (!visualAudit.looksLikeShippedApp) {
      punchList.push({
        id: 'A' + (punchList.length + 1),
        checklistId: '',
        file: 'style.css',
        issue: reasons.join('; ') || 'The UI looks like a barebones prototype instead of a shipped mobile app.',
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
    messageToDan: parsed.messageToDan || (approved ? 'נראה ברמה של מוצר מוגמר! אין חוסמים — מאשר להעלות לאתר.' : 'ריכזתי את כל הליקויים המהותיים ברשימה אחת כדי שתתקן בבת אחת.')
  };

  console.log('👁️ [Lui] Punch list verdict: ' + (review.approved ? 'APPROVED' : 'PUNCH_LIST (' + review.punchList.length + ' items)') + ' (vision=' + usedVision + ', model=' + modelMeta.model + ')');
  const modeNote = usedVision
    ? 'עם ראייה על `preview.png`'
    : 'בדיקת קוד בלבד (fallback' + (visionError ? ': ' + visionError.slice(0, 80) : '') + ')';
  const auditNote = visualAudit
    ? ' · *ביקורת מוצר:* ' + (visualAudit.looksLikeShippedApp ? 'מוצר מוכן' : 'נראה כמו אבטיפוס') + ', פעולות ראשיות גלויות: ' + (visualAudit.primaryActionsVisible ? 'כן' : 'לא')
    : '';
  const itemsPreview = review.punchList.length > 0
    ? ' — *רשימה נעולה:* ' + review.punchList.map(it => '`' + it.id + '` ' + (it.issue || it.fix)).join(' | ')
    : '';
  logEvent('**🎨 לואי — דוח ליקויים מרוכז (' + modeNote + ' · ' + formatModelBadge(modelMeta) + '):** ' + review.messageToDan + auditNote + itemsPreview);
  return review;
}

// =========================
// STEP 8B: DAN CONSOLIDATED RESPONSE + SURGICAL SEARCH/REPLACE PATCHES
// =========================
async function runDanConsolidatedFix(bossBrief, contract, punchListReview) {
  const repoFiles = getRepoFiles();
  const punchList = punchListReview.punchList;

  const prompt = [
    'You are "דן" (dan), senior engineer responding to Lui\'s consolidated punch list AND applying all agreed fixes in ONE PASS using SURGICAL SEARCH/REPLACE patches.',
    '',
    'APP UI LANGUAGE: ' + bossBrief.appLanguageName + ' (`<html lang="' + bossBrief.appLanguage + '" dir="' + bossBrief.appDir + '">`).',
    'Boss Brief: ' + JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }),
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
    '1. First, output `<decisions>...</decisions>` containing valid JSON responding honestly to EVERY punch-list item ("FIX" or "DISPUTE" with concise reason).',
    '2. Immediately after `</decisions>`, output compact `<patch path="filename">` SEARCH/REPLACE blocks ONLY for the lines that need to change (do NOT rewrite whole files unless unavoidable — this prevents truncation and avoids breaking working IDs/listeners!).',
    '   (If you marked ALL items as "DISPUTE", output no <patch> or <file> blocks.)',
    '',
    'EXACT FORMAT:',
    '<decisions>',
    '{',
    '  "reply": "Short natural Hebrew summary from Dan to Lui",',
    '  "itemDecisions": [{ "id": "A1", "action": "FIX", "reason": "What you changed" }]',
    '}',
    '</decisions>',
    '<patch path="style.css">',
    '<<<<<<< SEARCH',
    'exact existing lines',
    '=======',
    'updated lines',
    '>>>>>>> REPLACE',
    '</patch>'
  ].join('\n');

  console.log('\n💬🩹 [Dan] Responding to full punch list and applying SEARCH/REPLACE patches...');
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

  const { decisions, remainder } = extractDecisionsAndRemainder(res.text);
  const applied = await applyPatchesAndFiles(remainder, { bossBrief });
  organizeAndCleanupUnusedAssets();

  const modifiedFiles = [...applied.allModified];
  const truncatedFiles = [...applied.truncatedFiles];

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
      action: (modifiedFiles.length > 0 || applied.failedPatches.length > 0) ? 'FIX' : 'DISPUTE',
      reason: modifiedFiles.length > 0 ? 'טופל במסגרת תיקוני ה-patch.' : 'לא בוצע שינוי בקובץ.'
    }
  );

  const fixedItemIds = itemDecisions.filter(d => d.action === 'FIX').map(d => d.id);
  const disputedItems = itemDecisions
    .filter(d => d.action === 'DISPUTE')
    .map(d => {
      const orig = punchList.find(p => p.id === d.id);
      return { id: d.id, issue: orig?.issue || '', reason: d.reason };
    });

  // Fallback for failed patches or forgotten file edits
  const fallbackTargets = [...new Set([
    ...applied.failedPatches.map(f => f.file),
    ...truncatedFiles,
    ...(fixedItemIds.length > 0 && modifiedFiles.length === 0 && applied.failedPatches.length === 0
      ? punchList.filter(p => fixedItemIds.includes(p.id) && p.file && isAllowedFile(p.file)).map(p => p.file)
      : [])
  ])];

  if (fallbackTargets.length > 0) {
    console.log('🔁 [Dan] Running targeted fallback file rewrite for [' + fallbackTargets.join(', ') + ']...');
    const fbResults = await runWithConcurrency(fallbackTargets, MAX_CONCURRENCY, async (fn) => {
      const spec = (contract.files || []).find(f => f.path === fn) || { path: fn, owner: fn === 'style.css' ? 'lui' : 'dan' };
      const failNote = applied.failedPatches.find(f => f.file === fn)?.reason || '';
      return generateContractFile(spec, {
        bossBrief,
        contract,
        reason: 'punch-fallback',
        extraContext: (failNote ? 'Previous patch failed (' + failNote + '). ' : '') + 'Apply these agreed punch-list fixes:\n' + JSON.stringify(punchList.filter(p => fixedItemIds.includes(p.id)), null, 2)
      });
    });
    for (const r of fbResults) {
      if (r.wrote && !modifiedFiles.includes(r.fileName)) modifiedFiles.push(r.fileName);
      if (r.truncated && !truncatedFiles.includes(r.fileName)) truncatedFiles.push(r.fileName);
    }
    organizeAndCleanupUnusedAssets();
  }

  const reply = decisions?.reply || (modifiedFiles.length > 0 ? 'קיבלתי את הרשימה של לואי וטיפלתי בסעיפים המוסכמים באמצעות תיקונים ממוקדים.' : 'חולק על הסעיפים ומעביר להכרעת הבוס.');
  const fileSummary = modifiedFiles.length > 0 ? modifiedFiles.map(f => '`' + f + '`').join(', ') : 'ללא עריכת קבצים';
  const decisionSummary = itemDecisions.map(d => '`' + d.id + '` ' + (d.action === 'FIX' ? '✅ FIX' : '⚖️ DISPUTE')).join(' | ');
  const hunkNote = applied.hunksApplied > 0 ? ' · ' + applied.hunksApplied + ' patch hunks' : '';
  const contNote = res.continuationsUsed > 0 ? ' · ' + res.continuationsUsed + ' auto-continue' : '';

  logEvent('**💻 דן — תגובה ותיקון מרוכז (' + formatModelBadge(modelMeta) + '):** ' + reply + ' — *החלטות:* ' + decisionSummary + ' — *קבצים:* ' + fileSummary + hunkNote + contNote + '.');

  return {
    reply,
    itemDecisions,
    fixedItemIds,
    disputedItems,
    writtenFiles: modifiedFiles,
    truncatedFiles: truncatedFiles.filter(f => !modifiedFiles.includes(f)),
    modelMeta
  };
}

// =========================
// STEP 8C: LUI CLOSEOUT VERIFICATION (LOCKED TO FIXED ITEMS ONLY)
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
      ? 'Inspect the updated 390x844 mobile screenshot (preview.png) AND the updated code (large SVGs/base64 compacted).'
      : 'No screenshot available; inspect the updated code.',
    '',
    'Punch-list items Dan claims to have fixed:\n' + JSON.stringify(fixedItems, null, 2),
    'Dan\'s response: ' + danFixResult.reply,
    'Updated repository files:\n' + formatFilesContext(repoFiles, bossBrief.shouldModifyData, { compactForReview: true }),
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "allResolved": true,',
    '  "visualSummary": "1 sentence describing the updated preview.png",',
    '  "itemsStatus": [{ "id": "A1", "status": "RESOLVED", "note": "Brief verification note" }],',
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
// STEP 9: BOSS TIE-BREAKER (ONLY ON REAL DISPUTES / UNRESOLVED ITEMS)
// =========================
async function runBossTieBreaker(bossBrief, { disputedItems, stillOpenItems, regressionFound, regressionNote, lastVisualSummary, danReply }) {
  const repoFiles = getRepoFiles();
  const prompt = [
    'You are "הבוס" (The Boss) acting as the final tie-breaker ONLY for unresolved or disputed items between Lui and Dan.',
    'Boss Brief: ' + JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }),
    'Latest visual summary from Lui (preview.png): ' + (lastVisualSummary || '(none)'),
    'Items Dan disputed: ' + JSON.stringify(disputedItems, null, 2),
    'Items Lui marked STILL_OPEN after Dan\'s fix attempt: ' + JSON.stringify(stillOpenItems, null, 2),
    regressionFound ? 'Severe regression reported by Lui: ' + regressionNote : '',
    'Dan\'s response summary: ' + danReply,
    '',
    'Current files:\n' + formatFilesContext(repoFiles, bossBrief.shouldModifyData, { compactForReview: true }),
    '',
    'Choose "APPROVE" if the app already delivers the user goal well and remaining items are minor/debatable.',
    'Choose "FINAL_FIX" ONLY if there is a real, important flaw worth one last surgical patch by Dan.',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "decision": "APPROVE",',
    '  "reason": "Concise Hebrew explanation of your ruling",',
    '  "finalInstructions": "Only if FINAL_FIX: minimal instructions for Dan",',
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
    ? parsed.filesToModify.map(normalizeFileName).filter(f => isAllowedFile(f) && (f !== 'data.json' || bossBrief.shouldModifyData))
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
  console.log('🏗️ Starting Contract-First Two-Wave Pipeline: Boss Brief -> (Lui || Dan Proposals) -> (Lui || Dan Cross-Review) -> Boss Master Contract -> Wave 1 (style.css || index.html || helpers) -> Wave 2 (app.js) -> Consistency Audit & Alignment -> Hardened Playwright -> Punch List -> SEARCH/REPLACE Fix -> Closeout -> Boss Tie-Breaker');
  saveProgressLog();

  // 1. Boss Brief (Ultra-550B)
  const bossBrief = await runBossBrief();

  // 2. Parallel Proposals (Lui || Dan)
  const { luiProposal, danProposal } = await runParallelProposals(bossBrief);

  // 3. Single-round Parallel Cross-Review (Lui || Dan)
  const { luiReview, danReview } = await runParallelCrossReview(bossBrief, luiProposal, danProposal);

  // 4. Boss Master Contract (Ultra-550B)
  const contract = await runBossMasterContract(bossBrief, luiProposal, danProposal, luiReview, danReview);

  // Clean legacy files on scratch build right before parallel write
  if (bossBrief.isScratch) {
    cleanLegacyFilesForScratch(bossBrief.shouldModifyData);
    if (fs.existsSync('data.json') && !bossBrief.shouldModifyData) {
      fs.writeFileSync('data.json', '{}', 'utf8');
    }
  }

  // 5. Two-Wave Parallel File Writing
  // Wave 1: Lui (style.css) + Dan (index.html & helper modules) in parallel
  // Wave 2: Dan (app.js) after Wave 1 so it sees exact DOM & helper method signatures
  const wave1Files = contract.files.filter(f => f.path !== 'app.js');
  const wave2Files = contract.files.filter(f => f.path === 'app.js');

  console.log('\n⚡ [Wave 1 Parallel Write] Launching ' + wave1Files.length + ' file(s) (concurrency=' + MAX_CONCURRENCY + '): ' + wave1Files.map(f => f.owner + ':' + f.path).join(' | '));
  const wave1Results = await runWithConcurrency(wave1Files, MAX_CONCURRENCY, async (fileSpec) => {
    return generateContractFile(fileSpec, { bossBrief, contract, reason: 'parallel-initial' });
  });

  let wave2Results = [];
  if (wave2Files.length > 0) {
    console.log('\n⚡ [Wave 2 Orchestrator Write] Launching ' + wave2Files.map(f => f.path).join(', ') + ' with real Wave 1 modules...');
    wave2Results = await runWithConcurrency(wave2Files, 1, async (fileSpec) => {
      return generateContractFile(fileSpec, { bossBrief, contract, reason: 'parallel-wave2' });
    });
  }

  const initialResults = [...wave1Results, ...wave2Results];
  organizeAndCleanupUnusedAssets();

  const wroteList = initialResults.filter(r => r.wrote).map(r => '`' + r.fileName + '`(' + r.owner + ')').join(', ') || 'ללא קבצים';
  const contTotal = initialResults.reduce((s, r) => s + (r.continuationsUsed || 0), 0);
  const truncFiles = initialResults.filter(r => r.truncated).map(r => r.fileName);
  logEvent('**⚡ כתיבה מקבילה (2 גלים · ' + formatWritesModelsSummary(initialResults) + '):** נכתבו ' + wroteList + (contTotal > 0 ? ' · ' + contTotal + ' auto-continue' : '') + (truncFiles.length > 0 ? ' · זוהתה קטיעה ב־' + truncFiles.map(f => '`' + f + '`').join(', ') : '') + '.');

  // If any file truncated during initial parallel build, complete it before consistency audit
  if (truncFiles.length > 0) {
    const fixedTrunc = await runWithConcurrency(truncFiles, MAX_CONCURRENCY, async (fn) => {
      const spec = contract.files.find(f => f.path === fn) || { path: fn, owner: fn === 'style.css' ? 'lui' : 'dan' };
      return generateContractFile(spec, {
        bossBrief,
        contract,
        reason: 'trunc-retry',
        extraContext: 'The previous generation of "' + fn + '" was truncated. Output the full complete file cleanly.'
      });
    });
    logEvent('**🔁 השלמת קטיעות ראשונית:** ' + fixedTrunc.map(r => '`' + r.fileName + '`').join(', ') + '.');
  }

  // 6. Deterministic Consistency Audit & Targeted Parallel Alignment Patches
  const alignResult = await runConsistencyAlignmentLoop(contract, bossBrief, 'בדיקת חוזה והתאמות');
  if (!alignResult.ok) {
    console.log('⚠️ Alignment still has ' + alignResult.issues.length + ' issue(s) — proceeding to technical debug loop to resolve.');
  }

  // 7. Hardened Playwright Verification (no force:true, console.error, ALL buttons, real PNG upload)
  const techResult = await runTechnicalDebugLoop({
    bossBrief,
    contract,
    maxFixAttempts: MAX_TECH_DEBUG_ATTEMPTS,
    label: 'דיבאג טכני (Playwright)'
  });

  if (!techResult.ok) {
    writeWorkSummary(false);
    console.error('Failed technical verification after debug loop.');
    process.exit(1);
  }

  // 8A. Lui Locked Punch List (Vision + Thinking)
  const punchListReview = await runLuiPunchList(bossBrief, contract);

  if (punchListReview.approved) {
    logEvent('**🤝 הסכמה:** לואי אישר את האפליקציה כבר בביקורת המרוכזת הראשונה — עוברים להעלאה לאתר!');
  } else {
    // 8B. Dan Consolidated Response + Surgical SEARCH/REPLACE Patches
    const danFix = await runDanConsolidatedFix(bossBrief, contract, punchListReview);

    let closeout = {
      allResolved: true,
      regressionFound: false,
      regressionNote: '',
      stillOpenItems: [],
      visualSummary: punchListReview.visualSummary
    };

    if (danFix.writtenFiles.length > 0 || danFix.truncatedFiles.length > 0) {
      await runConsistencyAlignmentLoop(contract, bossBrief, 'בדיקת חוזה אחרי תיקוני דן');

      const postFixCheck = await runTechnicalDebugLoop({
        bossBrief,
        contract,
        initialTruncatedFiles: danFix.truncatedFiles,
        maxFixAttempts: MAX_POST_REVIEW_DEBUG_ATTEMPTS,
        label: 'דיבאג חוזר אחרי תיקוני דן'
      });

      if (!postFixCheck.ok) {
        writeWorkSummary(false);
        console.error('Failed technical verification after consolidated fixes.');
        process.exit(1);
      }

      // 8C. Lui Closeout Verification (locked to fixed items)
      closeout = await runLuiCloseoutVerify(bossBrief, punchListReview.punchList, danFix.fixedItemIds, danFix);
    }

    const needsBoss = danFix.disputedItems.length > 0 || !closeout.allResolved || closeout.regressionFound;

    if (!needsBoss) {
      logEvent('**🤝 הסכמה:** כל הסעיפים ברשימת הליקויים המרוכזת נסגרו ואומתו — עוברים להעלאה לאתר!');
    } else {
      // 9. Boss Tie-Breaker ONLY on real disputes / still-open / regression
      const ruling = await runBossTieBreaker(bossBrief, {
        disputedItems: danFix.disputedItems,
        stillOpenItems: closeout.stillOpenItems,
        regressionFound: closeout.regressionFound,
        regressionNote: closeout.regressionNote,
        lastVisualSummary: closeout.visualSummary || punchListReview.visualSummary,
        danReply: danFix.reply
      });

      if (ruling.decision === 'FINAL_FIX') {
        const latestFiles = getRepoFiles();
        const finalPatchPrompt = [
          'You are "דן" (dan) applying the Boss\'s final ruling using compact <patch path="filename"> SEARCH/REPLACE blocks.',
          'BOSS FINAL RULING INSTRUCTIONS: ' + ruling.finalInstructions,
          'Reason: ' + ruling.reason,
          'Target file hints: ' + (ruling.filesToModify.join(', ') || 'choose minimal needed file(s)'),
          '',
          'Current files:\n' + formatFilesContext(latestFiles, bossBrief.shouldModifyData),
          INFRA_RULES
        ].join('\n');

        const finalPatchRes = await callModelWithAutoContinue(finalPatchPrompt, DAN_CODE_MODELS, {
          maxTokens: DEFAULT_MAX_TOKENS,
          enableThinking: true,
          reasoningEffort: 'medium',
          tag: 'Dan-BossFinalFix',
          allowAutoContinue: true,
          checkUnclosedFile: true,
          maxContinuations: MAX_CONTINUATIONS
        });
        const finalMeta = buildModelMeta(finalPatchRes);
        const finalApplied = await applyPatchesAndFiles(finalPatchRes.text, { bossBrief });
        organizeAndCleanupUnusedAssets();

        if (finalApplied.failedPatches.length > 0 || finalApplied.truncatedFiles.length > 0) {
          const rfList = [...new Set([...finalApplied.failedPatches.map(f => f.file), ...finalApplied.truncatedFiles])];
          await runWithConcurrency(rfList, MAX_CONCURRENCY, async (fn) => {
            const spec = contract.files.find(f => f.path === fn) || { path: fn, owner: fn === 'style.css' ? 'lui' : 'dan' };
            return generateContractFile(spec, {
              bossBrief,
              contract,
              reason: 'boss-final-fallback',
              extraContext: 'BOSS FINAL RULING:\n' + ruling.finalInstructions
            });
          });
        }

        const fList = finalApplied.allModified.map(f => '`' + f + '`').join(', ') || 'עדכון סופי';
        logEvent('**💻 דן (ביצוע הכרעת הבוס · ' + formatModelBadge(finalMeta) + '):** עדכן את ' + fList + (finalApplied.hunksApplied > 0 ? ' (' + finalApplied.hunksApplied + ' patch hunks)' : '') + '.');

        await runConsistencyAlignmentLoop(contract, bossBrief, 'בדיקת חוזה סופית');
        const finalTechCheck = await runTechnicalDebugLoop({
          bossBrief,
          contract,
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
