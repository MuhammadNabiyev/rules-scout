import type { Version } from '../config.ts';
import { devpostListingToolV1, devpostListingToolV2 } from './devpost.ts';
import { extractSectionsTool } from './extractSectionsTool.ts';
import { fetchPageToolV1, fetchPageToolV2 } from './fetchPage.ts';
import { finishToolV1, finishToolV2 } from './finish.ts';
import type { Tool } from './types.ts';

export function toolsFor(version: Version): Tool[] {
  return version === 'v1'
    ? [fetchPageToolV1, devpostListingToolV1, finishToolV1]
    : [fetchPageToolV2, devpostListingToolV2, extractSectionsTool, finishToolV2];
}

export type { Tool, ToolContext, ToolOutcome, AgentState } from './types.ts';
export { PageStore, FetchPolicy } from './pages.ts';
