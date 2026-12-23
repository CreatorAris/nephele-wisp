import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Runs the real in-page extractor against script text escaped the way Google escapes it.
const tbn = k => String.raw`https://encrypted-tbn0.gstatic.com/images?q\u003dtbn:${k}\u0026s`;
const page = [
    String.raw`["${tbn('plain')}",225,225],["https://img.test/a.jpg",900,1600]`,
    String.raw`["${tbn('query')}",225,225],["https://cdn.test/b.jpg?stp\u003ddst-jpg\u0026oh\u003d00_x%3D",1080,720]`,
    String.raw`[0,"docid_query_1",["${'https://encrypted-tbn0.gstatic.com/x'}",1,1],["https://img.test/c.jpg?token\u003dabc\u0026w\u003d1",800,600]]`,
].join('\n') + ' https://';
const card = (src, docid) => {
    const img = { currentSrc: src, naturalWidth: 200, naturalHeight: 200, alt: 'x' };
    const node = {
        closest: s => (s === '[data-lpage]' ? node : null),
        querySelectorAll: s => (s === 'img' ? [img] : []),
        querySelector: () => null,
        matches: () => false,
        getAttribute: n => ({ 'data-lpage': `https://page.test/${docid}`, 'data-docid': docid })[n] || null,
    };
    return node;
};
globalThis.location = { pathname: '/search', href: 'https://www.google.com/search?q=x&udm=2' };
globalThis.document = {
    title: 't',
    scripts: [{ textContent: page }],
    querySelectorAll: () => [
        card('https://encrypted-tbn0.gstatic.com/images?q=tbn:plain&s', 'docid_a'),
        card('https://encrypted-tbn0.gstatic.com/images?q=tbn:query&s', 'docid_b'),
        card('data:image/jpeg;base64,AAAA', 'docid_query_1'),
    ],
};
const source = await readFile(new URL('../extension/background/handlers/reference_google.js', import.meta.url), 'utf8');
const start = source.indexOf('const extracted = await session.evaluateFn(') + 'const extracted = await session.evaluateFn('.length;
const extract = (0, eval)(`(${source.slice(start, source.indexOf("\n            });", start.valueOf()) + 14)})`.replace(/\r/g, ''));
assert.deepEqual(extract().items.map(i => i.large_url), [
    'https://img.test/a.jpg',
    'https://cdn.test/b.jpg?stp=dst-jpg&oh=00_x%3D',
    'https://img.test/c.jpg?token=abc&w=1',
]);
console.log('google originals ok');
