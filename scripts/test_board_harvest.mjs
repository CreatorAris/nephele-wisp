import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let requests = [];
let sourceUrl = 'https://www.pinterest.com/user/pose/%E5%8D%8A%E8%BA%AB%E5%83%8F/';
let hangPump = false;
let calls = 0;
const page = { location: new URL(sourceUrl), document: {
    documentElement: { outerHTML: '"appVersion":"abcdef123"' },
    querySelectorAll: () => [{ innerText: 'parent' }, { innerText: '半身像' }],
    title: 'Pinterest',
}, atob, URL, console, window: {}, fetch: async url => {
    const parsed = new URL(url);
    const options = JSON.parse(parsed.searchParams.get('data')).options;
    requests.push({ path: parsed.pathname, options, source: parsed.searchParams.get('source_url') });
    let rr;
    if (parsed.pathname.includes('BoardSectionResource')) {
        rr = { data: { id: '123456', title: '半身像' } };
    } else if (parsed.pathname.includes('BoardResource')) {
        rr = { data: { node_id: btoa('Board:999'), name: 'parent' } };
    } else {
        const second = !!options.bookmarks;
        rr = { data: Array.from({ length: second ? 5 : 25 }, (_, i) => ({
            id: String(i + (second ? 25 : 0)), images: { orig: { url: `https://i.pinimg.com/${i + (second ? 25 : 0)}.jpg` } },
        })), bookmark: second ? '-end-' : 'page2' };
    }
    return { ok: true, json: async () => ({ resource_response: rr }) };
} };
vm.createContext(page);
const session = {
    navigate: async () => {}, getUrl: async () => sourceUrl,
    waitForAnySelector: async () => { throw Error('API must not need the rendered grid'); },
    evaluateFn: async (fn, args = []) => {
        calls++;
        return vm.runInContext(`(${fn.toString()})(...${JSON.stringify(args)})`, page);
    },
    pumpFrame: () => hangPump ? new Promise(() => {}) : Promise.resolve(),
};
globalThis.__boardMock = { withCdpTab: async (_url, fn) => fn(session), sleep: async () => {} };
let source = await readFile(new URL('../extension/background/handlers/reference_board.js', import.meta.url), 'utf8');
source = source.replace(/^import .*;$/gm, '');
source = 'const { withCdpTab, sleep } = globalThis.__boardMock;\n' + source;
const { harvestBoard, stopBoardHarvest } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const run = async (max = 0, target = undefined) => {
    const items = [];
    const result = await harvestBoard({ url: sourceUrl, harvest_id: 'run', max_items: max, api_target: target,
        rules: { image: 'img', title: 'h1', api: { kind: 'pinterest_board_feed' } } },
        (_type, payload) => items.push(...payload.items));
    return { result, items };
};
let out = await run();
assert.equal(out.items.length, 30);
assert.equal(out.result.board_title, '半身像');
assert.equal(out.result.stopped_by, 'api_end');
assert.equal(requests[0].options.section_slug, '半身像');
assert.equal(requests[1].path, '/resource/BoardSectionPinsResource/get/');
assert.equal(requests[1].options.section_id, '123456');
assert.equal(requests[2].options.bookmarks[0], 'page2');
assert.ok(requests.every(r => r.source.includes('%E5%8D%8A')));
requests = [];
sourceUrl = 'https://www.pinterest.com/user/pose/';
out = await run();
assert.equal(out.items.length, 30);
assert.equal(requests[1].options.filter_section_pins, false);
const originalFetch = page.fetch;
page.fetch = async url => {
    if (!url.includes('BoardFeedResource')) return originalFetch(url);
    return { ok: true, json: async () => ({ resource_response: { data: [
        { id: '1', type: 'pin', images: { orig: { url: 'https://i.pinimg.com/1.jpg' } } },
        { id: '2', type: 'pin' },
        { id: '3', type: 'story', title: 'Recommendation tile' },
    ], bookmark: '-end-' } }) };
};
out = await run();
assert.equal(out.items.length, 1);
assert.equal(out.result.membership_count, 2, 'Unsupported media must retain Pin membership; tiles must not');
page.fetch = originalFetch;
const directTarget = { id: '999', kind: 'board', title: 'parent', expected_count: 1, direct_only: true };
const detailIds = [];
page.fetch = async url => {
    const options = JSON.parse(new URL(url).searchParams.get('data')).options;
    let data;
    if (url.includes('BoardFeedResource')) {
        assert.equal(options.filter_section_pins, true);
        data = ['1', '2', '3', '4', '5', '6', 'e1_opaque'].map(id => ({ id, type: 'pin',
            images: { orig: { url: `https://i.pinimg.com/${id}.jpg` } } }));
    } else {
        assert.ok(url.includes('PinResource'));
        detailIds.push(options.id);
        if (options.id === '5') return { ok: false, status: 503 };
        data = { id: options.id === '6' ? '777' : options.id, board: { id: options.id === '3' ? '888' : '999' } };
        if (options.id !== '4') data.section = options.id === '2' ? { id: '123456' } : null;
    }
    return { ok: true, json: async () => ({ resource_response: { status: 'success', data, bookmark: '-end-' } }) };
};
out = await run(0, directTarget);
assert.deepEqual(out.items.filter(p => p.board_direct_id === '999').map(p => p.pin_id), ['1']);
assert.deepEqual(detailIds, ['1', '2', '3', '4', '5', '6'], 'Opaque IDs must not be treated as direct pins');
assert.equal(out.result.expected_count, 1);
page.fetch = originalFetch;
assert.equal((await run(3)).items.length, 3);
await stopBoardHarvest({ harvest_id: 'run' });
assert.equal((await run()).result.stopped_by, 'cancelled');
const normalFetch = page.fetch;
let gridReady = false;
page.fetch = async () => ({ ok: false, status: 503 });
page.document.querySelector = () => gridReady ? {} : null;
const normalQuery = page.document.querySelectorAll;
page.document.querySelectorAll = selector => selector === 'h1' ? normalQuery() : [{
    tagName: 'IMG', currentSrc: 'https://i.pinimg.com/400.jpg',
    closest: () => ({ getAttribute: () => '/pin/400/' }), getAttribute: () => '',
}];
session.pumpFrame = async () => { gridReady = true; };
out = await run(1);
assert.equal(out.items[0].pin_id, '400');
assert.ok(gridReady, 'API fallback must pump the first grid into existence');
page.fetch = normalFetch;
page.document.querySelectorAll = normalQuery;
session.pumpFrame = () => hangPump ? new Promise(() => {}) : Promise.resolve();
// Leave one API poll pending so frame pumping runs; a hung screenshot must not kill a working reader.
const realFetch = page.fetch;
page.fetch = async (...args) => { await new Promise(resolve => setTimeout(resolve, 5)); return realFetch(...args); };
hangPump = true;
globalThis.__boardMock.sleep = async () => {};
// Polls yield on the bounded pump; each test completes despite its unresolved screenshot.
out = await run(3);
assert.equal(out.items.length, 3);
assert.ok(calls > 0);
console.log('Board sections, root-board inclusion, pagination, caps, cancellation and hung screenshot: passed.');

