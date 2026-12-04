// Leitor EPUB: the reader. Talks to the Windows host (LeitorEPUB.exe) through chrome.webview messages "cmd|arg|arg".
// The host serves the open book's zip entries at /book/<token>/<path>, so chapters load as real same-origin pages.
//
// Two ways to read (Aparência > Leitura):
//   pages  - one chapter in an iframe, laid out in CSS columns and paged by scrollLeft. A second, hidden iframe loads the
//            next chapter and swaps in only when it is laid out, so the page never goes blank.
//   scroll - the whole book in one scrolling column, like a PDF: one iframe per chapter, each as tall as its text, inside
//            #flow. Chapters near the view load ahead, far ones unload; until a chapter is measured its height is an
//            estimate, and when the real height arrives above the view the scroll position is corrected so nothing moves.
// Positions are kept as { i: chapter, t: character offset of the first word on screen, f: fraction } so a place survives
// a mode switch, a new font size or a window resize.
'use strict';

const ORIGIN = location.origin + '/';
const $ = (s, r = document) => r.querySelector(s);
const native = window.chrome && window.chrome.webview;
const send = (...parts) => native && native.postMessage(parts.join('|'));

// ---------------------------------------------------------------- settings and storage

// flow: 'paged' or 'scroll'. uiScale: 'auto' or a zoom factor the host applies to the whole window.
const DEFAULTS = { theme: 'light', fontScale: 100, font: 'original', lineHeight: '0', margin: 'm', columns: 'auto', align: 'original', flow: 'paged', uiScale: 'auto' };
const store = {
  get(k, d) { try { const v = localStorage.getItem('leitor.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('leitor.' + k, JSON.stringify(v)); } catch {} },
  del(k) { localStorage.removeItem('leitor.' + k); },
};
const S = Object.assign({}, DEFAULTS, store.get('settings', {}));
const saveSettings = () => store.set('settings', S);

const FONTS = {
  sitka: "'Sitka Text', Georgia, serif",
  georgia: "Georgia, 'Times New Roman', serif",
  palatino: "'Palatino Linotype', Palatino, 'Book Antiqua', serif",
  sans: "'Segoe UI', 'Helvetica Neue', Arial, sans-serif",
};
const THEMES = {
  light: { paper: '#fcfcfa', ink: '#1f2429', link: '#2f4b8f' },
  sepia: { paper: '#f4ead8', ink: '#3a2e22', link: '#7a4a1c' },
  dark: { paper: '#1a1c20', ink: '#c8cbd0', link: '#93aee6' },
};

// ---------------------------------------------------------------- state

let book = null;          // { token, path, base, title, author, spine:[{url,key,size,start,end}], toc, flatToc, fixed, coverUrl }
let cur = { i: 0, screen: 0, screens: 1 };
let geo = null;           // layout geometry
let history_ = [];        // places to return to after following a link
let frame = $('#page');            // pages mode: the frame being shown or prepared
let spareFrame = $('#page2');
let visibleFrame = frame;
const flowBox = $('#flow');
let flow = null;          // scroll mode: { sections:[{i, el, frame, h, bytes, measured, ready}], io }
const frameDoc = () => frame.contentDocument;

// ---------------------------------------------------------------- host messages

if (native) native.addEventListener('message', e => onHost(String(e.data)));
function onHost(msg) {
  const [cmd, ...a] = msg.split('|');
  if (cmd === 'book') openBook(+a[0], a.slice(1).join('|'));
  else if (cmd === 'nobook') showLibrary();
  else if (cmd === 'error') toast(a.join('|'));
  else if (cmd === 'missing') { forgetRecent(a.join('|')); toast('O arquivo não está mais em ' + a.join('|') + '. Ele saiu da lista.'); renderRecent(); }
  else if (cmd === 'fullscreen') document.body.classList.toggle('fullscreen', a[0] === '1');
}

// ---------------------------------------------------------------- utilities

function toast(text, ms = 4200) {
  const t = $('#toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}
async function fetchText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(r.status + ' ' + url);
  return r.text();
}
async function fetchDoc(url, type = 'application/xml') {
  const text = await fetchText(url);
  let doc = new DOMParser().parseFromString(text, type);
  if (doc.getElementsByTagName('parsererror').length && type !== 'text/html') doc = new DOMParser().parseFromString(text, 'text/html');
  return doc;
}
const byTag = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));
const firstTag = (root, name) => byTag(root, name)[0] || null;
const stripHash = u => u.split('#')[0];
const urlOf = doc => stripHash(doc.URL).split('?')[0];
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
// 1:1 character folding (case and accents) so search offsets stay valid
const fold = s => { let o = ''; for (const ch of s) { const f = ch.normalize('NFD')[0].toLowerCase(); o += f.length === ch.length ? f : ch; } return o; };
const epubType = el => (el.getAttributeNS && el.getAttributeNS('http://www.idpf.org/2007/ops', 'type')) || el.getAttribute('epub:type') || '';
const smooth = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

// text nodes of a chapter, the same sequence for every copy of the same file
function textNodes(doc) {
  const out = [];
  if (!doc || !doc.body) return out;
  const end = doc.getElementById('leitor-end');
  const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, { acceptNode: n => (/^(script|style)$/i.test(n.parentNode.nodeName) || (end && end.contains(n)) ? 2 : 1) });
  let n;
  while ((n = w.nextNode())) out.push(n);
  return out;
}
function textOffsetOf(doc, node, off) {
  let n = 0;
  for (const t of textNodes(doc)) { if (t === node) return n + off; n += t.data.length; }
  return null;
}
function rangeAtTextOffset(doc, off) {
  let n = 0;
  for (const t of textNodes(doc)) {
    if (n + t.data.length > off) {
      const r = doc.createRange();
      const k = off - n;
      r.setStart(t, k); r.setEnd(t, Math.min(t.data.length, k + 1));
      return r;
    }
    n += t.data.length;
  }
  return null;
}
const firstRect = r => (r && (r.getClientRects()[0] || (r.startContainer.parentElement && r.startContainer.parentElement.getBoundingClientRect()))) || null;

// ---------------------------------------------------------------- opening a book

async function openBook(token, path) {
  const base = ORIGIN + 'book/' + token + '/';
  showLoading(true);
  try {
    const sizes = await fetch(ORIGIN + 'meta/' + token + '/sizes.json').then(r => r.json()).catch(() => ({}));
    const container = await fetchDoc(base + 'META-INF/container.xml');
    const rootfile = firstTag(container, 'rootfile');
    if (!rootfile) throw new Error('META-INF/container.xml não indica o arquivo OPF.');
    const opfUrl = new URL(rootfile.getAttribute('full-path').split('/').map(encodeURIComponent).join('/'), base).href;
    const opf = await fetchDoc(opfUrl);
    const keyOf = url => decodeURIComponent(new URL(url).pathname).slice(('/book/' + token + '/').length);

    const dc = n => byTag(opf, n).map(e => e.textContent.trim()).filter(Boolean);
    const title = dc('title')[0] || path.split(/[\\/]/).pop().replace(/\.epub$/i, '');
    const author = dc('creator').slice(0, 3).join(', ');

    const manifest = {};
    for (const it of byTag(opf, 'item')) {
      const url = new URL(it.getAttribute('href'), opfUrl).href;
      manifest[it.getAttribute('id')] = { id: it.getAttribute('id'), url, type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' };
    }
    const spineEl = firstTag(opf, 'spine');
    const spine = [];
    for (const ref of byTag(opf, 'itemref')) {
      const it = manifest[ref.getAttribute('idref')];
      if (!it) continue;
      const key = keyOf(it.url);
      spine.push({ id: it.id, url: stripHash(it.url), key, size: Math.max(sizes[key] || 2000, 400), linear: ref.getAttribute('linear') !== 'no' });
    }
    if (!spine.length) throw new Error('O livro não tem capítulos na espinha (spine).');

    const metas = byTag(opf, 'meta');
    const fixed = metas.some(m => m.getAttribute('property') === 'rendition:layout' && m.textContent.trim() === 'pre-paginated');
    const coverMeta = metas.find(m => m.getAttribute('name') === 'cover');
    const coverItem = Object.values(manifest).find(m => /\bcover-image\b/.test(m.props)) || (coverMeta && manifest[coverMeta.getAttribute('content')]);

    // table of contents: EPUB 3 nav, else EPUB 2 NCX
    let toc = [];
    try {
      const nav = Object.values(manifest).find(m => /\bnav\b/.test(m.props));
      const ncx = (spineEl && manifest[spineEl.getAttribute('toc')]) || Object.values(manifest).find(m => m.type === 'application/x-dtbncx+xml');
      if (nav) toc = parseNav(await fetchDoc(nav.url, 'application/xhtml+xml'), nav.url);
      if (!toc.length && ncx) toc = parseNcx(await fetchDoc(ncx.url), ncx.url);
    } catch (e) { console.warn('toc', e); }
    const indexOfUrl = u => spine.findIndex(s => s.url === stripHash(u));
    const mapToc = list => list.forEach(t => { t.i = indexOfUrl(t.href); t.hash = t.href.split('#')[1] || ''; mapToc(t.children); });
    mapToc(toc);
    if (!toc.length) toc = spine.map((s, i) => ({ label: 'Seção ' + (i + 1), href: s.url, i, hash: '', children: [] }));

    const total = spine.reduce((a, s) => a + s.size, 0);
    let acc = 0;
    for (const s of spine) { s.start = acc / total; acc += s.size; s.end = acc / total; }

    book = { token, path, base, title, author, spine, toc, fixed, flatToc: flatten(toc), coverUrl: coverItem && coverItem.url };
    cur = { i: -1, screen: 0, screens: 1 };
    history_ = [];
    $('#back-chip').hidden = true;
    document.title = title + ' – Leitor EPUB';
    $('#book-title').textContent = title;
    $('#book-author').textContent = author;
    document.body.classList.toggle('fixed', fixed);
    showReader();
    renderToc();
    renderTicks();
    $('#search-results').innerHTML = ''; $('#search-status').textContent = ''; $('#search-input').value = '';

    showMode();
    if (isScroll()) buildFlow(); else dropFlow();
    const pos = store.get('pos:' + path, null);
    const at = pos && pos.i < spine.length ? pos : { i: 0, f: 0 };
    await goTo(at.i, { text: at.t, fraction: at.f || 0 });
    rememberRecent();
    makeCoverThumb();
  } catch (e) {
    console.error(e);
    showLoading(false);
    toast('Não foi possível ler este livro: ' + e.message, 8000);
    if (!book) showLibrary();
  }
}

function parseNav(doc, navUrl) {
  const navs = byTag(doc, 'nav');
  const nav = navs.find(n => /\btoc\b/.test(epubType(n))) || navs[0];
  if (!nav) return [];
  const walk = ol => Array.from(ol.children).filter(li => li.localName === 'li').map(li => {
    const a = Array.from(li.children).find(c => c.localName === 'a' || c.localName === 'span');
    const sub = Array.from(li.children).find(c => c.localName === 'ol');
    const href = a && a.getAttribute('href');
    return { label: (a ? a.textContent : li.textContent).replace(/\s+/g, ' ').trim(), href: href ? new URL(href, navUrl).href : '', children: sub ? walk(sub) : [] };
  });
  const ol = Array.from(nav.children).find(c => c.localName === 'ol');
  return ol ? walk(ol) : [];
}

function parseNcx(doc, ncxUrl) {
  const walk = parent => Array.from(parent.children).filter(c => c.localName === 'navPoint').map(np => {
    const label = firstTag(np, 'text');
    const content = Array.from(np.children).find(c => c.localName === 'content');
    return {
      label: label ? label.textContent.replace(/\s+/g, ' ').trim() : '',
      href: content ? new URL(content.getAttribute('src'), ncxUrl).href : '',
      children: walk(np),
    };
  });
  const map = firstTag(doc, 'navMap');
  return map ? walk(map) : [];
}

function flatten(list, depth = 0, out = []) {
  for (const t of list) { out.push(Object.assign(t, { depth })); flatten(t.children, depth + 1, out); }
  return out;
}

// ---------------------------------------------------------------- views

function showLibrary() {
  document.body.classList.add('no-book');
  $('#reader').hidden = true;
  $('#library').hidden = false;
  document.title = 'Leitor EPUB';
  renderRecent();
  $('#lib-open').focus();
}
function showReader() {
  document.body.classList.remove('no-book');
  $('#library').hidden = true;
  $('#reader').hidden = false;
}
function showLoading(on) { $('#loading').hidden = !on; }
const isScroll = () => S.flow === 'scroll' && !!book && !book.fixed;
function showMode() {
  const sc = isScroll();
  flowBox.hidden = !sc;
  $('#frame-wrap').hidden = sc;
  document.body.classList.toggle('flow-scroll', S.flow === 'scroll');
}

// ---------------------------------------------------------------- geometry and the book's CSS

function computeGeometry() {
  const stage = $('#stage');
  const scroll = isScroll();
  const W = scroll ? (flowBox.clientWidth || stage.clientWidth - 14) : stage.clientWidth;
  const H = stage.clientHeight;
  const small = W < 720;
  const m = small ? 18 : { s: 32, m: 56, l: 96 }[S.margin] || 56;   // side margin inside the page; the gutter is 2m
  const vpad = small ? 8 : 18;
  const g = 2 * m;
  const maxCol = Math.round(680 * Math.sqrt(S.fontScale / 100));   // keep lines readable on wide (4K) windows
  const fits = (n, minC) => (W - 2 * m - (n - 1) * g) / n >= minC;
  let n;
  if (scroll || small) n = 1;
  else if (S.columns === 'auto') n = fits(3, 0.8 * maxCol) ? 3 : fits(2, 0.72 * maxCol) ? 2 : 1;
  else n = +S.columns;
  let colW = Math.floor((W - 2 * m - (n - 1) * g) / n);
  colW = Math.max(160, Math.min(colW, maxCol));
  if (scroll) return { W, H, n: 1, m, g, colW, Fw: W, Fh: H, vpad, scroll: true, textLeft: Math.round((W - colW) / 2), step: Math.max(120, H - 56) };
  const Fw = n * colW + (n - 1) * g + 2 * m;
  return { W, H, n, m, g, colW, Fw, Fh: Math.max(200, H - 2 * vpad), vpad, scroll: false, textLeft: m };
}

function bookCss(G, i) {
  const th = THEMES[S.theme] || THEMES.light;
  const font = FONTS[S.font];
  const lh = +S.lineHeight;
  const last = book && i >= book.spine.length - 1;
  let css = G.scroll ? `
html { margin:0 !important; padding:0 !important; height:auto !important; min-height:0 !important; width:auto !important;
  overflow:hidden !important; background:transparent !important; font-size:${S.fontScale}% !important; -webkit-text-size-adjust:none; }
body { margin:0 auto !important; padding:${i === 0 ? G.vpad + 22 : 36}px ${G.m}px 0 !important; box-sizing:content-box !important;
  max-width:${G.colW}px !important; width:auto !important; height:auto !important; min-height:0 !important;
  columns:auto !important; overflow:visible !important; background:transparent !important; color:${th.ink}; }
img, video, canvas, svg { max-height:${G.H - 60}px !important; }
#leitor-end { display:block !important; margin:44px 0 0 !important; padding:0 0 ${last ? Math.round(G.H * 0.4) : 8}px !important;
  text-align:center !important; font:13px 'Segoe UI', sans-serif !important; color:${th.ink}99 !important; }
#leitor-end::before { content:"${last ? 'Fim do livro' : ''}"; display:block; ${last ? '' : `width:72px; height:1px; margin:0 auto; background:${th.ink}30;`} }
` : `
html { margin:0 !important; padding:0 !important; height:${G.Fh}px !important; width:${G.Fw}px !important; overflow:hidden !important;
  background:transparent !important; font-size:${S.fontScale}% !important; -webkit-text-size-adjust:none; }
body { margin:0 !important; padding:0 ${G.m}px !important; box-sizing:border-box !important;
  width:${G.Fw}px !important; height:${G.Fh}px !important; max-width:none !important; min-height:0 !important;
  column-width:${G.colW}px !important; column-gap:${G.g}px !important; column-fill:auto !important; column-count:auto !important;
  overflow:visible !important; background:transparent !important; color:${th.ink}; }
img, video, canvas, svg { max-height:${G.Fh - 4}px !important; }
#leitor-end { display:block !important; height:0 !important; margin:0 !important; padding:0 !important; }
`;
  css += `
img, video, canvas { max-width:100% !important; object-fit:contain; box-sizing:border-box; }
img { height:auto; }
svg { max-width:100% !important; }
figure, img, svg, table, pre, blockquote { break-inside:avoid; }
h1, h2, h3, h4, h5, h6 { break-after:avoid; }
p, li { orphans:2; widows:2; }
pre { white-space:pre-wrap !important; }
table { max-width:100%; }
a:link, a:visited { color:${th.link}; }
::selection { background:${S.theme === 'dark' ? 'rgba(147,174,230,.35)' : 'rgba(47,75,143,.22)'}; }
::highlight(leitor-search) { background:rgba(255,205,60,.6); color:inherit; }
`;
  if (S.theme !== 'light') {
    css += `body, body *:not(img):not(svg):not(svg *):not(video):not(#leitor-end) { color:${th.ink} !important; background-color:transparent !important; border-color:${th.ink}33 !important; }
body a[href], body a[href] * { color:${th.link} !important; }\n`;
    if (S.theme === 'dark') css += `img { filter:brightness(.88); }\n`;
  }
  if (font) css += `body, body p, body div, body span, body li, body blockquote, body td, body th, body dd, body dt, body em, body i, body b, body strong, body h1, body h2, body h3, body h4, body h5, body h6, body a { font-family:${font} !important; }\n`;
  if (lh) css += `body, body p, body li, body div, body blockquote, body dd { line-height:${lh} !important; }\n`;
  if (S.align === 'justify') css += `body p { text-align:justify !important; hyphens:auto; }\n`;
  if (S.align === 'left') css += `body p { text-align:left !important; hyphens:manual; }\n`;
  return css;
}

function styleDoc(doc, G, i) {
  if (!doc || !doc.documentElement) return;
  let st = doc.getElementById('leitor-style');
  if (!st) {
    st = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
    st.id = 'leitor-style';
    (doc.head || doc.documentElement).appendChild(st);
  }
  const css = bookCss(G, i);
  if (st.textContent !== css) st.textContent = css;
  if (doc.body && !doc.getElementById('leitor-end')) {
    const end = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
    end.id = 'leitor-end';
    doc.body.appendChild(end);
  }
}

// ================================================================ pages mode

function styleFrame() {
  const doc = frameDoc();
  if (!doc || !doc.documentElement) return;
  geo = computeGeometry();
  if (book.fixed) return styleFixed(doc);
  const wrap = frame.parentElement;
  wrap.style.paddingLeft = ''; wrap.style.justifyItems = '';
  frame.style.margin = '';
  frame.style.transform = '';
  frame.style.width = geo.Fw + 'px';
  frame.style.height = geo.Fh + 'px';
  frame.style.marginTop = geo.vpad + 'px';
  styleDoc(doc, geo, cur.i);
}

function styleFixed(doc) {
  // pre-paginated (fixed layout): one page per screen, scaled to fit
  let vw = 1000, vh = 1400;
  const vp = doc.querySelector('meta[name="viewport"]');
  if (vp) {
    const w = /width\s*=\s*(\d+)/.exec(vp.content), h = /height\s*=\s*(\d+)/.exec(vp.content);
    if (w) vw = +w[1]; if (h) vh = +h[1];
  } else {
    const svg = doc.querySelector('svg[viewBox]');
    if (svg) { const b = svg.viewBox.baseVal; if (b && b.width) { vw = b.width; vh = b.height; } }
  }
  const s = Math.min((geo.W - 40) / vw, (geo.H - 2 * geo.vpad) / vh);
  frame.style.width = vw + 'px';
  frame.style.height = vh + 'px';
  frame.style.transform = `scale(${s})`;
  frame.style.marginTop = '0';
  frame.parentElement.style.paddingLeft = Math.max(0, (geo.W - vw * s) / 2) + 'px';
  frame.parentElement.style.justifyItems = 'start';
  frame.style.marginBottom = -(vh * (1 - s)) + 'px';
  frame.style.marginRight = -(vw * (1 - s)) + 'px';
}

function countScreens() {
  if (book.fixed) return 1;
  const doc = frameDoc();
  const end = doc && doc.getElementById('leitor-end');
  if (!end) return 1;
  const x = end.getBoundingClientRect().left + doc.scrollingElement.scrollLeft;
  return Math.max(1, Math.floor((x - 1) / geo.Fw) + 1);
}

function showScreen(n) {
  cur.screen = clamp(n, 0, cur.screens - 1);
  const doc = frameDoc();
  if (doc && doc.scrollingElement && !book.fixed) doc.scrollingElement.scrollLeft = cur.screen * geo.Fw;
  updateProgress();
  savePosition();
}

function loadInto(f, i, asHtml) {
  return new Promise(resolve => {
    const seq = (f.seq = (f.seq || 0) + 1);
    const onLoad = async () => {
      f.removeEventListener('load', onLoad);
      if (seq !== f.seq) return resolve(false);
      const doc = f.contentDocument;
      // malformed XHTML: the browser shows a parser error page; re-load with the HTML parser
      if (!asHtml && doc && doc.getElementsByTagName('parsererror').length) return resolve(await loadInto(f, i, true));
      resolve(true);
    };
    f.addEventListener('load', onLoad);
    f.src = book.spine[i].url + (asHtml ? '?as=html' : '');
  });
}

async function waitForLayout(doc) {
  const imgs = Array.from(doc.images || []).filter(im => !im.complete);
  const wait = Promise.all(imgs.map(im => new Promise(r => { im.addEventListener('load', r, { once: true }); im.addEventListener('error', r, { once: true }); })));
  await Promise.race([Promise.all([wait, doc.fonts ? doc.fonts.ready : null]), new Promise(r => setTimeout(r, 1500))]);
  await nextFrame();
}

let goSeq = 0;
/** opts: { fraction, screen, atEnd, hash, search:{q, n}, text } */
async function goTo(i, opts = {}) {
  if (!book) return;
  i = clamp(i, 0, book.spine.length - 1);
  closeNote();
  if (isScroll()) return flowGoTo(i, opts);
  const seq = ++goSeq;
  const shown = visibleFrame.contentDocument;
  const same = i === cur.i && shown && shown.body && urlOf(shown) === book.spine[i].url;
  if (same) {
    frame = visibleFrame;
    styleFrame();
  } else {
    // prepare the chapter in the hidden frame; the page on screen stays until the new one is laid out
    if (frame === visibleFrame) { const t = frame; frame = spareFrame; spareFrame = t; }
    const ready = frame.contentDocument && frame.contentDocument.body && urlOf(frame.contentDocument) === book.spine[i].url;
    const blank = !(shown && shown.body && shown.URL !== 'about:blank');
    if (blank) showLoading(true);
    if (!ready) {
      const ok = await loadInto(frame, i);
      if (!ok || seq !== goSeq) return;
    }
    cur.i = i;
    styleFrame();
    wireDoc(frameDoc());
    if (!ready) await waitForLayout(frameDoc());
    if (seq !== goSeq) return;
    styleFrame();
  }
  cur.i = i;
  cur.screens = countScreens();
  const doc = frameDoc();
  let rect = null;
  if (!opts.atEnd && opts.hash) rect = rectOfHash(opts.hash, doc);
  else if (!opts.atEnd && opts.search) rect = rectOfSearch(opts.search, doc);
  else if (!opts.atEnd && opts.text != null) rect = firstRect(rangeAtTextOffset(doc, opts.text));
  if (rect && !book.fixed) showScreen(clamp(screenOfRect(rect), 0, cur.screens - 1));
  else if (opts.atEnd) showScreen(cur.screens - 1);
  else if (opts.screen != null) showScreen(opts.screen);
  else showScreen(Math.round((opts.fraction || 0) * cur.screens));
  if (frame !== visibleFrame) {
    frame.classList.remove('back'); frame.removeAttribute('tabindex');
    visibleFrame.classList.add('back'); visibleFrame.setAttribute('tabindex', '-1');
    visibleFrame = frame;
  }
  showLoading(false);
  highlightToc();
}

function screenOfRect(r) {
  const doc = frameDoc();
  return Math.floor((r.left + doc.scrollingElement.scrollLeft) / geo.Fw);
}
function rectOfHash(hash, doc) {
  const id = decodeURIComponent(hash);
  const el = doc.getElementById(id) || doc.getElementsByName(id)[0];
  if (!el) return null;
  return el.getClientRects()[0] || el.getBoundingClientRect();
}

// ================================================================ scroll mode (the whole book in one column)

function dropFlow() {
  if (flow && flow.io) flow.io.disconnect();
  flow = null;
  flowBox.innerHTML = '';
}

function estimateRatio() {
  // px of height per byte of chapter file: learned from the chapters measured so far, else from the font and column
  const m = flow ? flow.sections.filter(s => s.measured && s.frame && s.bytes > 4000).map(s => s.h / s.bytes).sort((a, b) => a - b) : [];
  if (m.length) return m[m.length >> 1];
  const fontPx = 16 * S.fontScale / 100;
  const perLine = geo.colW / (fontPx * 0.47);
  return (fontPx * (+S.lineHeight || 1.45)) / perLine * 0.5;   // about half of an XHTML file is markup
}

function buildFlow() {
  dropFlow();
  geo = computeGeometry();
  flow = { sections: [], io: null };
  const ratio = estimateRatio();
  const frag = document.createDocumentFragment();
  book.spine.forEach((s, i) => {
    const el = document.createElement('section');
    el.className = 'ch';
    el.dataset.i = i;
    const h = Math.max(240, Math.round(s.size * ratio));
    el.style.height = h + 'px';
    frag.appendChild(el);
    flow.sections.push({ i, el, h, bytes: s.size, measured: false, frame: null, ready: null });
  });
  flowBox.appendChild(frag);
  const mine = flow;
  flow.io = new IntersectionObserver(entries => {
    if (flow !== mine) return;
    for (const en of entries) if (en.isIntersecting) ensureLoaded(+en.target.dataset.i);
  }, { root: flowBox, rootMargin: '150% 0px' });
  for (const s of flow.sections) flow.io.observe(s.el);
}

function ensureLoaded(i) {
  const sec = flow && flow.sections[i];
  if (!sec) return Promise.resolve();
  if (sec.ready) return sec.ready;
  const f = document.createElement('iframe');
  f.className = 'chf';
  f.title = 'Capítulo ' + (i + 1);
  f.style.height = sec.h + 'px';
  sec.frame = f;
  const mine = flow;
  sec.ready = new Promise(resolve => {
    let asHtml = false;
    f.addEventListener('load', async () => {
      const doc = f.contentDocument;
      if (flow !== mine || sec.frame !== f || !doc || doc.URL === 'about:blank') return resolve();
      if (!asHtml && doc.getElementsByTagName('parsererror').length) { asHtml = true; f.src = book.spine[i].url + '?as=html'; return; }
      styleDoc(doc, geo, i);
      wireDoc(doc);
      measure(sec);
      try { new doc.defaultView.ResizeObserver(() => measure(sec)).observe(doc.body); } catch {}
      await waitForLayout(doc);
      measure(sec);
      resolve();
    });
  });
  f.src = book.spine[i].url;
  sec.el.appendChild(f);
  return sec.ready;
}

function measure(sec) {
  const doc = sec.frame && sec.frame.contentDocument;
  if (!doc || !doc.body) return;
  const end = doc.getElementById('leitor-end');
  const h = Math.ceil(end ? end.getBoundingClientRect().bottom : doc.documentElement.scrollHeight);
  sec.measured = true;
  setSectionHeight(sec, Math.max(40, h));
}

function setSectionHeight(sec, h) {
  const delta = h - sec.h;
  if (Math.abs(delta) < 1) return;
  // a chapter wholly above the view changed height: shift the scroll by the same amount so the text on screen stays put
  const above = sec.el.offsetTop + sec.h <= flowBox.scrollTop + 1;
  sec.h = h;
  sec.el.style.height = h + 'px';
  if (sec.frame) sec.frame.style.height = h + 'px';
  if (above) {
    flowBox.scrollTop += delta;
    if (scrollGoal) scrollGoal.top += delta;
  }
}

function unloadFar() {
  const top = flowBox.scrollTop, H = flowBox.clientHeight;
  for (const s of flow.sections) {
    if (!s.frame || Math.abs(s.i - cur.i) <= 2) continue;
    const y = s.el.offsetTop;
    if (y + s.h < top - 4 * H || y > top + 5 * H) {
      s.frame.remove();
      s.frame = null;
      s.ready = null;
    }
  }
}

function flowIndexAt(y) {
  // last section whose top is at or above y
  const secs = flow.sections;
  let lo = 0, hi = secs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (secs[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}

async function flowGoTo(i, opts = {}) {
  if (!flow) buildFlow();
  const seq = ++goSeq;
  const sec = flow.sections[i];
  await ensureLoaded(i);
  if (seq !== goSeq || !flow) return;
  const doc = sec.frame && sec.frame.contentDocument;
  let y = null;
  if (doc && doc.body && !opts.atEnd) {
    let r = null;
    if (opts.hash) r = rectOfHash(opts.hash, doc);
    else if (opts.search) r = rectOfSearch(opts.search, doc);
    else if (opts.text != null) r = firstRect(rangeAtTextOffset(doc, opts.text));
    if (r) y = sec.el.offsetTop + r.top - 24 - (opts.search ? flowBox.clientHeight * 0.3 : 0);
  }
  if (y == null) {
    if (opts.atEnd) y = sec.el.offsetTop + sec.h - flowBox.clientHeight + 24;
    else if (opts.screen) y = sec.el.offsetTop + opts.screen * geo.step;
    else y = sec.el.offsetTop + (opts.fraction || 0) * sec.h;
  }
  scrollGoal = null;
  flowBox.scrollTop = Math.max(0, Math.round(y));
  showLoading(false);
  onFlowScrollNow();
}

function onFlowScrollNow() {
  if (!flow) return;
  const prevI = cur.i;
  cur.i = flowIndexAt(flowBox.scrollTop + 48);
  if (cur.i !== prevI) highlightToc();
  if (!$('#note').hidden) closeNote();
  updateProgress();
  savePosition();
  unloadFar();
}
let flowRaf = 0;
flowBox.addEventListener('scroll', () => {
  if (flowRaf) return;
  flowRaf = requestAnimationFrame(() => { flowRaf = 0; onFlowScrollNow(); });
}, { passive: true });

// scroll mode: Page Down / Space move exactly one screen from where the previous press was going,
// even while its smooth scroll is still running
let scrollGoal = null;
function scrollPage(dir) {
  const max = flowBox.scrollHeight - flowBox.clientHeight;
  const base = scrollGoal && Date.now() < scrollGoal.until ? scrollGoal.top : flowBox.scrollTop;
  if (dir > 0 ? base >= max - 2 : base <= 1) return false;
  const top = clamp(base + dir * geo.step, 0, max);
  scrollGoal = { top, until: Date.now() + 700 };
  flowBox.scrollTo({ top, behavior: smooth() });
  return true;
}

// ================================================================ both modes

async function next() {
  if (!book) return;
  if (isScroll()) { if (!scrollPage(1)) toast('Fim do livro.'); return; }
  if (cur.screen < cur.screens - 1) return showScreen(cur.screen + 1);
  if (cur.i < book.spine.length - 1) return goTo(cur.i + 1, { screen: 0 });
  toast('Fim do livro.');
}
async function prev() {
  if (!book) return;
  if (isScroll()) { scrollPage(-1); return; }
  if (cur.screen > 0) return showScreen(cur.screen - 1);
  if (cur.i > 0) return goTo(cur.i - 1, { atEnd: true });
}

// where the reader is: chapter, character offset of the first word on screen, fraction of the chapter
function currentAnchor() {
  if (!book) return null;
  const a = { i: Math.max(0, cur.i), f: chapterFrac(), t: null };
  if (book.fixed || !geo) return a;
  let doc, before;
  if (isScroll() && flow) {
    const sec = flow.sections[a.i];
    doc = sec.frame && sec.frame.contentDocument;
    const viewTop = flowBox.scrollTop - sec.el.offsetTop;   // the chapter frame is not scrolled: its rects are its own coordinates
    before = r => r.bottom <= viewTop + 2;
  } else {
    doc = visibleFrame.contentDocument;
    before = r => r.right <= 1;                              // columns of earlier screens lie to the left of the view
  }
  if (doc && doc.body) a.t = firstVisibleOffset(doc, before);
  return a;
}

// character offset of the first character on screen. Text order is screen order in both modes, so this is a binary search:
// first over text nodes (by their last line box), then over the characters of the node found.
function firstVisibleOffset(doc, before) {
  const nodes = [];
  let acc = 0;
  for (const n of textNodes(doc)) { if (n.data.trim()) nodes.push([n, acc]); acc += n.data.length; }
  if (!nodes.length) return null;
  const range = doc.createRange();
  const lastRect = n => { range.selectNodeContents(n); const rs = range.getClientRects(); return rs[rs.length - 1]; };
  let lo = 0, hi = nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const r = lastRect(nodes[mid][0]);
    if (!r || before(r)) lo = mid + 1; else hi = mid;
  }
  const [node, start] = nodes[lo];
  let a = 0, b = node.data.length - 1;
  while (a < b) {
    const mid = (a + b) >> 1;
    range.setStart(node, mid); range.setEnd(node, mid + 1);
    const r = range.getClientRects()[0];
    if (!r || before(r)) a = mid + 1; else b = mid;
  }
  return start + a;
}

// fraction of the current chapter behind the reader (saved place) and read through the screen's end (progress line)
function chapterFrac() {
  if (isScroll() && flow && cur.i >= 0) { const s = flow.sections[cur.i]; return clamp((flowBox.scrollTop - s.el.offsetTop) / s.h, 0, 1); }
  return cur.screens > 0 ? cur.screen / cur.screens : 0;
}
function chapterSeen() {
  if (isScroll() && flow && cur.i >= 0) { const s = flow.sections[cur.i]; return clamp((flowBox.scrollTop + flowBox.clientHeight - s.el.offsetTop) / s.h, 0, 1); }
  return (cur.screen + 1) / Math.max(1, cur.screens);
}

// keep the reading place when the layout changes (window size, font, theme, pages <-> scroll)
async function relayout() {
  if (!book || cur.i < 0) return;
  const a = currentAnchor();
  if (isScroll()) {
    if (!flow) { buildFlow(); return goTo(a.i, { text: a.t, fraction: a.f }); }
    geo = computeGeometry();
    const ratio = estimateRatio();
    for (const s of flow.sections) {
      const doc = s.frame && s.frame.contentDocument;
      if (doc && doc.body) { styleDoc(doc, geo, s.i); measure(s); }
      else { s.measured = false; s.h = Math.max(240, Math.round(s.bytes * ratio)); s.el.style.height = s.h + 'px'; }
    }
  }
  await goTo(a.i, { text: a.t, fraction: a.f });
}

async function switchFlow(v) {
  const a = book && cur.i >= 0 ? currentAnchor() : null;
  S.flow = v;
  saveSettings();
  applySettingsUi();
  if (!book) return;
  showMode();
  if (isScroll()) {
    buildFlow();
    for (const f of [frame, spareFrame]) { f.seq = (f.seq || 0) + 1; f.src = 'about:blank'; }
  } else dropFlow();
  cur.i = -1;
  if (a) await goTo(a.i, { text: a.t, fraction: a.f });
}

// ---------------------------------------------------------------- the chapter documents' events

function wireDoc(doc) {
  if (!doc || doc.leitorWired) return;
  doc.leitorWired = true;
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('wheel', onWheel, { passive: false });
  doc.addEventListener('click', onFrameClick);
  doc.addEventListener('mousedown', () => { if (!$('#settings').hidden) toggleSettings(); });
  doc.addEventListener('dragover', onDragOver);
  doc.addEventListener('drop', onDrop);
  doc.addEventListener('dragleave', onDragLeave);
  if (!isScroll()) {
    // images that arrive late change the page count
    for (const im of Array.from(doc.images || [])) if (!im.complete) im.addEventListener('load', debounce(() => {
      if (!isScroll() && doc === frameDoc()) { cur.screens = countScreens(); updateProgress(); }
    }, 100));
  }
}

function onFrameClick(e) {
  const doc = e.target.ownerDocument || frameDoc();
  const a = e.target.closest && e.target.closest('a[href]');
  if (a) {
    e.preventDefault();
    const href = a.href && a.href.baseVal !== undefined ? new URL(a.href.baseVal, doc.URL).href : a.href;
    return followLink(href, a);
  }
  const sel = doc.getSelection();
  if (sel && !sel.isCollapsed) return;
  if (isScroll()) { document.body.classList.toggle('show-chrome'); return; }
  if (book.fixed) { const w = frame.getBoundingClientRect().width; return e.clientX * (w / frame.offsetWidth) < w / 3 ? prev() : next(); }
  const x = e.clientX;  // viewport of the iframe
  if (x < geo.Fw * 0.28) prev();
  else if (x > geo.Fw * 0.72) next();
  else document.body.classList.toggle('show-chrome');
}

async function followLink(href, a) {
  if (!href) return;
  if (!href.startsWith(ORIGIN)) return send('external', href);
  const url = stripHash(href).split('?')[0];
  const hash = href.split('#')[1] || '';
  const i = book.spine.findIndex(s => s.url === url);
  if (looksLikeNoteRef(a) && hash && await showNote(href, a)) return;
  if (i < 0) return toast('Este link aponta para um arquivo fora do livro.');
  pushHistory();
  await goTo(i, { hash });
}

function pushHistory() {
  const a = currentAnchor();
  if (!a) return;
  history_.push(a);
  if (history_.length > 30) history_.shift();
  $('#back-chip').hidden = false;
}
async function goBack() {
  const p = history_.pop();
  $('#back-chip').hidden = !history_.length;
  if (p) await goTo(p.i, { text: p.t, fraction: p.f });
}

// ---------------------------------------------------------------- footnotes

function looksLikeNoteRef(a) {
  if (!a) return false;
  const t = epubType(a) + ' ' + (a.getAttribute('role') || '');
  if (/noteref/.test(t)) return true;
  const text = a.textContent.trim();
  const view = a.ownerDocument.defaultView;
  const inSup = a.closest('sup') || (view && view.getComputedStyle(a).verticalAlign === 'super') || /super/i.test(a.parentElement && a.parentElement.className || '');
  return text.length > 0 && text.length <= 4 && (/^[\d*†‡§¶a-z]+$/i.test(text)) && (inSup || /^\d+$/.test(text));
}

async function showNote(href, a) {
  try {
    const url = stripHash(href).split('?')[0];
    const id = decodeURIComponent(href.split('#')[1]);
    const own = a.ownerDocument;
    const doc = url === urlOf(own) ? own : await fetchDoc(url, 'application/xhtml+xml');
    let el = doc.getElementById(id) || doc.querySelector(`[name="${CSS.escape(id)}"]`);
    if (!el) return false;
    // an anchor inside the note: show its whole paragraph / aside / list item
    const box = el.closest('aside, li, p, div[id], section[id]') || el;
    if (box.textContent.trim().length < 2) return false;
    const html = new XMLSerializer().serializeToString(box.cloneNode(true));
    $('#note-body').innerHTML = sanitize(html, url);
    const pop = $('#note');
    pop.hidden = false;
    const holder = own.defaultView.frameElement || frame;
    const fr = holder.getBoundingClientRect(), r = a.getBoundingClientRect();
    const scale = book.fixed ? fr.width / holder.offsetWidth : 1;
    const ax = fr.left + r.left * scale, ay = fr.top + r.bottom * scale;
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    pop.style.left = clamp(ax - pw / 2, 10, innerWidth - pw - 10) + 'px';
    pop.style.top = (ay + 10 + ph < innerHeight - 10 ? ay + 10 : Math.max(10, fr.top + r.top * scale - ph - 10)) + 'px';
    $('#note-go').onclick = async () => {
      closeNote();
      const i = book.spine.findIndex(s => s.url === url);
      if (i >= 0) { pushHistory(); await goTo(i, { hash: href.split('#')[1] }); }
    };
    return true;
  } catch (e) { console.warn('note', e); return false; }
}
function sanitize(html, baseUrl) {
  const d = new DOMParser().parseFromString('<div>' + html + '</div>', 'text/html');
  d.querySelectorAll('script, style, iframe, object, embed').forEach(n => n.remove());
  d.querySelectorAll('*').forEach(n => {
    for (const at of Array.from(n.attributes)) if (/^on/i.test(at.name) || at.name === 'style' || at.name === 'class' || at.name === 'id') n.removeAttribute(at.name);
    if (n.tagName === 'A') { n.removeAttribute('href'); }
    if (n.tagName === 'IMG' && n.getAttribute('src')) n.setAttribute('src', new URL(n.getAttribute('src'), baseUrl).href);
  });
  return d.body.firstChild.innerHTML;
}
function closeNote() { $('#note').hidden = true; }

// ---------------------------------------------------------------- progress, the spine, position memory

function overall() {
  if (!book || cur.i < 0) return 0;
  const s = book.spine[cur.i];
  return s.start + (s.end - s.start) * (geo ? chapterSeen() : 0);
}
function tocEntryFor(i) {
  let best = null;
  for (const t of book.flatToc) if (t.i >= 0 && t.i <= i && (!best || t.i >= best.i)) best = t;
  return best;
}
function updateProgress() {
  if (!book || cur.i < 0) return;
  const p = overall();
  const pct = Math.round(p * 100);
  if (!spineDrag) $('#spine-fill').style.width = (p * 100) + '%';
  $('#spine').setAttribute('aria-valuenow', pct);
  $('#percent').textContent = pct + '%';
  let left;
  if (isScroll() && flow) {
    const s = flow.sections[cur.i];
    left = Math.max(0, Math.ceil((s.el.offsetTop + s.h - 40 - (flowBox.scrollTop + flowBox.clientHeight)) / geo.step));
  } else left = cur.screens - cur.screen - 1;
  $('#page-count').textContent = book.fixed ? `Página ${cur.i + 1} de ${book.spine.length}`
    : (left === 0 ? 'Última página do capítulo' : `${left} ${left === 1 ? 'página' : 'páginas'} até o fim do capítulo`);
  const t = tocEntryFor(cur.i);
  $('#chapter-name').textContent = t ? t.label : '';
}
const savePosition = debounce(() => {
  if (!book || cur.i < 0) return;
  const a = currentAnchor();
  store.set('pos:' + book.path, { i: a.i, f: a.f, t: a.t });
  rememberRecent();
}, 400);

function renderTicks() {
  const box = $('#spine-ticks');
  box.innerHTML = '';
  const starts = new Set(book.flatToc.filter(t => t.depth === 0 && t.i > 0).map(t => t.i));
  book.spine.forEach((s, i) => {
    if (i === 0) return;
    const t = document.createElement('i');
    t.style.left = (s.start * 100) + '%';
    if (starts.has(i)) t.className = 'major';
    box.appendChild(t);
  });
}
function spinePos(e) {
  const r = $('#spine').getBoundingClientRect();
  return clamp((e.clientX - r.left) / r.width, 0, 0.99999);
}
function spineTarget(p) {
  const i = Math.max(0, book.spine.findIndex(s => p >= s.start && p < s.end));
  const s = book.spine[i];
  return { i, f: (p - s.start) / (s.end - s.start) };
}

// ---------------------------------------------------------------- table of contents

function renderToc() {
  const build = list => {
    const ol = document.createElement('ol');
    for (const t of list) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#';
      a.textContent = t.label || '(sem título)';
      a.onclick = e => { e.preventDefault(); closePanels(); if (t.i >= 0) { pushHistory(); goTo(t.i, { hash: t.hash }); } };
      t.el = a;
      li.appendChild(a);
      if (t.children.length) li.appendChild(build(t.children));
      ol.appendChild(li);
    }
    return ol;
  };
  const nav = $('#toc');
  nav.innerHTML = '';
  nav.appendChild(build(book.toc));
}
function highlightToc() {
  if (!book) return;
  const cur_ = tocEntryFor(cur.i);
  for (const t of book.flatToc) if (t.el) t.el.classList.toggle('current', t === cur_);
}

// ---------------------------------------------------------------- search

let searchSeq = 0;
async function runSearch(q) {
  const seq = ++searchSeq;
  const list = $('#search-results'), status = $('#search-status');
  list.innerHTML = '';
  q = q.trim();
  if (q.length < 2) { status.textContent = 'Digite pelo menos duas letras.'; return; }
  const fq = fold(q);
  let count = 0;
  status.textContent = 'Buscando…';
  for (let i = 0; i < book.spine.length; i++) {
    if (seq !== searchSeq) return;
    let text;
    try {
      const doc = await fetchDoc(book.spine[i].url, 'application/xhtml+xml');
      text = textOf(doc.body || doc.documentElement);
    } catch { continue; }
    const ft = fold(text);
    let pos = ft.indexOf(fq), n = 0;
    const entry = tocEntryFor(i);
    while (pos >= 0 && count < 500) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const a = Math.max(0, pos - 60), z = Math.min(text.length, pos + q.length + 80);
      b.innerHTML = `<span class="where">${esc(entry ? entry.label : 'Seção ' + (i + 1))}</span><span class="snip">${a > 0 ? '…' : ''}${esc(text.slice(a, pos))}<mark>${esc(text.slice(pos, pos + q.length))}</mark>${esc(text.slice(pos + q.length, z))}${z < text.length ? '…' : ''}</span>`;
      const target = { i, n, q };
      b.onclick = () => { pushHistory(); goTo(i, { search: target }); };
      li.appendChild(b); list.appendChild(li);
      count++; n++;
      pos = ft.indexOf(fq, pos + fq.length);
    }
    status.textContent = `${count} ${count === 1 ? 'resultado' : 'resultados'}${i < book.spine.length - 1 ? '…' : ''}`;
  }
  status.textContent = count ? `${count} ${count === 1 ? 'resultado' : 'resultados'}${count >= 500 ? ' (mostrando os 500 primeiros)' : ''}` : `Nenhum resultado para “${q}”.`;
}
// text of a document's body, the same way for a parsed copy and for the live page
function textOf(root) {
  const w = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: n => (/^(script|style)$/i.test(n.parentNode.nodeName) ? 2 : 1) });
  let s = '', n;
  while ((n = w.nextNode())) s += n.data;
  return s.replace(/\s/g, ' ');
}
function rectOfSearch({ q, n }, doc) {
  const nodes = [];
  let text = '';
  for (const x of textNodes(doc)) { nodes.push([x, text.length]); text += x.data; }
  if (!nodes.length) return null;
  const ft = fold(text.replace(/\s/g, ' ')), fq = fold(q);
  let pos = -1;
  for (let k = 0; k <= n; k++) { pos = ft.indexOf(fq, pos + 1); if (pos < 0) return null; }
  const at = off => { let lo = 0; for (let k = 0; k < nodes.length; k++) if (nodes[k][1] <= off) lo = k; return [nodes[lo][0], off - nodes[lo][1]]; };
  const range = doc.createRange();
  const [sn, so] = at(pos), [en, eo] = at(pos + q.length - 1);
  range.setStart(sn, so); range.setEnd(en, eo + 1);
  try {
    const win = doc.defaultView;
    if (win.Highlight && win.CSS.highlights) win.CSS.highlights.set('leitor-search', new win.Highlight(range));
  } catch {}
  return range.getClientRects()[0] || null;
}

