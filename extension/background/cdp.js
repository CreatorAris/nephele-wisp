/*
 * CDP orchestration framework.
 *
 * Wraps chrome.debugger with a small, platform-agnostic session API
 * that every handler under background/handlers/ uses to drive a
 * target page. All DOM mutations are funneled through the
 * Humanization Pipeline — handlers never dispatch raw CDP input
 * events directly, they call click()/type() on a CdpSession.
 *
 * Chrome shows a yellow "Nephele Wisp is debugging this browser" bar
 * on attached tabs. This is intentional and documented in
 * docs/SECURITY.md — the debugger permission is the only way to
 * synthesize input at a level that defeats anti-automation while
 * still looking like the user from the platform's perspective.
 */

import {
    sleep, preActionDelay, clickMoveGap, clickHold,
    stepDwell, typingInterval, jitterPoint,
} from './humanize.js';

const DEBUGGER_VERSION = '1.3';

// Validate an out-of-band ingest URL before POSTing captured bytes to it.
// MUST use the WHATWG URL parser, not a regex: a string like
// "http://127.0.0.1:80@evil.com/x" passes a naive /^http:\/\/127\.0\.0\.1/
// test but fetch() parses 127.0.0.1:80 as userinfo and sends to evil.com —
// with <all_urls> that exfiltrates the capture. Require http, loopback host,
// and no userinfo.
export function isLocalIngestUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || ''));
        return (
            u.protocol === 'http:' &&
            u.hostname === '127.0.0.1' &&
            u.username === '' &&
            u.password === ''
        );
    } catch (_) {
        return false;
    }
}

// Minimal map for shortcut keys we actually use (a–z letters + common
// named keys). CDP's `code` field expects physical-key codes, not the
// produced character. Extend when a new key is needed.
function keyToCode(key) {
    if (key.length === 1) {
        const c = key.toLowerCase();
        if (c >= 'a' && c <= 'z') return `Key${c.toUpperCase()}`;
        if (c >= '0' && c <= '9') return `Digit${c}`;
    }
    const named = {
        Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace',
        Delete: 'Delete', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
        ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Space: 'Space',
    };
    return named[key] || key;
}

// ──────────────────────────────────────────────────────────────────
// Session
// ──────────────────────────────────────────────────────────────────

export class CdpSession {
    constructor(tabId) {
        this.tabId = tabId;
        this.target = { tabId };
        this.attached = false;
    }

