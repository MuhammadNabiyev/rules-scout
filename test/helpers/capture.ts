// Sentry test transport: records every envelope item instead of sending it.
import * as Sentry from '@sentry/node';

export interface CapturedSpan {
  span_id: string;
  parent_span_id?: string | undefined;
  trace_id: string;
  op?: string | undefined;
  description?: string | undefined;
  name?: string | undefined;
  status?: string | undefined;
  data: Record<string, unknown>;
  start_timestamp?: number | undefined;
  timestamp?: number | undefined;
  /** which envelope item carried the span */
  via: 'transaction' | 'span-item';
}

export interface CaptureStore {
  items: Array<{ type: string; payload: Record<string, any> }>;
  spans(): CapturedSpan[];
  clear(): void;
}

function decode(body: string | Uint8Array): string {
  return typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
}

export function parseEnvelope(raw: string): Array<{ type: string; payload: Record<string, any> }> {
  const lines = raw.split('\n');
  const out: Array<{ type: string; payload: Record<string, any> }> = [];
  for (let i = 1; i < lines.length; i += 2) {
    const header = lines[i];
    const payload = lines[i + 1];
    if (!header || payload === undefined) continue;
    try {
      const h = JSON.parse(header) as { type: string };
      const p = JSON.parse(payload) as Record<string, any>;
      out.push({ type: h.type, payload: p });
    } catch {
      /* non-JSON item (attachments) */
    }
  }
  return out;
}

function flattenSpans(items: CaptureStore['items']): CapturedSpan[] {
  const spans: CapturedSpan[] = [];
  for (const it of items) {
    if (it.type === 'transaction') {
      const root = it.payload.contexts?.trace;
      if (root) {
        spans.push({ ...root, data: root.data ?? {}, name: it.payload.transaction, start_timestamp: it.payload.start_timestamp, timestamp: it.payload.timestamp, via: 'transaction' });
      }
      for (const s of it.payload.spans ?? []) spans.push({ ...s, data: s.data ?? {}, via: 'transaction' });
    } else if (it.type === 'span') {
      const items2: any[] = Array.isArray(it.payload.items) ? it.payload.items : [it.payload];
      for (const s of items2) {
        const attrs: Record<string, unknown> = {};
        const rawAttrs = s.attributes ?? s.data ?? {};
        for (const [k, v] of Object.entries(rawAttrs)) attrs[k] = v && typeof v === 'object' && 'value' in (v as object) ? (v as { value: unknown }).value : v;
        spans.push({
          span_id: s.span_id,
          parent_span_id: s.parent_span_id,
          trace_id: s.trace_id,
          op: (attrs['sentry.op'] as string) ?? s.op,
          name: s.name,
          status: s.status,
          data: attrs,
          start_timestamp: s.start_timestamp,
          timestamp: s.end_timestamp ?? s.timestamp,
          via: 'span-item',
        });
      }
    }
  }
  return spans;
}

export function makeCaptureStore(): { store: CaptureStore; transport: (options: any) => any } {
  const store: CaptureStore = {
    items: [],
    spans: () => flattenSpans(store.items),
    clear: () => {
      store.items.length = 0;
    },
  };
  const transport = (options: any) =>
    Sentry.createTransport(options, async (request: { body: string | Uint8Array }) => {
      store.items.push(...parseEnvelope(decode(request.body)));
      return { statusCode: 200 };
    });
  return { store, transport };
}
