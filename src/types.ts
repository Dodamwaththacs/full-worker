export interface NoteRecord {
	id: string;
	title: string;
	content: string;
	file_url: string | null;
	file_key: string | null;
	file_size: number | null;
	file_type: string | null;
	file_status: string;
	created_at: string;
	processed_at: string | null;
}

export interface NoteListItem {
	id: string;
	title: string;
	created_at: string;
	file_status: string;
}

export type FileQueueMessage = {
	type: 'process_file';
	fileKey: string;
	noteId: string;
};

export interface Env {
	DB: D1Database;
	NOTES_CACHE: KVNamespace;
	FILES_BUCKET: R2Bucket;
	FILE_QUEUE: Queue<FileQueueMessage>;
	NOTE_VIEWS: DurableObjectNamespace;
}
