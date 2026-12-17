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
const MAX_DISCUSSION_ROUNDS = 2;

const FAST_NANO_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const SUPER_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const ULTRA_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const FLASH_MODELS = ['minimaxai/minimax-m3.1-flash', 'z-ai/glm-5.3-flash'];

const BOSS_MODELS = [ULTRA_MODEL, SUPER_MODEL, ...FLASH_MODELS];
const LUI_DESIGN_MODELS = [SUPER_MODEL, ULTRA_MODEL, ...FLASH_MODELS];
const LUI_VISION_MODEL = SUPER_MODEL;
const DAN_CODE_MODELS = [ULTRA_MODEL, SUPER_MODEL, ...FLASH_MODELS, FAST_NANO_MODEL];

const INFRA_RULES = [
  'TECHNICAL ENVIRONMENT CONSTRAINTS (runtime rules only — all design, aesthetic, color, typography, layout, library, and UX decisions are completely free):',
  '- Static site hosted on GitHub Pages under a subpath (e.g. /repo-name/). Use relative paths ONLY (href="style.css", src="app.js", src="./assets/...", fetch("./data.json")) — never leading "/".',
  '- Core root files are "index.html", "style.css", and "app.js" (additional root .js/.json/.svg files are allowed when genuinely needed).',
  '- Target mobile viewport is 390x844 portrait with zero horizontal overflow. When the app language is Hebrew, use dir="rtl" lang="he".',
  '- Never use blocking browser dialogs (alert(), confirm(), prompt()).',
  '- On incremental updates, keep existing local ./assets/asset-* files intact unless asked to replace or remove them.',
  '- Optional pipeline capability: if you want the build pipeline to download a local real photo into ./assets/, you may reference src="photo://concise+english+keywords" (completely optional; ignore it when it does not fit).',
  '- Always output complete, working code without placeholders or truncation comments.'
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

function writeWorkSummary(finalSuccess) {
  const issueTag = issueNumber ? ' #' + issueNumber : '';
  const header = '### 🤖 יומן צוות אוטומטי (הבוס · לואי · דן) — ' + (title || 'עדכון אפליקציה') + issueTag + '\n\n';
  const statusLine = finalSuccess
    ? '**סטטוס סופי:** ✅ התהליך הסתיים בהצלחה — הבדיקות הטכניות, הביקורת הוויזואלית ואישור הצוות עברו!\n\n'
    : '**סטטוס סופי:** ❌ הבנייה נכשלה לאחר מיצוי ניסיונות הדיבאג.\n\n';
  const bullets = workLog.map(item => '- ' + item).join('\n');
  const markdown = header + statusLine + bullets + '\n';

  try {
    fs.writeFileSync('build-log.md', markdown, 'utf8');
  } catch (_) {}

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n---\n', 'utf8');
    } catch (_) {}
  }
}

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
  let cleanedNext = stripThinkTags(next);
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
      const retryNote = planIdx > 0 ? ' (exhausted-thinking retry #' + planIdx + ')' : '';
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
          console.log('🟡 ' + prefix + 'Model ' + model + ' exhausted tokens in thinking (finish=' + turn.finishReason + ', reasoningChars=' + turn.reasoningChars + ')');
          continue;
        }

        if (!turn.visibleContent) {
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

        return {
          text: accumulated,
          model,
          finishReason: lastFinishReason,
          continuationsUsed
        };
      } catch (err) {
        console.log('🔴 ' + prefix + 'Model ' + model + ' failed: ' + err.message);
        break;
      }
    }
  }

  throw new Error(prefix + 'No working model produced output.');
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
  const headers = { 'User-Agent': 'AppBuilderAgent/1.0 ([https://github.com](https://github.com))' };
  const fullTargetPath = path.resolve(ROOT_DIR, relativeTargetPath);

  try {
    const apiUrl = '[https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=](https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=)' +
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
    const fallbackUrl = '[https://picsum.photos/seed/](https://picsum.photos/seed/)' + encodeURIComponent(cleanQuery) + '/640/360';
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

  const prompt = [
    'You are "הבוס" (The Boss), a sharp product lead who turns natural, informal GitHub issues into clear product briefs for two teammates:',
    '- Lui (lui): UI/UX designer who has total creative freedom over how the app looks and feels.',
    '- Dan (dan): Software engineer who writes the actual files one by one based on your brief and Lui\'s design contract.',
    '',
    'Issue Title: ' + title,
    'Issue Body / Follow-up:',
    body,
    '',
    'Mode hint: ' + (isFollowUpCommand ? 'Incremental follow-up update/fix on existing app' : (isScratchByRegex ? 'Clean-slate build from scratch' : (hasExistingCore ? 'Existing repo present' : 'New app from scratch'))),
    'Existing repository files:',
    formatFilesContext(initialRepoFiles, explicitDataRequest),
    existingImages.length > 0 ? '\nExisting local images: ' + existingImages.join(', ') : '',
    '',
    'Think freely like a real product owner. Do NOT micromanage colors, fonts, or CSS aesthetics — leave all visual decisions to Lui.',
    'If the issue is short or casual, infer smart, cohesive product requirements that actually make the app feel complete and delightful.',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "summary": "Short Hebrew summary of what we are building or changing",',
    '  "userGoal": "Clear explanation of the true user intent and core experience",',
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
  const { text, model } = await callModelWithAutoContinue(prompt, BOSS_MODELS, {
    maxTokens: 16384,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Boss-Brief'
  });

  const parsed = extractBalancedJson(text) || {};
  const isScratch = isScratchByRegex || !hasExistingCore || (!isFollowUpCommand && Boolean(parsed.isScratch));
  const shouldModifyData = !explicitlyNoData && (explicitDataRequest || Boolean(parsed.needsDataJson));
  const expectsJoystick = regexExpectsJoystick || Boolean(parsed.expectsJoystick);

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

  const brief = {
    summary: parsed.summary || title || 'בניית אפליקציה לפי ה-Issue',
    userGoal: parsed.userGoal || (title + '\n' + (cleanFollowUpCmd || body)).trim(),
    requirements: Array.isArray(parsed.requirements) && parsed.requirements.length > 0
      ? parsed.requirements
      : [title || 'Implement the requested app completely'],
    preserveExisting: (!isScratch && Array.isArray(parsed.preserveExisting)) ? parsed.preserveExisting : [],
    isScratch,
    shouldModifyData,
    filesToWrite,
    extraFiles,
    expectsJoystick,
    messageToTeam: parsed.messageToTeam || 'בואו ניגש לעבודה — לואי מתכנן את החוויה והעיצוב, דן מממש בקוד, ואז נבדוק ונאשר ביחד.',
    model
  };

  if (brief.isScratch && fs.existsSync('data.json') && !brief.shouldModifyData) {
    fs.writeFileSync('data.json', '{}', 'utf8');
    console.log('🧹 Scratch build: reset legacy data.json to {}');
  }

  console.log('👔 [Boss] Brief ready | scratch=' + brief.isScratch + ' | data.json=' + brief.shouldModifyData + ' | files=[' + brief.filesToWrite.join(', ') + ']');
  workLog.push('**👔 הבוס (`' + model.split('/').pop() + '`):** ' + brief.messageToTeam + ' — *סיכום משימה:* ' + brief.summary + (brief.isScratch ? ' (בנייה מאפס)' : ' (עדכון אינקרמנטלי)'));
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
    'You have COMPLETE creative freedom. There is NO forced theme, palette, font, or layout template — invent the exact visual language, mood, typography, spacing, motion, and UX flow that makes THIS app genuinely memorable and easy to use on mobile (390x844).',
    '',
    'Original Issue Title: ' + title,
    'Original Issue Body:',
    body,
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
    'Your job: think through the UI/UX deeply and write a clear, actionable contract for Dan (the developer) PLUS a testable checklist that YOU will personally verify later by inspecting both Dan\'s code and the real Playwright mobile screenshot (preview.png).',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "concept": "Short Hebrew explanation of your creative direction and why it fits this app",',
    '  "visualDirection": "Specific palette, mood, typography, surface hierarchy, iconography/imagery choices you decided on",',
    '  "layoutAndFlows": "Screen-by-screen mobile layout, navigation, states, interactions, and motion details",',
    '  "contractForDan": "Concrete implementation handoff for Dan covering DOM structure, IDs/classes/states, responsive behavior, empty/loading/error states, and interaction polish",',
    '  "designChecklist": [',
    '    { "id": "C1", "item": "Concrete, verifiable UI/UX requirement", "severity": "BLOCKER" },',
    '    { "id": "C2", "item": "Nice-to-have detail", "severity": "POLISH" }',
    '  ],',
    '  "messageToDan": "Natural 1-2 sentence handoff note in Hebrew to Dan"',
    '}',
    '',
    'Keep designChecklist focused (5 to 10 concrete items). Mark truly important UX/visual/functional items as "BLOCKER" and minor refinements as "POLISH".'
  ].join('\n');

  console.log('\n🎨 [Lui] Designing UI/UX concept and contract for Dan...');
  const { text, model } = await callModelWithAutoContinue(prompt, LUI_DESIGN_MODELS, {
    maxTokens: 16384,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Lui-Design'
  });

  const parsed = extractBalancedJson(text);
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
      messageToDan: parsed.messageToDan || 'הכנתי עבורך חוזה עיצוב וצ\'קליסט מסודר — שים לב במיוחד לחוויה במובייל.',
      model
    };
  } else {
    design = {
      concept: 'חוזה עיצוב חופשי שנבנה על ידי לואי',
      visualDirection: '',
      layoutAndFlows: '',
      contractForDan: stripThinkTags(text),
      designChecklist: bossBrief.requirements.map((r, i) => ({ id: 'C' + (i + 1), item: r, severity: 'BLOCKER' })),
      messageToDan: 'העברתי לדן את כיוון העיצוב והזרימה המבוקשת.',
      model
    };
  }

  const blockerCount = design.designChecklist.filter(c => c.severity === 'BLOCKER').length;
  console.log('🎨 [Lui] Contract ready | checklist=' + design.designChecklist.length + ' items (' + blockerCount + ' BLOCKER)');
  workLog.push('**🎨 לואי (`' + model.split('/').pop() + '`):** ' + design.messageToDan + ' — *כיוון עיצובי:* ' + design.concept + ' (' + design.designChecklist.length + ' סעיפי בדיקה, מתוכם ' + blockerCount + ' מהותיים).');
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
    'Lui\'s Verification Checklist (Lui will inspect BOTH your code and the real 390x844 mobile screenshot against this):',
    checklistText,
    extraContext ? '\nSPECIFIC INSTRUCTIONS FOR THIS UPDATE:\n' + extraContext : '',
    '',
    'Current repository files (including any files you already generated in this run — match IDs, classes, exports, and data schemas 100%):',
    formatFilesContext(currentRepo, bossBrief.shouldModifyData),
    existingImages.length > 0 ? '\nExisting local images: ' + existingImages.join(', ') : '',
    '',
    INFRA_RULES,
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

  const extracted = extractSingleFileContent(result.text, fileName);
  if (extracted.noChanges) {
    console.log('⏭️ [Dan] No changes needed for "' + fileName + '"');
    return { fileName, wrote: false, noChanges: true, truncated: false, continuationsUsed: result.continuationsUsed, model: result.model };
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
    model: result.model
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
  return { fileList, extras, truncFiles };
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
      const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
      if (hasOverflow) throw new Error('Mobile layout bug (' + contextLabel + '): Horizontal overflow on 390px screen.');
      if (errors.length > 0) throw new Error('Runtime errors (' + contextLabel + '): ' + errors.join(' | '));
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
      workLog.push('**🧪 ' + label + ':** עבר תקין (`' + verify.branchesTested + '` מסלולי לחיצה ב־`390×844`, ללא שגיאות קונסול או חריגת רוחב) + הופק `preview.png`.');
      return { ok: true, verify };
    } catch (err) {
      const hebrewErr = translateErrorToHebrew(err.message);
      console.error('❌ [' + label + '] Attempt ' + (fixRound + 1) + ' failed: ' + err.message);
      workLog.push('**🧪 ' + label + ' (סבב ' + (fixRound + 1) + '):** נמצאה תקלה — *' + hebrewErr + '*');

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
        workLog.push('**💻 דן (תיקון קטיעה):** השלים את ' + s.fileList + (s.extras.length ? ' (' + s.extras.join(', ') + ')' : '') + '.');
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
        'Fix the root cause completely. Output ONLY the file(s) you actually need to modify, each wrapped in complete <file path="filename">...</file> tags (no placeholders).'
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

      let parsed = {};
      try {
        parsed = extractFilesFromOutput(fixRes.text);
      } catch (parseErr) {
        console.log('⚠️ Could not extract multi-file fix (' + parseErr.message + '), retrying file-by-file on app.js...');
        const singleResults = await runDanFileByFile(['app.js'], {
          bossBrief,
          luiDesign,
          reason: 'debug-fix',
          extraContext: 'Fix this technical failure:\n' + err.message
        });
        pendingTruncated = singleResults.filter(r => r.truncated).map(r => r.fileName);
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

      workLog.push('**💻 דן (דיבאג):** עדכן את ' + (written.join(', ') || 'הקוד') + (fixRes.continuationsUsed > 0 ? ' (כולל ' + fixRes.continuationsUsed + ' auto-continue)' : '') + ' כדי לפתור את התקלה.');
    }
  }

  return { ok: false, error: 'Exhausted debug attempts' };
}

