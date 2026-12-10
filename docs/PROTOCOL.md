# Wisp Protocol v1

The wire protocol between Nephele Workshop (desktop) and the Wisp
extension (browser). This document is the authoritative contract —
any behavior change MUST update this file in the same commit.

## Transport

Native Messaging over stdio, as specified by Chrome's Native Messaging
API. Messages are UTF-8 JSON preceded by a 32-bit little-endian length
prefix. Chrome enforces a 1 MB per-message cap (binary assets are
transferred out-of-band, see "Large Binary Transfer").

```
[4 bytes: uint32 LE message length] [N bytes: UTF-8 JSON payload]
```

Nephele registers a Native Messaging Host named
`com.arisfusion.nephele_wisp`. The manifest's `path` field points at
`%NEPHELE_INSTALL%\nephele.exe --nmh`. The extension initiates the
connection via `chrome.runtime.connectNative("com.arisfusion.nephele_wisp")`.

## Topology

The desktop side of the bridge is split across two processes:

1. **NMH subprocess** — spawned by Chrome/Edge per Native Messaging
   connection. Owns stdio with the browser. Handles `system.*` requests
   locally (handshake, heartbeat) without needing any other process.
2. **Nephele Workshop UI process** — the long-running desktop app.
   Handles business requests (`publisher.*`, `creator.*`, `inbox.*`,
   `scheduler.*`). Exposes a local TCP server on `127.0.0.1` using the
   same framed JSON envelope as the browser wire protocol.

Message flow for a business request:

```
Browser extension
    ⇅ stdio (framed JSON)
NMH subprocess
    ⇅ TCP 127.0.0.1:<port> (framed JSON, identical envelope)
Nephele UI process (business handlers)
```

`system.*` messages terminate at the NMH subprocess — the UI is not
consulted, so handshake succeeds even if the UI is closed.

Any non-`system.*` request when the UI is absent returns
`NEPHELE_NOT_RUNNING`. The extension surfaces this as a
"Nephele Workshop is not running" hint, and the desktop side SHOULD
NOT auto-retry — the user launches Nephele and retries manually.

### Endpoint discovery

On startup, the Nephele UI process:

1. Binds to `127.0.0.1` on an OS-assigned port.
2. Writes `%APPDATA%\Nephele\nmh\endpoint.json`:
   ```json
   {
       "host": "127.0.0.1",
       "port": 54321,
       "pid": 12345,
       "started_at": "2026-04-20T12:34:56Z"
   }
   ```
3. Deletes this file on clean exit.

Stale `endpoint.json` from crashes is tolerated — the NMH subprocess
attempts to connect and treats connection refusal as UI-not-running.

The NMH subprocess reads `endpoint.json` lazily (on the first
non-`system.*` request) and keeps the TCP connection open for the
lifetime of the browser connection.

### Namespace gate

NMH enforces which request type namespaces are forwarded:

- Forwarded: `publisher.*`, `creator.*`, `reference.*`, `browser.*`,
  `inbox.*`, `scheduler.*`
- Local (NMH-handled): `system.*`
- Anything else: `INVALID_PAYLOAD` (rejected at NMH layer — prevents
  extension/UI schema drift from silently opening new attack surface)

New business namespaces are introduced in a single commit that updates
this gate, this document's Type Catalog, and the UI-side handler set.

## Envelope

Every message is a JSON object:

```json
{
    "v": 1,
    "id": "msg_01HGZK...",
    "kind": "request",
    "type": "publisher.upload_draft",
    "payload": { }
}
```

- `v` — protocol version, currently `1`. Both sides MUST reject
  unknown versions.
- `id` — ULID. Requests generate one; responses echo it.
- `kind` — `request` (expects response), `response` (reply to a
  request), or `event` (one-way notification, no response).
- `type` — domain-specific message type. Lowercase snake case,
  dot-separated namespace (e.g. `publisher.upload_draft`,
  `creator.fetch_stats`).