    async attach() {
        if (this.attached) return;
        await new Promise((resolve, reject) => {
            chrome.debugger.attach(this.target, DEBUGGER_VERSION, () => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(`attach: ${err.message}`));
                else resolve();
            });
        });
        this.attached = true;
        // Auto-clear attached flag if the debugger gets detached out
        // from under us (e.g. cross-origin navigation, target swap on
        // some platforms). Subsequent ops will see attached=false and
        // can re-attach via _ensureAttached().
        if (!this._detachListenerInstalled) {
            this._detachListenerInstalled = true;
            // Keep a reference so detach() can remove it — otherwise every
            // CdpSession leaks a listener (and the session it closes over) for
            // the SW's lifetime, and every unrelated tab-close fires all of
            // them. Matters under many reads (manual testing / agent loops).
            this._onDetachListener = (src, _reason) => {
                if (src && src.tabId === this.tabId) {
                    this.attached = false;
                }
            };
            chrome.debugger.onDetach.addListener(this._onDetachListener);
        }
        // Enable the domains we use. Order matters for DOM.enable —
        // must be on before DOM.querySelector calls.
        await this.send('Page.enable');
        await this.send('DOM.enable');
        await this.send('Runtime.enable');
    }

    async _ensureAttached() {
        if (this.attached) return;
        await this.attach();
    }

    async detach() {
        if (this.attached) {
            try {
                await new Promise((resolve) => {
                    chrome.debugger.detach(this.target, () => resolve());
                });
            } catch (_) { /* ignore */ }
            this.attached = false;
        }
        // Always remove the onDetach listener — even when attached is already
        // false (the debugger may have been detached out from under us, which
        // sets attached=false but leaves the listener registered).
        if (this._onDetachListener) {
            chrome.debugger.onDetach.removeListener(this._onDetachListener);
            this._onDetachListener = null;
            this._detachListenerInstalled = false;
        }
    }

    // Raw CDP command. Throws on error. Auto-reattaches once on
    // "Detached" — cross-origin navigation (e.g. anonymous publisher
    // URL → sso/passport login redirect) detaches the debugger
    // session; the tab is still alive and we should pick back up
    // rather than crash with INTERNAL.
    async send(method, params = {}, { _retry = false } = {}) {
        const exec = () => new Promise((resolve, reject) => {
            chrome.debugger.sendCommand(this.target, method, params, (result) => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(`${method}: ${err.message}`));
                else resolve(result);
            });
        });
        try {
            return await exec();
        } catch (e) {
            const msg = (e && e.message) || '';
            if (!_retry && /Detached|Cannot find context|debugger is not attached/i.test(msg)) {
                this.attached = false;
                await this._ensureAttached();
                return await exec();
            }
            throw e;
        }
    }

    // ── Navigation ────────────────────────────────────────────────

    async navigate(url, { timeoutMs = 30000 } = {}) {
        const loadWait = this._waitForLoadEvent(timeoutMs);
        try {
            await this.send('Page.navigate', { url });
            await loadWait.promise;
        } catch (err) {
            loadWait.cancel();
            throw err;
        }
        await stepDwell();
    }

    _waitForLoadEvent(timeoutMs) {
        let cleanup = () => {};
        let settled = false;
        const promise = new Promise((resolve, reject) => {
            const listener = (src, method) => {
                if (settled || src.tabId !== this.tabId) return;
                if (method === 'Page.loadEventFired') {
                    settled = true;
                    cleanup();
                    resolve();
                }
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error(`TIMEOUT: page load ${timeoutMs}ms`));
            }, timeoutMs);
            cleanup = () => {
                clearTimeout(timer);
                chrome.debugger.onEvent.removeListener(listener);
            };
            chrome.debugger.onEvent.addListener(listener);
        });
        return {
            promise,
            cancel: () => {
                if (settled) return;
                settled = true;
                cleanup();
            },
        };
    }

    // ── Queries ───────────────────────────────────────────────────

    async waitForSelector(selector, { timeoutMs = 10000, pollMs = 250 } = {}) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const r = await this.evaluate(
                `!!document.querySelector(${JSON.stringify(selector)})`,
            );
            if (r.value === true) return;
            await sleep(pollMs);
        }
        throw new Error(`DOM_NOT_FOUND: ${selector} (timeout ${timeoutMs}ms)`);
    }

    // Wait until the selector matches AND the element is truly visible —
    // non-zero bounding box and not display:none. B站's Vue often hydrates
    // container DOM before the child is styled visible, so
    // waitForSelector can pass while click() still throws zero-size.
    async waitForVisible(selector, { timeoutMs = 10000, pollMs = 200 } = {}) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const r = await this.evaluate(`
                (() => {
                    const el = document.querySelector(${JSON.stringify(selector)});
                    if (!el) return false;
                    const rect = el.getBoundingClientRect();
                    if (rect.width === 0 || rect.height === 0) return false;
                    const cs = getComputedStyle(el);
                    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
                    return true;
                })()
            `);
            if (r.value === true) return;
            await sleep(pollMs);
        }
        throw new Error(`DOM_NOT_FOUND: ${selector} not visible (timeout ${timeoutMs}ms)`);
    }

    async evaluate(expression) {
        const r = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
        });
        if (r.exceptionDetails) {
            throw new Error(`evaluate: ${r.exceptionDetails.text}`);
        }
        return r.result;
    }

    async getTitle() {
        const r = await this.evaluate('document.title');
        return r.value;
    }

    async getUrl() {
        const r = await this.evaluate('location.href');
        return r.value;
    }

    // Returns element's bounding box in viewport coordinates, or throws.
    async _elementBox(selector) {
        const r = await this.evaluate(`
            (() => {
                const el = document.querySelector(${JSON.stringify(selector)});
                if (!el) return null;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) return null;
                return {
                    x: rect.left, y: rect.top,
                    w: rect.width, h: rect.height,
                    cx: rect.left + rect.width / 2,
                    cy: rect.top + rect.height / 2,
                };
            })()
        `);
        if (r.value == null) {
            throw new Error(`DOM_NOT_FOUND: ${selector} (or zero-size)`);
        }
        return r.value;
    }

    // ── Humanized interactions ────────────────────────────────────

    async click(selector) {
        await preActionDelay();
        // Retry zero-size: Vue/React animations can flicker an element
        // through rect=(0,0) mid-transition even after it's functionally
        // mounted. Three tries (≈600ms total) covers all the flicker
        // windows we've observed on bilibili t.bilibili.com.
        let box = null, lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                box = await this._elementBox(selector);
                break;
            } catch (e) {
                lastErr = e;
                if (!String(e.message).includes('zero-size') && !String(e.message).includes('DOM_NOT_FOUND')) throw e;
                await sleep(200 + attempt * 150);
            }
        }
        if (!box) throw lastErr;

        const bounds = {
            left:   box.x + 1,
            right:  box.x + box.w - 1,
            top:    box.y + 1,
            bottom: box.y + box.h - 1,
        };
        const { x, y } = jitterPoint(box.cx, box.cy, bounds);

        await this.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved', x, y,
        });
        await clickMoveGap();
        await this.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x, y, button: 'left', clickCount: 1,
        });
        await clickHold();
        await this.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x, y, button: 'left', clickCount: 1,
        });
    }

    // Type text at the given selector (clicks to focus first, unless
    // disabled). Per-key dispatchKeyEvent — anti-automation detectors
    // that check for keydown/keyup events see them.
    async type(selector, text, { focusFirst = true } = {}) {
        await preActionDelay();
        if (focusFirst) {
            await this.click(selector);
            await sleep(120);  // post-focus settle
        }
        for (const ch of text) {
            await this.send('Input.dispatchKeyEvent', {
                type: 'keyDown', text: ch,
            });
            await this.send('Input.dispatchKeyEvent', {
                type: 'keyUp', text: ch,
            });
            await typingInterval();
        }
    }

    // Native key press (e.g., 'Enter', 'Escape', 'Tab').
    async press(key) {
        await this.send('Input.dispatchKeyEvent', {
            type: 'keyDown', key, code: key,
        });
        await sleep(30);
        await this.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key, code: key,
        });
    }

    // Press a modified shortcut. Shape: { mods: ['Control'|'Shift'|'Alt'|'Meta'],
    // key: 'a'|'Enter'|... }. Modifiers are held for the duration of the
    // primary key. Used for Ctrl+A, Ctrl+Z, etc.
    async pressShortcut({ mods = [], key }) {
        const MOD_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
        let modifiers = 0;
        for (const m of mods) modifiers |= (MOD_BITS[m] || 0);
        for (const m of mods) {
            await this.send('Input.dispatchKeyEvent', {
                type: 'keyDown', key: m, code: m + 'Left',
            });
        }
        await this.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown', key, code: keyToCode(key), modifiers,
        });
        await sleep(30);
        await this.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key, code: keyToCode(key), modifiers,
        });
        for (const m of mods.slice().reverse()) {
            await this.send('Input.dispatchKeyEvent', {
                type: 'keyUp', key: m, code: m + 'Left',
            });
        }
    }

    // Evaluate a function expression with JSON-serializable args.
    // Encodes args inline so the function body sees them as locals. Use
    // this instead of string interpolation to avoid injection bugs and
    // quote-escaping pain.
    async evaluateFn(fn, args = []) {
        const argsJson = JSON.stringify(args);
        const expr = `(${fn.toString()}).apply(null, ${argsJson})`;
        const r = await this.evaluate(expr);
        return r.value;
    }

    // Like evaluateFn but for async page functions — awaits the promise
    // in the page before returning its resolved value. fetch() in page
    // context is NOT throttled in background tabs, unlike rAF/timers,
    // so this is the reliable channel for data extraction there.
    async evaluateAsyncFn(fn, args = []) {
        const argsJson = JSON.stringify(args);
        const expr = `(${fn.toString()}).apply(null, ${argsJson})`;
        const r = await this.send('Runtime.evaluate', {
            expression: expr,
            returnByValue: true,
            awaitPromise: true,
        });
        if (r.exceptionDetails) {
            const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description)
                || r.exceptionDetails.text || 'evaluateAsyncFn failed';
            throw new Error(`evaluateAsyncFn: ${desc}`);
        }
        return r.result.value;
    }

    // Force one BeginFrame in a backgrounded renderer. Chrome fully parks
    // rAF in inactive tabs, so rAF-gated hydration (Pinterest's search
    // masonry) never runs no matter how long we wait — focus emulation
    // alone doesn't lift the frame throttle. A CDP screenshot request
    // does: the renderer must produce a frame to satisfy it, and every
    // pending rAF callback runs with that frame. Undetectable from the
    // page world, unlike prototype shims on document.visibilityState.
    async pumpFrame() {
        try {
            await this.send('Page.captureScreenshot', {
                format: 'jpeg',
                quality: 10,
                optimizeForSpeed: true,
            });
        } catch (_) { /* best-effort — never fail the caller */ }
    }

    // Wait until at least one of the selectors is present. Returns the
    // first matching selector. Throws DOM_NOT_FOUND on timeout.
    // framePump: drive a BeginFrame per poll so rAF-gated renderers
    // make progress in background tabs (see pumpFrame).
    async waitForAnySelector(selectors, { timeoutMs = 10000, pollMs = 250, framePump = false } = {}) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (framePump) await this.pumpFrame();
            for (const sel of selectors) {
                const r = await this.evaluate(
                    `!!document.querySelector(${JSON.stringify(sel)})`,
                );
                if (r.value === true) return sel;
            }
            await sleep(pollMs);
        }
        throw new Error(
            `DOM_NOT_FOUND: none of [${selectors.join(', ')}] (timeout ${timeoutMs}ms)`,
        );
    }

    // Register a script to run on every new document load — useful for
    // patching page globals BEFORE any page script runs (e.g., stubbing
    // window.showOpenFilePicker before the platform calls it).
    async addScriptOnNewDocument(source) {
        const r = await this.send('Page.addScriptToEvaluateOnNewDocument', {
            source,
        });
        return r.identifier;
    }

    // Type text into a contenteditable element. B站's 动态 editor is a
    // contenteditable div — plain keyboard dispatch into a focused node
    // doesn't stick through React/Vue controllers that listen only for
    // input/compositionend. execCommand('insertText') dispatches a real
    // InputEvent that frameworks handle correctly.
    async typeContentEditable(selector, text) {
        await preActionDelay();
        await this.click(selector);
        await sleep(120);
        // Clear existing content first (select all + delete).
        await this.pressShortcut({ mods: ['Control'], key: 'a' });
        await sleep(80);
        await this.press('Delete');
        await sleep(100);
        const ok = await this.evaluateFn((sel, t) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            el.focus();
            return document.execCommand('insertText', false, t);
        }, [selector, text]);
        if (!ok) {
            // Fallback: per-key dispatch. Slower but Vue/React will at
            // least see individual input events from the focused node.
            for (const ch of text) {
                await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch });
                await this.send('Input.dispatchKeyEvent', { type: 'keyUp', text: ch });
                await typingInterval();
            }
        }
    }

    // ── File inputs (bypass OS dialog) ────────────────────────────

    async setFileInputFiles(selector, filePaths) {
        const doc = await this.send('DOM.getDocument');
        const q = await this.send('DOM.querySelector', {
            nodeId: doc.root.nodeId,
            selector,
        });
        if (!q.nodeId) {
            throw new Error(`DOM_NOT_FOUND: ${selector}`);
        }
        await this.send('DOM.setFileInputFiles', {
            nodeId: q.nodeId,
            files: filePaths,
        });
    }

    // Multi-step approach click — dispatches a trail of mouseMoved
    // events from an offset point to the target, then press + hold +
    // release. Some Vue trust gates (B站's topic-item binder is one)
    // appear to check the INCOMING MOUSE PATH, not just isTrusted: a
    // teleport-to-target + press fails them, but an arc of intermediate
    // mouseMoved events with realistic timing passes. Mirrors
    // Playwright's `page.mouse.move(..., steps=N)` pattern.
    async elaborateClick(cx, cy) {
        const offsetX = cx - 40;
        const offsetY = cy + 40;
        const lerp = (a, b, t) => a + (b - a) * t;
        const stepMove = async (fromX, fromY, toX, toY, steps) => {
            for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                await this.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    x: lerp(fromX, toX, t),
                    y: lerp(fromY, toY, t),
                });
                await sleep(15 + Math.random() * 10);
            }
        };
        await stepMove(offsetX - 30, offsetY + 20, offsetX, offsetY, 3);
        await sleep(80);
        await stepMove(offsetX, offsetY, cx, cy, 5);
        await sleep(120);
        await this.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1,
        });
        await sleep(80);
        await this.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1,
        });
    }

    // JS click — bypasses coordinate-based mouse simulation. Useful for
    // buttons that are animating or styled with transform:scale(0)
    // momentarily — getBoundingClientRect may flicker zero-size mid-
    // animation even though the element is functionally clickable.
    // The humanization pipeline applies to *typing* (keystroke cadence
    // is what anti-bot systems profile); a single JS click is
    // indistinguishable from coordinate click at the event-handler
    // level.
    async jsClick(selector) {
        await preActionDelay();
        const ok = await this.evaluateFn((sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            el.click();
            return true;
        }, [selector]);
        if (!ok) throw new Error(`DOM_NOT_FOUND: ${selector}`);
    }

    // Wait for the next Page.fileChooserOpened event on this tab.
    // Assumes Page.setInterceptFileChooserDialog(true) is already in
    // effect — enable it up-front (e.g., before navigate) rather than
    // per-click, otherwise the native OS dialog has a propagation-race
    // window where it flashes briefly before the intercept kicks in.
    waitForFileChooser({ timeoutMs = 8000 } = {}) {
        const tabId = this.tabId;
        return new Promise((resolve, reject) => {
            let settled = false;
            const listener = (src, method, params) => {
                if (settled || src.tabId !== tabId) return;
                if (method !== 'Page.fileChooserOpened') return;
                settled = true;
                cleanup();
                resolve(params);
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error(`TIMEOUT: file chooser did not open in ${timeoutMs}ms`));
            }, timeoutMs);
            const cleanup = () => {
                clearTimeout(timer);
                chrome.debugger.onEvent.removeListener(listener);
            };
            chrome.debugger.onEvent.addListener(listener);
        });
    }

    // ── Captures ──────────────────────────────────────────────────

    async screenshot() {
        const r = await this.send('Page.captureScreenshot', { format: 'png' });
        return r.data;  // base64 PNG
    }

    // ── Captcha detection ─────────────────────────────────────────

    // Heuristic scan for common human-verification widgets. Returns
    // the first match or null. Handlers SHOULD call this before
    // proceeding past critical steps and circuit-break if found.
    async detectCaptcha() {
        const r = await this.evaluate(`
            (() => {
                const selectors = [
                    'iframe[src*="geetest"]',
                    'iframe[src*="recaptcha"]',
                    'iframe[src*="hcaptcha"]',
                    '.geetest_holder',
                    '.geetest_panel',
                    '[class*="captcha"]:not([class*="captcha-container-placeholder"])',
                ];
                for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
                        return { selector: sel, outerHTML: el.outerHTML.slice(0, 200) };
                    }
                }
                return null;
            })()
        `);
        return r.value;
    }
}

