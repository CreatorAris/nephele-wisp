/*
 * Whole-board harvest (Pinterest 采集板 / 花瓣画板 / any grid-paged feed).
 *
 * Distinct from reference_pinterest.js / reference_huaban.js, which scrape a
 * SEARCH page to a fixed cap: this one walks ONE board the user names, to the
 * bottom, however many pins that is. It returns metadata only — no image bytes
 * — so an unbounded board never approaches the Native Messaging 1 MB frame
 * cap. The desktop turns each item into full-res candidates and pulls the
 * bytes through the existing reference.fetch_full → HTTP ingest channel.
 *
 * Selectors are NOT baked in here. The desktop sends the rule with the
 * request (core/browser/board_rules.py), so a site DOM change ships in a
 * desktop self-update instead of an extension store re-submission — the same
 * contract reference.fetch_full already uses for its `candidates`.
 *
 * Streaming: items go back as `reference.board_progress` events in batches as
 * they are found, and the final response carries only counts. Events ride the
 * same ordered socket as the response, so the desktop assembles the full list
 * from the events it has already received by the time the response lands.
 *
 * Stopping (a board has no "total" to count down):
 *   - `stop` selector appears — the marker that the board's own grid ended and
 *     the site started padding with recommendations (huaban does this).
 *   - No new item for `idle_ms` (extended while a `spinner` is visible, so a
 *     slow-loading page is not mistaken for the bottom).
 *   - The tab navigated off the board (user took the tab, or a redirect).
 *   - The desktop asked to stop (reference.board_stop).
 *   - Safety ceilings: HARD_CEILING items, MAX_RUN_MS wall clock. Both are
 *     backstops against an infinite feed, not the intended exit.
 */
import { withCdpTab } from '../cdp.js';
import { sleep } from '../humanize.js';

const DEFAULT_IDLE_MS = 12_000;
const SPINNER_IDLE_MS = 30_000;
const DEFAULT_GRID_TIMEOUT_MS = 20_000;
const ROUND_PAUSE_MS = 450;
const EMIT_BATCH = 40;
// The size cap alone makes the desktop counter jump +40 at a time; the age
// cap keeps it ticking on slow boards. Whichever fills first flushes.
const EMIT_MAX_AGE_MS = 500;
// Backstops, not the exit condition. A board of 5000 pins is already past
// anything a person curates by hand, and 20 minutes is longer than any real
// board takes to walk — both exist so a bottomless feed (pinterest home) can
// not spin forever if it is ever pointed at one.
const HARD_CEILING = 5000;
const MAX_RUN_MS = 20 * 60_000;
// API cursor walk: ~100x the scroll walk's throughput and immune to
// background-tab throttling, so the default ceiling can afford to cover
// the "tens of thousands of pins" boards users actually curate.
const API_CEILING = 20_000;
const API_PAGE_FETCH_TIMEOUT_MS = 30_000;
const API_PAGE_PAUSE_MS = 250;

// Harvests the desktop has asked to stop. Keyed by harvest_id, which the
// desktop generates; a stop for an unknown id is remembered for a short while
// so a stop that races ahead of the start still lands.
const _cancelled = new Set();
const _active = new Set();

/**
 * reference.board_stop — cooperative cancel. Returns immediately; the running
 * harvest notices at its next round boundary and finishes normally (the
 * desktop keeps everything already collected).
 */
export async function stopBoardHarvest(payload) {
    const id = String(payload?.harvest_id || '').trim();
    if (!id) {
        const err = new Error('INVALID_PAYLOAD: harvest_id is required');
        err.code = 'INVALID_PAYLOAD';
        throw err;
    }
    const running = _active.has(id);
    _cancelled.add(id);
    if (!running) {
        // Stop arrived before start (or after it finished) — drop the flag
        // after a grace window so it can not cancel an unrelated later run.
        setTimeout(() => _cancelled.delete(id), 30_000);
    }
    return { ok: true, running };
}

/**
 * Runs IN PAGE. Must stay self-contained — no closure over module scope.
 * Returns every currently-matching cell; cross-round de-duplication happens
 * SW-side, because virtualized grids recycle the same DOM nodes for new pins
 * and any in-page "already seen" marking would skip the recycled ones.
 */
