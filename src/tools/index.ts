import type { Version } from '../config.ts';
import { devpostListingToolV1, devpostListingToolV2 } from './devpost.ts';
import { extractSectionsTool, extractSectionsToolV3 } from './extractSectionsTool.ts';
import { fetchPageToolV1, fetchPageToolV2 } from './fetchPage.ts';
import { fetchPagesTool } from './fetchPages.ts';
import { finishToolV1, finishToolV2 } from './finish.ts';
import type { Tool } from './types.ts';

export function toolsFor(version: Version): Tool[] {
  switch (version) {
    case 'v1':
      return [fetchPageToolV1, devpostListingToolV1, finishToolV1];
    case 'v2':
      return [fetchPageToolV2, devpostListingToolV2, extractSectionsTool, finishToolV2];
    case 'v3':
      return [fetchPagesTool, devpostListingToolV2, extractSectionsToolV3, finishToolV2];
  }
}

export type { Tool, ToolContext, ToolOutcome, AgentState } from './types.ts';
export { PageStore, FetchPolicy } from './pages.ts';