- `payload` — type-specific body.

Responses carry either `payload.result` (success) or `payload.error`:

```json
{
    "v": 1,
    "id": "msg_01HGZK...",
    "kind": "response",
    "type": "publisher.upload_draft",
    "payload": {
        "error": {
            "code": "AUTH_REQUIRED",
            "message": "User not logged in on bilibili.com"
        }
    }
}
```

## Handshake

Immediately after `connectNative`, the extension SHALL send:

```json
{
    "v": 1, "id": "...", "kind": "request", "type": "system.hello",
    "payload": {
        "extension_version": "0.4.0",
        "extension_build_sha": "abc123",
        "browser": "chrome",
        "browser_version": "131.0.6778.86",
        "user_profile_id": "<hashed, stable per profile>"
    }
}
```

Nephele MUST respond:

```json
{
    "v": 1, "id": "...", "kind": "response", "type": "system.hello",
    "payload": {
        "result": {
            "nephele_version": "0.4.0",
            "protocol_version": 1,
            "compatible": true,
            "session_token": "<opaque, this connection only>"
        }
    }
}
```

If `compatible: false`, the extension SHOULD surface an in-product
"update required" prompt and disconnect. `session_token` is used by
asset-transfer endpoints below.

Heartbeats (`system.heartbeat`) flow in both directions every 60s.
Missing three consecutive heartbeats triggers reconnect.

## Type Catalog

### v1 — ships with Nephele v0.4 beta

Scope: image-post draft upload across B站 / 小红书 / 微博.