function pageCollect(imageSel, linkSel, boxSel, excludeSel, ignoreAlt) {
    function srcOf(el) {
        if (el.tagName === 'IMG') return el.currentSrc || el.src || '';
        // Background-image cells (xiaohongshu-style covers).
        const bg = getComputedStyle(el).backgroundImage || '';
        const m = bg.match(/url\(["']?(.*?)["']?\)/);
        return m ? m[1] : '';
    }

    const out = [];
    for (const el of document.querySelectorAll(imageSel)) {
        // Eagle expresses "not inside the recommendations block" as a CSS
        // :not() on an exact Chinese attribute value — which their own build
        // mangled, so it never matches and the block gets saved as part of the
        // board. A closest() test is both correct and immune to the copy.
        if (excludeSel && el.closest(excludeSel)) continue;
        const src = srcOf(el);
        if (!src || src.startsWith('data:')) continue;

        const box = boxSel ? el.closest(boxSel) : null;
        let pageUrl = '';
        const link = (linkSel && (box || document).querySelector(linkSel))
            || el.closest('a[href]');
        if (link && link.getAttribute('href')) {
            try { pageUrl = new URL(link.getAttribute('href'), location.origin).href; } catch (_) { /* keep '' */ }
        }
        // Pin id: the stable identity across CDN size variants, so a grid that
        // re-serves 236x then 564x for the same pin de-dupes to one item.
        let pinId = '';
        const idm = pageUrl.match(/\/(?:pin|pins)\/(\d+)/);
        if (idm) pinId = idm[1];
        if (!pinId && box) pinId = box.getAttribute('data-pin-id') || '';
        if (location.hostname.includes('pinterest.') && !/^\d+$/.test(pinId)) continue;

        let alt = '';
        if (!ignoreAlt) {
            alt = (el.getAttribute('alt') || '').trim();
            if (!alt && box) alt = (box.innerText || '').trim().slice(0, 120);
        }

        out.push({
            url: src,
            page_url: pageUrl,
            pin_id: String(pinId || ''),
            alt,
            width: el.naturalWidth || el.width || 0,
            height: el.naturalHeight || el.height || 0,
        });
    }
    return out;
}

/*
 * ---- API cursor walk ----------------------------------------------------
 *
 * When the desktop rule carries `api: {kind, page_size?, ceiling?}`, the
 * harvest walks the site's own paginated feed API instead of scrolling the
 * grid: the board tab is still opened (cookies, Origin/Referer, and the
 * page world the fetch runs in), but items come from cursor-paginated JSON,
 * so virtualized-grid unmounting, background-tab rAF throttling, and the
 * scroll walk's wall-clock ceiling stop mattering. Verified 2026-08-23
 * against live sites: huaban /v3 max-cursor walks a 5470-pin board in 52s;
 * Pinterest BoardFeedResource bookmark-walks 1847 pins with no cap.
 *
 * The fetch itself is kicked into the page and POLLED via short sync
 * evaluates with a frame pump between rounds. A fresh background tab
 * resolves awaited fetches fine (evaluateAsyncFn's doc, and the short
 * reference_pinterest.js API loop, are both correct for that regime) —
 * but this walk is the one Wisp path meant to run PAST Chrome's
 * ~5-minute intensive-throttling threshold, and on an intensively
 * throttled tab a kicked fetch was measured staying pending
 * indefinitely (2026-08-23, hours-old background tab: >30s pending,
 * setTimeout races never fired). An in-flight awaited evaluate has no
 * rescue once the renderer parks; SW-side polling with a BeginFrame
 * pump per round keeps pages resolving past the threshold. Parsing
 * happens in-page too: only compact item rows cross CDP and the NMH
 * socket, never raw feed JSON.
 *
 * Any bootstrap or page failure falls back to the scroll walk — the API
 * shapes are living targets and the DOM path is the one that only needs
 * the site to render at all.
 */

/* Runs IN PAGE (self-contained). Fetches one feed page, parses it by
 * `kind`, leaves {st, items, cursor, done} (or {st:'err'}) on window[slot]
 * for the poller. `pinterest_board_resource` is the bootstrap lookup: it
 * resolves the numeric board id instead of items. */
function pageApiFetch(slot, url, headers, kind) {
    window[slot] = { st: 'pending' };
    fetch(url, { credentials: 'include', headers: headers || {} })
        .then((r) => {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        })
        .then((j) => {
            const out = { st: 'done', items: [], cursor: '', done: false };
            if (kind === 'pinterest_tree' || kind === 'huaban_tree') {
                const compact = (v) => {
                    let id = v.id || v.board_id || v.section_id || v.user_id || '';
                    if (!id && v.node_id) {
                        try { id = atob(v.node_id).split(':').slice(1).join(':'); } catch (_) {}
                    }
                    return { id: String(id), type: v.type || '', title: String(v.title || v.name || v.full_name || v.username || ''),
                        url: v.url || '', slug: v.slug || '', username: v.username || v.urlname || '',
                        expected_count: Number(v.pin_count || 0), section_count: Number(v.section_count || 0),
                        board_count: Number(v.board_count || 0) };
                };
                if (kind === 'pinterest_tree') {
                    const rr = j.resource_response || {};
                    if (rr.error || (rr.status && rr.status !== 'success')) throw new Error(rr.message || 'Pinterest API failed');
                    const data = rr.data;
                    const entries = Array.isArray(data) ? data : data?.results;
                    if (Array.isArray(entries)) out.entries = entries.map(compact);
                    else if (data && typeof data === 'object') out.node = compact(data);
                    else throw new Error('Pinterest tree: missing data');
                    const bookmark = rr.bookmark ?? j.resource?.options?.bookmarks?.[0];
                    out.cursor = bookmark && bookmark !== '-end-' ? String(bookmark) : '';
                    out.done = !out.cursor;
                } else {
                    if (j.err || j.error) throw new Error('Huaban tree request failed');
                    if (j.user) out.owner = compact(j.user);
                    if (j.board) out.node = compact(j.board);
                    if (Array.isArray(j.boards)) {
                        out.entries = j.boards.map(compact);
                        out.cursor = out.entries.length ? out.entries[out.entries.length - 1].id : '';
                        out.done = !out.entries.length;
                    } else if (j.board || Array.isArray(j.pins)) out.done = true;
                    else throw new Error('Huaban tree: missing boards');
                }
            } else if (kind === 'huaban_v3') {
                const pins = (j && j.pins) || [];
                for (const p of pins) {
                    const f = p.file || {};
                    const src = f.url || (f.key ? 'https://gd-hbimg.huaban.com/' + f.key : '');
                    if (!src || !p.pin_id) continue;
                    out.items.push({
                        url: src,
                        page_url: 'https://huaban.com/pins/' + p.pin_id,
                        pin_id: String(p.pin_id),
                        alt: String(p.raw_text || '').trim().slice(0, 120),
                        width: f.width || 0,
                        height: f.height || 0,
                    });
                }
                // Cursor from the RAW pins array (the API's pagination
                // boundary), not the filtered items; a trailing pin with no
                // id would otherwise page with max=undefined — treat that
                // as the end instead.
                const lastId = pins.length ? pins[pins.length - 1].pin_id : '';
                out.cursor = lastId ? String(lastId) : '';
                out.done = !pins.length || !out.cursor;
            } else if (kind === 'pinterest_board_feed') {
                const rr = (j && j.resource_response) || {};
                if (rr.error || (rr.status && rr.status !== 'success')) throw new Error(rr.message || 'Pinterest API failed');
                const data = Array.isArray(rr.data) ? rr.data : rr.data?.results;
                if (!Array.isArray(data)) throw new Error('Pinterest feed: missing pin list');
                out.member_ids = [];
                for (const it of data) {
                    const orig = it && it.images && it.images.orig;
                    if (!it || !it.id || !(it.images || it.type === 'pin' || it.type === 'story_pin')) continue;
                    let pinId = String(it.id);
                    if (!/^\d+$/.test(pinId) && it.node_id) {
                        try {
                            const node = atob(it.node_id);
                            if (/^Pin:\d+$/.test(node)) pinId = node.slice(4);
                        } catch (_) {}
                    }
                    out.member_ids.push(pinId);
                    if (!orig || !orig.url) continue;
                    out.items.push({
                        url: orig.url,
                        page_url: 'https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/',
                        pin_id: pinId,
                        alt: String(it.grid_title || it.description || '').trim().slice(0, 120),
                        width: orig.width || 0,
                        height: orig.height || 0,
                    });
                }
                const rawBookmark = rr.bookmark ?? j.resource?.options?.bookmarks?.[0];
                const bm = rawBookmark && rawBookmark !== '-end-' ? String(rawBookmark) : '';
                out.cursor = bm;
                out.done = !data.length || !bm;
            } else if (kind === 'pinterest_pin_membership') {
                const rr = j?.resource_response || {};
                if (rr.error || (rr.status && rr.status !== 'success')) throw new Error('Pinterest pin lookup failed');
                const pin = rr.data;
                if (!pin || !/^\d+$/.test(String(pin.id)) || !/^\d+$/.test(String(pin.board?.id))) {
                    throw new Error('Pinterest pin has no stable membership');
                }
                out.pin_id = String(pin.id);
                out.board_direct_id = pin.section === null ? String(pin.board.id) : '';
                out.done = true;
            } else if (kind === 'pinterest_board_resource' || kind === 'pinterest_section_resource') {
                const data = j?.resource_response?.data;
                const expected = kind === 'pinterest_section_resource' ? 'BoardSection' : 'Board';
                const node = data?.node_id ? atob(String(data.node_id)) : '';
                out.board_id = String(data?.id || (node.startsWith(expected + ':') ? node.split(':')[1] : '') || '');
                if (!/^\d+$/.test(out.board_id)) throw new Error(expected + ': missing id');
                out.title = data.title || data.name || '';
                out.expected_count = Number(data.pin_count) || 0;
                out.done = true;
            } else {
                throw new Error('unknown api kind: ' + kind);
            }
            window[slot] = out;
        })
        .catch((e) => { window[slot] = { st: 'err', msg: String((e && e.message) || e) }; });
}

/** Discover API hierarchy only; a DOM fallback cannot prove parentage. */
export async function discoverBoardTree(payload, emit) {
    const harvestId = String(payload?.harvest_id || '');
    const url = new URL(String(payload?.url || ''));
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const site = /^(?:(?:www|[a-z]{2})\.)?pinterest\.(com|jp|ca|de|fr|es|it|at|ch|co\.uk|com\.au|co\.kr|co\.nz|com\.mx|com\.br)$/.test(url.hostname)
        ? 'pinterest' : /^(www\.)?huaban\.com$/.test(url.hostname) ? 'huaban' : '';
    if (!harvestId || !site || !['http:', 'https:'].includes(url.protocol)
        || url.username || url.password || url.port || !parts.length
        || parts.some(p => p.includes('/') || p === '.' || p === '..')) {
        throw Object.assign(new Error('Invalid collection URL'), { code: 'INVALID_PAYLOAD' });
    }
    const kind = payload.target_kind;
    if (!['profile', 'board', 'section'].includes(kind)
        || (site === 'huaban' && kind === 'section')) {
        throw Object.assign(new Error('Invalid collection kind'), { code: 'INVALID_PAYLOAD' });
    }
    _active.add(harvestId);
    const nodes = new Map();
    let rootKey = '';
    let complete = true;
    let stop = 'api_end';
    const started = Date.now();
    const check = () => {
        if (_cancelled.has(harvestId)) throw Object.assign(new Error('cancelled'), { stop: 'cancelled' });
        if (Date.now() - started > MAX_RUN_MS) throw Object.assign(new Error('time_limit'), { stop: 'time_limit' });
        if (nodes.size >= 20000) throw Object.assign(new Error('ceiling'), { stop: 'ceiling' });
    };
    const publish = (node) => {
        nodes.set(node.key, node);
        emit('reference.board_progress', { harvest_id: harvestId, nodes: [node], total: nodes.size,
            board_title: nodes.get(rootKey)?.title || node.title });
        return node;
    };
    const makeNode = (data, nodeKind, parentKey, nodeUrl) => {
        if (!data.id) throw new Error('Collection node has no stable ID');
        const targetUrl = new URL(nodeUrl, url.origin);
        if (targetUrl.origin !== url.origin) throw new Error('Collection node left source site');
        return { key: `${site}:${nodeKind}:${data.id}`, id: data.id, site, kind: nodeKind,
            parent_key: parentKey, title: data.title || data.id, url: targetUrl.href,
            expected_count: data.expected_count, section_count: data.section_count || 0,
            children_complete: nodeKind === 'section' || site === 'huaban' && nodeKind === 'board', error: '' };
    };
    try {
        await withCdpTab(url.href, async (session) => {
            check();
            await session.navigate(url.href, { timeoutMs: 30000 });
            const appVersion = site === 'pinterest' ? await _withCdpTimeout('tree version', CDP_OP_TIMEOUT_MS,
                session.evaluateFn(() => document.documentElement.outerHTML.match(/"appVersion"\s*:\s*"([^"]+)"/)?.[1] || '')) : '';
            const headers = site === 'pinterest' ? {
                Accept: 'application/json, text/javascript, */*, q=0.01', 'X-Requested-With': 'XMLHttpRequest',
                'X-Pinterest-AppState': 'active', 'X-Pinterest-Source-Url': url.pathname,
                'X-Pinterest-PWS-Handler': 'www/[username]/index.js',
                ...(appVersion ? { 'X-APP-VERSION': appVersion } : {}),
            } : { Accept: 'application/json' };
            const pinRequest = (resource, options) => _fetchApiPage(session,
                `${url.origin}/resource/${resource}Resource/get/?source_url=${encodeURIComponent(url.pathname)}`
                + `&data=${encodeURIComponent(JSON.stringify({ options, context: {} }))}`, headers, 'pinterest_tree');
            const paginate = async (fetch, consume) => {
                let cursor = '';
                const seen = new Set();
                while (true) {
                    check();
                    const page = await fetch(cursor);
                    if (!Array.isArray(page.entries)) throw new Error('Missing collection list');
                    consume(page.entries, page);
                    if (page.done) return;
                    if (!page.cursor || seen.has(page.cursor)) throw new Error('Collection cursor did not advance');
                    seen.add(page.cursor);
                    cursor = page.cursor;
                    await sleep(API_PAGE_PAUSE_MS);
                }
            };
            const boards = [];
            if (kind === 'profile') {
                let root;
                if (site === 'pinterest') {
                    const profile = await pinRequest('User', { username: parts[0], field_set_key: 'profile' });
                    root = makeNode(profile.node, 'profile', '', url.href);
                    rootKey = root.key;
                    publish(root);
                    await paginate(cursor => pinRequest('Boards', {
                        username: parts[0], sort: 'last_pinned_to', field_set_key: 'profile_grid_item',
                        filter_stories: false, include_archived: true, page_size: 25,
                        ...(cursor ? { bookmarks: [cursor] } : {}),
                    }), entries => {
                        for (const entry of entries) {
                            if (entry.type !== 'board' || !entry.url) continue;
                            const node = makeNode(entry, 'board', root.key, entry.url);
                            if (!nodes.has(node.key)) boards.push(publish(node));
                        }
                    });
                    root.expected_board_count = profile.node.board_count;
                    if (payload.include_quick_saves === true && boards.length < root.expected_board_count) {
                        // Pinterest omits the public Quick saves system board from BoardsResource.
                        try {
                            const quick = await pinRequest('Board', {
                                username: parts[0], slug: '_quick_saves', field_set_key: 'detailed',
                            });
                            if (quick.node?.type !== 'board' || !quick.node.url) throw new Error('Quick saves board unavailable');
                            const node = makeNode(quick.node, 'board', root.key, quick.node.url);
                            if (!nodes.has(node.key)) boards.push(publish(node));
                        } catch (e) {
                            if (e.stop || e.stuck) throw e;
                            complete = false;
                            root.error = String(e.message);
                        }
                    }
                    root.available_board_count = boards.length;
                } else {
                    await paginate(cursor => _fetchApiPage(session,
                        `${url.origin}/v3/${encodeURIComponent(parts[0])}/boards?limit=100&joined=1&urlname=${encodeURIComponent(parts[0])}`
                        + (cursor ? `&max=${encodeURIComponent(cursor)}` : ''), headers, 'huaban_tree'), (entries, page) => {
                        if (!root) {
                            root = makeNode(page.owner || { id: parts[0], title: parts[0] }, 'profile', '', url.href);
                            rootKey = root.key;
                            publish(root);
                        }
                        for (const entry of entries) {
                            if (!/^\d+$/.test(entry.id)) continue;
                            const node = makeNode(entry, 'board', root.key, `/boards/${entry.id}`);
                            if (!nodes.has(node.key)) boards.push(publish(node));
                        }
                    });
                }
                root.children_complete = !root.error;
                publish(root);
            } else if (site === 'pinterest') {
                const data = await pinRequest(kind === 'section' ? 'BoardSection' : 'Board', kind === 'section'
                    ? { username: parts[0], board_slug: parts[1], section_slug: parts[2] }
                    : { username: parts[0], slug: parts[1], field_set_key: 'detailed' });
                const node = makeNode(data.node, kind, '', url.href);
                rootKey = node.key;
                publish(node);
                if (kind === 'board') boards.push(node);
            } else {
                const data = await _fetchApiPage(session, `${url.origin}/v3/boards/${parts[1]}/pins?limit=1&fields=pins:PIN|board:BOARD_DETAIL|check`, headers, 'huaban_tree');
                const title = data.node?.title || await _withCdpTimeout('board title', CDP_OP_TIMEOUT_MS,
                    session.evaluateFn(() => document.querySelector('h1')?.innerText || document.title || ''));
                const node = makeNode(data.node || { id: parts[1], title }, 'board', '', url.href);
                rootKey = node.key;
                publish(node);
            }
            if (site === 'pinterest') for (const board of boards) {
                check();
                try {
                    const sectionKeys = new Set();
                    await paginate(cursor => pinRequest('BoardSections', { board_id: board.id,
                        ...(cursor ? { bookmarks: [cursor] } : {}) }), entries => {
                        for (const entry of entries) {
                            if (!/^\d+$/.test(entry.id)) continue;
                            const sectionUrl = entry.url || `${board.url.replace(/\/$/, '')}/${encodeURIComponent(entry.slug || entry.title)}/`;
                            const node = makeNode(entry, 'section', board.key, sectionUrl);
                            sectionKeys.add(node.key);
                            publish(node);
                        }
                    });
                    if (sectionKeys.size < board.section_count) throw new Error('站点返回的分区数量少于标注数量');
                    board.children_complete = true;
                } catch (e) {
                    if (e.stop || e.stuck) throw e;
                    complete = false;
                    board.error = String(e.message);
                }
                publish(board);
            }
        }, { keepTab: false, active: false, blankFirst: true });
    } catch (e) {
        complete = false;
        stop = e.stop || (e.stuck ? 'tab_stalled' : 'error');
        if (!rootKey) throw e;
        const root = nodes.get(rootKey);
        root.error = String(e.message);
        publish(root);
    } finally {
        _active.delete(harvestId);
        _cancelled.delete(harvestId);
    }
    return { root_key: rootKey, total: nodes.size, complete, stopped_by: stop, tree_version: 1 };
}

/* CDP sends have no timeout of their own, and a tab parked by the
 * browser's memory saver / tab discard never runs its callbacks — an
 * unguarded await there hangs the whole harvest forever (observed
 * 2026-08-23 as intermittent walk stalls under heavy browser use).
 * Errors carry .stuck so the caller knows the TAB is dead, not the API:
 * falling back to the scroll walk on the same tab would hang the same
 * way, so stuck errors must fail the harvest instead. */
async function _withCdpTimeout(tag, ms, promise) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => {
            const err = new Error(`CDP_STUCK: ${tag} did not return in ${ms}ms`);
            err.stuck = true;
            reject(err);
        }, ms); })]);
    } finally { clearTimeout(timer); }
}
const CDP_OP_TIMEOUT_MS = 15_000;
const _pumps = new WeakMap();