// =========================
// STEP 5: LUI REVIEW (WITH VISION) & DAN DISCUSSION
// =========================
async function runLuiReview(bossBrief, luiDesign, round, danLastReply = null) {
  const repoFiles = getRepoFiles();
  const hasScreenshot = fs.existsSync('preview.png');
  const base64Image = hasScreenshot ? fs.readFileSync('preview.png').toString('base64') : null;

  const checklistText = luiDesign.designChecklist
    .map(c => `- [${c.id}] (${c.severity}) ${c.item}`)
    .join('\n');

  const reviewInstructions = [
    'You are "לואי" (lui), the UI/UX designer who created the design contract for this app.',
    'Review round: ' + round + ' of ' + MAX_DISCUSSION_ROUNDS + '.',
    hasScreenshot
      ? 'You are looking at BOTH Dan\'s actual code AND the real 390x844 mobile screenshot (preview.png) rendered by Playwright.'
      : 'No screenshot is available; review Dan\'s code directly.',
    '',
    'Boss Product Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Your Original Design Concept: ' + luiDesign.concept,
    'Your Design Checklist:',
    checklistText,
    danLastReply ? '\nDan\'s response from the previous round:\n' + JSON.stringify(danLastReply, null, 2) : '',
    '',
    'Current code files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    'Inspect carefully:',
    '1. Did Dan actually implement every item in your checklist?',
    '2. Does the real screenshot look genuinely clean, legible, populated, and true to your concept? Flag broken/missing images, squished/overlapping text, stuck loading states, unstyled layouts, or glaring UX flaws.',
    '3. Be pragmatic and fair — ONLY block approval ("approved": false) for real BLOCKER defects (missing core requirement/checklist item or clear visual/UX flaw). Do NOT block over tiny subjective pixel nudges; put those in polishNotes.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "approved": true,',
    '  "visualSummary": "1-2 sentences describing what you actually see in preview.png (or code if no image)",',
    '  "checklistResults": [',
    '    { "id": "C1", "status": "PASS", "severity": "BLOCKER", "note": "Brief reason" }',
    '  ],',
    '  "blockerFeedback": ["Concrete change needed for BLOCKER items only. Empty array if approved"],',
    '  "polishNotes": ["Optional minor polish ideas (non-blocking)"],',
    '  "messageToDan": "Short natural Hebrew message to Dan"',
    '}'
  ].join('\n');

  console.log('\n👁️ [Lui] Reviewing implementation & preview.png (round ' + round + '/' + MAX_DISCUSSION_ROUNDS + ')...');

  let text = '';
  let usedModel = LUI_VISION_MODEL;
  let usedVision = false;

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
      const res = await callModelWithAutoContinue(visionMessages, [LUI_VISION_MODEL], {
        maxTokens: 4096,
        enableThinking: false,
        temperature: 0.15,
        tag: 'Lui-Vision-R' + round
      });
      text = res.text;
      usedModel = res.model;
      usedVision = true;
    } catch (err) {
      console.log('⚠️ [Lui] Vision review failed (' + err.message + '), falling back to code-only review...');
    }
  }

  if (!text) {
    const fallbackRes = await callModelWithAutoContinue(reviewInstructions, LUI_DESIGN_MODELS, {
      maxTokens: 4096,
      enableThinking: false,
      temperature: 0.15,
      tag: 'Lui-CodeReview-R' + round
    });
    text = fallbackRes.text;
    usedModel = fallbackRes.model;
  }

  const parsed = extractBalancedJson(text) || {};
  const checklistResults = Array.isArray(parsed.checklistResults)
    ? parsed.checklistResults.map((r, i) => ({
        id: r?.id || ('C' + (i + 1)),
        status: String(r?.status || 'PASS').toUpperCase(),
        severity: String(r?.severity || 'BLOCKER').toUpperCase() === 'POLISH' ? 'POLISH' : 'BLOCKER',
        note: String(r?.note || '')
      }))
    : [];

  const failedBlockers = checklistResults.filter(r => r.severity === 'BLOCKER' && r.status !== 'PASS');
  const blockerFeedback = Array.isArray(parsed.blockerFeedback)
    ? parsed.blockerFeedback.map(s => String(s || '').trim()).filter(Boolean)
    : [];

  const approved = Boolean(parsed.approved) && failedBlockers.length === 0 && (blockerFeedback.length === 0 || Boolean(parsed.approved));
  const review = {
    approved: approved && failedBlockers.length === 0,
    usedVision,
    model: usedModel,
    visualSummary: parsed.visualSummary || '',
    checklistResults,
    failedBlockers,
    blockerFeedback,
    polishNotes: Array.isArray(parsed.polishNotes) ? parsed.polishNotes.filter(Boolean) : [],
    messageToDan: parsed.messageToDan || (approved ? 'נראה מצוין! מאשר להעלות לאתר.' : 'מצאתי כמה סעיפים מהותיים שדורשים תיקון לפני העלאה.')
  };

  console.log('👁️ [Lui] Verdict: ' + (review.approved ? 'APPROVED' : 'CHANGES_REQUESTED') + ' (vision=' + usedVision + ', failedBlockers=' + failedBlockers.length + ')');
  const modeNote = usedVision ? 'עם ראייה על `preview.png`' : 'בדיקת קוד בלבד (fallback)';
  const feedbackPreview = !review.approved && review.blockerFeedback.length > 0
    ? ' — *דרישות תיקון:* ' + review.blockerFeedback.slice(0, 3).join(' | ')
    : '';
  workLog.push('**🎨 לואי — בדיקת סבב ' + round + ' (' + modeNote + '):** ' + review.messageToDan + feedbackPreview);
  return review;
}

