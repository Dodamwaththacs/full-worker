# Smart File Notes API

A beginner-friendly Cloudflare Workers backend that combines:

- Workers for HTTP API + queue consumer entrypoint
- D1 as the source of truth for notes and file metadata
- KV as a fast cache for note reads
- R2 for file storage
- Durable Objects for strongly consistent per-note view counters
- Queues for async file metadata processing

## Endpoints

- `POST /notes`
- `GET /notes`
- `GET /notes/:id`
- `POST /upload`
- `GET /notes/:id/view`
- `GET /files/:key`

## Setup

1. Update real resource IDs/names in `wrangler.toml`.
2. Apply schema to D1:

```bash
npx wrangler d1 execute smart-file-notes-db --local --file=./schema.sql
```

3. Start dev server:

```bash
npm run dev
```

## Example cURL

Create note:

```bash
curl -X POST http://127.0.0.1:8787/notes \
  -H "content-type: application/json" \
  -d '{"title":"First note","content":"Hello Cloudflare"}'
```

List recent notes:

```bash
curl http://127.0.0.1:8787/notes
```

Get note by ID:

```bash
curl http://127.0.0.1:8787/notes/<NOTE_ID>
```

Upload file to note:

```bash
curl -X POST http://127.0.0.1:8787/upload \
  -F "noteId=<NOTE_ID>" \
  -F "file=@./sample.txt;type=text/plain"
```

Increment and read view counter:

```bash
curl http://127.0.0.1:8787/notes/<NOTE_ID>/view
```

Fetch uploaded file through Worker path:

```bash
curl http://127.0.0.1:8787/files/<URL_ENCODED_FILE_KEY>
```

## Request flow

1. `POST /notes` writes note to D1 and caches it in KV.
2. `GET /notes` returns the latest note titles and metadata for list views.
3. `GET /notes/:id` reads KV first, falls back to D1, then refreshes KV.
4. `POST /upload` stores file in R2, updates note in D1 as `pending`, and enqueues a background job.
5. Queue consumer reads file from R2, extracts metadata (`size`, `content type`), updates D1 to `processed`, and invalidates KV cache.
6. `GET /notes/:id/view` sends request to note-specific Durable Object instance and returns the incremented count.