async function pumpBoardFrame(session) {
    // A screenshot may hang while synchronous page reads still work.
    let pending = _pumps.get(session);
    if (!pending) {
        pending = Promise.resolve().then(() => session.pumpFrame()).catch(() => {});
        _pumps.set(session, pending);
        pending.finally(() => { if (_pumps.get(session) === pending) _pumps.delete(session); });
    }
    let timer;
    try { await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 500); })]); }
    finally { clearTimeout(timer); }
}

/* Kick one in-page API fetch and poll it out. Throws on page error or
 * timeout — callers treat a non-stuck throw as "fall back to the scroll
 * walk" and a .stuck throw as "the tab is gone, stop the harvest". */
async function _fetchApiPage(session, url, headers, kind) {
    const slot = '__nw_api_' + Math.floor(Math.random() * 1e9);
    await _withCdpTimeout('api kick', CDP_OP_TIMEOUT_MS,
        session.evaluateFn(pageApiFetch, [slot, url, headers, kind]));
    const deadline = Date.now() + API_PAGE_FETCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const out = await _withCdpTimeout('api poll', CDP_OP_TIMEOUT_MS,
            session.evaluateFn((s) => {
                const v = window[s];
                if (v && v.st !== 'pending') { try { delete window[s]; } catch (_) { /* keep */ } }
                return v && v.st !== 'pending' ? v : null;
            }, [slot]));
        if (out && out.st === 'done') return out;
        if (out && out.st === 'err') throw new Error(`api page: ${out.msg}`);
        await pumpBoardFrame(session);
        await sleep(300);
    }
    throw new Error('api page: fetch timed out');
}

