import { createNote, getNoteById, listRecentNotes, updateNoteUploadPending } from './db';
import { NoteViewCounter } from './durableObject';
import { processQueueBatch } from './queueConsumer';
import type { Env, FileQueueMessage, NoteRecord } from './types';

const NOTE_CACHE_TTL_SECONDS = 300;
const RECENT_NOTES_LIMIT = 50;
const ALLOWED_ORIGINS = ['*'];

function noteCacheKey(noteId: string): string {
	return `note:${noteId}`;
}

function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers);
	if (!headers.has('content-type')) {
		headers.set('content-type', 'application/json; charset=utf-8');
	}

	return new Response(JSON.stringify(data), {
		...init,
		headers,
	});
}

function buildCorsHeaders(request: Request): Headers {
	const headers = new Headers();
	const origin = request.headers.get('origin') ?? '';
	const allowAllOrigins = ALLOWED_ORIGINS.includes('*');
	const allowOrigin = allowAllOrigins
		? '*'
		: ALLOWED_ORIGINS.includes(origin)
			? origin
			: '';

	if (allowOrigin) {
		headers.set('access-control-allow-origin', allowOrigin);

		// Credentials cannot be used with wildcard origins.
		if (!allowAllOrigins) {
			headers.set('access-control-allow-credentials', 'true');
			headers.set('vary', 'origin');
		}
	}

	headers.set('access-control-allow-methods', 'GET,POST,OPTIONS');
	headers.set('access-control-allow-headers', 'content-type');
	headers.set('access-control-max-age', '86400');

	return headers;
}