let resource = await readFile(new URL('../extension/background/handlers/reference_resources.js', import.meta.url), 'utf8');
resource = resource.replace(/^import .*;$/gm, '');
resource = 'const withCdpTab = () => {}; const isLocalIngestUrl = u => u.startsWith("http://127.0.0.1/"); const sleep = async () => {}; const preActionDelay = async () => {}; const withReferenceSession = () => {};\n' + resource;
const { fetchFullImages } = await import('data:text/javascript;base64,' + Buffer.from(resource).toString('base64'));
let posts = 0;
let downloads = 0;
globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') {
        posts++;
        assert.deepEqual([...new Uint8Array(options.body)], [1, 2, 3]);
        return new Response('', { status: posts === 1 ? 503 : 200 });
    }
    downloads++;
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
};
let downloaded = await fetchFullImages({ items: [{ url: 'https://gd-hbimg-edge.huaban.com/test?auth_key=signed', ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
assert.equal(downloaded.ok_count, 1);
assert.equal(downloads, 1);
assert.equal(posts, 2);
let huabanAttempts = 0;
globalThis.fetch = async (_url, options) => {
    if (options?.method === 'POST') return new Response('');
    huabanAttempts++;
    return huabanAttempts === 1 ? new Response('', { status: 567 })
        : new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });
};
downloaded = await fetchFullImages({ items: [{ url: 'https://gd-hbimg.huaban.com/original', ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
assert.equal(downloaded.ok_count, 1);
assert.equal(huabanAttempts, 2, 'transient Huaban 567 must get one bounded retry');
const order = [];
globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') return new Response('');
    order.push(url);
    return url.includes('preview') ? new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
        : new Response('', { status: 403 });
};
downloaded = await fetchFullImages({ items: [{ url: 'https://cdn.test/original.jpg',
    candidates: ['https://cdn.test/large.jpg'], fallback_candidates: ['https://cdn.test/preview.jpg'],
    ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
assert.deepEqual(order, ['https://cdn.test/large.jpg', 'https://cdn.test/original.jpg', 'https://cdn.test/preview.jpg']);
assert.equal(downloaded.results[0].preview_fallback, true);
assert.equal(downloaded.results[0].upgraded, false);
globalThis.fetch = async () => new Response('', { status: 403 });
downloaded = await fetchFullImages({ items: [{ url: 'https://i.pinimg.com/one.jpg', ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
assert.equal(downloaded.results[0].reason, 'http_403');
assert.equal(downloaded.results[0].status, 403);
// A stalled body is aborted, not just a request waiting for headers.
const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => originalSetTimeout(fn, Math.min(ms, 5));
globalThis.fetch = async (_url, options) => ({ ok: true, headers: new Headers({ 'content-type': 'image/png' }),
    arrayBuffer: () => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))),
});
downloaded = await fetchFullImages({ items: [{ url: 'https://i.pinimg.com/one.jpg', ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
assert.equal(downloaded.results[0].reason, 'timeout');
globalThis.setTimeout = originalSetTimeout;
const realNow = Date.now;
let clock = realNow();
const tried = [];
Date.now = () => clock;
globalThis.fetch = async (url, options) => {
    if (options?.method === 'POST') return new Response('');
    tried.push(url);
    if (!url.includes('original')) {
        clock += 8000;
        throw new DOMException('Aborted', 'AbortError');
    }
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });
};
downloaded = await fetchFullImages({ items: [{ url: 'https://cdn.test/original.jpg',
    candidates: Array.from({length: 8}, (_, i) => `https://cdn.test/guess${i}.jpg`),
    ingest_url: 'http://127.0.0.1/wisp/ingest/test' }] });
Date.now = realNow;
assert.equal(downloaded.ok_count, 1);
assert.ok(tried.includes('https://cdn.test/original.jpg'), 'slow upgrades must preserve the original URL budget');
console.log('Full image transfer: ingest retry, HTTP status, and stalled response body: passed.');
