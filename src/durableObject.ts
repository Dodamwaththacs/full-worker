import { DurableObject } from 'cloudflare:workers';

import type { Env } from './types';

export class NoteViewCounter extends DurableObject<Env> {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (request.method !== 'POST' || url.pathname !== '/increment') {
			return new Response('Not found', { status: 404 });
		}

		// Durable Objects provide strongly consistent state for counters.
		const currentCount = (await this.ctx.storage.get<number>('count')) ?? 0;
		const nextCount = currentCount + 1;
		await this.ctx.storage.put('count', nextCount);

		return Response.json({ count: nextCount });
	}
}