function withCors(request: Request, response: Response): Response {
	const headers = new Headers(response.headers);
	const corsHeaders = buildCorsHeaders(request);
	corsHeaders.forEach((value, key) => headers.set(key, value));

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function errorResponse(message: string, status: number): Response {
	return jsonResponse({ error: message }, { status });
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
	try {
		const data = (await request.json()) as unknown;
		if (!data || typeof data !== 'object' || Array.isArray(data)) {
			return null;
		}
		return data as Record<string, unknown>;
	} catch {
		return null;
	}
}

async function writeNoteCache(env: Env, note: NoteRecord): Promise<void> {
	// KV is used only as a fast read cache, never the source of truth.
	await env.NOTES_CACHE.put(noteCacheKey(note.id), JSON.stringify(note), {
		expirationTtl: NOTE_CACHE_TTL_SECONDS,
	});
}

async function readNoteCache(env: Env, noteId: string): Promise<NoteRecord | null> {
	const cached = await env.NOTES_CACHE.get(noteCacheKey(noteId));
	if (!cached) {
		return null;
	}

	try {
		return JSON.parse(cached) as NoteRecord;
	} catch {
		await env.NOTES_CACHE.delete(noteCacheKey(noteId));
		return null;
	}
}

function normalizeNoteId(raw: string): string {
	return decodeURIComponent(raw).trim();
}

async function handleCreateNote(request: Request, env: Env): Promise<Response> {
	const body = await parseJsonObject(request);
	if (!body) {
		return errorResponse('Invalid JSON body', 400);
	}

	const title = typeof body.title === 'string' ? body.title.trim() : '';
	const content = typeof body.content === 'string' ? body.content.trim() : '';

	if (!title || !content) {
		return errorResponse('title and content are required strings', 400);
	}

	const note = await createNote(env, {
		id: crypto.randomUUID(),
		title,
		content,
		createdAt: new Date().toISOString(),
	});

	await writeNoteCache(env, note);
	return jsonResponse({ note }, { status: 201 });
}

async function handleListNotes(env: Env): Promise<Response> {
	const notes = await listRecentNotes(env, RECENT_NOTES_LIMIT);
	return jsonResponse({ notes });
}

async function handleGetNote(noteId: string, env: Env): Promise<Response> {
	if (!noteId) {
		return errorResponse('note id is required', 400);
	}

	const cached = await readNoteCache(env, noteId);
	if (cached) {
		return jsonResponse(
			{ note: cached },
			{
				headers: { 'x-cache': 'HIT' },
			},
		);
	}

	const note = await getNoteById(env, noteId);
	if (!note) {
		return errorResponse('Note not found', 404);
	}

	await writeNoteCache(env, note);
	return jsonResponse(
		{ note },
		{
			headers: { 'x-cache': 'MISS' },
		},
	);
}

async function handleUpload(request: Request, env: Env): Promise<Response> {
	const contentType = request.headers.get('content-type') ?? '';
	if (!contentType.includes('multipart/form-data')) {
		return errorResponse('Expected multipart/form-data', 400);
	}

	let formData: FormData;
	try {
		formData = await request.formData();
	} catch {
		return errorResponse('Invalid multipart/form-data payload', 400);
	}

	const rawNoteId = formData.get('noteId');
	const fileField = formData.get('file');
	const noteId = typeof rawNoteId === 'string' ? rawNoteId.trim() : '';

	if (!noteId || !(fileField instanceof File)) {
		return errorResponse('noteId and file are required', 400);
	}

	const existingNote = await getNoteById(env, noteId);
	if (!existingNote) {
		return errorResponse('Note not found', 404);
	}

	const fileName = fileField.name || 'upload.bin';
	const safeFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
	const fileKey = `${noteId}/${Date.now()}-${crypto.randomUUID()}-${safeFileName}`;

	await env.FILES_BUCKET.put(fileKey, fileField.stream(), {
		httpMetadata: {
			contentType: fileField.type || 'application/octet-stream',
		},
		customMetadata: {
			noteId,
		},
	});

	const fileUrl = `/files/${encodeURIComponent(fileKey)}`;

	// D1 stores canonical note + file relationship.
	await updateNoteUploadPending(env, {
		noteId,
		fileUrl,
		fileKey,
	});

	await env.NOTES_CACHE.delete(noteCacheKey(noteId));

	// Queue message triggers async metadata processing.
	await env.FILE_QUEUE.send({
		type: 'process_file',
		fileKey,
		noteId,
	});

	return jsonResponse(
		{
			message: 'File uploaded and queued for processing',
			noteId,
			fileKey,
			fileUrl,
			status: 'pending',
		},
		{ status: 202 },
	);
}

async function handleViewIncrement(noteId: string, env: Env): Promise<Response> {
	if (!noteId) {
		return errorResponse('note id is required', 400);
	}

	const note = await getNoteById(env, noteId);
	if (!note) {
		return errorResponse('Note not found', 404);
	}

	// One Durable Object instance per note gives strongly consistent counters.
	const stub = env.NOTE_VIEWS.getByName(noteId);
	const doResponse = await stub.fetch('https://note-views/increment', {
		method: 'POST',
	});

	if (!doResponse.ok) {
		return errorResponse('Failed to increment note views', 500);
	}

	const payload = (await doResponse.json()) as { count: number };
	return jsonResponse({ noteId, views: payload.count });
}

async function handleGetFile(fileKey: string, env: Env): Promise<Response> {
	if (!fileKey) {
		return errorResponse('file key is required', 400);
	}

	const object = await env.FILES_BUCKET.get(fileKey);
	if (!object || !object.body) {
		return errorResponse('File not found', 404);
	}

	const headers = new Headers();
	object.writeHttpMetadata(headers);
	if (!headers.has('content-type')) {
		headers.set('content-type', 'application/octet-stream');
	}
	headers.set('etag', object.httpEtag);

	return new Response(object.body, { headers });
}

export default {
	async fetch(request, env): Promise<Response> {
		try {
			const url = new URL(request.url);

			if (request.method === 'OPTIONS') {
				return withCors(request, new Response(null, { status: 204 }));
			}

			if (request.method === 'GET' && url.pathname === '/notes') {
				return withCors(request, await handleListNotes(env));
			}

			if (request.method === 'POST' && url.pathname === '/notes') {
				return withCors(request, await handleCreateNote(request, env));
			}

			const viewMatch = url.pathname.match(/^\/notes\/([^/]+)\/view$/);
			if (request.method === 'GET' && viewMatch) {
				return withCors(request, await handleViewIncrement(normalizeNoteId(viewMatch[1]), env));
			}

			const noteMatch = url.pathname.match(/^\/notes\/([^/]+)$/);
			if (request.method === 'GET' && noteMatch) {
				return withCors(request, await handleGetNote(normalizeNoteId(noteMatch[1]), env));
			}

			if (request.method === 'POST' && url.pathname === '/upload') {
				return withCors(request, await handleUpload(request, env));
			}

			const fileMatch = url.pathname.match(/^\/files\/(.+)$/);
			if (request.method === 'GET' && fileMatch) {
				return withCors(request, await handleGetFile(decodeURIComponent(fileMatch[1]), env));
			}

			return withCors(request, errorResponse('Not found', 404));
		} catch (error) {
			console.error('Unhandled API error', error);
			return withCors(request, errorResponse('Internal server error', 500));
		}
	},

	async queue(batch, env): Promise<void> {
		await processQueueBatch(batch, env);
	},
} satisfies ExportedHandler<Env, FileQueueMessage>;

export { NoteViewCounter };