/* Walks the feed API to the board's end. `sink(items)` de-dupes/emits and
 * returns false once the cap is hit. Returns the stop reason; throws to
 * request fallback to the scroll walk. */
async function apiWalk(session, rules, startUrl, { sink, isCancelled, deadlineAt, setTitle, target }) {
    const kind = rules.api.kind;
    const pageSize = Math.min(200, Math.max(20, parseInt(rules.api.page_size, 10) || 100));
    const origin = new URL(startUrl).origin;

    let buildUrl;
    let headers;
    let verifyDirect;
    if (kind === 'huaban_v3') {
        const m = new URL(startUrl).pathname.match(/^\/boards\/(\d+)/);
        if (!m) throw new Error('api: not a huaban board url');
        const boardId = m[1];
        headers = { Accept: 'application/json' };
        buildUrl = (cursor) => `${origin}/v3/boards/${boardId}/pins?limit=${pageSize}`
            + (cursor ? `&max=${cursor}` : '');
    } else if (kind === 'pinterest_board_feed') {
        const segs = new URL(startUrl).pathname.split('/').filter(Boolean);
        if (segs.length < 2) throw new Error('api: not a pinterest board url');
        const isSection = segs.length >= 3;
        const sourceUrl = '/' + segs.slice(0, isSection ? 3 : 2).join('/') + '/';
        // The PWS front rejects bare XHRs; the recipe below matches what the
        // page's own client sends (sniffed 2026-08-23). appVersion comes from
        // the page HTML and changes per deploy — omitting it 403s.
        const appVersion = await _withCdpTimeout('app version', CDP_OP_TIMEOUT_MS,
            session.evaluateFn(() => {
                const m2 = document.documentElement.outerHTML
                    .match(/"appVersion"\s*:\s*"([0-9a-f]{6,})"/);
                return (m2 && m2[1]) || '';
            }));
        headers = {
            Accept: 'application/json, text/javascript, */*, q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'X-Pinterest-AppState': 'active',
            'X-Pinterest-Source-Url': sourceUrl,
            'X-Pinterest-PWS-Handler': isSection ? 'www/[username]/[slug]/[section_slug].js' : 'www/[username]/[slug].js',
        };
        if (appVersion) headers['X-APP-VERSION'] = appVersion;
        const brData = JSON.stringify({
            options: isSection
                ? { username: decodeURIComponent(segs[0]), board_slug: decodeURIComponent(segs[1]), section_slug: decodeURIComponent(segs[2]) }
                : { username: decodeURIComponent(segs[0]), slug: decodeURIComponent(segs[1]), field_set_key: 'detailed' },
            context: {},
        });
        const brUrl = `${origin}/resource/${isSection ? 'BoardSectionResource' : 'BoardResource'}/get/?source_url=`
            + `${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(brData)}`;
        if (target && (!/^\d+$/.test(String(target.id)) || target.kind !== (isSection ? 'section' : 'board'))) {
            throw new Error('Invalid board API target');
        }
        const br = target ? { board_id: target.id, title: target.title, expected_count: target.expected_count }
            : await _fetchApiPage(session, brUrl, headers, isSection ? 'pinterest_section_resource' : 'pinterest_board_resource');
        const boardId = br.board_id;
        setTitle(br.title, br.expected_count);
        if (!isSection && target?.direct_only === true) {
            verifyDirect = async (item) => {
                if (!/^\d+$/.test(item.pin_id)) return;
                const data = JSON.stringify({ options: { id: item.pin_id, field_set_key: 'detailed' }, context: {} });
                const pinUrl = `${origin}/resource/PinResource/get/?source_url=${encodeURIComponent(sourceUrl)}`
                    + `&data=${encodeURIComponent(data)}`;
                try {
                    const pin = await _fetchApiPage(session, pinUrl, headers, 'pinterest_pin_membership');
                    if (pin.pin_id === item.pin_id && pin.board_direct_id === boardId) item.board_direct_id = boardId;
                } catch (e) {
                    if (e?.stuck) throw e;
                    // Leave this item unverified; other direct pins can still be saved.
                }
            };
        }
        buildUrl = (cursor) => {
            const options = {
                board_id: boardId,
                board_url: sourceUrl,
                currentFilter: -1,
                field_set_key: 'react_grid_pin',
                filter_section_pins: !!verifyDirect,
                sort: 'default',
                layout: 'default',
                page_size: pageSize,
                redux_normalize_feed: true,
            };
            if (isSection) {
                for (const key of Object.keys(options)) delete options[key];
                Object.assign(options, { section_id: boardId, page_size: Math.min(50, pageSize) });
            }
            if (cursor) options.bookmarks = [cursor];
            const data = JSON.stringify({ options, context: {} });
            return `${origin}/resource/${isSection ? 'BoardSectionPinsResource' : 'BoardFeedResource'}/get/?source_url=`
                + `${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(data)}`;
        };
    } else {
        throw new Error(`api: unknown kind ${kind}`);
    }

    let cursor = '';
    while (true) {
        if (isCancelled()) return 'cancelled';
        if (Date.now() > deadlineAt) return 'time_limit';
        const page = await _fetchApiPage(session, buildUrl(cursor), headers, kind);
        if (verifyDirect) for (const item of page.items) {
            if (isCancelled()) return 'cancelled';
            if (Date.now() > deadlineAt) return 'time_limit';
            await verifyDirect(item);
        }
        if ((page.items.length || page.member_ids?.length) && !sink(page.items, page.member_ids || [])) return 'max_items';
        if (page.done) return 'api_end';
        if (!page.cursor || page.cursor === cursor) throw new Error('api: pagination cursor did not advance');
        cursor = page.cursor;
        await sleep(API_PAGE_PAUSE_MS + Math.floor(Math.random() * 150));
    }
}

