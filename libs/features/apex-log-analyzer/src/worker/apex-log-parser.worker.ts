/// <reference lib="webworker" />
import type { ApexLogParserRequest, ApexLogParserResponse } from './apex-log-parser-messages';
import { analyzeApexLog } from './normalize-apex-log';

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = async (event: MessageEvent<ApexLogParserRequest>) => {
  const { requestId, logText } = event.data;
  let response: ApexLogParserResponse;
  try {
    const result = await analyzeApexLog(logText);
    response = { requestId, success: true, result };
  } catch (ex) {
    response = { requestId, success: false, error: ex instanceof Error ? ex.message : String(ex) };
  }
  self.postMessage(response);
};
