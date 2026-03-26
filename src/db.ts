import type { Env, NoteListItem, NoteRecord } from './types';

const NOTE_COLUMNS =
	'id, title, content, file_url, file_key, file_size, file_type, file_status, created_at, processed_at';

export async function createNote(
	env: Env,
	input: { id: string; title: string; content: string; createdAt: string },
): Promise<NoteRecord> {
	await env.DB.prepare(
		`INSERT INTO notes (id, title, content, file_status, created_at) VALUES (?, ?, ?, ?, ?)`,
	)
		.bind(input.id, input.title, input.content, 'none', input.createdAt)
		.run();

	return {
		id: input.id,
		title: input.title,
		content: input.content,
		file_url: null,
		file_key: null,
		file_size: null,
		file_type: null,
		file_status: 'none',
		created_at: input.createdAt,
		processed_at: null,
	};
}

export async function listRecentNotes(env: Env, limit = 50): Promise<NoteListItem[]> {
	const { results } = await env.DB.prepare(
		`SELECT id, title, created_at, file_status
		 FROM notes
		 ORDER BY created_at DESC
		 LIMIT ?`,
	)
		.bind(limit)
		.run<NoteListItem>();

	return results ?? [];
}

export async function getNoteById(env: Env, noteId: string): Promise<NoteRecord | null> {
	const row = await env.DB.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ?`)
		.bind(noteId)
		.first<NoteRecord>();

	return row ?? null;
}

export async function updateNoteUploadPending(
	env: Env,
	input: { noteId: string; fileUrl: string; fileKey: string },
): Promise<void> {
	await env.DB.prepare(
		`UPDATE notes
		 SET file_url = ?, file_key = ?, file_status = ?, file_size = NULL, file_type = NULL, processed_at = NULL
		 WHERE id = ?`,
	)
		.bind(input.fileUrl, input.fileKey, 'pending', input.noteId)
		.run();
}

export async function updateNoteFileMetadata(
	env: Env,
	input: {
		noteId: string;
		fileSize: number;
		fileType: string;
		processedAt: string;
	},
): Promise<void> {
	await env.DB.prepare(
		`UPDATE notes
		 SET file_size = ?, file_type = ?, file_status = ?, processed_at = ?
		 WHERE id = ?`,
	)
		.bind(input.fileSize, input.fileType, 'processed', input.processedAt, input.noteId)
		.run();
}

export async function markNoteFileFailed(env: Env, noteId: string, processedAt: string): Promise<void> {
	await env.DB.prepare(
		`UPDATE notes
		 SET file_status = ?, processed_at = ?
		 WHERE id = ?`,
	)
		.bind('failed', processedAt, noteId)
		.run();
}