/**
 * @param {Object} payload
 * @param {string} payload.url            Board URL (required).
 * @param {string} payload.harvest_id     Cancel handle (required).
 * @param {Object} payload.rules          Desktop-canonical selectors (required).
 * @param {number} [payload.max_items]    0 / absent = to the bottom.
 * @param {number} [payload.idle_ms]      Quiet window that means "bottom".
 * @param {Function} emit                 (type, payload) → boolean, injected by the SW.
 */
export async function harvestBoard(payload, emit) {
    const url = String(payload?.url || '').trim();
    const harvestId = String(payload?.harvest_id || '').trim();
    const rules = payload?.rules || {};
    if (!/^https?:\/\//i.test(url) || !harvestId || !rules.image) {
        const err = new Error('INVALID_PAYLOAD: url, harvest_id and rules.image are required');
        err.code = 'INVALID_PAYLOAD';
        throw err;
    }
    const rawMax = Math.max(0, parseInt(payload?.max_items, 10) || 0);
    const maxItems = rawMax || HARD_CEILING;
    const idleMs = Math.max(3_000, parseInt(payload?.idle_ms, 10) || DEFAULT_IDLE_MS);

    _active.add(harvestId);
    try {
        return await withCdpTab(url, async (session) => {
            await session.navigate(url, { timeoutMs: 30000 });

            let boardTitle = await session.evaluateFn((titleSel) => {
                const matches = titleSel ? document.querySelectorAll(titleSel) : [];
                const el = matches[matches.length - 1];
                const t = (el && el.innerText || '').trim();
                return t || (document.title || '').trim();
            }, [rules.title || 'h1']);

            const startUrl = await session.getUrl();
            const startedAt = Date.now();
            const seen = new Set();
            const members = new Set();
            let pending = [];
            let total = 0;
            let expectedCount = 0;
            let lastNewAt = Date.now();
            let stoppedBy = '';

            let lastEmitAt = Date.now();
            const flush = (force) => {
                if (!pending.length) return;
                if (!force && pending.length < EMIT_BATCH
                    && Date.now() - lastEmitAt < EMIT_MAX_AGE_MS) return;
                emit('reference.board_progress', {
                    harvest_id: harvestId,
                    items: pending,
                    total,
                    board_title: boardTitle,
                });
                pending = [];
                lastEmitAt = Date.now();
            };

            // API cursor walk first when the rule offers one; the scroll
            // walk below is the fallback for bootstrap/page failures.
            if (rules.api && rules.api.kind) {
                const apiMax = rawMax
                    || Math.max(0, parseInt(rules.api.ceiling, 10) || 0)
                    || API_CEILING;
                const sink = (items, memberIds) => {
                    const freshMembers = memberIds.filter(id => !members.has(id));
                    freshMembers.forEach(id => members.add(id));
                    if (freshMembers.length) emit('reference.board_progress', {
                        harvest_id: harvestId, items: [], member_ids: freshMembers, board_title: boardTitle,
                    });
                    for (const item of items) {
                        const key = item.pin_id || item.url;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        total += 1;
                        pending.push(item);
                        if (total >= apiMax) { flush(true); return false; }
                    }
                    flush(false);
                    return true;
                };
                try {
                    const apiStop = await apiWalk(session, rules, startUrl, {
                        sink,
                        isCancelled: () => _cancelled.has(harvestId),
                        deadlineAt: startedAt + MAX_RUN_MS,
                        setTitle: (title, count) => { if (title) boardTitle = title; expectedCount = count; },
                        target: payload.api_target,
                    });
                    flush(true);
                    return {
                        harvest_id: harvestId,
                        board_title: boardTitle,
                        final_url: await session.getUrl().catch(() => startUrl),
                        total,
                        expected_count: expectedCount,
                        membership_count: members.size,
                        stopped_by: apiStop === 'max_items' && !rawMax ? 'ceiling' : apiStop,
                    };
                } catch (e) {
                    flush(true);
                    if (payload.api_only && !(e && e.stuck)) throw e;
                    if (e && e.stuck) {
                        // The tab itself stopped answering CDP (memory-saver
                        // park / discard). The scroll walk would hang on the
                        // same dead tab, so fail the harvest cleanly — the
                        // desktop keeps everything already emitted.
                        const err = new Error(`TAB_STALLED: ${e.message}`);
                        err.code = 'TAB_STALLED';
                        throw err;
                    }
                    console.warn('[board] api walk failed, falling back to scroll:', e.message);
                    // Partial API items stay in `seen`/`total` and were already
                    // emitted; the scroll walk below only adds unseen pins.
                }
            }

            const gridDeadline = Date.now() + DEFAULT_GRID_TIMEOUT_MS;
            while (true) {
                if (_cancelled.has(harvestId)) { stoppedBy = 'cancelled'; break; }
                const ready = await _withCdpTimeout('grid poll', CDP_OP_TIMEOUT_MS,
                    session.evaluateFn(sel => !!document.querySelector(sel), [rules.image]));
                if (ready) break;
                if (Date.now() >= gridDeadline) throw Object.assign(new Error('DOM_NOT_FOUND: board grid never rendered'), { code: 'DOM_NOT_FOUND' });
                await pumpBoardFrame(session);
                await sleep(400);
            }
            while (!stoppedBy) {
                if (_cancelled.has(harvestId)) { stoppedBy = 'cancelled'; break; }

                let found = [];
                try {
                    found = await session.evaluateFn(pageCollect, [
                        rules.image,
                        rules.link || '',
                        rules.box || '',
                        rules.exclude_ancestor || '',
                        !!rules.ignore_alt,
                    ]) || [];
                } catch (_) {
                    // Context died mid-evaluate (navigation / renderer swap).
                    // The URL check below decides whether that is the end.
                    found = [];
                }

                for (const item of found) {
                    const key = item.pin_id || item.url;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    total += 1;
                    lastNewAt = Date.now();
                    pending.push(item);
                    if (total >= maxItems) break;
                }
                flush(false);

                if (total >= maxItems) { stoppedBy = maxItems === HARD_CEILING ? 'ceiling' : 'max_items'; break; }
                if (Date.now() - startedAt > MAX_RUN_MS) { stoppedBy = 'time_limit'; break; }

                // The site started padding past the board's own content
                // (huaban appends a recommendations block once the board ends).
                // Guarded on total: a stop marker that is somehow present from
                // the first frame (selector drift, or a board whose own grid
                // carries the marker attribute) would otherwise end the run
                // with zero items and look like an empty board.
                if (rules.stop && total > 0) {
                    const hit = await session.evaluateFn(
                        (sel) => !!document.querySelector(sel), [rules.stop],
                    ).catch(() => false);
                    if (hit) { stoppedBy = 'stop_marker'; break; }
                }
                // The tab is no longer on the board — a redirect, or the user
                // navigated the tab we borrowed. Either way this run is over.
                const nowUrl = await session.getUrl().catch(() => '');
                if (nowUrl && nowUrl !== startUrl && !_sameBoard(nowUrl, startUrl)) {
                    stoppedBy = 'navigated_away';
                    break;
                }

                // Quiet long enough to call it the bottom — but a visible
                // spinner means the page is still fetching, so the window
                // stretches rather than declaring an early bottom.
                let spinning = false;
                if (rules.spinner) {
                    spinning = await session.evaluateFn((sel) => {
                        const el = document.querySelector(sel);
                        if (!el) return false;
                        const r = el.getBoundingClientRect();
                        return r.width > 0 && r.height > 0;
                    }, [rules.spinner]).catch(() => false);
                }
                if (Date.now() - lastNewAt > (spinning ? SPINNER_IDLE_MS : idleMs)) {
                    stoppedBy = 'bottom';
                    break;
                }

                // Advance. Half a viewport per round matches Eagle's cadence:
                // enough to keep a virtualized grid mounting new rows, small
                // enough that nothing scrolls past unmounted.
                await session.evaluateFn((sel) => {
                    const el = sel ? document.querySelector(sel) : null;
                    if (el) el.scrollBy(0, (el.clientHeight || 600) * 0.5);
                    else window.scrollBy(0, window.innerHeight * 0.5);
                }, [rules.scroll_ele || '']).catch(() => {});
                if (rules.more_btn) {
                    await session.evaluateFn((sel) => {
                        const btn = document.querySelector(sel);
                        if (btn) btn.click();
                    }, [rules.more_btn]).catch(() => {});
                }
                // Lazy-load fires on painted frames only; background tabs need
                // the pump or every round collects the same rows.
                await pumpBoardFrame(session);
                await sleep(ROUND_PAUSE_MS + Math.floor(Math.random() * 250));
            }

            flush(true);
            return {
                harvest_id: harvestId,
                board_title: boardTitle,
                final_url: await session.getUrl().catch(() => startUrl),
                total,
                stopped_by: stoppedBy || 'bottom',
            };
        }, { keepTab: false, active: false, blankFirst: true });
    } finally {
        _active.delete(harvestId);
        _cancelled.delete(harvestId);
    }
}

