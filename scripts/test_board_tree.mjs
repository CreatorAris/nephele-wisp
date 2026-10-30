import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let scenario = 'normal';
let requested = [];
let pageUrl = 'https://www.pinterest.com/artist/';
const context = { atob, URL, console, window: {}, document: {
    documentElement: { outerHTML: '"appVersion":"abcdef"' },
}, fetch: async url => {
    const u = new URL(url);
    if (u.hostname === 'huaban.com') {
        if (u.pathname.includes('/pins')) return { ok: true, json: async () => ({ pins: [] }) };
        const last = u.searchParams.get('max');
        return { ok: true, json: async () => ({ user: { user_id: 77, username: '画师' },
            boards: last ? [] : [{ board_id: 12, title: '武器', pin_count: 341 }] }) };
    }
    const options = JSON.parse(u.searchParams.get('data')).options;
    const resource = u.pathname.split('/')[2];
    requested.push({ resource, options });
    let data;
    let bookmark = '-end-';
    if (resource === 'UserResource') data = { id: '7', full_name: '画师', board_count: scenario.startsWith('quick') ? 3 : 2 };
    else if (resource === 'BoardResource') {
        assert.equal(options.slug, '_quick_saves');
        if (scenario === 'quick_missing') return { ok: false, status: 404 };
        data = { type: 'board', id: '12', name: '快速收藏', url: '/artist/_quick_saves/', pin_count: 15, section_count: 0 };
    }
    else if (resource === 'BoardsResource') {
        if (!options.bookmarks) {
            data = [{ type: 'story', id: 'all', title: 'All Pins' },
                { type: 'board', id: '10', name: '同名板', url: '/artist/a/', pin_count: 2, section_count: 1 }];
            bookmark = 'second';
        } else data = [{ type: 'board', id: '11', name: '同名板', url: '/artist/b/', pin_count: 1, section_count: 0 }];
        if (scenario === 'repeat') bookmark = 'second';
    } else if (resource === 'BoardSectionsResource') {
        if (scenario === 'failure' && options.board_id === '10') return { ok: false, status: 503 };
        data = options.board_id === '10' ? [{ id: '20', title: '半身像', slug: '半身像', pin_count: 2 }] : [];
        if (scenario === 'missing') data = [];
    } else throw new Error(`Unexpected resource ${resource}`);
    return { ok: true, json: async () => ({ resource_response: { status: 'success', data },
        resource: { options: { bookmarks: [bookmark] } } }) };
} };
vm.createContext(context);
const session = { navigate: async () => {}, getUrl: async () => pageUrl, pumpFrame: async () => {},
    evaluateFn: async (fn, args = []) => vm.runInContext(`(${fn.toString()})(...${JSON.stringify(args)})`, context) };
globalThis.__treeMock = { withCdpTab: async (_url, fn) => fn(session), sleep: async () => {} };
let source = await readFile(new URL('../extension/background/handlers/reference_board.js', import.meta.url), 'utf8');
source = source.replace(/^import .*;$/gm, '');
source = 'const { withCdpTab, sleep } = globalThis.__treeMock;\n' + source;
const { discoverBoardTree, stopBoardHarvest } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
async function run(kind = 'profile', includeQuickSaves = true) {
    const nodes = new Map();
    const result = await discoverBoardTree({ url: pageUrl, harvest_id: 'tree', target_kind: kind,
        ...(includeQuickSaves === null ? {} : { include_quick_saves: includeQuickSaves }) }, (_type, payload) => {
        for (const node of payload.nodes) nodes.set(node.key, node);
    });
    return { result, nodes };
}
let out = await run();
assert.equal(out.result.complete, true);
assert.equal(out.nodes.size, 4);
assert.equal(out.nodes.get('pinterest:section:20').parent_key, 'pinterest:board:10');
assert.ok(out.nodes.get('pinterest:section:20').url.includes('%E5%8D%8A'));
assert.equal(out.nodes.get('pinterest:board:10').title, out.nodes.get('pinterest:board:11').title);
assert.ok(requested.some(r => r.options.bookmarks?.[0] === 'second'));
scenario = 'repeat';
out = await run();
assert.equal(out.result.complete, false);
assert.match(out.nodes.get('pinterest:profile:7').error, /cursor/);
scenario = 'failure';
out = await run();
assert.equal(out.result.complete, false);
assert.equal(out.nodes.get('pinterest:board:10').children_complete, false);
assert.equal(out.nodes.get('pinterest:board:11').children_complete, true);
scenario = 'missing';
out = await run();
assert.equal(out.result.complete, false);
assert.match(out.nodes.get('pinterest:board:10').error, /分区/);
scenario = 'quick';
for (const flag of [null, false]) {
    requested = [];
    out = await run('profile', flag);
    assert.equal(out.nodes.get('pinterest:profile:7').available_board_count, 2);
    assert.ok(!out.nodes.has('pinterest:board:12'), 'Old desktops must not receive unsupported system-board URLs');
    assert.ok(!requested.some(r => r.resource === 'BoardResource'));
}
out = await run();
assert.equal(out.result.complete, true);
assert.equal(out.nodes.get('pinterest:profile:7').available_board_count, 3);
assert.equal(out.nodes.get('pinterest:board:12').parent_key, 'pinterest:profile:7');
assert.equal(out.nodes.get('pinterest:board:12').url, 'https://www.pinterest.com/artist/_quick_saves/');
scenario = 'quick_missing';
out = await run();
assert.equal(out.result.complete, false);
assert.equal(out.nodes.get('pinterest:profile:7').children_complete, false);
assert.equal(out.nodes.get('pinterest:profile:7').available_board_count, 2);
assert.equal(out.nodes.get('pinterest:board:10').children_complete, true);
scenario = 'normal';
pageUrl = 'https://huaban.com/artist/';
out = await run();
assert.equal(out.result.complete, true);
assert.equal(out.nodes.get('huaban:board:12').parent_key, 'huaban:profile:77');
assert.equal(out.nodes.get('huaban:board:12').expected_count, 341);
pageUrl = 'https://huaban.com/boards/46943100';
context.document.querySelector = () => ({ innerText: 'GUNS' });
out = await run('board');
assert.equal(out.result.complete, true);
assert.equal(out.nodes.get('huaban:board:46943100').title, 'GUNS', 'Missing optional board metadata must not block a single-board import');
await stopBoardHarvest({ harvest_id: 'tree' });
await assert.rejects(run(), /cancelled/);
await assert.rejects(discoverBoardTree({ url: 'https://pinterest.com.attacker.test/artist/', harvest_id: 'bad', target_kind: 'profile' }, () => {}), /Invalid/);
console.log('Board trees: profile pagination, sections, same names, All Pins, cursor loops, partial failure, Huaban, cancel: passed.');
