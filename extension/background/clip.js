/*
 * Web-clipper entry points — the irreducible in-browser invocation surfaces.
 *
 * A clipper's *invocation points* (context menu, keyboard command) can only
 * live in the extension, so they are declared/registered here once. The actual
 * capture + save logic lives DESKTOP-SIDE: each invocation sends a thin,
 * fire-and-forget `reference.clip` event to the Nephele app, which decides what
 * to do (fetch the image full-res, save the page, etc.) and evolves via fast
 * self-update — no extension re-submission for new clip behaviour.
 *
 * The one page-read this module does — clip-time post context — is equally
 * irreducible: only at the click, in the LIVE tab (the user's real scroll
 * position), can the clicked image be tied to its enclosing post or quoted
 * original block on a repost/retweet/reblog. All fields returned are
 * page-controlled input that the desktop MUST validate (docs/SECURITY.md).
 *
 * Payload shape (reference.clip event):
 *   { kind: 'image'|'link'|'selection'|'page',
 *     src_url, link_url, selection_text, page_url, tab_id, tab_title,
 *     post_url?, post_time?, post_author?, is_repost? }
 */

const MENU_ROOT = 'nephele-clip';
const MENU_CONTEXTS = ['image', 'link', 'selection', 'page'];

// Hosts where feed/repost DOM context disambiguates the original publisher
// from a reposter / retweeter / reblogger.
const POST_CONTEXT_HOSTS = [
    'bilibili.com',
    'x.com',
    'twitter.com',
    'weibo.com',
    'weibo.cn',
    'tumblr.com',
    'lofter.com',
    'bsky.app',
    'pawoo.net',
    'baraag.net',
    'misskey.io',
];

function _classify(info) {
    if (info.srcUrl) return 'image';
    if (info.linkUrl) return 'link';
    if (info.selectionText) return 'selection';
    return 'page';
}

export function _isPostContextHost(pageUrl) {
    try {
        const host = new URL(pageUrl).hostname.toLowerCase();
        return POST_CONTEXT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    } catch (_) {
        return false;
    }
}

/**
 * Runs IN PAGE via chrome.scripting.executeScript — MUST stay 100%
 * self-contained (zero closure over module scope).
 *
 * Locates the clicked <img> in the live DOM and walks to its innermost
 * enclosing post — preferring any quoted/reblogged original container over the
 * outer reposter shell so reposted images attribute to the ORIGINAL publisher.
 *
 * Returns { post_url?, post_time?, post_author?, is_repost? } or null.
 */
