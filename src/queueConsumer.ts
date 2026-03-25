import { markNoteFileFailed, updateNoteFileMetadata } from './db';
import type { Env, FileQueueMessage } from './types';

function noteCacheKey(noteId: string): string {
	return `note:${noteId}`;
}

export async function processQueueBatch(batch: MessageBatch<FileQueueMessage>, env: Env): Promise<void> {
	for (const message of batch.messages) {
		const payload = message.body;

		if (!payload || payload.type !== 'process_file' || !payload.fileKey || !payload.noteId) {
			message.ack();
			continue;
		}

		try {
			await processFileMessage(payload, env);
			await env.NOTES_CACHE.delete(noteCacheKey(payload.noteId));
			message.ack();
		} catch (error) {
			console.error('Queue processing failed', { payload, error });
			await markNoteFileFailed(env, payload.noteId, new Date().toISOString());
			await env.NOTES_CACHE.delete(noteCacheKey(payload.noteId));
			message.retry();
		}
	}
}

async function processFileMessage(payload: FileQueueMessage, env: Env): Promise<void> {
	// Queues consumer reads from R2 asynchronously after upload is complete.
	const object = await env.FILES_BUCKET.get(payload.fileKey);
	if (!object) {
		throw new Error(`R2 object not found for key ${payload.fileKey}`);
	}

	// Consume the object body during processing to fully read the file in async workflow.
	await object.arrayBuffer();

	const fileSize = object.size;
	const fileType = object.httpMetadata?.contentType ?? 'application/octet-stream';

	// D1 remains the source of truth for file metadata.
	await updateNoteFileMetadata(env, {
		noteId: payload.noteId,
		fileSize,
		fileType,
		processedAt: new Date().toISOString(),
	});
}
