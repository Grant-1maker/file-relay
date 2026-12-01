# Instructions — file-relay

End-to-end usage for the operator (you) and for friends sending you files.
README.md covers the API reference; this file covers how to actually use it.

## 1. Start the server

```bash
cd /home/grant/Downloads/projects/file-relay
RELAY_PASS=uploadpass RELAY_ADMIN=adminpass node server.js   # listens on 0.0.0.0:8199
PORT=3000 node server.js       # custom port
```

- `RELAY_PASS` is the **upload** password shared with friends.
- `RELAY_ADMIN` is the **operator** secret; setting it turns quarantine on.
  Keep it private — it must be different from `RELAY_PASS`.
- If `RELAY_ADMIN` is unset, quarantine is off and uploads are downloadable as
  soon as they finish.

Check it's alive:

```bash
node -e "fetch('http://127.0.0.1:8199/').then(r=>r.text()).then(t=>console.log('OK',t.length))"
```

Data lands in `./data/` next to `server.js`. Delete that folder to reset everything.

## 2. Expose it to friends (Cloudflare Tunnel — no Tailscale)

```bash
cloudflared tunnel --url http://127.0.0.1:8199
```

Cloudflare prints a `https://<random>.trycloudflare.com` URL. Share that with your friends along with the upload password (see §4).

For a permanent URL, create a named tunnel (`cloudflared tunnel create file-relay`) and point it at your domain via `cloudflared config.yml`.

## 3. Send a file (friend → you)

### Browser (easiest, no commands)

1. Friend opens your tunnel URL.
2. Drags a file (or a whole folder) onto the consignment box ("AFFIX CONSIGNMENT HERE").
3. Enters the upload password when prompted.
4. Watches the stamp: `QUEUED → IN TRANSIT → QUARANTINED` (or `DELIVERED`
   when quarantine is off).
5. With quarantine on, the file has **no download link yet** — the recipient
   sees "held for operator release". You release it (see §4b), then the link
   becomes live. With quarantine off, **Copy** appears immediately.
6. You download: `curl -C - -O https://your-tunnel.com/d/<id>` (or click the link).

Files land in `~/Downloads/projects/file-relay/data/files/` on the machine running the server.

### Command line (big files, scriptable)

```bash
# 1. create an upload session (returns id + private write token)
curl -s -X POST https://your-tunnel.com/api/init \
  -H 'content-type: application/json' \
  -H 'x-relay-pass: YOURPASSWORD' \
  -d '{"name":"movie.mkv","size":847234567890}'

# 2. stream the file (one-shot; x-token from step 1 is required)
curl -X PUT "https://your-tunnel.com/api/stream/<id>?offset=0" \
  -H 'x-token: <token>' -T /path/to/movie.mkv

# 3. after the operator releases it, download on your side
curl -C - -O https://your-tunnel.com/d/<id>
```

For resumable chunked uploads, see the API section in README.md.

## 4. Password (optional but recommended over a tunnel)

```bash
RELAY_PASS=yourpassword node server.js
```

- Without it, uploads are open to anyone with the URL.
- With it, the browser prompts once (stored in sessionStorage) and the CLI must send `x-relay-pass: yourpassword` on `/api/init` (and on `/api/chunk`/`/api/stream` if you re-init).
- A wrong/missing password returns `401 { needPass: true }`; the browser re-prompts automatically.

## 4b. Quarantine (zip-bomb / malware protection)

Every upload lands in **quarantine** first when `RELAY_ADMIN` is set. Quarantined
files are stored on disk but cannot be downloaded (`/d/<id>` returns `423`) and
are excluded from tar bundles, until you release them.

- Quarantine is **on** only when `RELAY_ADMIN` is set. It is deliberately
  separate from `RELAY_PASS`: anyone allowed to upload must not be able to
  release. If `RELAY_ADMIN` is unset, uploads are downloadable on completion.
- The admin secret is accepted **only** in an `x-relay-admin` header — never in
  a query string (so it does not end up in tunnel/proxy logs).
- Release a file (operator only):

  ```bash
  curl -X POST http://127.0.0.1:8199/api/release/<id> -H 'x-relay-admin: YOURADMINSECRET'
  ```

