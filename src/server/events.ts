import type { Context } from 'hono';
import { streamSSE, type SSEStreamingApi } from 'hono/streaming';
import { now, type Store } from './db.js';

// One cursor per server also picks up commits from separate CLI and stdio processes.
export class EventHub {
  private clients = new Set<SSEStreamingApi>();
  private cursor = 0;
  private poll?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  constructor(private store: Store) {}
  connect(c: Context) {
    return streamSSE(c, async stream => {
      if (!this.clients.size) {
        this.cursor = this.store.rows<{id:number}>('SELECT COALESCE(MAX(id),0) id FROM events')[0].id;
        this.poll = setInterval(() => this.broadcast(),200);
        this.heartbeat = setInterval(() => {
          for (const client of this.clients) void client.write(': heartbeat\n\n');
        },15000);
      }
      this.clients.add(stream);
      const done = new Promise<void>(finish => stream.onAbort(finish));
      try {
        await stream.writeSSE({ data:JSON.stringify({ type:'connected',at:now() }) });
        await done;
      } finally {
        this.clients.delete(stream);
        if (!this.clients.size) this.close();
      }
    });
  }
  private broadcast() {
    const rows = this.store.rows<{id:number;payload:string}>('SELECT id,payload FROM events WHERE id>? ORDER BY id LIMIT 256',this.cursor);
    for (const row of rows) {
      this.cursor = row.id;
      for (const client of this.clients) void client.writeSSE({ id:String(row.id),data:row.payload });
    }
  }
  close() {
    clearInterval(this.poll);
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.abort();
    this.clients.clear();
  }
}