// ──────────────────────────────────────────────────────────────────
// Convenience: create tab → attach → run fn → detach → remove tab
// ──────────────────────────────────────────────────────────────────

// If `keepTab: true`, the tab is left open after fn resolves/rejects —
// only the debugger is detached. Used for publisher flows where the
// user must visually review the filled draft and hit 发布 manually, so
// closing the tab would discard their work. Default is to remove the
// tab (suitable for fire-and-forget data-ingest flows like creator.*
// and inbox.fetch_*).
// Edge "startup boost" / background mode keeps this SW (and the NMH link)
// alive with zero browser windows open — the daily-Chrome-user case.
// tabs.create then fails instantly with "No current window", so fall back
// to creating an unfocused window of our own. The window stays behind the
// user's current app (focused: false) and auto-closes when its last tab is
// removed by withCdpTab's normal cleanup.
async function createTabEnsuringWindow(url, active) {
    try {
        return await new Promise((resolve, reject) => {
            chrome.tabs.create({ url, active }, (t) => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(`tabs.create: ${err.message}`));
                else resolve(t);
            });
        });
    } catch (e) {
        if (!/no current window|no window with id/i.test(e.message)) throw e;
        // focused follows `active`: read-side scrapes stay behind the user's
        // current app; interactive flows (publisher review, active: true)
        // need the window visible.
        const win = await new Promise((resolve, reject) => {
            chrome.windows.create({ url, focused: active }, (w) => {
                const err = chrome.runtime.lastError;
                if (err) {
                    const e2 = new Error(`windows.create: ${err.message}`);
                    e2.code = 'NO_BROWSER_WINDOW';
                    reject(e2);
                } else resolve(w);
            });
        });
        const t = win && win.tabs && win.tabs[0];
        if (!t) {
            const e3 = new Error('NO_BROWSER_WINDOW: window created without tab');
            e3.code = 'NO_BROWSER_WINDOW';
            throw e3;
        }
        return t;
    }
}

