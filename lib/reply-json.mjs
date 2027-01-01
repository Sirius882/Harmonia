export const REPLY_FORMAT_INSTRUCTION = '回复默认是一条普通文本消息，简短回复直接写正文。人设里说的多泡、泡泡或气泡是分别发送的消息。确实想多说时，按完整意思和聊天节奏分开，把每泡依次放进 bubbles 数组，比如 {"bubbles":["我刚去窗边看了。","雨已经停啦。"]}。数组里每项都会单独发送，换行仍在同一泡里。使用 bubbles 时，全部回复文字只写在数组里。bubbles 和其他附加字段写进同一个 ```harmonia 代码块，内含一个 JSON 对象；有普通正文时另起一行把块放在末尾。普通聊天最多8泡，每泡最多3800字符；主动问候和计划提醒最多3泡，合计最多3800字符。reply:false 表示静默，sources 可附标题和链接（title、url）。';

function textReply(text, fields = {}) {
  return { reply: true, bubbles: text ? [text] : [], facts: [], todos: [], slang: [], impressions: [], ...fields };
}

function skipWs(text, index) {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

const TRUNCATED = -1;
const INVALID = -2;

function readJsonStringEnd(text, start) {
  if (text[start] !== '"') return INVALID;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) return TRUNCATED;
      i++;
      continue;
    }
    if (ch === '"') return i + 1;
    if (ch.charCodeAt(0) < 0x20) return INVALID;
  }
  return TRUNCATED;
}

function readJsonValueEnd(text, start) {
  if (start >= text.length) return TRUNCATED;
  const first = text[start];
  if (first === '"') return readJsonStringEnd(text, start);
  if (first === '{' || first === '[') {
    const stack = [first === '{' ? '}' : ']'];
    let i = start + 1;
    while (i < text.length && stack.length) {
      const ch = text[i];
      if (ch === '"') {
        const end = readJsonStringEnd(text, i);
        if (end < 0) return end;
        i = end;
        continue;
      }
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== ch) return INVALID;
      }
      i++;
    }
    return stack.length ? TRUNCATED : i;
  }
  const rest = text.slice(start);
  const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]|$)/.exec(rest);
  if (literal) return start + literal[0].length;
  return /^(?:t(?:r(?:u)?)?|f(?:a(?:l(?:s)?)?)?|n(?:u(?:l)?)?|-?(?:0|[1-9]\d*)?(?:\.\d*)?(?:[eE][+-]?\d*)?)$/.test(rest)
    ? TRUNCATED : INVALID;
}

// Retain only complete, syntactically valid top-level fields from a truncated legacy reply object.
function recoverCompleteTopLevelFields(text) {
  let i = skipWs(text, 0);
  if (text[i] !== '{') return null;
  i = skipWs(text, i + 1);
  const fields = {};
  while (i < text.length) {
    if (text[i] === '}') return skipWs(text, i + 1) === text.length ? fields : null;
    const keyEnd = readJsonStringEnd(text, i);
    if (keyEnd === INVALID) return null;
    if (keyEnd === TRUNCATED) break;
    let key;
    try { key = JSON.parse(text.slice(i, keyEnd)); } catch { return null; }
    i = skipWs(text, keyEnd);
    if (i >= text.length) break;
    if (text[i] !== ':') return null;
    i = skipWs(text, i + 1);
    const valEnd = readJsonValueEnd(text, i);
    if (valEnd === INVALID) return null;
    if (valEnd === TRUNCATED) break;
    try {
      fields[key] = JSON.parse(text.slice(i, valEnd));
    } catch {
      return null;
    }
    i = skipWs(text, valEnd);
    if (i >= text.length) break;
    if (text[i] === ',') { i = skipWs(text, i + 1); continue; }
    if (text[i] === '}') return skipWs(text, i + 1) === text.length ? fields : null;
    return null;
  }
  return fields;
}

export function parseReplyJson(text) {
  const raw = text.trim();
  const marker = /```harmonia[ \t]*(?:\r?\n|$|(?=\{))/i.exec(raw);
  if (marker) {
    const body = raw.slice(0, marker.index).trim();
    const block = raw.slice(marker.index + marker[0].length).match(/^([\s\S]*?)(?:\r?\n)?[ \t]*```[ \t]*$/);
    try {
      if (!block || block[1].length > 1024 * 1024) throw new SyntaxError('Incomplete reply metadata');
      const fields = JSON.parse(block[1]);
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new SyntaxError('Invalid reply metadata');
      return textReply(body, fields);
    } catch (error) {
      if (!body) throw error;
      // Discard damaged metadata as a whole; never expose or guess internal fields.
      return textReply(body);
    }
  }
  if (raw && !/^\{|^\[\s*(?:["\[{}\d-]|true\b|false\b|null\b|\])|^```(?:json)?[ \t]*\r?\n|"(?:reply|bubbles|images|files|facts|todos|slang|impressions|memoryEdits|sources|stickerId|sticker)"\s*:/i.test(raw)) return textReply(raw);
  const clean = raw.replace(/^```(?:json)?[ \t]*\r?\n/i, '').replace(/\r?\n```$/, '').trim();
  try { return JSON.parse(clean); }
  catch (error) {
    if (!clean.startsWith('{') || clean.length > 1024 * 1024) throw error;
    const fields = recoverCompleteTopLevelFields(clean);
    // Never finish partial strings, paths, memory edits or state changes by guessing their contents.
    if (!fields || typeof fields.reply !== 'boolean' || !Array.isArray(fields.bubbles)
      || fields.reply && !fields.bubbles.length && !fields.images?.length && !fields.files?.length) throw error;
    const value = { facts: [], todos: [], slang: [], impressions: [], ...fields };
    console.warn(`[reply] Recovered incomplete reply JSON (${Object.keys(fields).length} complete fields retained); normal reply validation still applies`);
    return value;
  }
}
