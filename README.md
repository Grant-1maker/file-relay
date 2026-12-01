# file-relay

Self-hosted website for sending many (or very large) files between machines.
Zero dependencies — just Node.js (>= 16).

## Run

    node server.js                      # default port 8199
    PORT=3000 node server.js            # custom port
    RELAY_TTL_HOURS=72 node server.js   # default link lifetime
    RELAY_PASS=secret node server.js    # optional: require a password to upload
    RELAY_ADMIN=secret node server.js   # optional: operator secret; enables quarantine
    RELAY_MAX_BYTES=1073741824 node server.js        # optional: per-file cap (default 50 GB)
    RELAY_MAX_TOTAL_BYTES=10737418240 node server.js # optional: total storage quota (default 100 GB)
    RELAY_MAX_FILES=1000 node server.js              # optional: live file-count cap
    RELAY_MAX_CONCURRENT_WRITES=8 node server.js     # optional: simultaneous uploads

Then open `http://<this-machine>:8199`. People on your network open
`http://<your-ip>:8199` to send files to it, or you can share the resulting
links with them.

## Features

- **Large files** — streamed to disk in 8 MB chunks; server writes positionally
  to a preallocated sparse file, so nothing is buffered in memory and multi-GB
  files are fine.
- **Resumable uploads** — every chunk is acknowledged with an offset; reload the
  page and re-select the same file to continue where it left off.
- **Resumable downloads** — HTTP `Range` support, so `curl -C - -O URL` resumes.
- **Many files** — drag & drop files or whole folders; 3 files upload at once.
- **Batch link** — one URL (`/l/<batch>`) lists all files in a session; a
  "download all as .tar" option appears when several files are ready.
- **Expiry** — links die automatically (default 24 h); data is deleted after.
- **Quarantine** — when `RELAY_ADMIN` is set, every upload is held (`423`) until
  the operator releases it; tar bundles skip held items.
- **Write tokens** — each upload has a private `token`; chunks are only accepted
  from it, and finalized uploads reject further writes.
- **Batch token** — appending to an existing batch requires its private
  `listToken`; otherwise a fresh batch is issued. The browser starts a new batch
  for each transfer and only reuses one to resume unfinished uploads.
- **Quotas** — finite defaults bound disk use: 50 GB/file, 100 GB total,
  1000 live files, 8 concurrent writes. Quota is reserved at init and reclaimed
  on delete or expiry.

## API (for scripts)

    # create an upload session (returns id, token, listId, listToken)
    J=$(curl -s -X POST localhost:8199/api/init \
         -H 'content-type: application/json' \
         -d '{"name":"big.iso","size":1048576,"listId":"aabbccdd","listToken":"..."}')
    ID=$(echo "$J" | jq -r .id); TOKEN=$(echo "$J" | jq -r .token)

    # resumable via chunks (token required; x-offset is the byte offset)
    curl -s -X PUT localhost:8199/api/chunk/$ID -H 'x-offset: 0' \
         -H "x-token: $TOKEN" --data-binary @part1

    # or one-shot stream for a whole file
    curl -s -X PUT "localhost:8199/api/stream/$ID?offset=0" \
         -H "x-token: $TOKEN" -T big.iso

    # status / download (download requires the upload to be complete + released)
    curl localhost:8199/api/status/$ID
    curl -C - -O localhost:8199/d/$ID

    # operator: release a quarantined file, list held files
    curl -X POST localhost:8199/api/release/$ID -H 'x-relay-admin: YOURADMINSECRET'
    curl localhost:8199/api/quarantine -H 'x-relay-admin: YOURADMINSECRET'

## Notes

- Intended for trusted networks or a tunnel. Uploads can be password-gated with
  `RELAY_PASS`, and a separate `RELAY_ADMIN` gates quarantine release. Download
  links are bearer links: anyone holding `/d/<id>` can fetch the file, so share
  them only with the intended recipient.
- To let friends transfer files to you over longer distance, put Cloudflare
  Tunnel in front (install `cloudflared`, then `cloudflared tunnel --url
  http://localhost:8199`; share the `trycloudflare.com` URL). Set `RELAY_PASS`
  so only people who know your password can upload through the tunnel, and
  `RELAY_ADMIN` so uploads are quarantined until you release them.

- Data lives in `data/` next to `server.js`; delete the folder to reset.
