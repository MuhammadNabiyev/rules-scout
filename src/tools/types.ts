import type { Version } from '../config.ts';
import type { HttpGet } from '../http.ts';
import type { RawVerdict } from '../verdict.ts';
import type { PageStore, FetchPolicy } from './pages.ts';

export interface ToolOutcome {
  /** false = the tool call failed (typed error, HTTP >= 400, network ...). The span is marked as error. */
  ok: boolean;
  /** JSON-serialisable payload handed to the model as the function response */
  output: unknown;
  errorType?: string;
  httpStatus?: number;
  /** raw bytes downloaded for this call (before any reduction) */
  rawBytes?: number;
  /** response was synthesised by the fault injector */
  faultInjected?: boolean;
}

export interface AgentState {
  /** set by a successful finish call */
  rawVerdict: RawVerdict | null;
  invalidFinishCount: number;
}

export interface ToolContext {
  version: Version;
  pages: PageStore;
  policy: FetchPolicy;
  http: HttpGet;
  /** host suffixes for the fault injector (empty = off) */
  injectBlock: string[];
  state: AgentState;
}

export interface Tool {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}