async function runDanDiscussionResponse(bossBrief, luiDesign, luiReview, round, allowFixing = true) {
  const repoFiles = getRepoFiles();
  const prompt = [
    'You are "דן" (dan), replying to Lui\'s review in discussion round ' + round + '.',
    '',
    'Boss Brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Lui\'s review verdict:',
    JSON.stringify({
      visualSummary: luiReview.visualSummary,
      failedBlockers: luiReview.failedBlockers,
      blockerFeedback: luiReview.blockerFeedback,
      messageToDan: luiReview.messageToDan
    }, null, 2),
    '',
    'Current repository files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    allowFixing
      ? 'Respond honestly and pragmatically: agree to fix valid visual/UX/functional issues, and only dispute an item if it genuinely conflicts with the issue, breaks something technical, or is unrealistic. List the exact root files you will modify.'
      : 'This is the final round before the Boss breaks the tie. Summarize your final position honestly — what is already satisfied, and why you agree or disagree with Lui\'s remaining blockers.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "agreesWithAll": true,',
    '  "reply": "Short natural Hebrew reply from Dan to Lui",',
    '  "disputedItems": [{ "id": "C2", "reason": "Why Dan disagrees" }],',
    '  "filesToModify": ["style.css", "app.js"]',
    '}'
  ].join('\n');

  console.log('\n💬 [Dan] Responding to Lui\'s review (round ' + round + ')...');
  const { text, model } = await callModelWithAutoContinue(prompt, DAN_CODE_MODELS, {
    maxTokens: 8192,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Dan-Discuss-R' + round
  });

  const parsed = extractBalancedJson(text) || {};
  const filesToModify = Array.isArray(parsed.filesToModify)
    ? parsed.filesToModify
        .map(normalizeFileName)
        .filter(f => isAllowedFile(f) && (f !== 'data.json' || bossBrief.shouldModifyData))
    : [];

  const response = {
    agreesWithAll: Boolean(parsed.agreesWithAll),
    reply: parsed.reply || (allowFixing ? 'קיבלתי את ההערות של לואי ואני מתקן עכשיו את הקבצים הרלוונטיים.' : 'מציג את עמדתי בפני הבוס להכרעה סופית.'),
    disputedItems: Array.isArray(parsed.disputedItems) ? parsed.disputedItems : [],
    filesToModify,
    model
  };

  const disputeNote = response.disputedItems.length > 0
    ? ' *(חולק על ' + response.disputedItems.length + ' סעיפים להכרעה)*'
    : '';
  workLog.push('**💻 דן — תגובה לדיון (סבב ' + round + '):** ' + response.reply + disputeNote);
  return response;
}