- List quarantined files:

  ```bash
  curl http://127.0.0.1:8199/api/quarantine -H 'x-relay-admin: YOURADMINSECRET'
  ```

- In the browser UI, quarantined rows show a **QUARANTINED** stamp and a
  **Release** button. Clicking it prompts once for the operator secret (kept in
  sessionStorage only). Recipients see "held for operator release" with no
  download link.
- Limits (all have finite defaults):
  - `RELAY_MAX_BYTES` — per-file cap, default **50 GB**. Declared sizes above it
    are rejected with `413` before any disk is allocated.
  - `RELAY_MAX_TOTAL_BYTES` — total live storage, default **100 GB**. Exceeding
    it returns `507`. Quota is reserved at init and reclaimed on delete/expiry.
  - `RELAY_MAX_FILES` — live file count, default **1000**. Returns `507` when full.
  - `RELAY_MAX_CONCURRENT_WRITES` — simultaneous uploads, default **8**. Extra
    requests get `429` and the browser retries with backoff.
  - Note: a zip bomb is a small compressed file, so size caps alone won't catch
    it — quarantine is the real protection.

## 4c. Write tokens (integrity)

- `/api/init` returns a private `token` for that upload. Every
  `/api/chunk`/`/api/stream` write must send `x-token: <token>`; a wrong or
  missing token returns `403`.
- Once an upload is complete (or released), further writes are refused with
  `409`. A finished file cannot be overwritten.
- Reusing a batch (`listId`) requires the batch's private `listToken`; without
  it the server issues a fresh batch instead of exposing the existing one.
- The browser client stores the token locally and sends it automatically.

## 5. Many files at once (batch + tar bundle)

1. Upload several files from the same browser session — they share one batch id
   (the browser keeps the private `listToken` needed to append to that batch).
2. Each **transfer starts a fresh batch**. A batch is reused only to resume
   unfinished uploads, so files sent later (or to a different person) never
   appear on an earlier recipient's manifest.
3. When all are delivered, the page shows a **"Release all N items as one (1) unit"** banner.
4. The link `/l/<batchId>` is the **inbound manifest** page (recipient view): it lists every file with per-item release links and a tar bundle link.
5. Recipients download individually (`/d/<id>`) or grab the whole batch as a tar at `/t/<batchId>`. Quarantined, incomplete, and expired items are omitted from the bundle.

## 6. Resume interrupted transfers

- **Uploads**: reload the page and re-select the same file — the client checks server state and continues from the last acknowledged offset.
- **Downloads**: `curl -C - -O <url>` resumes via HTTP Range. Works for both single files and tar bundles.

## 7. Expiry

- Links die after `RELAY_TTL_HOURS` (default 24). Expired files are deleted by the server's cleanup pass.
- Raise it for long transfers: `RELAY_TTL_HOURS=168 node server.js` (7 days).

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Inspecting…" forever on `/l/<id>` | Old build: update to current commit; asset paths must be absolute |
| `ERR_BLOB_REFERENCED_BLOB_BROKEN` in console | Page was reloaded mid-upload; just re-select the file to resume |
| `401 password required` | Set `RELAY_PASS` on the server or send `x-relay-pass` header |
| `403` on upload chunk/stream | Missing/wrong `x-token`; use the token returned by `/api/init` |
| `409` on upload after finishing | File is complete; start a new upload instead of overwriting |
| `423` when downloading | File is quarantined; release it as the operator (`x-relay-admin`) |
| `409` on release | Upload is not complete yet; wait for the final chunk |
| `429` on upload | Concurrent upload limit (`RELAY_MAX_CONCURRENT_WRITES`); retry shortly |
| `507` on `/api/init` | Total storage quota (`RELAY_MAX_TOTAL_BYTES`) reached; delete old uploads |
| `404` on `/t/<batch>` | No released, unexpired, complete items left in that batch |
| Port already in use | `PORT=3000 node server.js` |
| Disk full | `rm -rf data/` resets state (wipes all uploads) |
| Stale theme label (e.g. "Night" while dark) | Hard-refresh the page; fixed in current build |

## 9. Reset

```bash
rm -rf data/        # wipes all uploaded files and metadata
```

The server recreates `data/` on next start. Git history, code, and DESIGN.md are unaffected.