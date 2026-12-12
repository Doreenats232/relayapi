const { chromium } = require('playwright-core');
const crypto = require('crypto');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
let browser; const queues = new Map();
// per-site reading rules. busy: lines that mean "the AI is still working" (text can sit unchanged for a long time while it thinks, so don't call the reply finished while one is on screen);
// strip: page furniture lines to drop from the reply; waitMs: how long to wait for a reply (default 120s)
const SITE = { 'qwen.ai': { waitMs: 150000, busy: /^(thinking|generating|searching|loading)(\.{3}|…)?$/i, strip: /^(upgrade|free|no results found|qwen[\w.\-]*(-plus|-max|-turbo)?|auto|fast|thinking|ai-generated content may not be accurate\.?|copy|regenerate|share|like|dislike|retry|edit|new chat|search|deep research|create image|more)$/i }, 'arena.ai': { waitMs: 180000, busy: /^(thinking|generating|searching|loading)(\.{3}|…)?$/i, strip: /^(thinking|retry|regenerate|good response|bad response|copy|share|edit|battle|side by side|direct)$/i }, 'deepseek.com': { strip: /^(new chat|message deepseek|deepthink( \(r1\))?|search|today|yesterday|previous \d+ days|thinking\.{0,3}|thought for .*|ai-generated, for reference only)$/i }, 'google.com': { busy: /^(thinking|searching|working on it|generating)(\.{3}|…)?$|^ai mode is (thinking|searching|working|generating)\b/i, strip: /^(ai mode conversation:.*|skip to (previous prompt|main content|next prompt)|ai mode|all|images|videos|news|more|sign in|ask anything|add to your search|ai responses may include mistakes\.?( learn more)?|learn more|show all|show more|dive deeper in ai mode|good response|bad response|copy|share|positive feedback|negative feedback|sources|thinking|searching)$/i, waitMs: 90000 }, 'gemini.google.com': { fresh: true, prewarm: true, busy: /^(gemini is (typing|thinking|generating|responding)|thinking|just a (sec|moment)|loading)(\.{3}|…)?$/i, after: /^gemini said$/i, strip: /^(gemini|sign in|get app|sign in to (connect|get|use|continue|save)\b.*|conversation with gemini|you said\b.*|gemini said|show thinking|hide thinking|copy|good response|bad response|share( & export)?|more options|redo|modify response|listen|gemini is ai and can make mistakes\.?)$/i, waitMs: 180000 }, 'miniapps.ai': { busy: /^(in progress|thinking(\.{3}|…)?|is typing(\.{3}|…)?|generating(\.{3}|…)?)$/i, strip: /^(M|You|AI Builder|Thought for .+|\d{1,2}:\d{2}\s?[AP]M|•|·|Done|Show (more|less))$/i, waitMs: 600000 } };
// reads the LAST reply box as markdown (runs inside the page, so it must stay self-contained): code blocks become ``` fences, paragraphs/lists keep their breaks, source chips and the site's Copy/Download/Run buttons are left out
const mdPeek = sel => {
  const els = document.querySelectorAll(sel), el = els[els.length - 1];
  if (!el) return { n: els.length, t: '' };
  const cls = n => (typeof n.className === 'string' ? n.className : ''), TICKS = String.fromCharCode(96, 96, 96);
  const fence = (lang, code) => '\n\n' + TICKS + (lang || '') + '\n' + String(code).replace(/\n+$/, '') + '\n' + TICKS + '\n\n';
  const langOf = n => { const c = n.querySelector && n.querySelector('code'), m = (cls(n) + ' ' + (c ? cls(c) : '')).match(/language-([\w+#-]+)/); return m ? m[1] : ''; };
  let out = '';
  const kids = n => { for (const k of n.childNodes) walk(k); };
  const walk = n => {
    if (n.nodeType === 3) { out += n.nodeValue.replace(/\s+/g, ' '); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName, c = cls(n);
    if (/(^|\s)md-code-block(\s|$)/.test(c)) { const pre = n.querySelector('pre'); if (pre) { const bn = n.querySelector('[class*="banner"]'), lab = bn ? (bn.textContent || '').trim().split(/\s+/)[0] : ''; out += fence((langOf(pre) || (/^[a-z0-9+#.-]{1,15}$/i.test(lab) && !/^(copy|download|run)$/i.test(lab) ? lab : '')).toLowerCase(), pre.textContent); return; } }
    if (tag === 'PRE') { out += fence(langOf(n), n.textContent); return; }
    if (/^(BUTTON|STYLE|SCRIPT|SVG|SUP|NOSCRIPT)$/i.test(tag) || /(^|[\s_-])(cite|citation|footnote)([\s_-]|$)/i.test(c)) return;
    if (/^H[1-6]$/.test(tag)) { out += '\n\n' + '#'.repeat(+tag[1]) + ' '; kids(n); out += '\n\n'; return; }
    if (tag === 'BR') { out += '\n'; return; }
    if (tag === 'LI') { const par = n.parentNode, i = par && par.tagName === 'OL' ? [...par.children].indexOf(n) + 1 : 0; out += '\n' + (i ? i + '. ' : '- '); kids(n); return; }
    if (tag === 'CODE') { out += '`' + n.textContent + '`'; return; }
    if (tag === 'STRONG' || tag === 'B') { out += '**'; kids(n); out += '**'; return; }
    if (tag === 'TR') { kids(n); out += '\n'; return; }
    if (tag === 'TD' || tag === 'TH') { out += '| '; kids(n); out += ' '; return; }
    if (/^(P|DIV)$/.test(tag) && n.parentNode && n.parentNode.tagName === 'LI') { kids(n); out += ' '; return; } // a paragraph inside a list item stays on the item's line
    if (/^(P|DIV|UL|OL|TABLE|BLOCKQUOTE|HR|SECTION|ARTICLE)$/.test(tag)) { out += '\n\n'; kids(n); out += '\n\n'; return; }
    kids(n);
  };
  walk(el);
  let t = out.split(TICKS).map((x, i) => i % 2 ? x : x.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n')).join(TICKS).trim(); // never touch the inside of a code block (its indentation matters)
  if (!t) t = (el.innerText || '').trim();
  return { n: els.length, t };
};
// END mdPeek
const siteOf = p => { try { const h = new URL(p.url).hostname, k = Object.keys(SITE).sort((a, b) => b.length - a.length).find(k => h === k || h.endsWith('.' + k)); return k ? SITE[k] : {}; } catch { return {}; } };
const HINTS = { 'chat.deepseek.com': '.ds-markdown', 'gemini.google.com': 'model-response message-content, .model-response-text' }; // known reply containers (used only if present on the page)
const BOILER = /^(New chat|AI-generated, for reference only|Copy|Regenerate|Share|Like|Dislike|Retry|Read aloud|Edit message)$/i;
async function clickContinue(page) { // some sites stop a long reply at their length limit and offer a "Continue generating" button
  try { return await page.evaluate(() => { const bs = [...document.querySelectorAll('button,[role=button]')].filter(x => x.offsetParent !== null && /^(continue generating|continue)$/i.test((x.innerText || '').trim())); const x = bs[bs.length - 1]; if (x) { x.click(); return true; } return false; }); } catch { return false; }
}
const tidy = lines => lines.filter(l => !BOILER.test(l.trim())); // only the site's own button labels; never repeated lines (that is code), never indentation
// ---- reading a reply off a chat page WITHOUT damaging code ----
// The old way (subtract every line that was on the page before, drop repeated lines, trim, drop blank lines) deleted `}`, `</div>`, CSS lines that
// matched earlier messages and wiped indentation, so bigger generated apps came back with holes. Now: find the message we typed, take everything
// after it untouched, and only cut the page's static footer (found by comparing the page before and right after sending).
const nzLines = a => a.map(x => x.trim()).filter(Boolean);
function blockEnd(lines, sent) { // index (in `lines`) of the last line of the LAST place where the whole sent message appears as consecutive non-empty lines; -1 if absent
  const idx = [], tr = []; lines.forEach((l, i) => { const t = l.trim(); if (t) { idx.push(i); tr.push(t); } });
  const n = sent.length; if (!n) return -1;
  for (let k = tr.length - n; k >= 0; k--) { let ok = true; for (let m = 0; m < n; m++) if (tr[k + m] !== sent[m]) { ok = false; break; } if (ok) return idx[k + n - 1]; }
  return -1;
}
function footerOf(beforeRaw, s1Raw, sentText) { // static lines the page keeps AFTER the newest message (input hints, disclaimers); null = not measurable yet
  const s1 = s1Raw.split('\n'), sent = nzLines(sentText.split('\n'));
  if (blockEnd(s1, sent) < 0) return null; // our message is not on the page yet
  const b = nzLines(beforeRaw.split('\n')), a = nzLines(s1), f = [];
  for (let i = b.length - 1, j = a.length - 1; i >= 0 && j >= 0 && b[i] === a[j] && f.length < 12; i--, j--) f.unshift(a[j]);
  return f;
}
function dropFooter(lines, footer) {
  if (!footer || !footer.length) return lines;
  let end = lines.length, q = footer.length - 1;
  for (let p = lines.length - 1; p >= 0 && q >= 0; p--) { const t = lines[p].trim(); if (!t) continue; if (t !== footer[q]) break; end = p; q--; }
  return lines.slice(0, end);
}
function posDiff(beforeRaw, afterRaw) { // fallback when our message cannot be found: whatever changed between the two pages (cut at the start and end only)
  const b = beforeRaw.split('\n').map(x => x.trim()), al = afterRaw.split('\n'), a = al.map(x => x.trim());
  let i = b.length, j = a.length; while (i > 0 && j > 0 && b[i - 1] === a[j - 1]) { i--; j--; }
  let k = 0; while (k < i && k < j && b[k] === a[k]) k++;
  return al.slice(k, j);
}
function newLines(beforeRaw, afterRaw, sentText, footer) {
  const al = afterRaw.split('\n'), end = blockEnd(al, nzLines(sentText.split('\n')));
  return dropFooter(end >= 0 ? al.slice(end + 1) : posDiff(beforeRaw, afterRaw), footer);
}

const cl = v => { v = String(v || '').trim(); return /^(blank|auto|none|optional|n\/a)\b|press enter|auto-detect/i.test(v) ? '' : v; }; // ignore placeholder text pasted into selector fields
// any editable thing: sites now use contenteditable="plaintext-only", custom elements (rich-textarea), search/untyped inputs...
const DEFAULT_SEL = 'textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], rich-textarea, input[type="text"], input[type="search"], input:not([type])';
// when the box is not found, say what editable-looking elements the page really has (shows up in the Test trace)
const diag = page => page.evaluate(() => [...document.querySelectorAll('textarea,[contenteditable],[role=textbox],rich-textarea,input')].slice(0, 12).map(e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return `${e.tagName.toLowerCase()}${e.getAttribute('contenteditable') != null ? '[ce=' + e.getAttribute('contenteditable') + ']' : ''}${e.getAttribute('role') ? '[role=' + e.getAttribute('role') + ']' : ''}${e.type ? '[type=' + e.type + ']' : ''} ${Math.round(r.width)}x${Math.round(r.height)} vis=${s.visibility} disp=${s.display}`; }).join(' | ') || 'none').catch(() => 'could not inspect');
const inputSel = p => cl(p.inputSel) || DEFAULT_SEL;

// ---- warm browser state: reuse sessions, keep chats open, pre-load a spare page ----
const BOX_WAIT = (+process.env.INPUT_WAIT_SEC || 90) * 1000; // the free Render CPU can take 30s+ before heavy sites (Gemini) show their prompt box
const MAX_PAGES = +process.env.MAX_PAGES || 3, CONV_TTL = 45 * 60e3, SPARE_TTL = 5 * 60e3, STABLE_MS = +process.env.STABLE_MS || 1200;
const ctxs = new Map();   // providerId -> { ctx, sig }
const convs = new Map();  // "user:provider:conversation" -> { page, pid, last }
const spares = new Map(); // providerId -> { promise, at }
// saved chats: conversation key -> chat page URL, so a chat survives restarts, idle closes and evictions. server.js plugs in the real (Turso-backed) store.
let store = { get: () => null, set: () => {}, del: () => {}, touch: () => {} };
const pathOf = u => { try { return new URL(u).pathname.replace(/\/+$/, ''); } catch { return ''; } };
const LOGINISH = /login|signin|sign-in|sign_in|auth/i, LOGIN_URL = /login|signin|sign-in|auth/i;
const isChatUrl = (p, u) => { const a = pathOf(u); return !!a && a !== pathOf(p.url) && !LOGINISH.test(a); }; // true once the site moved to a real chat URL
async function settle(page, max = 8000) { // let a reopened chat finish rendering its history before we measure it
  let last = -1, same = 0; const t0 = Date.now();
  while (Date.now() - t0 < max && same < 3) {
    await page.waitForTimeout(300);
    const n = await page.evaluate(() => document.body.innerText.length).catch(() => -1);
    if (n === last && n > 0) same++; else { same = 0; last = n; }
  }
}
// delete a chat on the site itself (used when its API key is revoked). DeepSeek only for now (its own chat_session/delete call, made from inside the logged-in page); other sites just drop the saved chat.
// resolves 'deleted' | 'kept' (could not delete on the site) | 'none' (no chat saved)
function deleteChat(p, ckey) {
  const prev = queues.get(p.id) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => doDelete(p, ckey));
  queues.set(p.id, run);
  return run;
}
async function doDelete(p, ckey) {
  const c = convs.get(ckey), open = c && !c.page.isClosed() ? c.page : null;
  const chatUrl = store.get(ckey) || (open ? open.url() : null);
  if (!chatUrl || !isChatUrl(p, chatUrl)) { await forget(ckey); return 'none'; }
  let result = 'kept';
  try {
    if (/(^|\.)deepseek\.com$/.test(new URL(p.url).hostname)) {
      const id = pathOf(chatUrl).split('/').pop();
      let page = open, own = false;
      if (!page) { page = await openPage(p, await getCtx(p, () => {})); own = true; }
      try {
        const r = await page.evaluate(async id => {
          let tok = '';
          for (const k of Object.keys(localStorage)) if (/user.?token/i.test(k)) { try { const v = JSON.parse(localStorage[k]); tok = typeof v === 'string' ? v : (v && v.value) || ''; } catch { tok = localStorage[k]; } if (tok) break; }
          const res = await fetch('/api/v0/chat_session/delete', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', 'x-client-platform': 'web', 'x-client-version': '2.5.0', 'x-app-version': '20241129.1', 'x-client-locale': 'en_US', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify({ chat_session_id: id }) });
          return { status: res.status, body: (await res.text()).slice(0, 300) };
        }, id);
        let code = null; try { code = JSON.parse(r.body).code; } catch {}
        if (r.status === 200 && code === 0) result = 'deleted'; else console.log('delete chat not confirmed:', r.status, r.body);
      } finally { if (own) await page.close().catch(() => {}); }
    }
  } catch (e) { console.log('delete chat failed:', e.message); }
  await forget(ckey); // the key is gone either way, so drop the saved chat and its open page
  return result;
}
// ---- DeepSeek account chats: list / read / delete them from inside the relay (so the account never has to be opened on a PC, which kills the session) ----
const isDS = p => { try { return /(^|\.)deepseek\.com$/.test(new URL(p.url).hostname); } catch { return false; } };
const dsFetch = async ({ method, url, body }) => {
  let tok = ''; for (const k of Object.keys(localStorage)) if (/user.?token/i.test(k)) { try { const v = JSON.parse(localStorage[k]); tok = typeof v === 'string' ? v : (v && v.value) || ''; } catch { tok = localStorage[k]; } if (tok) break; }
  const res = await fetch(url, { method, credentials: 'include', headers: { 'content-type': 'application/json', 'x-client-platform': 'web', 'x-client-version': '2.5.0', 'x-app-version': '20241129.1', 'x-client-locale': 'en_US', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.text()).slice(0, 600000) };
};
async function dsCall(p, method, url, body) {
  if (!isDS(p)) throw new Error('The chat viewer only works for DeepSeek providers for now');
  const prev = queues.get(p.id) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    let page = null, own = false;
    for (const c of convs.values()) if (c.pid === p.id && !c.page.isClosed()) { page = c.page; break; } // reuse a page that is already open (much faster)
    if (!page) { makeRoom(); page = await openPage(p, await getCtx(p, () => {})); own = true; }
    try {
      if (LOGINISH.test(pathOf(page.url()))) throw new Error('Session expired - log in again (use Log in on the provider)');
      const r = await page.evaluate(dsFetch, { method, url, body });
      let j = null; try { j = JSON.parse(r.body); } catch {}
      if (r.status === 401 || r.status === 403 || (j && (j.code === 40002 || j.code === 40003))) throw new Error('Session expired - log in again (use Log in on the provider)');
      return { status: r.status, json: j, raw: r.body };
    } finally { if (own) await page.close().catch(() => {}); }
  });
  queues.set(p.id, run); return run;
}
const dsBiz = (r, what) => { const b = r.json && r.json.data && r.json.data.biz_data; if (r.status !== 200 || !b) throw new Error('DeepSeek gave an unexpected answer for ' + what + ' (' + r.status + '): ' + String(r.raw).replace(/\s+/g, ' ').slice(0, 200)); return b; };
// the page missed the answer: DeepSeek already has it in the chat history, so read it from there (only trusted if the last question is the one we just sent)
async function dsRecover(page, sent) {
  try {
    const id = (/\/s\/([\w-]+)/.exec(page.url()) || [])[1]; if (!id) return '';
    const r = await page.evaluate(dsFetch, { method: 'GET', url: '/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(id) });
    const j = JSON.parse(r.body), ms = (j.data && j.data.biz_data && j.data.biz_data.chat_messages) || [];
    const flat = ms.map(m => { const fr = Array.isArray(m.fragments) ? m.fragments : []; return { role: /assistant/i.test(m.role) ? 'a' : 'u', text: fr.length ? fr.filter(f => !/think/i.test(f.type)).map(f => f.content || '').join('') : (m.content || '') }; });
    const last = flat[flat.length - 1], lastU = [...flat].reverse().find(m => m.role === 'u');
    if (last && last.role === 'a' && last.text.trim() && lastU && lastU.text.trim().slice(0, 40) === String(sent).trim().slice(0, 40)) return last.text.trim();
  } catch {}
  return '';
}
async function dsList(p, cursor) {
  const b = dsBiz(await dsCall(p, 'GET', '/api/v0/chat_session/fetch_page?lte_cursor.pinned=false' + (cursor ? '&lte_cursor.updated_at=' + encodeURIComponent(cursor) : '')), 'the chat list');
  const chats = (b.chat_sessions || []).map(c => ({ id: c.id, title: c.title || '(untitled)', updated: Math.round((+c.updated_at || 0) * 1000), pinned: !!c.pinned }));
  const last = (b.chat_sessions || []).slice(-1)[0];
  return { chats, more: !!b.has_more && !!last, cursor: last ? last.updated_at : null };
}
async function dsMessages(p, id) {
  const b = dsBiz(await dsCall(p, 'GET', '/api/v0/chat/history_messages?chat_session_id=' + encodeURIComponent(id)), 'this chat');
  const out = (b.chat_messages || []).map(m => {
    const fr = Array.isArray(m.fragments) ? m.fragments : [], role = /assistant/i.test(m.role) ? 'assistant' : 'user';
    const text = fr.length ? fr.filter(f => !/think/i.test(f.type)).map(f => f.content || '').join('') : (m.content || '');
    const think = fr.length ? fr.filter(f => /think/i.test(f.type)).map(f => f.content || '').join('') : (m.thinking_content || '');
    return { role, text, think, at: m.inserted_at ? Math.round(+m.inserted_at * 1000) : 0 };
  }).filter(m => m.text || m.think);
  return { title: (b.chat_session && b.chat_session.title) || '', messages: out };
}
async function dsDelete(p, id) {
  const r = await dsCall(p, 'POST', '/api/v0/chat_session/delete', { chat_session_id: id });
  if (r.status === 200 && r.json && r.json.code === 0) return true;
  throw new Error('DeepSeek did not confirm the delete (' + r.status + '): ' + String(r.raw).replace(/\s+/g, ' ').slice(0, 160));
}
async function forget(ckey) { const c = convs.get(ckey); convs.delete(ckey); store.del(ckey); if (c) await c.page.close().catch(() => {}); }
const sigOf = p => crypto.createHash('sha1').update((p.cookies || '') + '|' + (p.ua || '') + '|' + p.url).digest('hex');

async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    ctxs.clear(); convs.clear(); spares.clear();
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--mute-audio'] });
    browser.on('disconnected', () => { ctxs.clear(); convs.clear(); spares.clear(); });
  }
  return browser;
}
async function dropProvider(pid) {
  const c = ctxs.get(pid); ctxs.delete(pid); spares.delete(pid);
  for (const [k, v] of convs) if (v.pid === pid) convs.delete(k);
  if (c) await c.ctx.close().catch(() => {});
}
const sessionInfo = st => { const o = st.origins || [], n = f => o.reduce((a, x) => a + (x[f] || []).length, 0); return (st.cookies || []).length + ' cookies, ' + n('localStorage') + ' localStorage items, ' + n('indexedDB') + ' IndexedDB databases'; };
// images/fonts/media are only blocked where that is known to work (DeepSeek). The live login browser never blocks them, and other sites may reject a session when their assets are missing. BLOCK_ASSETS=1 forces blocking everywhere, 0 turns it off.
const blockAssetsFor = p => { if (process.env.BLOCK_ASSETS === '0') return null; if (process.env.BLOCK_ASSETS === '1') return ['image', 'media', 'font']; try { const h = new URL(p.url).hostname; return /(^|\.)deepseek\.com$/.test(h) ? ['image', 'media', 'font'] : /(^|\.)gemini\.google\.com$/.test(h) ? ['image', 'media'] : null; } catch { return null; } }; // Gemini: pictures/video are skipped (it is a very heavy page on the free CPU), fonts stay so its UI keeps working
async function getCtx(p, step) {
  const sig = sigOf(p), cur = ctxs.get(p.id);
  if (cur && cur.sig === sig) { step('Warm session reused', true); return cur.ctx; }
  if (cur) await dropProvider(p.id);
  const ctx = await (await getBrowser()).newContext({
    userAgent: p.ua || UA, viewport: { width: 1280, height: 800 },
    ...(p.cookieList && !Array.isArray(p.cookieList) ? { storageState: p.cookieList } : {}) });
  if (p.cookieList && !Array.isArray(p.cookieList)) step('Saved browser session loaded', true, sessionInfo(p.cookieList));
  if (Array.isArray(p.cookieList)) {
    const ck = p.cookieList.map(c => { const o = { name: c.name, value: String(c.value), path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
      if (c.domain) o.domain = c.domain; else o.url = p.url;
      const e = c.expirationDate || c.expires; if (e && e > 0) o.expires = Math.floor(e);
      const ss = String(c.sameSite || '').toLowerCase(); if (ss === 'no_restriction' || ss === 'none') o.sameSite = 'None'; else if (ss === 'lax') o.sameSite = 'Lax'; else if (ss === 'strict') o.sameSite = 'Strict';
      return o; });
    await ctx.addCookies(ck).catch(e => step('Cookie warning', false, e.message));
    step('Session cookies loaded', true, ck.length + ' cookies');
  }
  const blocked = blockAssetsFor(p); if (blocked) await ctx.route('**/*', r => blocked.includes(r.request().resourceType()) ? r.abort() : r.continue()).catch(() => {}); // faster loads on a slow server
  ctx.on('close', () => { if (ctxs.get(p.id) && ctxs.get(p.id).ctx === ctx) ctxs.delete(p.id); });
  ctxs.set(p.id, { ctx, sig });
  return ctx;
}
function evictOne() {
  for (const [pid, s] of spares) { spares.delete(pid); s.promise.then(pg => pg && pg.close().catch(() => {})).catch(() => {}); return true; }
  let old = null; for (const [k, v] of convs) if (!old || v.last < old[1].last) old = [k, v];
  if (old) { convs.delete(old[0]); old[1].page.close().catch(() => {}); return true; }
  return false;
}
const makeRoom = () => { while (convs.size + spares.size >= MAX_PAGES && evictOne()); };
// what the browser actually holds when a saved login is rejected (names only, never values)
async function diagnose(p, ctx, page) {
  const saved = p.cookieList && !Array.isArray(p.cookieList) ? p.cookieList : {}, o = saved.origins || [];
  const savedLs = o.flatMap(x => (x.localStorage || []).map(i => i.name)), savedIdb = o.flatMap(x => (x.indexedDB || []).map(d => d.name));
  const ck = await ctx.cookies().catch(() => []);
  const now = await page.evaluate(async () => { let idb = []; try { idb = (await indexedDB.databases()).map(d => d.name); } catch {} return { ls: Object.keys(localStorage), ss: Object.keys(sessionStorage), idb }; }).catch(() => ({ ls: [], ss: [], idb: [] }));
  const lost = savedLs.filter(k => !now.ls.includes(k)), t = Date.now() / 1000;
  const auth = ck.filter(c => /jwt|token|session|sid|auth/i.test(c.name)).map(c => {
    let s = c.name + ': ' + (c.expires > 0 ? 'cookie expires in ' + Math.round((c.expires - t) / 60) + ' min' : 'session cookie') + (c.httpOnly ? ', httpOnly' : '');
    try { const j = JSON.parse(Buffer.from(c.value.split('.')[1], 'base64url').toString()); if (j.exp) s += ', token expires in ' + Math.round((j.exp - t) / 60) + ' min' + (j.iat ? ' (lifetime ' + Math.round((j.exp - j.iat) / 60) + ' min)' : ''); } catch {}
    return s; });
  return [
    'cookies in browser: ' + (ck.map(c => c.name).join(', ') || 'none'),
    'login cookies: ' + (auth.join(' | ') || 'none'),
    'localStorage: saved ' + savedLs.length + ', still present ' + (savedLs.length - lost.length) + (lost.length ? ', removed by the site: ' + lost.join(', ') : ''),
    'sessionStorage keys (not saved by design): ' + (now.ss.join(', ') || 'none'),
    'IndexedDB saved: ' + (savedIdb.join(', ') || 'none') + ' | now: ' + (now.idb.join(', ') || 'none'),
    'failed requests: ' + ((page.__bad || []).join('; ') || 'none'),
  ];
}
async function openPage(p, ctx, url) {
  const page = await ctx.newPage();
  page.__bad = []; // failed API/page responses, shown in the trace when a saved login is rejected
  page.on('response', r => { try { const t = r.request().resourceType(); if (r.status() >= 400 && (t === 'xhr' || t === 'fetch' || t === 'document') && page.__bad.length < 10) { const u = new URL(r.url()); page.__bad.push(r.status() + ' ' + u.host + u.pathname); } } catch {} });
  try { await page.goto(url || p.url, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) { await page.close().catch(() => {}); throw e; }
  return page;
}
function prewarm(p) { // load the next page in the background so the next new chat starts instantly
  if (spares.has(p.id) || convs.size + spares.size >= MAX_PAGES) return;
  const entry = { at: Date.now() };
  entry.promise = (async () => {
    const page = await openPage(p, await getCtx(p, () => {}));
    try { await page.locator(inputSel(p)).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: BOX_WAIT }); await page.waitForTimeout(1200); } catch (e) { await page.close().catch(() => {}); throw e; }
    return page;
  })();
  entry.promise.catch(() => { if (spares.get(p.id) === entry) spares.delete(p.id); });
  spares.set(p.id, entry);
}
async function takeSpare(p) {
  const e = spares.get(p.id); if (!e) return null; spares.delete(p.id);
  try { const page = await e.promise; if (page && !page.isClosed()) return page; } catch {}
  return null;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of convs) if (now - v.last > CONV_TTL || v.page.isClosed()) { convs.delete(k); v.page.close().catch(() => {}); }
  for (const [pid, s] of spares) if (now - s.at > SPARE_TTL) { spares.delete(pid); s.promise.then(pg => pg && pg.close().catch(() => {})).catch(() => {}); }
}, 30000).unref();

// one request at a time per provider. `conv` keeps one chat open on the site across requests.
function ask(p, prompt, dbg, conv, info) {
  const prev = queues.get(p.id) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => doAsk(p, prompt, dbg, conv, true, info || {}));
  queues.set(p.id, run);
  return run;
}
const counts = lines => { const m = new Map(); for (const l of lines.map(s => s.trim())) m.set(l, (m.get(l) || 0) + 1); return m; };

async function doAsk(p, prompt, dbg, conv, retry = true, info = {}) {
  const full = typeof prompt === 'string' ? prompt : prompt.full, lastMsg = typeof prompt === 'string' ? prompt : (prompt.last || prompt.full);
  const trace = [], shots = [], T0 = Date.now(), ckey = conv && !siteOf(p).fresh ? `${p.userId}:${p.id}:${conv}` : '';
  const step = (name, ok, detail = '') => trace.push({ step: name, ok, detail: String(detail).slice(0, 300), t: Date.now() - T0 });
  let page, raw = '', selInfo = '', warm = false, restored = false, keep = false, ok = false, loginWall = false;
  const shot = async label => { if (!dbg || !page) return; try { shots.push({ label, img: (await page.screenshot({ type: 'jpeg', quality: 45 })).toString('base64') }); } catch {} };
  try {
    if (info.aborted) throw new Error('Cancelled before it started');
    const ctx = await getCtx(p, step);
    if (ckey && convs.has(ckey)) { const c = convs.get(ckey); if (!c.page.isClosed()) { page = c.page; warm = true; info.how = 'continued chat'; c.last = Date.now(); step('Continuing the open chat', true, 'no page reload'); } else convs.delete(ckey); }
    if (!page && ckey && store.get(ckey)) { // saved chat from before a restart / idle close: reopen that exact chat instead of starting a new one
      const saved = store.get(ckey); let pg = null;
      makeRoom();
      try { pg = await openPage(p, ctx, saved); } catch (e) { step('Saved chat failed to load', false, e.message.split('\n')[0]); }
      if (pg && pathOf(pg.url()) === pathOf(saved)) { page = pg; warm = restored = true; info.how = 'continued chat (restored)'; step('Reopened the saved chat', true, 'same chat as before'); }
      else if (pg) {
        const now = pg.url(); await pg.close().catch(() => {});
        if (LOGINISH.test(pathOf(now))) throw new Error('Redirected to a login page — session expired. Use "Log in" on the provider to sign in again (the saved chat is kept).');
        if (pathOf(now) !== pathOf(p.url)) throw new Error('The saved chat did not open cleanly (' + pathOf(now) + ') — it is kept, try again in a moment');
        store.del(ckey); info.stale = true; step('Saved chat was deleted on the site (it bounced to the home page) — starting a new one', false, now);
      } else throw new Error('Could not open the saved chat (site slow or unreachable) — it is kept, try again');
    }
    if (!page) { page = await takeSpare(p); if (page) { info.how = 'new chat (pre-loaded page)'; step('Used pre-loaded page', true, 'ready instantly'); } }
    if (!page) {
      makeRoom(); page = await openPage(p, ctx); info.how = info.stale ? 'new chat (old one went stale)' : 'new chat (loaded page)';
      step('Page loaded', true, 'final URL: ' + page.url() + ' — title: ' + await page.title().catch(() => ''));
      if (p.cookieList && /login|signin|sign-in|auth/i.test(page.url())) {
        step('Login wall?', false, 'Redirected to a login page — giving the site a moment to restore the saved login');
        // some sites bounce to their login page first and restore the login a few seconds later (a bot check runs in between): wait, reload once, then give up
        const waitOut = async ms => { for (let t = 0; t < ms && LOGIN_URL.test(page.url()); t += 1000) await page.waitForTimeout(1000); };
        await waitOut(20000);
        if (LOGIN_URL.test(page.url())) { try { await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch {} await waitOut(20000); }
        if (LOGIN_URL.test(page.url())) { loginWall = true; for (const l of await diagnose(p, ctx, page)) step('Session check', false, l); }
        else step('Session restored', true, page.url());
      }
    }
    if (ckey && (!warm || restored)) { convs.set(ckey, { page, pid: p.id, last: Date.now() }); }
    keep = !!ckey;
    const sel = inputSel(p), box = page.locator(sel).filter({ visible: true }).first(); // first VISIBLE match (the first one in the page can be a hidden element)
    try { await box.waitFor({ state: 'visible', timeout: BOX_WAIT }); } catch (e) { e.message += '\nEditable elements on the page: ' + await diag(page); throw e; }
    if (!warm || restored) await settle(page, restored ? 8000 : 6000); // let the page finish loading its chat history BEFORE we measure it, or old messages look like a "new reply" (miniapps.ai returned its whole history)
    await shot(warm ? '1. Open chat' : '1. Page ready');
    selInfo = await box.evaluate(e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className == 'string' ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '') + (e.placeholder ? ' placeholder="' + e.placeholder + '"' : ''));
    step('Text box found', true, `using ${selInfo}`);
    if (!cl(p.inputSel) && /placeholder="[^"]*(e-?mail|password|phone|verification|sign in|log in|username)/i.test(selInfo)) { step('Login wall', false, 'the page is asking for a login, not a chat message'); throw new Error('This site is showing a login form (the box it found is ' + (selInfo.match(/placeholder="([^"]*)"/) || [, 'a login field'])[1] + '), so it needs you to log in again. Use "Log in" on this provider to save a logged-in session.'); }
    if (info && info.files && info.files.length) { // files the user attached in the app: put them in the site's own upload input before typing
      try {
        const fi = page.locator('input[type="file"]');
        if (!(await fi.count())) throw new Error('no upload button found');
        await fi.last().setInputFiles(info.files.map(f => ({ name: String(f.name).replace(/[^\w.\- ]/g, '_').slice(0, 80), mimeType: f.type || 'application/octet-stream', buffer: Buffer.from(String(f.b64), 'base64') })), { timeout: 15000 });
        step('Files attached', true, info.files.map(f => f.name).join(', '));
        await page.waitForTimeout(Math.min(15000, 3500 + Math.round(info.files.reduce((n, f) => n + String(f.b64 || '').length * 0.75, 0) / 150000) * 1000)); // bigger pictures need longer to upload before sending
      } catch (e) { throw new Error("This site's chat box did not accept the file through the relay (" + String(e.message).split('\n')[0] + '). Try a different site or send text only.'); }
    }
    const text = warm ? lastMsg : full;
    let rsel = cl(p.responseSel), hinted = false;
    if (!rsel) { try { rsel = HINTS[new URL(p.url).hostname] || ''; hinted = !!rsel; } catch {} }
    const peek = s => page.evaluate(mdPeek, s).catch(() => null);
    let n0 = 0, prev0 = ''; if (rsel) { const r0 = await peek(rsel); if (r0) { n0 = r0.n; prev0 = r0.t.trim(); } }
    const before = await page.evaluate(() => document.body.innerText);
    let footer = null, footerTries = 0; // the page's static footer, measured once our message shows up
    await box.click(); // some pages (Qwen) hand the cursor to another field, like the sidebar search, right after the click: make sure the cursor is really in our box before typing
    const focused = () => box.evaluate(e => { const a = document.activeElement; return !!a && (e === a || e.contains(a) || a.contains(e)); }).catch(() => true);
    for (let i = 0; i < 3 && !(await focused()); i++) { await page.waitForTimeout(600); await box.click({ force: true }).catch(() => {}); await box.focus().catch(() => {}); }
    if (!(await focused())) step('Cursor not in the text box', false, 'typing anyway; the page may have kept the cursor elsewhere');
    await page.keyboard.insertText(text); await page.waitForTimeout(250);
    step('Message typed', true, `${text.length} chars` + (warm && text !== full ? ' (conversation continues, history not resent)' : ''));
    await shot('2. Message typed');
    const sendSel = cl(p.sendSel); let sent = false;
    if (sendSel) { try { await page.click(sendSel, { timeout: 4000 }); sent = true; } catch (e) { step('Send button selector unusable — pressing Enter instead', false, e.message.split('\n')[0]); } }
    if (!sent) await page.keyboard.press('Enter');
    step('Message sent', true, sent ? 'clicked ' + sendSel : 'pressed Enter');
    let src = 'auto-detect (new page text)'; const site = siteOf(p); let busyNow = false;
    const read = async () => {
      if (rsel) {
        const r = await peek(rsel); // one quick look at the page (the old locator call could freeze for 30s while DeepSeek re-rendered)
        if (r && (r.n > n0 || (r.n > 0 && r.t.trim() && r.t.trim() !== prev0))) { src = 'selector ' + rsel; return r.t.trim(); } // new box appeared, OR the last box now holds different text (long chats drop old boxes, so the count never grows)
        if (!hinted || Date.now() - t1 < 25000) return ''; // known reply container did not grow yet: keep waiting (the AI may be thinking). Only after 25s fall back to reading the new page text. Falling back at once is what returned the sidebar's "New chat" as the reply
      }
      src = 'auto-detect (new page text)';
      raw = await page.evaluate(() => document.body.innerText);
      if (footer === null && ++footerTries <= 12) footer = footerOf(before, raw, text);
      const lines0 = newLines(before, raw, text, footer);
      busyNow = !!(site.busy && lines0.some(l => site.busy.test(l.trim())));
      let lines = tidy(lines0);
      if (site.after) { let k = -1; lines.forEach((l, i) => { if (site.after.test(l.trim())) k = i; }); if (k >= 0) lines = lines.slice(k + 1); } // keep only what comes after the site's "answer starts here" marker
      return lines.filter(l => !(site.busy && site.busy.test(l.trim())) && !(site.strip && site.strip.test(l.trim()))).join('\n').replace(/^\s*\n/, '').trimEnd();
    };
    let last = '', lastChange = Date.now(), result = '', contClicks = 0; const t1 = Date.now();
    const maxMs = (+process.env.REPLY_TIMEOUT_SEC * 1000) || site.waitMs || 120000;
    // long replies (an app's code can take minutes) are never cut off while the text is still growing: the limit only bites once the site has gone quiet
    while (Date.now() - t1 < maxMs || (last && Date.now() - lastChange < 25000 && Date.now() - t1 < 900000)) {
      if (info.aborted) throw new Error('Cancelled by the app');
      await page.waitForTimeout(400);
      const cur = await read().catch(() => '');
      if (cur !== last) { last = cur; lastChange = Date.now(); if (info.onText && cur && !busyNow) { try { info.onText(cur); } catch {} } }
      else if (cur && !busyNow) {
        const unfinished = /<!doctype html|<html[\s>]/i.test(cur) && !/<\/html>/i.test(cur), openFence = (cur.match(/```/g) || []).length % 2;
        // an unclosed code block, or an HTML file with no </html> yet, means the AI is probably still writing: wait longer before calling it finished
        if (Date.now() - lastChange >= ((openFence || unfinished) ? Math.max(STABLE_MS, 9000) : STABLE_MS)) {
          if (unfinished && contClicks < 4 && await clickContinue(page)) { contClicks++; lastChange = Date.now(); step('Clicked the site\'s Continue button (its reply was cut off)', true, 'attempt ' + contClicks); continue; }
          result = cur; break;
        }
      }
    }
    if (!result && isDS(p)) { const rec = await dsRecover(page, text); if (rec && rec.length >= (last || '').length) { result = rec; src = 'DeepSeek chat history (the page missed it)'; step('Recovered the reply from DeepSeek history', true, rec.length + ' chars'); } }
    if (!result && last) result = last;
    if (!result) throw new Error('Timed out waiting for reply (' + (busyNow ? 'the site still showed a busy/thinking state' : 'no new text appeared') + '). Page text at the end: ' + String(raw || '(none read)').replace(/\s+/g, ' ').slice(-600));
    if (info.onText) { try { info.onText(result); } catch {} }
    step('Reply detected', true, `${result.length} chars via ${src}, took ${((Date.now() - t1) / 1000).toFixed(1)}s`);
    if (ckey) { // remember which chat this is so it survives restarts / idle closes
      let u = page.url(); if (!warm) for (let i = 0; i < 25 && !isChatUrl(p, u); i++) { await page.waitForTimeout(400); u = page.url(); }
      if (isChatUrl(p, u) && store.get(ckey) !== u) store.set(ckey, u); else if (store.touch) store.touch(ckey);
    }
    await shot('3. Reply received');
    ok = true;
    return dbg ? { ok: true, text: result, raw: raw.slice(-4000), selector: selInfo, trace, shots } : result;
  } catch (e) {
    if (warm && retry && !info.aborted) { // the kept page went stale: drop the page and retry once by reopening the SAME saved chat (a new chat with full history only if none is saved)
      convs.delete(ckey); keep = false; info.stale = true;
      if (page) await page.close().catch(() => {});
      return doAsk(p, prompt, dbg, conv, false, info);
    }
    // a failed request never forgets the saved chat any more (that is what opened a fresh chat on the site after every hiccup); only revoking the key or "New chat" does
    if (page) { const chal = await page.evaluate(() => /verify(ing)? (you are )?human|just a moment|checking your browser|captcha/i.test(document.body.innerText)).catch(() => false);
      if (chal || /__cf_chl|challenge/i.test(page.url())) step('Human verification detected', false, 'Open Live view on this provider, complete the check yourself, then Save session'); }
    if (loginWall) { step('Underlying error', false, e.message); e = new Error('Not logged in: the site sent us to its login page, so its popup blocks the chat box. Use "Log in" on this provider, sign in fully, save the session, then test again.'); }
    step('Failed', false, e.message);
    await shot('Failure state');
    if (ckey) { convs.delete(ckey); keep = false; }
    if (dbg) return { ok: false, error: e.message, raw: raw.slice(-4000), selector: selInfo, trace, shots };
    throw e;
  } finally {
    if (page && !keep) await page.close().catch(() => {});
    if (ok && (!conv || siteOf(p).fresh) && (process.env.PREWARM === '1' || siteOf(p).prewarm)) prewarm(p); // spare pages cost ~150MB each; off by default so the free 512MB instance does not run out of memory
  }
}

// ---------- live view (human completes captcha / login) ----------
const live = new Map();
const normCookies = (list, url) => list.map(c => { const o = { name: c.name, value: String(c.value), path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (c.domain) o.domain = c.domain; else o.url = url;
  const e = c.expirationDate || c.expires; if (e && e > 0) o.expires = Math.floor(e);
  const ss = String(c.sameSite || '').toLowerCase(); if (ss === 'no_restriction' || ss === 'none') o.sameSite = 'None'; else if (ss === 'lax') o.sameSite = 'Lax'; else if (ss === 'strict') o.sameSite = 'Strict';
  return o; });
const touch = (sid, s) => { clearTimeout(s.timer); s.timer = setTimeout(() => liveClose(sid), 10 * 60 * 1000); };
async function liveStart(p, owner) {
  for (const [k, v] of live) if (v.owner === owner) await liveClose(k);
  await dropProvider(p.id).catch(() => {}); // free RAM on the small server; saved chats reopen from their URL later
  const opts = { userAgent: p.ua || UA, viewport: { width: LW, height: LH } };
  if (p.cookieList && !Array.isArray(p.cookieList)) opts.storageState = p.cookieList;
  const ctx = await (await getBrowser()).newContext(opts);
  if (Array.isArray(p.cookieList)) await ctx.addCookies(normCookies(p.cookieList, p.url)).catch(() => {});
  const page = await ctx.newPage();
  page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  const sid = crypto.randomBytes(8).toString('hex'), s = { ctx, page, owner };
  touch(sid, s); live.set(sid, s); return sid;
}
function liveGet(sid, owner) { const s = live.get(sid); if (!s || s.owner !== owner) throw new Error('Live session ended'); touch(sid, s); return s; }
const LW = 1024, LH = 640;
const CAST = { low: { quality: 35, maxWidth: 720, maxHeight: 450, everyNthFrame: 2 }, high: { quality: 60, maxWidth: 1024, maxHeight: 640 } };
const clamp = (v, m) => Math.max(0, Math.min(m, +v || 0));
async function liveAttach(sid, owner, ws) {
  const s = liveGet(sid, owner), { page, ctx } = s;
  const send = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
  const cdp = await ctx.newCDPSession(page);
  cdp.on('Page.screencastFrame', f => {
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    if (ws.readyState === 1 && ws.bufferedAmount < 250000) ws.send(Buffer.from(f.data, 'base64')); // drop frames when the link is slow
  });
  let curQ = '';
  const cast = async q => { q = q === 'high' ? 'high' : 'low'; if (q === curQ) return; curQ = q;
    await cdp.send('Page.stopScreencast').catch(() => {});
    await cdp.send('Page.startScreencast', { format: 'jpeg', everyNthFrame: 1, ...CAST[q] }); };
  await cast('low');
  const onNav = fr => { if (fr === page.mainFrame()) send({ t: 'url', url: page.url() }); };
  page.on('framenavigated', onNav); send({ t: 'url', url: page.url() });
  let btn = 0, kq = Promise.resolve();
  const mouse = (type, d, button, buttons, extra) => cdp.send('Input.dispatchMouseEvent', { type, x: clamp(d.x, LW), y: clamp(d.y, LH), button, buttons, ...extra }).catch(() => {});
  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    touch(sid, s);
    const bn = d.b === 2 ? 'right' : 'left';
    if (d.t === 'move') mouse('mouseMoved', d, btn ? (btn === 2 ? 'right' : 'left') : 'none', btn);
    else if (d.t === 'down') { btn = d.b === 2 ? 2 : 1; mouse('mousePressed', d, bn, btn, { clickCount: 1 }); }
    else if (d.t === 'up') { mouse('mouseReleased', d, bn, 0, { clickCount: 1 }); btn = 0; }
    else if (d.t === 'wheel') mouse('mouseWheel', d, 'none', btn, { deltaX: Math.max(-1500, Math.min(1500, +d.dx || 0)), deltaY: Math.max(-1500, Math.min(1500, +d.dy || 0)) });
    else if (d.t === 'quality') cast(d.q).catch(() => {});
    else kq = kq.then(() => handle(page, d)).catch(() => {});
  });
  ws.on('close', () => { page.off('framenavigated', onNav); cdp.send('Page.stopScreencast').catch(() => {}); cdp.detach().catch(() => {}); });
}
async function handle(page, d) {
  if (d.t === 'text') await page.keyboard.type(String(d.text).slice(0, 2000), { delay: 8 });
  else if (d.t === 'key') await page.keyboard.press(String(d.key).slice(0, 20));
  else if (d.t === 'nav') { let u = String(d.url || '').trim(); if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u; if (u) page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {}); }
  else if (d.t === 'back') await page.goBack({ timeout: 15000 }).catch(() => {});
  else if (d.t === 'reload') page.reload({ timeout: 45000 }).catch(() => {});
}
async function liveSave(sid, owner) { const s = liveGet(sid, owner), url = s.page.url(), st = await s.ctx.storageState({ indexedDB: true }); Object.defineProperty(st, 'url', { value: url, enumerable: false }); await liveClose(sid); return st; } // st.url = where the live page was when saved (not stored)
async function liveClose(sid) { const s = live.get(sid); if (!s) return; clearTimeout(s.timer); live.delete(sid); await s.ctx.close().catch(() => {}); }
module.exports = { _extract: { newLines, footerOf, blockEnd, posDiff, dropFooter },  dsList, dsMessages, dsDelete, isDS, sessionInfo, ask, forget, deleteChat, hasChat: k => !!(store.get(k) || convs.has(k)), setStore: s => { store = s; }, liveStart, liveAttach, liveSave, liveClose, liveOwns: (sid, o) => live.get(sid)?.owner === o };