// =========================
// STEP 6: BOSS TIE-BREAKER
// =========================
async function runBossTieBreaker(bossBrief, luiDesign, lastLuiReview, lastDanResponse) {
  const repoFiles = getRepoFiles();
  const prompt = [
    'You are "הבוס" (The Boss) acting as the final tie-breaker between Lui (UI/UX designer) and Dan (engineer).',
    'After ' + MAX_DISCUSSION_ROUNDS + ' review rounds, they have not fully agreed.',
    '',
    'Your original brief:',
    JSON.stringify({ summary: bossBrief.summary, userGoal: bossBrief.userGoal, requirements: bossBrief.requirements }, null, 2),
    '',
    'Lui\'s final review (including what Lui saw in preview.png):',
    JSON.stringify({
      visualSummary: lastLuiReview.visualSummary,
      failedBlockers: lastLuiReview.failedBlockers,
      blockerFeedback: lastLuiReview.blockerFeedback,
      messageToDan: lastLuiReview.messageToDan
    }, null, 2),
    '',
    'Dan\'s final response:',
    JSON.stringify(lastDanResponse, null, 2),
    '',
    'Current files:',
    formatFilesContext(repoFiles, bossBrief.shouldModifyData),
    '',
    'Make a decisive, practical product ruling:',
    '- Choose "APPROVE" if the app already delivers the user goal well and Lui\'s remaining items are minor/debatable/low-impact.',
    '- Choose "FINAL_FIX" if there is a real, important flaw worth one last targeted fix by Dan.',
    '',
    'Output ONLY a valid JSON object (no commentary outside JSON):',
    '{',
    '  "decision": "APPROVE",',
    '  "reason": "Concise Hebrew explanation of your ruling",',
    '  "finalInstructions": "Only if FINAL_FIX: concrete minimal instructions for Dan",',
    '  "filesToModify": []',
    '}'
  ].join('\n');

  console.log('\n⚖️ [Boss] Breaking the tie between Lui and Dan...');
  const { text, model } = await callModelWithAutoContinue(prompt, BOSS_MODELS, {
    maxTokens: 8192,
    enableThinking: true,
    reasoningEffort: 'medium',
    tag: 'Boss-TieBreak'
  });

  const parsed = extractBalancedJson(text) || {};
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
    model
  };

  console.log('⚖️ [Boss] Ruling: ' + ruling.decision + ' — ' + ruling.reason);
  workLog.push('**⚖️ הכרעת הבוס (`' + ruling.decision + '`):** ' + ruling.reason);
  return ruling;
}