// ── Orphan-tab ledger ──
// A capture tab is written here right after creation and removed in
// withCdpTab's finally. If the SW dies mid-capture (runtime.reload()
// on a fast-channel update, browser kill), finally never runs and the
// tab outlives its capture. sweepOrphanTabs() on the next SW start
// closes those leftovers — matched by id AND origin, so a recycled
// tab id from a previous browser session can never take down a tab
// the user opened themselves.
const ORPHAN_LEDGER_KEY = 'wisp_cdp_orphan_tabs';

// Captures started in THIS SW life. The sweeper must never touch these:
// its 2s start delay does not guarantee it runs before the first capture
// — a request arriving right after SW wake creates its tab inside the
// window, and the sweep would kill the live capture it just ledgered
// (id + origin match). Orphans from a dead SW life are by definition
// not in this set, so skipping live ids never leaks a real orphan.
const _liveCaptureTabs = new Set();

async function _ledgerRead() {
    const s = await chrome.storage.local.get(ORPHAN_LEDGER_KEY);
    return s[ORPHAN_LEDGER_KEY] || [];
}

async function _ledgerWrite(rows) {
    await chrome.storage.local.set({ [ORPHAN_LEDGER_KEY]: rows });
}

async function _ledgerAdd(tabId, url) {
    _liveCaptureTabs.add(tabId);
    const rows = (await _ledgerRead()).filter((r) => r.id !== tabId);
    rows.push({ id: tabId, origin: new URL(url).origin });
    await _ledgerWrite(rows);
}

