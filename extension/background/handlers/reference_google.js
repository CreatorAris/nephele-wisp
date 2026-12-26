/*
 * Google Images (udm=2) reference search handler (Wisp read-side).
 *
 * Runs inside the user's real browser session via CDP attach so Google sees
 * the user's normal cookies/locale. Extracts both the full-resolution original
 * image URL and the true origin landing webpage URL (data-lpage / imgrefurl)
 * for Nephele's provenance grading pipeline.
 *
 * Never attempts to solve or bypass /sorry/ CAPTCHA pages: if Google serves a
 * challenge, returns CAPTCHA_REQUIRED immediately so the desktop falls back to
 * Baidu and informs the user honestly.
 */
import { withCdpTab, assertPageOpened, pageUnreachable } from '../cdp.js';
import { sleep, preActionDelay } from '../humanize.js';
import { withReferenceSession } from './reference_sessions.js';

const THUMB_MAX_EDGE = 256;
const THUMB_QUALITY = 0.65;
const TOTAL_INLINE_LIMIT = 600_000;
const PER_THUMB_TIMEOUT_MS = 8_000;

function _arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

async function _makeThumbFromUrl(src, timeoutMs) {
    const isData = src.startsWith('data:image/');
    const controller = new AbortController();
    const timer = isData ? null : setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    try {
        resp = await fetch(src, isData ? {} : { credentials: 'omit', signal: controller.signal });
    } finally {
        if (timer) clearTimeout(timer);
    }
    if (!resp.ok) throw new Error(`http_${resp.status}`);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob);
    const ow = bmp.width || THUMB_MAX_EDGE;
    const oh = bmp.height || THUMB_MAX_EDGE;
    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(ow, oh));
    const w = Math.max(1, Math.round(ow * scale));
    const h = Math.max(1, Math.round(oh * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    try { bmp.close(); } catch (_) {}
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: THUMB_QUALITY });
    const buf = await out.arrayBuffer();
    return { b64: _arrayBufferToBase64(buf), mime: 'image/jpeg', bytes: buf.byteLength, w: ow, h: oh };
}

