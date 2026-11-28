# Instructions — file-relay

End-to-end usage for the operator (you) and for friends sending you files.
README.md covers the API reference; this file covers how to actually use it.

## 1. Start the server

```bash
cd /home/grant/Downloads/projects/file-relay
node server.js                 # listens on 0.0.0.0:8199
PORT=3000 node server.js       # custom port
```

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
4. Watches the stamp: `QUEUED → IN TRANSIT → DELIVERED`.
5. Clicks **Copy** on the delivered row → gets a `/d/<id>` link → sends it back to you.
6. You download: `curl -C - -O https://your-tunnel.com/d/<id>` (or click the link).

Files land in `~/Downloads/projects/file-relay/data/files/` on the machine running the server.

### Command line (big files, scriptable)

```bash
# 1. create an upload session
curl -s -X POST https://your-tunnel.com/api/init \
  -H 'content-type: application/json' \
  -H 'x-relay-pass: YOURPASSWORD' \
  -d '{"name":"movie.mkv","size":847234567890,"listId":"batch01"}'

# 2. stream the file (one-shot)
curl -X PUT "https://your-tunnel.com/api/stream/<id>?offset=0" -T /path/to/movie.mkv

# 3. download on your side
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

## 5. Many files at once (batch + tar bundle)

1. Upload several files from the same browser session — they share one batch id.
2. When all are delivered, the page shows a **"Release all N items as one (1) unit"** banner.
3. The link `/l/<batchId>` is the **inbound manifest** page (recipient view): it lists every file with per-item release links and a tar bundle link.
4. Recipients download individually (`/d/<id>`) or grab the whole batch as a tar at `/t/<batchId>`.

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
| Port already in use | `PORT=3000 node server.js` |
| Disk full | `rm -rf data/` resets state (wipes all uploads) |
| Stale theme label (e.g. "Night" while dark) | Hard-refresh the page; fixed in current build |

## 9. Reset

```bash
rm -rf data/        # wipes all uploaded files and metadata
```

The server recreates `data/` on next start. Git history, code, and DESIGN.md are unaffected.