// =========================
// MAIN ORCHESTRATOR
// =========================
async function main() {
  console.log('🏗️ Starting team pipeline: Boss -> Lui (UI/UX) -> Dan (file-by-file) -> Tech Debug -> Review/Discussion -> Boss Tie-Breaker');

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
  workLog.push('**💻 דן (כתיבת קוד קובץ-אחר-קובץ):** בנה את ' + initSummary.fileList + (initSummary.extras.length ? ' (' + initSummary.extras.join(', ') + ')' : '') + '.');

  // 4. Technical debug BEFORE Lui's discussion & visual check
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

  // 5. Discussion & agreement loop (Lui with Vision + Dan)
  let agreed = false;
  let lastLuiReview = null;
  let lastDanResponse = null;

  for (let round = 1; round <= MAX_DISCUSSION_ROUNDS; round++) {
    lastLuiReview = await runLuiReview(bossBrief, luiDesign, round, lastDanResponse);

    if (lastLuiReview.approved) {
      agreed = true;
      workLog.push('**🤝 הסכמה:** לואי ודן הגיעו להסכמה מלאה בסבב ' + round + ' — עוברים להעלאה לאתר!');
      break;
    }

    const isLastRound = round >= MAX_DISCUSSION_ROUNDS;
    lastDanResponse = await runDanDiscussionResponse(bossBrief, luiDesign, lastLuiReview, round, !isLastRound);

    if (isLastRound) {
      break;
    }

    if (lastDanResponse.filesToModify.length === 0) {
      console.log('💬 [Dan] Disputed items without requesting code edits — escalating directly to Boss tie-breaker.');
      break;
    }

    const fixOrder = buildDanWriteOrder(bossBrief, lastDanResponse.filesToModify);
    const fixContext = [
      'Lui\'s review feedback (round ' + round + '):',
      JSON.stringify({
        visualSummary: lastLuiReview.visualSummary,
        failedBlockers: lastLuiReview.failedBlockers,
        blockerFeedback: lastLuiReview.blockerFeedback
      }, null, 2),
      'Dan\'s agreed response:',
      lastDanResponse.reply,
      lastDanResponse.disputedItems.length > 0 ? 'Items Dan disputed (do NOT force if harmful): ' + JSON.stringify(lastDanResponse.disputedItems) : ''
    ].filter(Boolean).join('\n');

    const fixResults = await runDanFileByFile(fixOrder, {
      bossBrief,
      luiDesign,
      reason: 'review-fix-r' + round,
      extraContext: fixContext,
      allowNoChanges: true
    });
    const fixSummary = summarizeDanWrites(fixResults);
    workLog.push('**💻 דן (תיקון בעקבות הדיון):** עדכן את ' + fixSummary.fileList + (fixSummary.extras.length ? ' (' + fixSummary.extras.join(', ') + ')' : '') + '.');

    const postFixCheck = await runTechnicalDebugLoop({
      bossBrief,
      luiDesign,
      initialTruncatedFiles: fixSummary.truncFiles,
      maxFixAttempts: MAX_POST_REVIEW_DEBUG_ATTEMPTS,
      label: 'דיבאג חוזר אחרי תיקוני לואי'
    });

    if (!postFixCheck.ok) {
      writeWorkSummary(false);
      console.error('Failed technical verification after review fixes.');
      process.exit(1);
    }
  }

  // 6. Boss tie-breaker if Lui and Dan did not reach agreement
  if (!agreed) {
    const ruling = await runBossTieBreaker(bossBrief, luiDesign, lastLuiReview, lastDanResponse);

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
      workLog.push('**💻 דן (ביצוע הכרעת הבוס):** עדכן את ' + finalSummary.fileList + (finalSummary.extras.length ? ' (' + finalSummary.extras.join(', ') + ')' : '') + '.');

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

  writeWorkSummary(true);
  console.log('\n✅ Team pipeline completed successfully! Ready to commit & deploy.');
}

main().catch(err => {
  console.error('❌ Fatal pipeline error:', err);
  workLog.push('**שגיאה קריטית בתהליך:** ' + err.message);
  writeWorkSummary(false);
  process.exit(1);
});