export function pagePostContext(srcUrl, linkUrl) {
    try {
        const host = (location.hostname || '').toLowerCase();
        const cleanText = (s, maxLen = 80) => String(s || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
        const absUrl = (href) => {
            if (!href) return '';
            try { return new URL(href, location.href).href; } catch (_) { return ''; }
        };

        // 1. Locate the clicked <img> by exact src or stable CDN asset token.
        const deriveToken = (raw) => {
            try {
                const u = new URL(raw, location.href);
                const p = u.pathname || '';
                if (p.includes('/bfs/')) {
                    return (p.split('/').pop() || '').split('@')[0].toLowerCase();
                }
                const tw = p.match(/\/media\/([A-Za-z0-9_-]{6,})/);
                if (tw) return tw[1].toLowerCase();
                const seg = (p.split('/').filter(Boolean).pop() || '').split('@')[0].split('!')[0];
                const stem = seg.replace(/\.[a-z0-9]{2,5}$/i, '');
                return stem.length >= 6 ? stem.toLowerCase() : '';
            } catch (_) {
                return '';
            }
        };

        const imgs = Array.from(document.images || []);
        let img = imgs.find((i) => i.currentSrc === srcUrl || i.src === srcUrl) || null;
        if (!img) {
            const tok = deriveToken(srcUrl);
            if (tok) {
                img = imgs.find((i) => {
                    const cur = (i.currentSrc || i.src || '').toLowerCase();
                    if (cur.includes(tok)) return true;
                    const sset = (i.getAttribute('srcset') || '').toLowerCase();
                    return sset.includes(tok);
                }) || null;
            }
        }

        // ── Bilibili (feed cards + opus/dynamic repost detail pages) ─────────
        if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
            if (!img) return null;
            const quote = img.closest('.bili-dyn-content__orig, .dyn-orig-card, .opus-module-orig, [class*="dyn-content__orig"]');
            const card = img.closest('.bili-dyn-item, .opus-detail, .bili-opus-view, .dyn-card-opus') || quote;
            if (!card && !quote) return null;

            const idsIn = (scope) => {
                const urls = new Set();
                for (const a of scope.querySelectorAll('a[href]')) {
                    const href = a.href || a.getAttribute('href') || '';
                    const mOpus = href.match(/(?:t\.bilibili\.com|bilibili\.com\/opus)\/(\d{8,24})/);
                    if (mOpus) urls.add(`https://www.bilibili.com/opus/${mOpus[1]}`);
                    const mBv = href.match(/bilibili\.com\/video\/(BV[0-9A-Za-z]{8,16})/);
                    if (mBv) urls.add(`https://www.bilibili.com/video/${mBv[1]}`);
                }
                for (const el of scope.querySelectorAll('[data-url]')) {
                    const v = (el.getAttribute('data-url') || '').trim();
                    if (/^\d{8,24}$/.test(v)) urls.add(`https://www.bilibili.com/opus/${v}`);
                }
                return urls;
            };

            const origAuthorIn = (scope) => {
                const nameEl = scope.querySelector(
                    '.bili-dyn-orig-author__name, [class*="orig-author__name"], [class*="orig-author"] [class*="name"], .bili-dyn-title__text',
                );
                const rawName = cleanText(nameEl ? nameEl.textContent : '').replace(/^@+/, '').trim();
                let uid = '';
                for (const a of scope.querySelectorAll('a[href*="space.bilibili.com/"]')) {
                    const m = (a.href || a.getAttribute('href') || '').match(/space\.bilibili\.com\/(\d+)/);
                    if (m) { uid = m[1]; break; }
                }
                if (!uid) {
                    const midEl = scope.querySelector('[data-mid], [data-bilili-mid]');
                    const mid = midEl && (midEl.getAttribute('data-mid') || midEl.getAttribute('data-bilili-mid') || '');
                    if (/^\d+$/.test(mid)) uid = mid;
                }
                return { author: rawName, uid };
            };

            if (quote) {
                // Reposted dynamic: NEVER fall back to outer `card` IDs or outer
                // `.bili-dyn-time` — those belong to the reposter!
                const urls = idsIn(quote);
                const { author, uid } = origAuthorIn(quote);
                const qt = quote.querySelector('.bili-dyn-time');
                let postUrl = urls.size === 1 ? [...urls][0] : '';
                if (!postUrl && uid) postUrl = `https://space.bilibili.com/${uid}`;
                const postTime = qt ? cleanText(qt.textContent, 40) : '';
                return (postUrl || postTime || author)
                    ? { post_url: postUrl, post_time: postTime, post_author: author, is_repost: true }
                    : { is_repost: true };
            }

            const urls = idsIn(card);
            const t = card.querySelector('.bili-dyn-time');
            const authorEl = card.querySelector('.bili-dyn-title__text, .opus-module-author__name');
            const out = {
                post_url: urls.size === 1 ? [...urls][0] : '',
                post_time: t ? cleanText(t.textContent, 40) : '',
                post_author: cleanText(authorEl ? authorEl.textContent : '').replace(/^@+/, ''),
            };
            return (out.post_url || out.post_time || out.post_author) ? out : null;
        }

        // ── X / Twitter (retweets & quote tweets) ────────────────────────────
        if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) {
            const RESERVED = new Set(['i', 'intent', 'home', 'explore', 'search', 'hashtag', 'messages', 'notifications', 'settings']);
            const parseStatusUrl = (raw) => {
                const full = absUrl(raw);
                const m = full.match(/^https?:\/\/(?:[\w-]+\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,20})\/status\/(\d+)/i);
                if (!m || RESERVED.has(m[1].toLowerCase())) return null;
                return { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
            };

            const directLink = (img && img.closest('a[href*="/status/"]')?.getAttribute('href')) || linkUrl || '';
            const directHit = parseStatusUrl(directLink);

            const article = img ? img.closest('article[data-testid="tweet"], article') : null;
            const pageStatus = parseStatusUrl(location.href);
            const hasSocialRepost = !!(article && article.querySelector('[data-testid="socialContext"]'));

            // Detect inner Quote Tweet container: an ancestor between `img` and
            // `article` that carries its own `[data-testid="User-Name"]` distinct
            // from the outer article's first `[data-testid="User-Name"]`.
            const outerUserEl = article ? article.querySelector('[data-testid="User-Name"]') : null;
            let quoteBox = null;
            if (img && article) {
                let cur = img.parentElement;
                while (cur && cur !== article) {
                    const innerUser = cur.querySelector('[data-testid="User-Name"]');
                    if (innerUser && innerUser !== outerUserEl) {
                        quoteBox = cur;
                        break;
                    }
                    cur = cur.parentElement;
                }
            }

            const handleFromUserBox = (userEl) => {
                if (!userEl) return '';
                const txt = userEl.textContent || '';
                const m = txt.match(/@([A-Za-z0-9_]{1,15})\b/);
                if (m && !RESERVED.has(m[1].toLowerCase())) return m[1];
                for (const a of userEl.querySelectorAll('a[href]')) {
                    const hm = (a.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
                    if (hm && !RESERVED.has(hm[1].toLowerCase())) return hm[1];
                }
                return '';
            };

            const scope = quoteBox || article;
            let statusHit = directHit;
            if (quoteBox && statusHit && pageStatus && statusHit.id === pageStatus.id) {
                // Guard against a wrapper link pointing at the outer quote tweet id.
                statusHit = null;
            }
            if (!statusHit && scope) {
                for (const a of scope.querySelectorAll('a[href*="/status/"]')) {
                    if (!quoteBox && outerUserEl && quoteBox !== scope) {
                        // Ignore links inside a nested quote card when clipping the outer tweet's own image.
                        const nestedUser = a.closest('div')?.querySelector?.('[data-testid="User-Name"]');
                        if (nestedUser && nestedUser !== outerUserEl) continue;
                    }
                    const parsed = parseStatusUrl(a.getAttribute('href') || a.href || '');
                    if (parsed) { statusHit = parsed; break; }
                }
            }

            const scopeUserEl = quoteBox
                ? quoteBox.querySelector('[data-testid="User-Name"]')
                : outerUserEl;
            const handle = (statusHit && statusHit.handle) || handleFromUserBox(scopeUserEl);
            const timeEl = scope ? scope.querySelector('time[datetime]') : null;
            const isoTime = (timeEl && timeEl.getAttribute('datetime')) || '';
            const isRepost = Boolean(
                quoteBox
                || hasSocialRepost
                || (pageStatus && handle && pageStatus.handle.toLowerCase() !== handle.toLowerCase()),
            );
            const postUrl = (statusHit && statusHit.url) || (isRepost && handle ? `https://x.com/${handle}` : '');
            if (!postUrl && !handle && !isoTime) return null;
            return {
                post_url: postUrl,
                post_time: cleanText(isoTime, 40),
                post_author: handle ? `@${handle}` : '',
                is_repost: isRepost,
            };
        }

        // ── Weibo (desktop Feed_retweet & mobile m.weibo.cn reposts) ─────────
        if (host === 'weibo.com' || host.endsWith('.weibo.com') || host === 'weibo.cn' || host.endsWith('.weibo.cn')) {
            if (!img) return null;
            const quote = img.closest(
                '[class*="Feed_retweet"], [class*="retweet"], .wbpro-feed-repost, [node-type="feed_list_forwardContent"], .weibo-rp',
            );
            const card = img.closest('article, [class*="Feed_wrap"], [action-type="feed_list_item"], .card-main') || quote;
            const scope = quote || card;
            if (!scope) return null;

            let postUrl = '';
            let postTime = '';
            const parseWeiboPermalink = (href) => {
                const full = absUrl(href);
                const m1 = full.match(/^https?:\/\/(?:www\.)?weibo\.com\/(\d+)\/([A-Za-z0-9]{6,20})(?:[/?#]|$)/i);
                if (m1) return `https://weibo.com/${m1[1]}/${m1[2]}`;
                const m2 = full.match(/^https?:\/\/m\.weibo\.cn\/(?:status|detail)\/([A-Za-z0-9]{6,24})(?:[/?#]|$)/i);
                if (m2) return `https://m.weibo.cn/status/${m2[1]}`;
                return '';
            };

            const timeAnchors = scope.querySelectorAll(
                'a[class*="head-info_time"], a[node-type="feed_list_item_date"], a[href*="/status/"], a[href*="/detail/"], a[href*="weibo.com/"]',
            );
            for (const a of timeAnchors) {
                if (!quote && a.closest('[class*="Feed_retweet"], [class*="retweet"], .wbpro-feed-repost, .weibo-rp')) {
                    continue;
                }
                const p = parseWeiboPermalink(a.getAttribute('href') || a.href || '');
                if (p) {
                    postUrl = p;
                    postTime = cleanText(a.getAttribute('title') || a.textContent || '', 40);
                    break;
                }
            }

            let author = '';
            if (quote) {
                const nickEl = quote.querySelector(
                    '[class*="detail_nick"], [class*="retweet"] a[usercard], a[nick-name], a[href*="/n/"], a[href*="/u/"]',
                );
                author = cleanText(nickEl ? (nickEl.getAttribute('nick-name') || nickEl.textContent) : '').replace(/^@+/, '');
                if (!author) {
                    const mAt = (quote.textContent || '').match(/@([^\s:：@]{1,30})/);
                    if (mAt) author = cleanText(mAt[1]);
                }
            } else {
                const nickEl = scope.querySelector(
                    'header [class*="head_name"], [class*="head_nick"], a[nick-name], .m-text-cut',
                );
                author = cleanText(nickEl ? (nickEl.getAttribute('nick-name') || nickEl.textContent) : '').replace(/^@+/, '');
            }

            return (postUrl || postTime || author || quote)
                ? { post_url: postUrl, post_time: postTime, post_author: author, is_repost: Boolean(quote) }
                : null;
        }

        // ── Tumblr (reblog trail & Source: original-blog footer) ─────────────
        if (host === 'tumblr.com' || host.endsWith('.tumblr.com')) {
            if (!img) return null;
            const article = img.closest('article, .post, [data-id]');
            if (!article) return null;

            const RESERVED_TUMBLR = new Set(['www', 'assets', 'media', 'staff', 'explore', 'search', 'tagged', 'dashboard', 'settings', 'login', 'register', 'blog']);
            const parseTumblrBlog = (href) => {
                const full = absUrl(href);
                const mSub = full.match(/^https?:\/\/([\w-]+)\.tumblr\.com(?:\/post\/(\d+))?/i);
                if (mSub && !RESERVED_TUMBLR.has(mSub[1].toLowerCase())) {
                    return {
                        blog: mSub[1],
                        url: mSub[2] ? `https://${mSub[1]}.tumblr.com/post/${mSub[2]}` : `https://${mSub[1]}.tumblr.com`,
                    };
                }
                const mPath = full.match(/^https?:\/\/(?:www\.)?tumblr\.com\/(?:blog\/view\/)?([\w-]+)(?:\/(\d+))?/i);
                if (mPath && !RESERVED_TUMBLR.has(mPath[1].toLowerCase())) {
                    return {
                        blog: mPath[1],
                        url: mPath[2] ? `https://www.tumblr.com/${mPath[1]}/${mPath[2]}` : `https://www.tumblr.com/${mPath[1]}`,
                    };
                }
                return null;
            };

            // 1. Explicit "Source: <blog>" footer attribution wins first on reblogs.
            for (const a of article.querySelectorAll('a[href*="tumblr.com"]')) {
                const txt = (a.textContent || '').trim();
                const parentTxt = (a.parentElement?.textContent || '').trim();
                if (/^(?:Source|来源)\s*[:：]/i.test(txt) || /^(?:Source|来源)\s*[:：]/i.test(parentTxt)) {
                    const hit = parseTumblrBlog(a.getAttribute('href') || a.href || '');
                    if (hit) {
                        return { post_url: hit.url, post_author: hit.blog, is_repost: true };
                    }
                }
            }

            // 2. Reblog trail item directly enclosing the image.
            const trailItem = img.closest('[class*="reblog-list-item"], [class*="trail-item"], [data-trail-item]');
            if (trailItem) {
                for (const a of trailItem.querySelectorAll('a[href*="tumblr.com"]')) {
                    const hit = parseTumblrBlog(a.getAttribute('href') || a.href || '');
                    if (hit) {
                        return { post_url: hit.url, post_author: hit.blog, is_repost: true };
                    }
                }
            }
            return null;
        }

        // ── Lofter (reblog / 转载自 original post link) ──────────────────────
        if (host === 'lofter.com' || host.endsWith('.lofter.com')) {
            if (!img) return null;
            const box = img.closest('.m-post, .post, article, .cnt, .block') || document.body;
            const curSub = host.endsWith('.lofter.com') ? host.slice(0, -'.lofter.com'.length) : 'www';
            for (const a of box.querySelectorAll('a[href*=".lofter.com/post/"]')) {
                const full = absUrl(a.getAttribute('href') || a.href || '');
                const m = full.match(/^https?:\/\/([\w-]+)\.lofter\.com\/post\/([\w-]+)/i);
                if (m && m[1].toLowerCase() !== 'www' && m[1].toLowerCase() !== curSub) {
                    return {
                        post_url: `https://${m[1]}.lofter.com/post/${m[2]}`,
                        post_author: m[1],
                        is_repost: true,
                    };
                }
            }
            return null;
        }

        // ── Bluesky (reposts & quoted posts) ─────────────────────────────────
        if (host === 'bsky.app' || host.endsWith('.bsky.app')) {
            if (!img) return null;
            let cur = img.parentElement;
            while (cur && cur !== document.body) {
                for (const a of cur.querySelectorAll('a[href*="/profile/"][href*="/post/"]')) {
                    const full = absUrl(a.getAttribute('href') || a.href || '');
                    const m = full.match(/^https?:\/\/bsky\.app\/profile\/([\w.:%-]+)\/post\/(\w+)/i);
                    if (m) {
                        const handle = decodeURIComponent(m[1]);
                        return {
                            post_url: `https://bsky.app/profile/${m[1]}/post/${m[2]}`,
                            post_author: `@${handle}`,
                            is_repost: !location.pathname.toLowerCase().includes(`/profile/${m[1].toLowerCase()}/post/${m[2].toLowerCase()}`),
                        };
                    }
                }
                cur = cur.parentElement;
            }
            return null;
        }

        // ── Mastodon / Misskey (Pawoo, Baraag, Misskey boosts/renotes) ───────
        if (host === 'pawoo.net' || host === 'baraag.net' || host === 'misskey.io') {
            if (!img) return null;
            const status = img.closest('.status, .detailed-status, article, .xcSej');
            if (!status) return null;
            for (const a of status.querySelectorAll('a[href*="/@"], a[href*="/notes/"]')) {
                const full = absUrl(a.getAttribute('href') || a.href || '');
                const mMasto = full.match(/^https?:\/\/(pawoo\.net|baraag\.net)\/@([\w-]+)\/(\d+)/i);
                if (mMasto) {
                    return {
                        post_url: `https://${mMasto[1].toLowerCase()}/@${mMasto[2]}/${mMasto[3]}`,
                        post_author: `@${mMasto[2]}`,
                        is_repost: Boolean(status.querySelector('.status__prepend')),
                    };
                }
                const mMk = full.match(/^https?:\/\/misskey\.io\/notes\/([a-z0-9]{8,24})/i);
                if (mMk) {
                    const userLink = status.querySelector('a[href^="/@"]');
                    const um = (userLink?.getAttribute('href') || '').match(/^\/@([\w.-]+)/);
                    return {
                        post_url: `https://misskey.io/notes/${mMk[1]}`,
                        post_author: um ? `@${um[1]}` : '',
                        is_repost: !location.pathname.toLowerCase().includes(`/notes/${mMk[1].toLowerCase()}`),
                    };
                }
            }
            return null;
        }

        return null;
    } catch (_) {
        return null;
    }
}

/**
 * Collect { post_url?, post_time?, post_author?, is_repost? } for an image
 * clip from the live tab, or null. Bounded: known hosts only, 1.5s budget,
 * never throws — a failure degrades to the plain payload.
 */
async function _collectPostContext(tabId, srcUrl, linkUrl) {
    if (!chrome.scripting?.executeScript) return null;
    try {
        const run = chrome.scripting.executeScript({
            target: { tabId },
            func: pagePostContext,
            args: [String(srcUrl || ''), String(linkUrl || '')],
        });
        const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), 1500); });
        const results = await Promise.race([run, timeout]);
        const value = Array.isArray(results) ? results[0]?.result : null;
        if (!value || typeof value !== 'object') return null;
        const out = {};
        if (typeof value.post_url === 'string' && value.post_url) out.post_url = value.post_url.slice(0, 240);
        if (typeof value.post_time === 'string' && value.post_time) out.post_time = value.post_time.slice(0, 40);
        if (typeof value.post_author === 'string' && value.post_author) out.post_author = value.post_author.slice(0, 80);
        if (value.is_repost === true) out.is_repost = true;
        return Object.keys(out).length ? out : null;
    } catch (_) {
        return null;  // page gone / no injection rights (chrome://) — clip proceeds bare
    }
}

/**
 * Wire the clip surfaces. `sendClip(payload)` is a caller-supplied callback that
 * fire-and-forget delivers a reference.clip event to the desktop (returns
 * truthy on success). Listeners are registered at module top-level (every SW
 * wake); the menu itself is created in onInstalled (persists across wakes).
 */
export function installClipSurfaces(sendClip) {
    // Create the menu on install/update. removeAll first so an updated title /
    // context set replaces cleanly (create with a duplicate id throws).
    chrome.runtime.onInstalled.addListener(() => {
        try {
            chrome.contextMenus.removeAll(() => {
                void chrome.runtime.lastError;  // ignore "no menus" on first run
                chrome.contextMenus.create({
                    id: MENU_ROOT,
                    title: '保存到 Nephele',
                    contexts: MENU_CONTEXTS,
                });
            });
        } catch (_) {
            // contextMenus unavailable (permission stripped) — clip via command still works.
        }
    });

    if (chrome.contextMenus?.onClicked) {
        chrome.contextMenus.onClicked.addListener((info, tab) => {
            if (info.menuItemId !== MENU_ROOT) return;
            const payload = {
                kind: _classify(info),
                src_url: info.srcUrl || '',
                link_url: info.linkUrl || '',
                selection_text: info.selectionText || '',
                page_url: info.pageUrl || tab?.url || '',
                tab_id: tab?.id ?? null,
                tab_title: tab?.title || '',
            };
            // Image clips on known feed/repost hosts: enrich with the enclosing
            // post's original context from the LIVE tab.
            if (payload.kind === 'image' && tab?.id != null && _isPostContextHost(payload.page_url)) {
                _collectPostContext(tab.id, payload.src_url, payload.link_url)
                    .then((ctx) => sendClip(ctx ? { ...payload, ...ctx } : payload))
                    .catch(() => sendClip(payload));
                return;
            }
            sendClip(payload);
        });
    }

    if (chrome.commands?.onCommand) {
        chrome.commands.onCommand.addListener((command, tab) => {
            if (command !== 'clip-page') return;
            sendClip({
                kind: 'page',
                src_url: '',
                link_url: '',
                selection_text: '',
                page_url: tab?.url || '',
                tab_id: tab?.id ?? null,
                tab_title: tab?.title || '',
            });
        });
    }
}