| Type | Direction | Purpose |
|---|---|---|
| `system.hello` | ext → neph | handshake |
| `system.heartbeat` | both | liveness |
| `system.disconnect_reason` | either | graceful disconnect notice |
| `system.window_state` | ext → neph | event, ext ≥0.5.1: `{count, browser}` — count of normal browser windows (pushed on handshake + every window open/close) plus which browser the extension lives in (`edge`/`chrome`, drives the desktop's auto-launch browser pick). `count=0` = browser alive but windowless (startup boost) → desktop shows standby state. NMH must list it in `FORWARDED_SYSTEM_TYPES`. |
| `publisher.upload_draft` | neph → ext | fill upload form on a platform |
| `publisher.progress` | ext → neph | step-by-step progress event |
| `publisher.captcha_detected` | ext → neph | pause, user action required |
| `publisher.captcha_resolved` | neph → ext | user confirmed, resume |
| `publisher.draft_ready` | ext → neph | draft saved, awaiting user publish |

#### `publisher.upload_draft` payload

```json
{
    "platform_key": "bilibili" | "xiaohongshu" | "weibo" | "douyin"
                  | "pixiv" | "twitter" | "artstation",
    "title": "可选,某些平台支持",
    "caption": "正文文案",
    "topic": "可选,单话题名(去掉#包裹)",
    "asset":  { /* legacy single-image, see Large Binary Transfer */ },
    "assets": [ /* preferred: array of asset descriptors, multi-image */ ]
}
```

Handlers accept `assets[]` (preferred) OR legacy single `asset`. A handler
that gets both MUST treat `assets` as authoritative. Per-platform image
count caps:

| Platform | Min | Max | Notes |
|---|---|---|---|
| bilibili | 0 | 9 | dynamic post; 0 = text-only (caption required) |
| xiaohongshu | 1 | 18 | 图文笔记必须有图 |
| weibo | 0 | 9 | text-only allowed if caption present |
| douyin | 1 | 35 | 抖音图文 必须有图 |
| pixiv | 1 | 200 | illust upload; multi-page work allowed |
| twitter | 0 | 4 | tweet; 0 = text-only |
| artstation | 1 | 100 | artwork; gallery + cover required |

Handler returns `result.data` shape (additive across platforms):

```json
{
    "platform": "<platform_key>",
    "page_title": "...",
    "final_url": "...",
    "asset_received": { "bytes": ..., "mime": "...", "sha256_ok": true } | null,
    "assets_received": [ /* same shape per asset; present when assets[] used */ ],
    "title_filled": true|false,
    "caption_filled": true|false,
    "image_uploaded": true|false,
    "images_uploaded": <int>,
    "topic_note": "topic_bound:X | topic_likely_bound:X | topic_search_failed:X:reason | (empty)",
    "publish_button_enabled": true|false
}
```

### v2 — ships with Nephele v0.4.1

Scope: creator dashboard data ingest.

| Type | Direction | Purpose |
|---|---|---|
| `creator.fetch_stats` | neph → ext | pull dashboard metrics |
| `creator.fetch_works_list` | neph → ext | list user's own posted works |
| `creator.stats_updated` | ext → neph | periodic push from `chrome.alarms` |

### v3 — ships with Nephele v0.5

Scope: inbox (comments + DMs), scheduled publishing.

| Type | Direction | Purpose |
|---|---|---|
| `inbox.fetch_comments` | neph → ext | pull comments for a work |
| `inbox.fetch_dms` | neph → ext | pull DMs |
| `inbox.reply` | neph → ext | post a user-composed reply |
| `inbox.new_message` | ext → neph | push notification |
| `scheduler.execute` | neph → ext | run a pre-scheduled publish now |

### reference.* / browser.* — read-side scraping

Scope: read public/authenticated pages in the user's real browser. These
are READ-ONLY namespaces — no DOM mutation, no form fills (writes stay in
`publisher.*`). All run in ephemeral background tabs.

| Type | Direction | Purpose |
|---|---|---|
| `reference.fetch_pinterest` | neph → ext | scrape a Pinterest search grid |
| `reference.fetch_google` | neph → ext | scrape a Google Images (`udm=2`) search grid (throws `CAPTCHA_REQUIRED` on verification wall) |
| `reference.fetch_artstation` | neph → ext | scrape an ArtStation search |
| `reference.fetch_huaban` | neph → ext | scrape a Huaban (花瓣) search |
| `reference.extract_resources` | neph → ext | harvest a page's images as small thumbnails (full URL kept) |
| `reference.fetch_full` | neph → ext | fetch picked full-res images, stream bytes via HTTP ingest |
| `reference.harvest_board` | neph → ext | walk ONE board (Pinterest 采集板 / 花瓣画板) to its bottom, metadata only |
| `reference.discover_board_tree` | neph → ext | enumerate a profile's boards and sections, preserving their parent IDs |
| `reference.board_progress` | ext → neph | item batches streamed during a board harvest |
| `reference.board_stop` | neph → ext | cooperative cancel for a running board harvest |
| `browser.read_page` | neph → ext | navigate any URL + extract page content |

`reference.extract_resources` returns each item with a small inline JPEG
**thumbnail** (`image_b64`/`thumb_b64`, ~6–10 KB) for the picker plus `url`
= the full image URL; dozens fit under the 1 MB frame. On selection,
`reference.fetch_full({ items: [{ url, ingest_url }] })` re-fetches each
full image in the user's session and POSTs the bytes to the UI's one-time
`ingest_url` (`http://127.0.0.1:<port>/wisp/ingest/<token>`), bypassing the
Native Messaging 1 MB cap. Returns `{ results: [{ url, ok, bytes?, mime?,
reason? }], ok_count, total }` — the bytes themselves travel over HTTP, not
the NM frame.

#### `reference.harvest_board`

Hierarchical imports additionally send `api_target: {id, kind, title,
expected_count}` and `api_only: true`. `kind` is `board` or `section`;
Pinterest IDs must be numeric. API failures retain streamed metadata but do
not fall back to a grid whose membership cannot be established. Pinterest
progress events may contain `member_ids` (including Pins without supported
images); the final response includes `membership_count`. These IDs describe
membership, separately from the downloadable `items` and `total` counts.

When section enumeration succeeded but section membership is incomplete,
Pinterest board targets may set `direct_only: true`. Their `expected_count`
is the board count minus its sections' counts. Wisp requests the direct-pin
feed and checks each numeric Pin with `PinResource`: the returned Pin ID and
board ID must match, and `section` must be explicitly null. Only then does
the streamed item include `board_direct_id`. The desktop accepts only that
proof in direct mode; older extensions and unavailable/ambiguous membership
remain partial, without placing section images in the parent folder.

#### `reference.discover_board_tree`

Input: `{url, harvest_id, target_kind: "profile"|"board"|"section", include_quick_saves?: boolean}`.
Clients that accept the system-board URL opt in with `include_quick_saves: true`;
omitting it or sending false preserves the tree supported by older desktops.
Opted-in Pinterest profiles whose declared board count exceeds `BoardsResource`
results also query `BoardResource` for the `_quick_saves` system board.
An accessible board keeps its source ID, URL and title in the normal tree;
an unavailable lookup leaves discovery partial. `_quick_saves` is also a
supported direct board URL; other underscore-prefixed routes stay excluded.
Cancellation uses `reference.board_stop` with the same handle. No DOM fallback.
Streams `reference.board_progress {harvest_id, nodes, total, board_title}`.
Each node is an upsert by `key` with `{key, id, site, kind, parent_key, title,
url, expected_count, section_count, children_complete, error,
expected_board_count?, available_board_count?}`.
`key` is `site:kind:id`; the root has an empty parent. Metadata is streamed
in small events rather than one Native Messaging response.
Final response: `{tree_version: 1, root_key, total, complete, stopped_by}`.
An interrupted subtree retains `children_complete: false`; successful siblings
may still be imported. All Pins/story profile tiles are not boards. Unknown
request errors from older extensions require an extension update, never a
silent flattening fallback. Collection imports checkpoint source-ID/folder
mapping and saved library item IDs desktop-side; repeating a URL re-enumerates
membership and retries missing files.

#### Single-node harvest details

Whole-board harvest, as distinct from the fixed-cap search scrapes above: the
desktop names one board and the extension walks it to the bottom, however many
pins that is.

```json
{
    "url": "https://www.pinterest.com/<user>/<board>/",   // required
    "harvest_id": "b7f3...",       // required, desktop-generated cancel handle
    "rules": {                     // required, desktop-canonical selectors
        "image": "...",            // required — the grid's image cells
        "link": "...",             // pin permalink inside a cell
        "box": "...",              // the cell wrapper
        "title": "h1",             // board name → target folder name
        "stop": "...",             // marker that the board ended and padding began
        "spinner": "...",          // visible ⇒ still loading, stretch the idle window
        "scroll_ele": "",          // scroll container, empty = window
        "more_btn": "",            // click-to-load-more button
        "exclude_ancestor": "",    // drop cells inside this (recommendation blocks)
        "ignore_alt": false
    },
    "max_items": 0,                // 0 = to the bottom (5000-item / 20-min backstops)
    "idle_ms": 12000               // quiet window that means "bottom"
}
```

Items come back as `reference.board_progress` **events** in batches of ≤40 —
`{ harvest_id, items: [{ url, page_url, pin_id, alt, width, height }], total,
board_title }` — never as bytes, so an unbounded board stays far under the
1 MB frame cap. Events and the response ride the same ordered socket, so by
the time the response lands the desktop already holds every batch. The
response itself is `{ harvest_id, board_title, final_url, total, stopped_by, expected_count? }`
where `stopped_by` ∈ `bottom | stop_marker | navigated_away | cancelled |
max_items | ceiling | time_limit | api_end`.

Pinterest section URLs (`/<user>/<board>/<section>/`) use BoardSectionResource
and BoardSectionPinsResource; root boards include section pins. `expected_count`
is the site's advisory pin count, when available. It can exceed the number of
images the site's API exposes and must not be treated as a successful download
count. API feeds fall back to the DOM after ordinary API errors. Screenshot
frame pumping is bounded separately from page reads: a stalled screenshot alone
does not prove that the page stopped responding.

`reference.fetch_full` bounds each item (including response body and local
ingest) to 55 seconds. Upgraded candidates reserve time for the original URL.
Failed results include a stage-specific `reason` and an HTTP `status` when
available. The desktop claims ingest tokens after the batch has completed;
four-item harvest batches use a 260-second RPC budget within the token's
five-minute lifetime. Cancellation with no downloaded images is a cancellation,
not a download failure. Discovery errors after streaming items preserve those
items for partial download and import.

An item may provide `fallback_candidates` (at most two URLs) separately from
its full-resolution `candidates`. These are tried only after the original
and its full-resolution candidates fail. A successful lower-resolution
fallback returns `preview_fallback: true` and `upgraded: false`. Harvest callers
must show the HD-fallback count and persist a note on the imported item, rather
than describing that file as the original. Huaban 429/567 responses receive
one bounded retry before trying the next candidate.

Selectors live desktop-side (`core/browser/board_rules.py`) exactly like
`fetch_full`'s `candidates`: a site DOM change ships in a desktop self-update
rather than an extension store re-submission.

`reference.board_stop({ harvest_id })` → `{ ok, running }`. Cooperative: the
harvest finishes at its next round boundary, and everything already streamed
stays with the desktop.

| `browser.interact` | neph → ext | navigate + click/type/scroll/press/wait sequence + extract |
| `browser.capture` | neph → ext | bounded CDP capture (screenshot / PDF / DOM), bytes via ingest |

`browser.capture({ url, method?, params?, scroll_rounds?, ingest_url? })` is a
**bounded** CDP passthrough: the desktop names a CDP method from a fixed
read-only whitelist (`Page.captureScreenshot`, `Page.printToPDF`,
`DOM.getDocument`, `DOM.getOuterHTML`, `DOMSnapshot.captureSnapshot`) plus its
params, and the extension runs it on an ephemeral tab. `method` defaults to
`Page.captureScreenshot`. Binary results (screenshot / PDF base64) are streamed
to `ingest_url` over HTTP (breaks the 1 MB NM frame) or returned inline when
small; DOM results return inline or via ingest when large. **Never** accepts
`Runtime.evaluate` / `Input.*` / `Network.*` — no arbitrary code or page
mutation through this route. New capture features (region/element/full-page) are
desktop-supplied params, not new RPCs — the engine ships once.

#### `browser.read_page` payload

```json
{
    "url": "https://...",          // required, http(s)
    "max_chars": 6000,             // readable-text cap (200–20000)
    "max_links": 60,               // 0–200
    "max_images": 0,               // 0–120; 0 = skip image harvest
    "scroll_rounds": 2,            // 0–8 lazy-load scroll passes
    "selectors": ["h1", ".price"], // optional CSS structured extraction
    "include_html": false,         // include raw outerHTML (capped ≤200KB)
    "nav_timeout_ms": 30000,
    "item_selector": ".pin",       // optional: bounded harvest — collect items
    "item_fields": { "title": "h3", "author": ".by" },  // per-item sub-fields
    "max_items": 40                // 1–200 hard cap (browse-normal scale)
}
```

When `item_selector` is set, the handler also harvests each matching
element as an item (deduped by content link; capped at `max_items`). The
desktop `wisp_harvest` tool drives this for feed/grid/search collection.

#### `browser.read_page` result

```json
{
    "final_url": "...", "title": "...",
    "text": "readable text (≤max_chars)", "text_truncated": false,
    "full_text_length": 0, "word_count": 0,
    "links": [{ "href": "...", "text": "..." }], "links_count": 0,
    "images": [{ "src": "...", "alt": "...", "w": 0, "h": 0 }],
    "structured": { "<selector>": [{ "text": "...", "href": "...", "src": "..." }] },
    "items": [{ "text": "...", "href": "...", "img": "...", "<field>": "..." }],
    "items_count": 0,
    "meta": { "description": "...", "og:title": "..." },
    "login_required": false,
    "antibot_challenge": false,    // Cloudflare/etc interstitial detected
    "html": "..."                  // only when include_html=true
}
```

#### `browser.interact` payload

Same shape as `browser.read_page` plus an `actions` sequence run after
navigation, before extraction. The result is the same read/harvest shape
(with an added `action_log`).

```json
{
    "url": "https://...",
    "actions": [
        { "op": "type", "selector": "input[name=q]", "text": "...", "submit": true },
        { "op": "click", "selector": "a.morelink" },
        { "op": "scroll", "amount": 3 },
        { "op": "press", "key": "Enter" },
        { "op": "wait", "ms": 1000 }
    ],
    "item_selector": ".result", "max_items": 20
}
```

Ops: `click` / `type` / `press` / `scroll` / `wait` (max 20 steps).
Read-oriented (search / submit / paginate / filter); account writes
(post/like/follow) stay in `publisher.*`. `click`/`type` failures are
returned honestly (`DOM_NOT_FOUND`), not papered over.

`login_required` is set when the page is dominated by a visible password
form (short body text) — the desktop side treats this as "not readable
here" and escalates to its next browser tier. The desktop persistent /
headless fallback tiers produce this IDENTICAL result shape via
`core/browser/page_reader.py` `CANONICAL_READ_JS`; keep the two extractors
in sync when either changes.

Versioning rule: additive changes (new types, new optional fields) do
NOT bump `v`. Removing types or changing semantics of existing fields
bumps `v`, and both sides negotiate via handshake `compatible`.

## Request / Response Pattern

Default timeout: 60s. Publishing flows (which may wait for captcha)
use 300s. Timeout produces an error response with code `TIMEOUT`;
the caller MUST NOT auto-retry — retry is user-driven.

## Event Pattern

Events are fire-and-forget. Recipients MUST NOT respond. Events carry
no delivery guarantee; important state changes SHOULD additionally be
fetchable via a `fetch_*` request for reliable reconciliation.

## Humanization Pipeline (non-negotiable)

Every message whose type namespace is `publisher.*`, `inbox.reply`, or
`scheduler.execute` — and any future type causing a write on a
third-party page — is processed by the extension-side Humanization
Pipeline. The pipeline wraps all DOM mutations:

1. **Pre-action delay** — `Uniform(60, 200)ms` before any
   mouse/keyboard dispatch.
2. **Mouse jitter** — target coordinate offset by Gaussian noise
   `σ=1.5px`, clamped to element bounding box.
3. **Move-then-click** — always dispatch `mouseMoved` before
   `mousePressed`, with 50–150ms gap.
4. **Typing cadence** — per-character `Input.dispatchKeyEvent` with
   inter-key delay sampled from `Normal(μ=55ms, σ=18ms)`, clamped to
   `[30ms, 180ms]`. Handlers SHOULD prefer batch-insert via
   `document.execCommand('insertText', …)` for plain inputs and
   contenteditable fields (one InputEvent, not N key events) — the
   per-char cadence is the fallback for inputs that reject execCommand
   or for fields whose autocomplete lookup requires a keydown stream
   (e.g. B站's topic search).
5. **Step dwell** — between distinct form steps,
   `Uniform(200, 600)ms`.
6. **Schedule jitter** — scheduled actions fire at
   `target_time + Uniform(-15min, +15min)`.

These rules are NOT configurable by the desktop side. The extension
enforces them regardless of what Nephele requests. A desktop message
requesting faster execution returns `INVALID_PAYLOAD`.

## Rate Limits

Hard caps enforced per platform by the extension. Not overridable.

| Scope | Limit |
|---|---|
| Publishes / day / platform | 5 |
| Replies / day / platform | 50 |
| Creator stats poll / hour / platform | 4 |
| Search queries / hour / platform | 10 |

Exceeding a limit returns `RATE_LIMITED` synchronously. The desktop
side MUST surface this to the user without auto-retrying.

## Circuit Breaker

Any of the following triggers a 24-hour cooldown for the affected
platform. All requests to that platform during cooldown fail with
`PLATFORM_COOLDOWN`:

- Captcha / human verification detected (geetest, reCAPTCHA, ...)
- HTTP 403 / 429 from the platform's own endpoints
- DOM structure unrecognized (expected selector missing after
  human-paced retries)
- Account anomaly banner detected

Cooldown stored in `chrome.storage.local` keyed by
`cooldown:<platform>`. User may clear it manually via the extension
options page (the clear action is logged to the same storage for
audit).

## Large Binary Transfer

Images and videos exceed the 1 MB Native Messaging cap. Nephele runs
a localhost HTTP asset server on a random port chosen per session.

1. Nephele writes the binary to a temp file, issues a one-time upload
   token, and includes in the request payload:
   ```json
   {
       "asset": {
           "url": "http://127.0.0.1:<port>/assets/<token>",
           "sha256": "<hex>",
           "bytes": 1234567,
           "mime": "image/png"
       }
   }
   ```
2. Extension fetches the URL, verifies sha256, uses the Blob in
   `DataTransfer` or `input.files` injection.
3. Tokens expire 5 minutes after issue and are single-use. Replay or
   sha mismatch returns HTTP 410.
4. The asset server binds `127.0.0.1` only and requires the
   `X-Wisp-Session` header matching `session_token` from handshake.

No network path is open to external processes. No cross-origin
preflight is permitted.

## Error Codes

| Code | Meaning |
|---|---|
| `AUTH_REQUIRED` | User not logged into target site |
| `EXTENSION_CONFLICT` | Pinterest's top page is an extension page, so the top-document scripting fallback cannot read it. |
| `RATE_LIMITED` | Per-platform cap hit |
| `PLATFORM_COOLDOWN` | Circuit breaker active |
| `CAPTCHA_REQUIRED` | Human verification in-page; user action needed |
| `DOM_NOT_FOUND` | Expected selector absent after retries |
| `TIMEOUT` | Request exceeded timeout |
| `INVALID_PAYLOAD` | Schema mismatch or unknown request type |
| `VERSION_INCOMPATIBLE` | Handshake `v` mismatch |
| `TOKEN_EXPIRED` | Asset-transfer token invalid |
| `NEPHELE_NOT_RUNNING` | Nephele UI process is not running; business request cannot be served |
| `ACTION_REQUIRED` | Platform requires the user to take a manual action (e.g. dismiss a one-time ToS / first-post agreement modal) before automation can proceed. Tab is left open; user resolves and retries. |
| `NO_BROWSER_WINDOW` | Edge is running headless (startup boost, zero windows) and both `tabs.create` and the `windows.create` fallback failed. Desktop side should spawn an Edge window and retry. |
| `INTERNAL` | Unhandled error |

## Security Boundary

The extension:
- Connects only to the registered NMH name; no outbound sockets.
- Fetches from `127.0.0.1:<session port>` for assets only; all other
  network activity is within `host_permissions`-listed platform sites.
- Never exfiltrates data to any server other than the local Nephele
  process.
- Treats NMH connection loss as critical: aborts pending tasks, sets
  action-badge warning, notifies user.

Nephele (desktop):
- Writes the NMH manifest to the per-browser path on install; removes
  on uninstall.
- Writes no files outside `%APPDATA%\Nephele\`, the user-chosen
  install directory, and the temp asset directory.
- Binds the asset HTTP server to `127.0.0.1` only; validates
  `X-Wisp-Session` on every request.

## Versioning

Current protocol: `v1`. Additive evolution does not bump `v`. Breaking
changes bump `v` and MUST be handled via handshake `compatible`
negotiation. Extension and Nephele releases ship compatible versions
together; mismatched versions surface "update required" in-product.
