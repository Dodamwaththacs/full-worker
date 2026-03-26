import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import worker from '../src/index';
import type { FileQueueMessage } from '../src/types';

type CreatedNoteResponse = {
	note: {
		id: string;
		title: string;
		content: string;
		created_at: string;
	};
};

type ListNotesResponse = {
	notes: Array<{
		id: string;
		title: string;
		created_at: string;
		file_status: string;
	}>;
};

async function resetSchema(): Promise<void> {
	await env.DB.prepare('DROP TABLE IF EXISTS notes').run();
	await env.DB.prepare(`
		CREATE TABLE notes (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			content TEXT NOT NULL,
			file_url TEXT,
			file_key TEXT,
			file_size INTEGER,
			file_type TEXT,
			file_status TEXT NOT NULL DEFAULT 'none',
			created_at TEXT NOT NULL,
			processed_at TEXT
		)
	`).run();
}

async function createNoteViaApi(title = 'My Note', content = 'Hello from tests') {
	const response = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/notes', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
		},
		body: JSON.stringify({ title, content }),
	});

	expect(response.status).toBe(201);
	return (await response.json()) as CreatedNoteResponse;
}

async function runQueueBatch(batch: MessageBatch<FileQueueMessage>): Promise<void> {
	if (!worker.queue) {
		throw new Error('Queue handler is not defined');
	}

	const ctx = createExecutionContext();
	await worker.queue(batch, env, ctx);
	await waitOnExecutionContext(ctx);
}

function createQueueBatch(messageBody: FileQueueMessage) {
	const ack = vi.fn();
	const retry = vi.fn();

	const batch = {
		queue: 'smart-file-notes-queue',
		messages: [
			{
				id: crypto.randomUUID(),
				timestamp: new Date(),
				attempts: 1,
				body: messageBody,
				ack,
				retry,
			},
		],
	} as unknown as MessageBatch<FileQueueMessage>;

	return { batch, ack, retry };
}

beforeEach(async () => {
	await resetSchema();
});