export async function fetchGoogleReferences(payload) {
    const query = String(payload?.query || '').trim();
    if (!query) throw Object.assign(new Error('query required'), { code: 'INVALID_PAYLOAD' });

    const maxItems = Math.max(1, Math.min(40, Number(payload?.max_items) || 28));
    const scrollRounds = Math.max(0, Math.min(6, Number(payload?.scroll_rounds ?? 2)));
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&udm=2`;

    return await withReferenceSession(payload, searchUrl, async (state) => {
        const resuming = state.tabId !== null;
        const deadline = Date.now() + Math.min(35_000, Number(payload?.budget_ms) || 24_000);

        return await withCdpTab(searchUrl, async (session, tab) => {
            state.tabId = tab.id;
            if (!resuming) {
                try {
                    await session.navigate(searchUrl, { timeoutMs: 10_000 });
                } catch (_) {
                    // Let DOM inspection below classify partial load vs network/challenge failure.
                }
            }

            // Wait up to 6s for either a /sorry/ gate or rendered image result cards.
            const waitDeadline = Math.min(deadline, Date.now() + 6_000);
            while (Date.now() < waitDeadline) {
                try {
                    const status = await session.evaluateFn(() => {
                        if (location.protocol === 'chrome-error:') return 'NETWORK_ERROR';
                        if (location.pathname.startsWith('/sorry')) return 'CAPTCHA_REQUIRED';
                        if (document.querySelector('form#captcha-form, #recaptcha')) {
                            const hasTiles = document.querySelectorAll('[data-lpage], a[href*="/imgres?"]').length > 0;
                            if (!hasTiles) return 'CAPTCHA_REQUIRED';
                        }
                        const count = document.querySelectorAll('[data-lpage] img, a[href*="/imgres?"] img, div[data-docid] img, div[data-id] img').length;
                        return count >= 4 ? 'READY' : '';
                    });
                    if (status === 'CAPTCHA_REQUIRED') {
                        throw Object.assign(new Error('Google requires human verification in browser'), { code: 'CAPTCHA_REQUIRED' });
                    }
                    if (status === 'NETWORK_ERROR') throw pageUnreachable();
                    if (status === 'READY') break;
                } catch (err) {
                    if (err?.code) throw err;
                }
                await sleep(300);
            }

            // A reopened page starts at the top: also cover what earlier batches scrolled.
            const rounds = state.pending.length >= maxItems ? 0 : state.scrolled + scrollRounds;
            for (let i = 0; i < rounds && Date.now() < deadline - 3_000; i++) {
                try {
                    await session.evaluateFn(() => window.scrollBy({ top: Math.max(600, window.innerHeight * 0.9), behavior: 'instant' }));
                } catch (_) {}
                await sleep(450 + Math.floor(Math.random() * 250));
            }
            state.scrolled = Math.max(state.scrolled, rounds);
            await preActionDelay(120, 220);

            const extracted = await session.evaluateFn(() => {
                if (location.pathname.startsWith('/sorry')) {
                    return { gate: 'CAPTCHA_REQUIRED', items: [] };
                }

                const unesc = (s) => String(s || '')
                    .replace(/\\u003d/gi, '=')
                    .replace(/\\u0026/gi, '&')
                    .replace(/\\u002f/gi, '/')
                    .replace(/\\u003f/gi, '?')
                    .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
                    .replace(/\\\//g, '/');

                const scriptText = Array.from(document.scripts || [])
                    .map((s) => s.textContent || '')
                    .filter((t) => t.includes('encrypted-tbn0.gstatic.com') || t.includes('https://'))
                    .join('\n');

                const byTbn = new Map();
                // Google writes = and & as \u003d and \u0026, so a URL may hold backslash
                // escapes. Excluding them dropped every original with a query string
                // (Instagram, Facebook, DeviantArt, Reddit, ...).
                const pairRe = /\["(https:\/\/encrypted-tbn0\.gstatic\.com\/images\?(?:[^"\\]|\\.)+)",(\d+),(\d+)\],\s*\["(https?:\/\/(?:[^"\\]|\\.)+)",(\d+),(\d+)\]/g;
                for (const m of scriptText.matchAll(pairRe)) {
                    const tbnUrl = unesc(m[1]);
                    const fullUrl = unesc(m[4]);
                    if (!fullUrl.includes('gstatic.com')) {
                        byTbn.set(tbnUrl, { largeUrl: fullUrl, height: Number(m[5]) || 0, width: Number(m[6]) || 0 });
                        const tbnKey = tbnUrl.split('&')[0];
                        if (tbnKey) byTbn.set(tbnKey, { largeUrl: fullUrl, height: Number(m[5]) || 0, width: Number(m[6]) || 0 });
                    }
                }

                const docMetaCache = new Map();
                const lookupDocId = (docid) => {
                    if (!docid || docid.length < 6) return null;
                    if (docMetaCache.has(docid)) return docMetaCache.get(docid);
                    const idx = scriptText.indexOf(`"${docid}"`);
                    if (idx < 0) {
                        docMetaCache.set(docid, null);
                        return null;
                    }
                    // The original follows its docid; looking before it returns the previous result.
                    const win = scriptText.slice(idx, idx + 1800);
                    const tupleRe = /\["(https?:\/\/(?:[^"\\]|\\.)+)",(\d+),(\d+)\]/g;
                    let best = null;
                    for (const m of win.matchAll(tupleRe)) {
                        const u = unesc(m[1]);
                        if (u.includes('gstatic.com') || u.includes('google.com')) continue;
                        best = { largeUrl: u, height: Number(m[2]) || 0, width: Number(m[3]) || 0 };
                        break;
                    }
                    docMetaCache.set(docid, best);
                    return best;
                };

                const out = [];
                const seenImgs = new Set();
                const containers = Array.from(
                    document.querySelectorAll('[data-lpage], div[data-docid], div[data-id], a[href*="/imgres?"]')
                );

                for (const node of containers) {
                    const card = node.closest('[data-lpage]') || node.closest('div[data-docid], div[data-id]') || node;
                    const imgs = Array.from(card.querySelectorAll('img'));
                    const artImg = imgs.find((im) => {
                        const nw = im.naturalWidth || im.width || 0;
                        const nh = im.naturalHeight || im.height || 0;
                        const src = im.currentSrc || im.src || '';
                        return src && nw >= 72 && nh >= 72 && !src.includes('favicon') && !src.includes('branding/googlelogo');
                    });
                    if (!artImg || seenImgs.has(artImg)) continue;
                    seenImgs.add(artImg);

                    const thumbSrc = artImg.currentSrc || artImg.src || '';
                    if (!thumbSrc) continue;

                    let imgresImg = '';
                    let imgresRef = '';
                    const imgresAnchor = card.matches?.('a[href*="/imgres?"]')
                        ? card
                        : card.querySelector('a[href*="/imgres?"]');
                    if (imgresAnchor?.href) {
                        try {
                            const sp = new URL(imgresAnchor.href, location.href).searchParams;
                            imgresImg = sp.get('imgurl') || '';
                            imgresRef = sp.get('imgrefurl') || '';
                        } catch (_) {}
                    }

                    let extHref = '';
                    for (const a of Array.from(card.querySelectorAll('a[href]'))) {
                        try {
                            const u = new URL(a.href, location.href);
                            if ((u.protocol === 'http:' || u.protocol === 'https:') && !/(^|\.)google\./i.test(u.hostname)) {
                                extHref = u.href;
                                break;
                            }
                        } catch (_) {}
                    }

                    const lpage = card.getAttribute?.('data-lpage')
                        || node.getAttribute?.('data-lpage')
                        || imgresRef
                        || extHref
                        || '';

                    const docid = card.getAttribute?.('data-docid')
                        || card.getAttribute?.('data-id')
                        || node.getAttribute?.('data-docid')
                        || node.getAttribute?.('data-id')
                        || '';

                    const tbnMeta = byTbn.get(thumbSrc) || byTbn.get(thumbSrc.split('&')[0]) || null;
                    const docMeta = tbnMeta ? null : lookupDocId(docid);
                    const fullMeta = tbnMeta || docMeta;

                    const largeUrl = imgresImg
                        || fullMeta?.largeUrl
                        || (!thumbSrc.startsWith('data:') && !thumbSrc.includes('gstatic.com') ? thumbSrc : '');

                    const titleText = (artImg.alt || card.getAttribute?.('aria-label') || '').trim();
                    let siteName = '';
                    if (lpage) {
                        try { siteName = new URL(lpage).hostname.replace(/^www\./, ''); } catch (_) {}
                    }

                    out.push({
                        thumb_src: thumbSrc,
                        large_url: largeUrl,
                        page_url: lpage,
                        alt: titleText.slice(0, 200),
                        site_name: siteName,
                        width: fullMeta?.width || artImg.naturalWidth || 0,
                        height: fullMeta?.height || artImg.naturalHeight || 0,
                    });
                    if (out.length >= 120) break;
                }

                return { gate: '', items: out, final_url: location.href, page_title: document.title || '' };
            });

            if (!extracted?.items?.length && !extracted?.gate) assertPageOpened(extracted?.final_url);

            if (extracted?.gate === 'CAPTCHA_REQUIRED') {
                if (!resuming && state.tabId != null) {
                    const tid = state.tabId;
                    state.tabId = null;
                    chrome.tabs.remove(tid).catch(() => {});
                }
                throw Object.assign(new Error('Google requires human verification in browser'), { code: 'CAPTCHA_REQUIRED' });
            }

            const rawList = [...state.pending, ...(extracted?.items || [])];
            const unique = [];
            const seenKey = new Set();
            for (const item of rawList) {
                const key = item.large_url || item.page_url || item.thumb_src;
                if (!key || seenKey.has(key) || state.seen.has(key)) continue;
                seenKey.add(key);
                unique.push({ ...item, _key: key });
            }

            const items = [];
            const skipped = [];
            const failedKeys = new Set();
            let totalBytes = 0;
            let cursor = 0;

            const processOne = async (cand) => {
                if (Date.now() >= deadline) return;
                try {
                    const thumb = await _makeThumbFromUrl(cand.thumb_src, PER_THUMB_TIMEOUT_MS);
                    if (totalBytes + thumb.bytes > TOTAL_INLINE_LIMIT) return;
                    totalBytes += thumb.bytes;
                    items.push({
                        url: cand.large_url || cand.thumb_src,
                        thumb_url: cand.thumb_src.startsWith('data:') ? (cand.large_url || '') : cand.thumb_src,
                        large_url: cand.large_url || '',
                        page_url: cand.page_url || '',
                        alt: cand.alt || '',
                        site_name: cand.site_name || '',
                        width: cand.width || thumb.w,
                        height: cand.height || thumb.h,
                        image_b64: thumb.b64,
                        thumb_b64: thumb.b64,
                        image_mime: thumb.mime,
                        image_bytes: thumb.bytes,
                        is_thumb: true,
                        _key: cand._key,
                    });
                } catch (e) {
                    failedKeys.add(cand._key);
                    skipped.push({ url: String(cand.large_url || '').slice(0, 200), reason: e?.message || 'thumb_failed' });
                }
            };

            while (cursor < unique.length && items.length < maxItems && Date.now() < deadline) {
                const wave = unique.slice(cursor, cursor + Math.min(6, maxItems - items.length));
                cursor += wave.length;
                await Promise.all(wave.map(processOne));
            }

            const output = {
                items,
                skipped: skipped.slice(0, 15),
                skipped_count: skipped.length,
                total: items.length,
                candidate_count: unique.length,
                final_url: extracted?.final_url || searchUrl,
                page_title: String(extracted?.page_title || '').slice(0, 300),
                inline_bytes: totalBytes,
            };
            while (items.length && new TextEncoder().encode(JSON.stringify(output)).length > 850_000) {
                const dropped = items.pop();
                totalBytes = Math.max(0, totalBytes - (dropped.image_bytes || 0));
                output.inline_bytes = totalBytes;
            }
            const deliveredKeys = new Set(items.map((it) => it._key));
            for (const it of items) {
                state.seen.add(it._key);
                delete it._key;
            }
            state.pending = unique
                .filter((it) => !deliveredKeys.has(it._key) && !failedKeys.has(it._key))
                .map(({ _key, ...rest }) => rest);
            output.total = items.length;
            return output;
        }, { keepTab: true, owned: true, reuseTabId: state.tabId, active: false, blankFirst: !resuming });
    });
}