async function _ledgerRemove(tabId) {
    _liveCaptureTabs.delete(tabId);
    await _ledgerWrite((await _ledgerRead()).filter((r) => r.id !== tabId));
}

// Browser restart invalidates every tab id in the ledger — and worse,
// session restore can hand a recycled id to a tab the user actually
// wants (same site ⇒ origin match ⇒ sweep would kill it). onStartup
// fires only on real browser launch, so it drops the ledger instead.
export async function clearOrphanTabLedger() {
    try { await _ledgerWrite([]); } catch (_) { /* noop */ }
}

export async function sweepOrphanTabs() {
    let rows;
    try { rows = await _ledgerRead(); } catch (_) { return; }
    for (const row of rows) {
        if (_liveCaptureTabs.has(row.id)) continue; // active capture, not an orphan
        try {
            const tab = await new Promise((resolve) => {
                chrome.tabs.get(row.id, (t) => {
                    void chrome.runtime.lastError;
                    resolve(t || null);
                });
            });
            if (tab && typeof tab.url === 'string' && tab.url.startsWith(row.origin)) {
                await new Promise((resolve) => {
                    chrome.tabs.remove(row.id, () => {
                        void chrome.runtime.lastError;
                        resolve();
                    });
                });
                console.log('[cdp] swept orphan capture tab', row.id, row.origin);
            }
        } catch (_) { /* tab already gone */ }
        // Row is consumed either way — removed per-id (not a bulk clear)
        // so a capture that started while we sweep keeps its ledger row.
        try { await _ledgerRemove(row.id); } catch (_) { /* noop */ }
    }
}

