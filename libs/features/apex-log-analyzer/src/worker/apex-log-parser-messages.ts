import type { AnalyzedApexLog } from '../types/apex-log-analysis.types';

export interface ApexLogParserRequest {
  requestId: number;
  logText: string;
}

export type ApexLogParserResponse =
  | { requestId: number; success: true; result: AnalyzedApexLog }
  | { requestId: number; success: false; error: string };