// Pinterest rewrites its own URL while a board scrolls (section anchors,
// tracking params), which is not a navigation away from the board.
function _sameBoard(a, b) {
    try {
        const ua = new URL(a);
        const ub = new URL(b);
        return ua.hostname === ub.hostname && ua.pathname === ub.pathname;
    } catch (_) {
        return false;
    }
}

const _PIN_RESERVED_FIRST_SEGMENTS = [
    'pin', 'pins', 'search', 'ideas', 'today', 'settings', 'business',
    'news_hub', 'login', 'signup', 'categories', 'discover', 'topics',
    'following', '_created', 'videos', 'shop', '_saved', 'resource',
];

async function _waitForHostReady(session, hostSuffix, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const state = await session.evaluateFn((suffix) => {
                if (document.readyState === 'loading') return false;
                const title = (document.title || '').trim();
                const bodyText = (document.body && document.body.innerText || '').slice(0, 600);
                if (/^(security verification|captcha)$/i.test(title)
                    || /安全验证|人机验证|完成验证后继续/.test(title + ' ' + bodyText)) {
                    return 'CAPTCHA_REQUIRED';
                }
                if (/\/(login|signin)(\/|$)/i.test(location.pathname)) return 'AUTH_REQUIRED';
                return location.hostname === suffix || location.hostname.endsWith('.' + suffix);
            }, [hostSuffix]);
            if (typeof state === 'string') throw Object.assign(new Error(state), { code: state });
            if (state === true) return true;
        } catch (e) {
            if (e && e.code) throw e;
        }
        await pumpBoardFrame(session);
        await sleep(300);
    }
    return false;
}

