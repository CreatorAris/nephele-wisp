import { CdpSession, pageUnreachable } from '../cdp.js';
import { sleep } from '../humanize.js';

const PINTEREST_HOST = /(^|\.)pinterest\.com$/;

function failure(code, message) {
    return Object.assign(new Error(`${code}: ${message}`), { code });
}

// Pinterest reads only the top document. An unrelated extension iframe can
// deny debugger access to the whole tab; scripting checks its target document.
export class PinterestSession extends CdpSession {
    constructor(tabId, deadline) {
        super(tabId);
        this.deadline = deadline;
        this.scripted = false;
        this.readDiagnostics = { read_path: 'cdp' };
    }

    async _fallback(error, stage) {
        if (!String(error?.message).includes('Cannot access a chrome-extension:// URL of different extension')) throw error;
        await super.detach();
        this.scripted = true;
        this.readDiagnostics = { read_path: 'scripting', fallback_reason: 'extension_conflict', failed_stage: stage };
        console.info('[Pinterest] extension conflict; reading top document via scripting', stage);
    }

    async attach() {
        if (this.scripted) return;
        try { await super.attach(); }
        catch (error) { await this._fallback(error, 'attach'); }
    }

    async send(method, params = {}, options = {}) {
        if (this.scripted) throw failure('CDP_UNAVAILABLE', 'Pinterest is using scripting');
        return super.send(method, params, options);
    }

    async _script(fn, args) {
        const remaining = this.deadline - Date.now();
        if (remaining <= 0) throw failure('TIMEOUT', 'Pinterest read budget exhausted');
        let timer;
        try {
            return await Promise.race([
                (async () => {
                    const tab = await chrome.tabs.get(this.tabId);
                    if (Date.now() >= this.deadline) throw failure('TIMEOUT', 'Pinterest read budget exhausted');
                    const url = new URL(tab.url || 'about:blank');
                    this.readDiagnostics.top_origin = url.origin;
                    if (url.protocol !== 'https:' || !PINTEREST_HOST.test(url.hostname)) {
                        const code = url.protocol === 'chrome-extension:' ? 'EXTENSION_CONFLICT' : 'SITE_BLOCKED';
                        throw failure(code, 'Pinterest search left the expected website');
                    }
                    const [document] = await chrome.scripting.executeScript({
                        target: { tabId: this.tabId, frameIds: [0] },
                        func: () => location.origin,
                    });
                    if (document?.result !== url.origin || !document.documentId) {
                        throw failure('SITE_BLOCKED', 'Pinterest document changed during read');
                    }
                    if (Date.now() >= this.deadline) throw failure('TIMEOUT', 'Pinterest read budget exhausted');
                    const [result] = await chrome.scripting.executeScript({
                        target: { tabId: this.tabId, documentIds: [document.documentId] },
                        func: fn, args,
                    });
                    if (!result || result.error) throw failure('SCRIPT_FAILED', 'Pinterest page script failed');
                    return result.result;
                })().catch(error => {
                    throw /showing error page/i.test(error?.message) ? pageUnreachable() : error;
                }),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(failure('TIMEOUT', 'Pinterest read budget exhausted')), remaining);
                }),
            ]);
        } finally { clearTimeout(timer); }
    }

    async evaluateFn(fn, args = []) {
        if (!this.scripted) {
            try { return await super.evaluateFn(fn, args); }
            catch (error) { await this._fallback(error, 'evaluate'); }
        }
        return this._script(fn, args);
    }

    async evaluateAsyncFn(fn, args = []) {
        if (!this.scripted) {
            try { return await super.evaluateAsyncFn(fn, args); }
            catch (error) { await this._fallback(error, 'evaluate_async'); }
        }
        return this._script(fn, args);
    }

    async getUrl() {
        return this.evaluateFn(() => location.href);
    }

    async navigate(url, { timeoutMs = 30000 } = {}) {
        if (!this.scripted) {
            try { return await super.navigate(url, { timeoutMs }); }
            catch (error) { await this._fallback(error, 'navigate'); }
        }
        await chrome.tabs.update(this.tabId, { url });
        const deadline = Math.min(this.deadline, Date.now() + timeoutMs);
        while (Date.now() < deadline) {
            const tab = await chrome.tabs.get(this.tabId);
            if (tab.status === 'complete' && tab.url && tab.url !== 'about:blank') {
                try {
                    const parsed = new URL(tab.url);
                    if (parsed.protocol === 'https:' && PINTEREST_HOST.test(parsed.hostname)) return;
                } catch {}
            }
            await sleep(200);
        }
        throw failure('TIMEOUT', 'Pinterest navigation timed out');
    }
}
