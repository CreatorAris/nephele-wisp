import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const path = 'extension/background/handlers/reference_resources.js';
const prefix = 'const withCdpTab = () => {}; const isLocalIngestUrl = u => u.startsWith("http://127.0.0.1/"); const sleep = ms => new Promise(r => setTimeout(r, ms)); const preActionDelay = async () => {}; const withReferenceSession = () => {};\n';
async function load(source) {
    source = prefix + source.replace(/^import .*;$/gm, '');
    return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).fetchFullImages;
}
const baseline = await load(execFileSync('git', ['show', 'dbb3139:' + path], { encoding: 'utf8' }));
const parallel = await load(await readFile(new URL('../' + path, import.meta.url), 'utf8'));
const items = Array.from({length: 16}, (_, i) => ({url: `https://cdn.test/${i}.png`,
    candidates: [`https://cdn.test/${i}.png`], ingest_url: `http://127.0.0.1/wisp/ingest/${i}`}));
async function measure(run, fail = false) {
    let active = 0, peak = 0, posts = 0;
    globalThis.fetch = async (url, options) => {
        active++; peak = Math.max(peak, active);
        const post = options?.method === 'POST';
        const index = Number(new URL(url).pathname.split('/').pop().split('.')[0]);
        try {
            await new Promise(resolve => setTimeout(resolve, post ? 10 : 55 + (index % 4) * 15));
            if (post) {
                posts++;
                assert.deepEqual([...new Uint8Array(options.body)], [index]);
                return new Response('');
            }
            if (fail && index === 1) return new Response('', {status: 403});
            return new Response(new Uint8Array([index]), {headers: {'content-type': 'image/png'}});
        } finally { active--; }
    };
    const start = performance.now();
    const result = await run({items});
    return {ms: performance.now() - start, peak, posts, result};
}
const before = await measure(baseline);
const after = await measure(parallel);
assert.equal(before.peak, 1);
assert.equal(after.peak, 4);
assert.equal(after.posts, 16);
assert.deepEqual(after.result.results.map(r => r.url), items.map(it => it.url));
assert.equal(after.result.ok_count, 16);
const partial = await measure(parallel, true);
assert.equal(partial.result.ok_count, 15);
assert.equal(partial.result.results[1].reason, 'http_403');
assert.equal(partial.posts, 15);
assert.equal((await parallel({items: []})).total, 0);
const invalid = await parallel({items: [{url: 'invalid', ingest_url: 'invalid'}]});
assert.equal(invalid.results[0].reason, 'bad_item');
assert.ok(after.ms < before.ms * 0.65, `Expected overlap: ${before.ms}ms vs ${after.ms}ms`);
console.log(JSON.stringify({images: 16, serial_ms: Math.round(before.ms), parallel_ms: Math.round(after.ms),
    speedup: Number((before.ms / after.ms).toFixed(2)), max_parallel: after.peak, ordered_results: true, partial_failure_isolated: true}));