// `blankFirst` opens the tab on about:blank and leaves navigation to the
// caller. Callers that observe the page load (CDP Network/Page events) need
// this: a tab created straight on the target is already fetching before the
// debugger attaches, so whether an event is seen becomes a coin flip — the
// resource extractor measured the same page settling at 2.0s or 3.7s run to
// run depending on which side of the race it landed.
export async function withCdpTab(initialUrl, fn, { keepTab = false, active = false, blankFirst = false, reuseTabId = null, owned = false, sessionFactory = null } = {}) {
    const tab = reuseTabId === null
        ? await createTabEnsuringWindow(blankFirst ? 'about:blank' : initialUrl, active)
        : await chrome.tabs.get(reuseTabId);
    try { await _ledgerAdd(tab.id, initialUrl); } catch (_) { /* ledger is best-effort */ }
    const session = sessionFactory ? sessionFactory(tab.id) : new CdpSession(tab.id);
    try {
        await session.attach();
        // Background tabs (active:false) are throttled by Chrome: rAF pauses
        // and lazy/virtualized renderers (e.g. Pinterest's search grid) never
        // paint, so selector waits time out with DOM_NOT_FOUND even though the
        // page loaded fine. Force the renderer to treat the tab as focused so
        // it paints — WITHOUT stealing the user's real tab focus (keeps Wisp
        // non-disruptive). Best-effort: ignore if the domain is unavailable.
        try {
            await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        } catch (_) { /* noop — older Chrome / domain unavailable */ }
        return await fn(session, tab);
    } finally {
        try { await session.detach(); } catch (_) { /* noop */ }
        if (!keepTab) {
            try {
                await new Promise((resolve) => {
                    chrome.tabs.remove(tab.id, () => resolve());
                });
            } catch (_) { /* noop */ }
        }
        // keepTab tabs are intentional (publisher drafts) — either way
        // this tab is no longer ours to sweep.
        if (!keepTab || !owned) {
            try { await _ledgerRemove(tab.id); } catch (_) { /* noop */ }
        }
    }
}

