import type { CorpusPage } from '../verdict.ts';

export interface StoredPage {
  id: string;
  url: string;
  finalUrl: string;
  title: string;
  /** reduced plain text */
  text: string;
  rawBytes: number;
  outline: string[];
  kind: 'html' | 'listing';
  /** every http(s) link seen on the page (absolute). v3 only uses it to decide which URLs may be fetched; empty for listings and v1 pages. */
  anchors?: Array<{ text: string; url: string }>;
  /** extra renderings of the same data that evidence quotes may match (v3 devpost listing: the JSON the model actually saw); not shown by extract_sections */
  evidenceExtra?: string[];
}

/** Per-run cache of reduced pages, addressed by short ids, also the corpus that evidence quotes are checked against. */
export class PageStore {
  private readonly pages = new Map<string, StoredPage>();
  private counter = 0;

  add(p: Omit<StoredPage, 'id'>, prefix = 'p'): StoredPage {
    const id = `${prefix}${++this.counter}`;
    const page = { ...p, id };
    this.pages.set(id, page);
    return page;
  }

  get(id: string): StoredPage | undefined {
    return this.pages.get(id.trim());
  }

  list(): StoredPage[] {
    return [...this.pages.values()];
  }

  ids(): string[] {
    return [...this.pages.keys()];
  }

  findByUrl(url: string): StoredPage | undefined {
    const key = normalizeUrlKey(url);
    for (const p of this.pages.values()) if (normalizeUrlKey(p.url) === key || normalizeUrlKey(p.finalUrl) === key) return p;
    return undefined;
  }

  corpus(): CorpusPage[] {
    return [...this.pages.values()].map((p) => ({ url: p.url, text: `${p.title}\n${p.text}${p.evidenceExtra?.length ? `\n${p.evidenceExtra.join('\n')}` : ''}` }));
  }
}

export function normalizeUrlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    let s = u.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return url.trim();
  }
}

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: 'repeat_blocked' | 'retry_limit_reached'; attempts: number };

/**
 * v2 retry rule. A URL may be tried at most twice (the original request + one retry), and only
 * if the first failure was transient. A blocked URL (403/401/bot wall) is never requested again.
 */
export class FetchPolicy {
  static readonly MAX_ATTEMPTS = 2;
  private readonly state = new Map<string, { attempts: number; blocked: boolean }>();

  check(url: string): PolicyDecision {
    const s = this.state.get(normalizeUrlKey(url));
    if (!s) return { allowed: true };
    if (s.blocked) return { allowed: false, reason: 'repeat_blocked', attempts: s.attempts };
    if (s.attempts >= FetchPolicy.MAX_ATTEMPTS) return { allowed: false, reason: 'retry_limit_reached', attempts: s.attempts };
    return { allowed: true };
  }

  recordFailure(url: string, blocked: boolean): void {
    const key = normalizeUrlKey(url);
    const s = this.state.get(key) ?? { attempts: 0, blocked: false };
    s.attempts += 1;
    s.blocked = s.blocked || blocked;
    this.state.set(key, s);
  }

  attempts(url: string): number {
    return this.state.get(normalizeUrlKey(url))?.attempts ?? 0;
  }
}