// ---------------------------------------------------------------- recent books (the library)

function rememberRecent() {
  if (!book) return;
  const all = store.get('recent', []);
  const old = all.find(r => r.path.toLowerCase() === book.path.toLowerCase());
  const list = all.filter(r => r !== old);
  list.unshift({ path: book.path, title: book.title, author: book.author, progress: overall(), time: Date.now(), cover: (old && old.cover) || null });
  store.set('recent', list.slice(0, 30));
}
function forgetRecent(path) {
  store.set('recent', store.get('recent', []).filter(r => r.path.toLowerCase() !== path.toLowerCase()));
}
async function makeCoverThumb() {
  if (!book || !book.coverUrl) return;
  const list = store.get('recent', []);
  const it = list.find(r => r.path === book.path);
  if (!it || it.cover) return;
  try {
    const img = new Image();
    img.src = book.coverUrl;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 92; c.height = 136;
    const k = Math.max(c.width / img.naturalWidth, c.height / img.naturalHeight);
    const w = img.naturalWidth * k, h = img.naturalHeight * k;
    c.getContext('2d').drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
    it.cover = c.toDataURL('image/jpeg', 0.72);
    store.set('recent', list);
  } catch {}
}
function renderRecent() {
  const list = store.get('recent', []);
  $('#recent-wrap').hidden = !list.length;
  const ul = $('#recent');
  ul.innerHTML = '';
  const fmt = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'short' });
  for (const r of list) {
    const li = document.createElement('li');
    const pct = Math.round((r.progress || 0) * 100);
    li.innerHTML = `<button class="open-recent" type="button" title="${esc(r.path)}">
        <span class="cover"${r.cover ? ` style="background-image:url(${r.cover})"` : ''}></span>
        <span class="meta"><span class="t">${esc(r.title || r.path)}</span><span class="a">${esc(r.author || '')}</span>
        <span class="prog"><i><b style="width:${pct}%"></b></i>${pct}%, aberto em ${fmt.format(new Date(r.time))}</span></span>
      </button>
      <button class="forget icon" type="button" title="Tirar da lista" aria-label="Tirar ${esc(r.title || '')} da lista"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    li.querySelector('.open-recent').onclick = () => send('openpath', r.path);
    li.querySelector('.forget').onclick = () => { forgetRecent(r.path); renderRecent(); };
    ul.appendChild(li);
  }
}

// ---------------------------------------------------------------- panels and settings

function closePanels() {
  $('#toc-panel').hidden = true;
  $('#search-panel').hidden = true;
  $('#settings').hidden = true;
  $('#btn-settings').setAttribute('aria-expanded', 'false');
  closeNote();
}
function togglePanel(id) {
  const el = $(id);
  const open = el.hidden;
  closePanels();
  el.hidden = !open;
  if (open && id === '#toc-panel') { const c = $('#toc a.current'); if (c) c.scrollIntoView({ block: 'center' }); (c || $('#toc a')).focus(); }
  if (open && id === '#search-panel') { $('#search-input').focus(); $('#search-input').select(); }
}
function toggleSettings() {
  const el = $('#settings');
  const open = el.hidden;
  closePanels();
  el.hidden = !open;
  $('#btn-settings').setAttribute('aria-expanded', String(open));
}
function applySettingsUi() {
  document.body.classList.remove('theme-light', 'theme-sepia', 'theme-dark');
  document.body.classList.add('theme-' + S.theme);
  document.querySelectorAll('.seg').forEach(seg => {
    seg.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(String(S[seg.dataset.key]) === b.dataset.v)));
  });
  $('#font-size').textContent = S.fontScale + '%';
  document.body.classList.toggle('flow-scroll', S.flow === 'scroll');
}
function setSetting(k, v) {
  if (k === 'flow') { if (v !== S.flow) switchFlow(v); return; }
  S[k] = v;
  saveSettings();
  applySettingsUi();
  if (k === 'uiScale') return send('zoom', v);   // the host zooms the window; the resize that follows re-lays the page
  relayout();
}
function stepFont(d) { setSetting('fontScale', clamp(S.fontScale + d, 60, 300)); }

// ---------------------------------------------------------------- input

function onKey(e) {
  const inField = e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
  if (e.key === 'Escape') {
    if (!$('#note').hidden || !$('#settings').hidden || !$('#toc-panel').hidden || !$('#search-panel').hidden) { closePanels(); e.preventDefault(); return; }
    if (document.body.classList.contains('fullscreen')) { send('exitfullscreen'); return; }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); send('open'); return; }
  if (e.key === 'F11') { e.preventDefault(); send('fullscreen'); return; }
  if (!book || $('#reader').hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); togglePanel('#search-panel'); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); stepFont(10); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); stepFont(-10); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') { e.preventDefault(); setSetting('fontScale', 100); return; }
  if (inField) return;
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tocOpen = !$('#toc-panel').hidden;
  if (isScroll() && !tocOpen) {
    // like a PDF viewer: arrows nudge, Page Down / Space / → move one screen, Home / End go to the chapter's ends
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); flowBox.scrollBy({ top: e.key === 'ArrowDown' ? 64 : -64 }); return; }
    if (e.key === 'Home') { e.preventDefault(); goTo(cur.i, { fraction: 0 }); return; }
    if (e.key === 'End') { e.preventDefault(); goTo(cur.i, { atEnd: true }); return; }
  }
  switch (e.key) {
    case 'ArrowRight': case 'PageDown': case 'ArrowDown': case 'j': if (tocOpen) return; e.preventDefault(); next(); break;
    case ' ': if (tocOpen) return; e.preventDefault(); e.shiftKey ? prev() : next(); break;
    case 'ArrowLeft': case 'PageUp': case 'ArrowUp': case 'k': if (tocOpen) return; e.preventDefault(); prev(); break;
    case 'Home': e.preventDefault(); showScreen(0); break;
    case 'End': e.preventDefault(); showScreen(cur.screens - 1); break;
    case 'Backspace': if (history_.length) { e.preventDefault(); goBack(); } break;
    case 't': case 'T': togglePanel('#toc-panel'); break;
    case 'f': case 'F': send('fullscreen'); break;
  }
}

// pages mode: one page per wheel gesture. A gesture (a notch, a flick, a trackpad swipe with its inertia) is a run of
// wheel events without a 250 ms pause; a long continuous spin turns a page every 700 ms.
let wheelAcc = 0, wheelLast = 0, wheelFlip = 0, gestureFlipped = false;
function onWheel(e) {
  if (!book) return;
  if (e.ctrlKey) { e.preventDefault(); stepFont(e.deltaY < 0 ? 10 : -10); return; }
  if (isScroll()) return;   // native scrolling (the chapter frames pass the wheel up to the book's column)
  e.preventDefault();
  const now = Date.now();
  if (now - wheelLast > 250) { gestureFlipped = false; wheelAcc = 0; }
  wheelLast = now;
  if (gestureFlipped && now - wheelFlip < 700) return;
  wheelAcc += Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
  if (Math.abs(wheelAcc) >= 40) {
    wheelAcc > 0 ? next() : prev();
    wheelAcc = 0; wheelFlip = now; gestureFlipped = true;
  }
}

// drag and drop: the host receives the dropped file object and reads its path
function hasFiles(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'); }
function onDragOver(e) { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; document.body.classList.add('dragging'); }
function onDragLeave(e) { if (!e.relatedTarget) document.body.classList.remove('dragging'); }
function onDrop(e) {
  document.body.classList.remove('dragging');
  if (!hasFiles(e)) return;
  e.preventDefault();
  const files = e.dataTransfer.files;
  if (native && native.postMessageWithAdditionalObjects) native.postMessageWithAdditionalObjects('drop', files);
  else toast('Use “Abrir livro…” para escolher o arquivo.');
}

// ---------------------------------------------------------------- wiring

document.addEventListener('keydown', onKey);
document.addEventListener('dragover', onDragOver);
document.addEventListener('dragleave', onDragLeave);
document.addEventListener('drop', onDrop);
$('#stage').addEventListener('wheel', onWheel, { passive: false });
$('#lib-open').onclick = () => send('open');
$('#btn-library').onclick = () => { closePanels(); showLibrary(); };
$('#btn-toc').onclick = () => togglePanel('#toc-panel');
$('#btn-search').onclick = () => togglePanel('#search-panel');
$('#btn-settings').onclick = toggleSettings;
$('#btn-full').onclick = () => send('fullscreen');
$('#turn-prev').onclick = prev;
$('#turn-next').onclick = next;
$('#back-chip').onclick = goBack;
document.querySelectorAll('.panel .close').forEach(b => (b.onclick = closePanels));
$('#search-form').onsubmit = e => { e.preventDefault(); runSearch($('#search-input').value); };
$('#font-down').onclick = () => stepFont(-10);
$('#font-up').onclick = () => stepFont(10);
document.querySelectorAll('.seg').forEach(seg => seg.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (b) setSetting(seg.dataset.key, b.dataset.v);
}));
document.addEventListener('mousedown', e => {
  if (!$('#settings').hidden && !e.target.closest('#settings, #btn-settings')) { $('#settings').hidden = true; $('#btn-settings').setAttribute('aria-expanded', 'false'); }
  if (!$('#note').hidden && !e.target.closest('#note')) closeNote();
});

// the spine: hover to see the chapter; click, or drag and let go, to jump. In scroll mode the book follows the drag.
const spine = $('#spine'), hover = $('#spine-hover');
let spineDrag = null;
function spineHover(e) {
  const p = spinePos(e), t = spineTarget(p), entry = tocEntryFor(t.i);
  hover.hidden = false;
  hover.textContent = (entry ? entry.label : 'Seção ' + (t.i + 1)) + '  ' + Math.round(p * 100) + '%';
  hover.style.left = clamp(e.clientX - spine.getBoundingClientRect().left, 60, spine.clientWidth - 60) + 'px';
}
function spineFollow(e) {
  const p = spinePos(e);
  $('#spine-fill').style.width = (p * 100) + '%';
  if (isScroll() && flow) {
    const t = spineTarget(p), s = flow.sections[t.i];
    flowBox.scrollTop = s.el.offsetTop + t.f * s.h;
  }
}
spine.addEventListener('pointerdown', e => {
  if (!book || e.button !== 0) return;
  e.preventDefault();
  spine.setPointerCapture(e.pointerId);
  spine.classList.add('dragging');
  pushHistory();
  spineDrag = { id: e.pointerId };
  spineHover(e);
  spineFollow(e);
});
spine.addEventListener('pointermove', e => {
  if (!book) return;
  spineHover(e);
  if (spineDrag) spineFollow(e);
});
const endSpineDrag = (e, jump) => {
  if (!spineDrag) return;
  spineDrag = null;
  spine.classList.remove('dragging');
  if (!spine.matches(':hover')) hover.hidden = true;
  if (jump) { const t = spineTarget(spinePos(e)); goTo(t.i, { fraction: t.f }); }
  else updateProgress();
};
spine.addEventListener('pointerup', e => endSpineDrag(e, true));
spine.addEventListener('pointercancel', e => endSpineDrag(e, false));
spine.addEventListener('mouseleave', () => { if (!spineDrag) hover.hidden = true; });
spine.addEventListener('keydown', e => {
  if (!book || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
  e.preventDefault(); e.stopPropagation();
  goTo(clamp(cur.i + (e.key === 'ArrowRight' ? 1 : -1), 0, book.spine.length - 1), { fraction: 0 });
});

// fullscreen: show the chrome when the pointer nears an edge
document.addEventListener('mousemove', e => {
  if (!document.body.classList.contains('fullscreen')) return;
  document.body.classList.toggle('show-chrome', e.clientY < 60 || e.clientY > innerHeight - 70);
});

window.addEventListener('resize', debounce(relayout, 150));
applySettingsUi();

if (native) { send('zoom', S.uiScale); send('ready'); }
else showLibrary();   // opened outside the app (tests attach their own host)
