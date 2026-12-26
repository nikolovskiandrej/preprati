# Architecture

```
                         ┌──────────────────────── Node backend (one process) ────────────────────────┐
 Browser A ──HTTPS──────▶│ Fastify                                                                     │
 (React SPA)  ──WSS /ws─▶│  ├─ Signaling: SessionManager (pairing, approval, relay, expiry)           │
     ▲                   │  ├─ Share API: ShareService (create/upload/finalize/read/delete/cleanup)  │──▶ BlobStore
     │ WebRTC data       │  ├─ /api/config, /api/health                                               │    ├─ local filesystem
     │ channel (DTLS)    │  └─ static frontend (production)                                           │    └─ S3-compatible
     ▼                   └─────────────────────────────────────────────────────────────────────────────┘
 Browser B
```

- **Quick Transfer:** signaling only introduces the browsers; files flow peer-to-peer (or via an optional TURN relay). Free STUN servers make direct connections across networks possible; when none is possible the sending device switches to relay mode on its own (or tries once more), and only explains the failure, with "Try again" or a share link, when nothing works ([CONNECTIVITY.md](CONNECTIVITY.md)).
- **Share Files:** browsers encrypt before upload and decrypt after download; the server stores ciphertext.

**Serverless profile (Vercel).** The same Fastify app runs as one function behind `/api/*` (`src/server/vercel.ts`); the CDN serves the frontend. Because instances share no memory, signaling uses HTTP polling with its state in Redis (`PollingSignaling`), share metadata and capacity counters move to Redis (`KvMetaStore`, `KvUsageTracker`), and ciphertext goes to a private Vercel Blob store (`VercelBlobStore`). Expiry is enforced on every read; due packages are swept on traffic and by a daily cron job. See [DEPLOYMENT.md](DEPLOYMENT.md#vercel).

## Source layout

```
src/
  shared/          Code both sides agree on: constants, id/code formats, base64url,
                   signaling schemas, share API contract + layout math.
  server/
    config.ts      Environment parsing and validation (sizes, durations, TURN, storage).
    app.ts         buildApp(): wires everything; no listening (testable).
    index.ts       Process entry, graceful shutdown.
    vercel.ts      Vercel function entry (one app instance per function instance).
    security/      Rate limiter, origin policy, security headers/CSP.
    kv/            KvStore: in-memory and Upstash Redis (REST) implementations.
    signaling/     SessionManager + WebSocket route; PollingSignaling + HTTP routes (Redis);
                   ice.ts: the only place STUN/TURN servers are defined and validated.
    shares/        ShareService (lifecycle, quota, expiry, cleanup, reconcile), KvUsageTracker, HTTP routes.
    storage/       BlobStore interface; LocalBlobStore (atomic writes), S3BlobStore (lazy SDK),
                   VercelBlobStore (private store, write budget) and KvMetaStore (metadata in Redis).
    util/          KeyedRwLock (per-share readers/writer lock).
  client/
    app/           App root, providers (theme, runtime config), shell, hooks.
    brand/         Vector logo geometry, logo components, hero mark, flight path, intro,
                   Notea attribution.
    icons/         Custom icon family.
    i18n/          English + Macedonian catalogs, ICU-style plural formatter.
    lib/           Formatting, files, device labels, clipboard, QR (SVG + PNG), HTTP, saving files
                   (download or share sheet, honest outcome), in-app browser detection and handoff links.
    transfer/      Quick Transfer: protocol, TransferEngine, PeerLink (ICE restarts), signaling clients
                   (WebSocket, HTTP polling), QuickSession (attempts, retry, relay mode), diagnostics
                   (failure causes, same network, no addresses), iceConfig (validates servers
                   received from signaling), RelayEngine + relayCrypto + relayStorage (relay mode:
                   files as encrypted share packages, control messages encrypted over signaling).
    share/         Share Files: crypto, manifest/layout, API, uploadPackage (shared with relay
                   mode), ShareCreator, ShareRetriever.
    features/      Composite UI for the flows (pairing ticket, progress, offers, file panes, the
                   "open in your browser" gate for apps' built-in browsers) and the Settings dialog
                   (appearance and language).
    ui/            Design-system primitives (Button, Dialog, Toast, ProgressBar, QrCode, QrActions…).
    screens/       Routes: Home, Send, Receive, Join, JoinCode, Share, Recipient, NotFound.
tests/             Vitest unit + integration (Node and jsdom).
e2e/               Playwright end-to-end against the production build.
```

## Separation of concerns

UI components never touch WebRTC, crypto or storage directly. Each flow has one framework-agnostic "store" class with explicit phases and immutable snapshots, and React subscribes through `useSyncExternalStore`:

| Store            | Owns                                                                            | Phases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QuickSession`   | signaling socket, `PeerLink`, `TransferEngine` or `RelayEngine`, received files | `idle → creating-session → waiting-for-peer → [approval-required] → peer-connected → connecting → connected → awaiting-acceptance → transferring → completed` (+ `joining`, `awaiting-approval` for guests; `rejected`, `cancelled`, `expired`, `disconnected`, `failed`). A failed attempt doesn't end in `failed` right away: the session stays in `connecting` with `recovering: true` while the sender switches to relay mode on its own (`route: 'server'`, then `connected` with a `RelayEngine`, after which the transfer phases are the same) or makes one automatic attempt, and the receiver waits (bounded) for that step. Only then does it fail, with a `failure` (cause + diagnostics) and `canRetry`; `retryConnection()` goes back to `connecting` as a new attempt. `reconnecting` is set while a dropped connection is repaired. `useRelay()` (sender, while `canRelay`) switches to relay mode early, while a direct attempt drags on. A host whose guest left before any files moved goes back to `waiting-for-peer` with `reopened: true` (same link and code); a guest whose link is open elsewhere waits with `waitingForSlot: true` (up to 3 minutes) and joins once it's free. Once files move, the host locks the session. |
| `StoredCopy`     | Send's stored copy: package handle, resumable upload, pause gate, persistence   | `idle → creating → uploading → finalizing → ready` (+ `unavailable` — no storage or over the limits, `failed`, `deleted`, `expired`). `ready` only after `finalize`. Paused while a direct transfer runs; `storedCopyRelayStorage` hands it to relay mode as the package (no second upload, not deleted after delivery). Unfinished uploads are remembered in `localStorage` (`pendingUploads`) and resumed when the same files are chosen again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ShareCreator`   | selection, key, upload pipeline, owner token, status polling                    | `selecting-files → awaiting-confirmation → encrypting → uploading → finalizing → ready-to-share → accessed → expired` (+ `deleting`, `deleted`, `failed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ShareRetriever` | key, manifest, chunk cache, per-file downloads, zip                             | `opening-share → fetching-package → decrypting → ready-to-download` (+ `failed`; per file `idle → downloading → [ready →] requested \| shared \| failed`; `ready` waits for a tap when preparing outlasted the browser's tap window)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`useOwnedStore` creates a store inside an effect and disposes it on unmount. React StrictMode's dev-only double mount therefore never leaves a disposed store in use. A generation counter in `QuickSession` drops late callbacks from torn-down connections, and an attempt number drops those from abandoned connection attempts.

The public Quick Transfer phase is derived (`derivePhase`): the connection phase, refined by the active transfer's status once connected. Connection-level and transfer-level states cannot contradict each other.

## Data flows

**Quick Transfer**

1. Host opens `/send` or `/receive` → `create-session` → QR + code. On `/send`, the chosen files are also encrypted and uploaded as the stored copy from the start; the QR/link (`/j/<id>#<package>.<key>`) appears once the package exists, and the page says **File ready** once it is verified.
2. Guest opens `/j/<id>` or types the code → `join-session` (→ host approval when joining a sending host by code).
3. Host offers, guest answers, ICE trickles through signaling; the negotiated data channel opens; both send `hello`.
4. Sender `offer` → receiver accepts → chunks with backpressure → `file-end`/`done` → receiver `complete`.
5. Either side can cancel, send more over the same connection, or leave (`bye`).
6. No direct path: the sending device switches to relay mode on its own (with a stored copy, after 6 s without an open connection) → ECDH key agreement over signaling → the same offer/accept, encrypted over signaling → the sender uploads a share package (or hands over its stored copy) → the receiver downloads and verifies it → `complete` → the sender deletes the package (not the stored copy, which is the link's).
7. The sender is gone (or the live session can't bring the files): a guest with `#<package>.<key>` in its link continues at `/s/<package>#<key>` and downloads the stored copy like a share link ("Almost there" while it is still uploading).

**Share Files**

1. Select files → limits checked locally → confirmation dialog.
2. Generate the secret, derive keys, build and encrypt the manifest, `POST /api/shares` (reserves quota).
3. One reader goes through the files in order (computing each file's SHA-256) and hands plaintext chunks through a small queue to four workers: encrypt → `PUT`, retried while the failure can pass (identical bytes on retry; waits for `online` when offline).
4. The manifest (with the checksums) goes last, then `finalize` → link `…/s/<id>#<secret>` → QR, actions, status polling.
5. Recipient: `GET` info + manifest → decrypt and validate → per file: fetch the covering chunks (window of 3, small LRU cache) → decrypt → assemble a Blob → save. "Download all" streams the files into a stored zip. Browsers only save right after a tap, so a file that took longer to prepare waits as "Save file" for one more tap. Saving reports what the browser confirmed: the download was requested ("Save again"), or the share sheet took it ("Done"). In an app's built-in browser the page shows the in-app browser gate before fetching anything.

## Server internals

- `SessionManager` is pure logic behind a tiny `SignalingPeer` interface (unit-tested with fake peers and fake timers). The WebSocket route adds origin checks, rate limits, schema validation and heartbeats.
- `ShareService` keeps an in-memory index of package metadata (rebuilt from storage on start) for quota accounting. `meta.json` in storage is the source of truth. A per-share readers/writer lock lets chunk writes run in parallel while finalize, delete and cleanup are exclusive, so a late chunk write can never resurrect deleted data.
- Cleanup runs every `CLEANUP_INTERVAL`; every 12th run also reconciles storage (orphans without metadata older than 15 minutes are deleted). In the serverless profile, `consistentReads` re-reads metadata from Redis on every request, requests trigger a sweep of due packages, and `GET /api/cron/cleanup` reconciles daily. Background work (access counting, expiry) is handed to the platform's `waitUntil`.

## Testing strategy

| Layer           | Tooling                                         | Highlights                                                                                                                                                                                  |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure logic      | Vitest (Node)                                   | protocol codecs, engine with simulated bandwidth, crypto, layout, i18n parity, formatters                                                                                                   |
| Server          | Vitest (Node) + real HTTP/WebSocket             | config, limits, session state machine, share lifecycle with fake clock, API, signaling                                                                                                      |
| Client ↔ server | Vitest (jsdom)                                  | real `ShareCreator`/`ShareRetriever` and relay mode against the real server: no key/plaintext/name leaks, tampering, expiry, cleanup after failed upload, package deleted after delivery    |
| UI              | Testing Library (jsdom)                         | home, routing, language switch, file selection, every QR action outcome                                                                                                                     |
| End to end      | Playwright + Chrome, production build           | real WebRTC transfers with hash checks, relay mode when nothing connects directly, clipboard QR decode, share after sender closes, expiry, deletion, errors, 7 viewports, axe accessibility |
| Networks        | Docker NAT lab + Chrome (opt-in)                | real NATs: direct, strict, UDP blocked, network change, TURN, one Wi-Fi that keeps devices apart, relay mode ([CONNECTIVITY.md §9](CONNECTIVITY.md#9-testing-across-networks))              |
| Storage         | Vitest against an S3-compatible server (opt-in) | adapter contract + share lifecycle                                                                                                                                                          |