// ──────────────────────────────────────────────────────────────────
// Error classification (maps thrown errors to PROTOCOL.md codes)
// ──────────────────────────────────────────────────────────────────

export function pageUnreachable() {
    return Object.assign(new Error('NETWORK_ERROR: page unreachable'), { code: 'NETWORK_ERROR' });
}

// The site never opened: the tab shows the browser's own error page, or never left
// about:blank. Readers find no images there, which used to be reported as an empty
// search. The desktop matches on "page unreachable".
export function assertPageOpened(url) {
    if (/^(chrome|edge)-error:/.test(url || '')) throw pageUnreachable();
    if (url === 'about:blank') throw Object.assign(new Error('TIMEOUT: page never started loading'), { code: 'TIMEOUT' });
}

export function classifyCdpError(err) {
    const msg = (err && err.message) || String(err);
    if (msg.startsWith('DOM_NOT_FOUND')) return 'DOM_NOT_FOUND';
    if (msg.startsWith('TIMEOUT')) return 'TIMEOUT';
    if (/no current window|no window with id/i.test(msg)) return 'NO_BROWSER_WINDOW';
    if (msg.includes('attach')) return 'INTERNAL';  // debugger attach failure
    if (msg.toLowerCase().includes('captcha')) return 'CAPTCHA_REQUIRED';
    return 'INTERNAL';
}

export async function closeOwnedCdpTab(tabId) {
    try { await chrome.tabs.remove(tabId); } catch (_) {}
    try { await _ledgerRemove(tabId); } catch (_) {}
}