describe('Smart File Notes API', () => {
	it('creates a note with POST /notes', async () => {
		const response = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/notes', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
			},
			body: JSON.stringify({ title: 'Intro', content: 'Cloudflare stack' }),
		});

		expect(response.status).toBe(201);
		const body = (await response.json()) as CreatedNoteResponse;

		expect(body.note.id).toBeTruthy();
		expect(body.note.title).toBe('Intro');
		expect(body.note.content).toBe('Cloudflare stack');
		expect(body.note.created_at).toBeTruthy();
	});

	it('lists recent notes with GET /notes', async () => {
		const first = await createNoteViaApi('First', 'Oldest');
		const second = await createNoteViaApi('Second', 'Middle');
		const third = await createNoteViaApi('Third', 'Newest');

		const response = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/notes');
		expect(response.status).toBe(200);
		const body = (await response.json()) as ListNotesResponse;

		expect(Array.isArray(body.notes)).toBe(true);
		expect(body.notes.length).toBeGreaterThanOrEqual(3);

		const latestThree = body.notes.slice(0, 3);
		expect(latestThree.map((note) => note.id)).toEqual([third.note.id, second.note.id, first.note.id]);
		expect(latestThree[0]).toMatchObject({
			id: third.note.id,
			title: 'Third',
			file_status: 'none',
		});
		expect(latestThree[0].created_at).toBeTruthy();
	});

	it('reads note from D1 then KV cache with GET /notes/:id', async () => {
		const created = await createNoteViaApi('Cache', 'Read through KV first');
		const noteId = created.note.id;

		await env.NOTES_CACHE.delete(`note:${noteId}`);

		const firstRead = await SELF.fetch(`https://full-worker.chamikasandun3131.workers.dev/notes/${noteId}`);
		expect(firstRead.status).toBe(200);
		expect(firstRead.headers.get('x-cache')).toBe('MISS');

		await env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(noteId).run();

		const secondRead = await SELF.fetch(`https://full-worker.chamikasandun3131.workers.dev/notes/${noteId}`);
		expect(secondRead.status).toBe(200);
		expect(secondRead.headers.get('x-cache')).toBe('HIT');
		const body = (await secondRead.json()) as CreatedNoteResponse;
		expect(body.note.id).toBe(noteId);
	});

	it('uploads file to R2 and marks note pending with POST /upload', async () => {
		const created = await createNoteViaApi('Upload Note', 'Attach file');
		const noteId = created.note.id;

		const formData = new FormData();
		formData.set('noteId', noteId);
		formData.set('file', new File(['hello queue'], 'hello.txt', { type: 'text/plain' }));

		const response = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/upload', {
			method: 'POST',
			body: formData,
		});

		expect(response.status).toBe(202);
		const payload = (await response.json()) as {
			fileUrl: string;
			fileKey: string;
			status: string;
		};
		expect(payload.status).toBe('pending');
		expect(payload.fileUrl.startsWith('/files/')).toBe(true);

		const row = await env.DB.prepare(
			'SELECT file_status, file_key, file_url FROM notes WHERE id = ?',
		)
			.bind(noteId)
			.first<{ file_status: string; file_key: string; file_url: string }>();
		expect(row?.file_status).toBe('pending');
		expect(row?.file_key).toBeTruthy();
		expect(row?.file_url).toBe(payload.fileUrl);

		const object = await env.FILES_BUCKET.get(payload.fileKey);
		expect(object).not.toBeNull();
		expect(await object?.text()).toBe('hello queue');
	});

	it('increments views in Durable Object with GET /notes/:id/view', async () => {
		const noteA = (await createNoteViaApi('A', 'One')).note.id;
		const noteB = (await createNoteViaApi('B', 'Two')).note.id;

		const first = await SELF.fetch(`https://full-worker.chamikasandun3131.workers.dev/notes/${noteA}/view`);
		expect(first.status).toBe(200);
		expect((await first.json()) as { views: number }).toMatchObject({ views: 1 });

		const second = await SELF.fetch(`https://full-worker.chamikasandun3131.workers.dev/notes/${noteA}/view`);
		expect(second.status).toBe(200);
		expect((await second.json()) as { views: number }).toMatchObject({ views: 2 });

		const other = await SELF.fetch(`https://full-worker.chamikasandun3131.workers.dev/notes/${noteB}/view`);
		expect(other.status).toBe(200);
		expect((await other.json()) as { views: number }).toMatchObject({ views: 1 });
	});

	it('returns validation errors for malformed payloads and missing resources', async () => {
		const malformed = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/notes', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
			},
			body: '{"title":',
		});
		expect(malformed.status).toBe(400);

		const missingNote = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/notes/does-not-exist');
		expect(missingNote.status).toBe(404);

		const invalidUploadForm = new FormData();
		invalidUploadForm.set('noteId', 'missing-note-id');
		const invalidUpload = await SELF.fetch('https://full-worker.chamikasandun3131.workers.dev/upload', {
			method: 'POST',
			body: invalidUploadForm,
		});
		expect(invalidUpload.status).toBe(400);
	});

	it('processes queue message and updates file metadata in D1', async () => {
		const noteId = (await createNoteViaApi('Queue', 'Consumer success')).note.id;
		const fileKey = `${noteId}/queue-file.txt`;

		await env.FILES_BUCKET.put(fileKey, 'queue data', {
			httpMetadata: { contentType: 'text/plain' },
		});
		await env.DB.prepare(
			'UPDATE notes SET file_key = ?, file_status = ? WHERE id = ?',
		)
			.bind(fileKey, 'pending', noteId)
			.run();

		const { batch, ack, retry } = createQueueBatch({
			type: 'process_file',
			fileKey,
			noteId,
		});

		await runQueueBatch(batch);

		expect(ack).toHaveBeenCalledTimes(1);
		expect(retry).not.toHaveBeenCalled();

		const row = await env.DB.prepare(
			'SELECT file_status, file_size, file_type, processed_at FROM notes WHERE id = ?',
		)
			.bind(noteId)
			.first<{
				file_status: string;
				file_size: number;
				file_type: string;
				processed_at: string;
			}>();

		expect(row?.file_status).toBe('processed');
		expect(row?.file_size).toBe(10);
		expect(row?.file_type).toBe('text/plain');
		expect(row?.processed_at).toBeTruthy();
	});

	it('retries queue message when file is missing and marks note failed', async () => {
		const noteId = (await createNoteViaApi('Queue Fail', 'Missing file')).note.id;
		const missingKey = `${noteId}/missing-file.txt`;

		await env.DB.prepare(
			'UPDATE notes SET file_key = ?, file_status = ? WHERE id = ?',
		)
			.bind(missingKey, 'pending', noteId)
			.run();

		const { batch, ack, retry } = createQueueBatch({
			type: 'process_file',
			fileKey: missingKey,
			noteId,
		});

		await runQueueBatch(batch);

		expect(retry).toHaveBeenCalledTimes(1);
		expect(ack).not.toHaveBeenCalled();

		const row = await env.DB.prepare('SELECT file_status FROM notes WHERE id = ?')
			.bind(noteId)
			.first<{ file_status: string }>();
		expect(row?.file_status).toBe('failed');
	});
});