/**
 * reference.search_boards — search human-curated boards on Pinterest or Huaban.
 *
 * Payload: { site: 'pinterest' | 'huaban', query: string, limit?: number }
 * Returns: { site, query, boards: [{ id, url, title, item_count, curator, cover_url }] }
 */
export async function searchBoards(payload) {
    const site = String(payload?.site || '').trim().toLowerCase();
    const query = String(payload?.query || '').trim();
    const limit = Math.min(30, Math.max(1, parseInt(payload?.limit, 10) || 12));
    if (!query || (site !== 'pinterest' && site !== 'huaban')) {
        const err = new Error('INVALID_PAYLOAD: site (pinterest|huaban) and query are required');
        err.code = 'INVALID_PAYLOAD';
        throw err;
    }

    if (site === 'pinterest') {
        const searchUrl = `https://www.pinterest.com/search/boards/?q=${encodeURIComponent(query)}`;
        return await withCdpTab(searchUrl, async (session) => {
            const landed = await _waitForHostReady(session, 'pinterest.com', 12_000);
            if (!landed) throw Object.assign(new Error('DOM_NOT_FOUND'), { code: 'DOM_NOT_FOUND' });

            let boards = await session.evaluateAsyncFn(async (q, cap) => {
                try {
                    const m = document.documentElement.outerHTML.match(/"appVersion"\s*:\s*"([0-9a-f]{6,})"/);
                    const appVersion = (m && m[1]) || '';
                    const sourceUrl = '/search/boards/?q=' + encodeURIComponent(q);
                    const data = JSON.stringify({
                        options: { query: q, scope: 'boards', rs: 'typed' },
                        context: {},
                    });
                    const headers = {
                        'X-Requested-With': 'XMLHttpRequest',
                        'Accept': 'application/json, text/javascript, */*, q=0.01',
                        'x-pinterest-pws-handler': 'www/search/[scope].js',
                        'x-pinterest-appstate': 'active',
                        'x-pinterest-source-url': sourceUrl,
                    };
                    if (appVersion) headers['X-APP-VERSION'] = appVersion;
                    const resp = await fetch(
                        `/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(data)}`,
                        { credentials: 'include', headers },
                    );
                    if (resp.status !== 200) return null;
                    const json = await resp.json();
                    const results = (((json || {}).resource_response || {}).data || {}).results || [];
                    const out = [];
                    for (const b of results) {
                        if (!b || (b.type && b.type !== 'board')) continue;
                        let rel = b.url || '';
                        if (!rel && b.owner?.username && b.slug) {
                            rel = `/${b.owner.username}/${b.slug}/`;
                        }
                        if (!rel) continue;
                        let absUrl = '';
                        try { absUrl = new URL(rel, location.origin).href; } catch (_) { continue; }
                        const title = String(b.name || b.title || '').trim();
                        if (!title) continue;
                        out.push({
                            id: String(b.id || ''),
                            url: absUrl,
                            title,
                            item_count: Number(b.pin_count || 0),
                            curator: String((b.owner && (b.owner.username || b.owner.full_name)) || ''),
                            cover_url: String(b.image_cover_hd_url || b.image_cover_url || ''),
                        });
                        if (out.length >= cap) break;
                    }
                    return out.length ? out : null;
                } catch (_) {
                    return null;
                }
            }, [query, limit]).catch(() => null);

            if (!boards || !boards.length) {
                await pumpBoardFrame(session);
                await sleep(900);
                await session.evaluateFn(() => window.scrollBy(0, window.innerHeight * 0.7)).catch(() => {});
                await pumpBoardFrame(session);
                await sleep(700);
                boards = await session.evaluateFn((reserved, cap) => {
                    const bad = new Set(reserved);
                    const seen = new Set();
                    const out = [];
                    for (const a of document.querySelectorAll('a[href]')) {
                        let u;
                        try { u = new URL(a.getAttribute('href'), location.origin); } catch (_) { continue; }
                        if (!/(^|\.)pinterest\.com$/i.test(u.hostname)) continue;
                        const segs = u.pathname.split('/').filter(Boolean);
                        if (segs.length !== 2 || bad.has(segs[0].toLowerCase())) continue;
                        const norm = `${u.origin}/${segs[0]}/${segs[1]}/`;
                        if (seen.has(norm)) continue;
                        const card = a.closest('[data-test-id],[role="listitem"],div') || a;
                        const rawText = (a.innerText || card.innerText || '').trim();
                        const lines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                        const title = lines[0] || decodeURIComponent(segs[1]).replace(/[-_]+/g, ' ');
                        if (!title) continue;
                        let count = 0;
                        const cm = rawText.match(/(\d[\d,]*)\s*(?:Pins?|pins?|张|图)/);
                        if (cm) count = parseInt(cm[1].replace(/,/g, ''), 10) || 0;
                        const img = card.querySelector('img');
                        seen.add(norm);
                        out.push({
                            id: '',
                            url: norm,
                            title,
                            item_count: count,
                            curator: decodeURIComponent(segs[0]),
                            cover_url: (img && (img.currentSrc || img.src)) || '',
                        });
                        if (out.length >= cap) break;
                    }
                    return out;
                }, [_PIN_RESERVED_FIRST_SEGMENTS, limit]).catch(() => []);
            }

            return { site: 'pinterest', query, boards: boards || [] };
        }, { keepTab: false, active: false });
    }

    // site === 'huaban'
    const searchUrl = `https://huaban.com/search?q=${encodeURIComponent(query)}&type=board`;
    return await withCdpTab(searchUrl, async (session) => {
        const landed = await _waitForHostReady(session, 'huaban.com', 12_000);
        if (!landed) throw Object.assign(new Error('DOM_NOT_FOUND'), { code: 'DOM_NOT_FOUND' });

        let boards = await session.evaluateAsyncFn(async (q, cap) => {
            const endpoints = [
                `/v3/search/boards?q=${encodeURIComponent(q)}&limit=${cap}&page=1&sort=all`,
                `/v3/search?q=${encodeURIComponent(q)}&type=board&limit=${cap}&page=1`,
            ];
            for (const ep of endpoints) {
                try {
                    const resp = await fetch(ep, {
                        credentials: 'include',
                        headers: { Accept: 'application/json' },
                    });
                    if (resp.status !== 200) continue;
                    const json = await resp.json();
                    const list = (json && (json.boards || json.items || (json.data && json.data.boards))) || [];
                    if (!Array.isArray(list) || !list.length) continue;
                    const out = [];
                    for (const b of list) {
                        const bid = b && (b.board_id || b.id);
                        if (!bid) continue;
                        const title = String(b.title || '').trim();
                        if (!title) continue;
                        let cover = '';
                        const pins = Array.isArray(b.pins) ? b.pins : [];
                        if (pins[0]?.file?.key) cover = `https://gd-hbimg.huaban.com/${pins[0].file.key}_fw480webp`;
                        else if (b.cover?.file?.key) cover = `https://gd-hbimg.huaban.com/${b.cover.file.key}_fw480webp`;
                        out.push({
                            id: String(bid),
                            url: `https://huaban.com/boards/${bid}`,
                            title,
                            item_count: Number(b.pin_count || 0),
                            curator: String((b.user && (b.user.username || b.user.urlname)) || ''),
                            cover_url: cover,
                        });
                        if (out.length >= cap) break;
                    }
                    if (out.length) return out;
                } catch (_) {
                    // Try next endpoint or fall back to DOM walk.
                }
            }
            return null;
        }, [query, limit]).catch(() => null);

        if (!boards || !boards.length) {
            await pumpBoardFrame(session);
            await sleep(900);
            await session.evaluateFn(() => window.scrollBy(0, window.innerHeight * 0.6)).catch(() => {});
            await pumpBoardFrame(session);
            await sleep(600);
            boards = await session.evaluateFn((cap) => {
                const seen = new Set();
                const out = [];
                for (const a of document.querySelectorAll('a[href*="/boards/"]')) {
                    const href = a.getAttribute('href') || '';
                    const m = href.match(/\/boards\/(\d+)/);
                    if (!m) continue;
                    const bid = m[1];
                    if (seen.has(bid)) continue;
                    let card = a;
                    for (let p = a.parentElement, d = 0; p && d < 6; p = p.parentElement, d++) {
                        const pt = (p.innerText || '').trim();
                        if (/\d+\s*采集/.test(pt) && pt.length < 240) {
                            card = p;
                            break;
                        }
                    }
                    const rawText = (a.innerText || card.innerText || '').trim();
                    const lines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                    const title = lines.find(l => !/^\d+\s*(采集|粉丝)?$/.test(l) && !/^\d+\s*(天|周|个?月|年)前更新$/.test(l) && l !== '原创') || `花瓣画板 #${bid}`;
                    let count = 0;
                    const cm = rawText.match(/(\d+)\s*采集/);
                    if (cm) count = parseInt(cm[1], 10) || 0;
                    const img = card.querySelector('img');
                    seen.add(bid);
                    out.push({
                        id: bid,
                        url: `https://huaban.com/boards/${bid}`,
                        title,
                        item_count: count,
                        curator: '',
                        cover_url: (img && (img.currentSrc || img.src)) || '',
                    });
                    if (out.length >= cap) break;
                }
                return out;
            }, [limit]).catch(() => []);
        }

        return { site: 'huaban', query, boards: boards || [] };
    }, { keepTab: false, active: false });
}
