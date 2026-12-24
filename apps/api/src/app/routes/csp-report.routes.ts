import { createRateLimit, ENV, logger } from '@jetstream/api-config';
import { json } from 'body-parser';
import * as express from 'express';

export const routes: express.Router = express.Router();

// Lenient, dedicated limiter so report spam (browser extensions, third-party scripts) cannot
// flood logs or the request pipeline. Reports are best-effort telemetry.
const cspReportRateLimit = createRateLimit('csp_report', {
  windowMs: 1000 * 60 * 1, // 1 minute
  limit: ENV.CI || ENV.ENVIRONMENT === 'development' ? 10000 : 60,
});

// Report fields are attacker-controlled, so bound their length to keep a hostile reporter from
// inflating log events. URL fields are additionally reduced to origin + path since page URLs can
// carry sensitive query params (e.g. OAuth callback codes).
const MAX_REPORT_FIELD_LENGTH = 250;

// A single request body can batch an array of reports (up to the 100kb parser limit). Cap how many we
// log per request so a hostile/misbehaving client cannot amplify one request into many log lines.
const MAX_REPORTS_PER_REQUEST = 10;

// The policy a browser enforced is ~3KB, so it gets a larger bound than the other fields and is only logged for
// the reports where it can explain something (see getPolicyIfBlockedHostWasAllowed)
const MAX_ORIGINAL_POLICY_LENGTH = 4000;

// Browser extensions and corporate proxies inject their own scripts, fonts and frames into our pages, and the
// browser reports each one against our policy. None of it is ours to fix, and at tens of thousands of reports
// it drowns out the violations that are.
const EXTENSION_URI_PATTERN = /^(?:[a-z-]*-)?extension(?::|$)/i;
const THIRD_PARTY_INJECTED_HOSTS = ['stylesheets.pixiebrix.com', 'gateway.zscloud.net'];

export function isInjectedByBrowserOrProxy({
  blockedUri,
  sourceFile,
  effectiveDirective,
}: {
  blockedUri?: string;
  sourceFile?: string;
  effectiveDirective?: string;
}): boolean {
  if (EXTENSION_URI_PATTERN.test(blockedUri || '') || EXTENSION_URI_PATTERN.test(sourceFile || '')) {
    return true;
  }
  if (sourceFile === 'sandbox eval code') {
    return true;
  }
  // Nothing in our app renders a blob: image, so one reported with no source file comes from an extension
  if (effectiveDirective === 'img-src' && blockedUri === 'blob' && !sourceFile) {
    return true;
  }
  return THIRD_PARTY_INJECTED_HOSTS.some((host) => (blockedUri || '').startsWith(`https://${host}`));
}

/**
 * A report that blocks a host the policy lists means the browser enforced a policy that is not the one we sent:
 * a second policy added by a proxy or extension is intersected with ours. Returns the enforced policy for those
 * reports so the extra directive is visible, and nothing for the rest to keep log volume down.
 */
export function getPolicyIfBlockedHostWasAllowed(blockedUri: string | undefined, originalPolicy: unknown): string | undefined {
  if (!blockedUri || typeof originalPolicy !== 'string' || !originalPolicy) {
    return undefined;
  }
  try {
    const { host } = new URL(blockedUri);
    return originalPolicy.includes(host) ? originalPolicy.slice(0, MAX_ORIGINAL_POLICY_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

function truncateField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, MAX_REPORT_FIELD_LENGTH) : undefined;
}

/** Unlike `toOriginAndPath` this leaves the keywords and bare schemes a blocked URI can hold (inline, eval, blob) as they are */
function stripQueryAndFragment(value: unknown): string | undefined {
  return typeof value === 'string' ? value.split(/[?#]/, 1)[0] : undefined;
}

function toOriginAndPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  try {
    const { origin, pathname } = new URL(value);
    return truncateField(`${origin}${pathname}`);
  } catch {
    return truncateField(value);
  }
}

// Accept CSP violation reports in both the legacy `report-uri` format (application/csp-report)
// and the modern Reporting API format (application/reports+json). A scoped 100kb parser keeps
// these off the global 20mb JSON body parser. Always responds 204 — reporting must never error.
routes.post(
  '/',
  cspReportRateLimit,
  json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '100kb', inflate: false }),
  (req: express.Request, res: express.Response) => {
    try {
      const body = req.body;
      const reports = Array.isArray(body) ? body : [body];
      for (const report of reports.slice(0, MAX_REPORTS_PER_REQUEST)) {
        const cspReport = report?.['csp-report'] || report?.body || report;
        if (!cspReport || typeof cspReport !== 'object') {
          continue;
        }
        const lineNumber = cspReport.lineNumber ?? cspReport['line-number'];
        const columnNumber = cspReport.columnNumber ?? cspReport['column-number'];
        const effectiveDirective = truncateField(cspReport.effectiveDirective || cspReport['effective-directive']);
        const blockedUri = truncateField(stripQueryAndFragment(cspReport.blockedURL || cspReport['blocked-uri']));
        const sourceFile = toOriginAndPath(cspReport.sourceFile || cspReport['source-file']);

        if (isInjectedByBrowserOrProxy({ blockedUri, sourceFile, effectiveDirective })) {
          continue;
        }

        logger.warn(
          {
            // "enforce" or "report" - the report-only trial policy reports through the same handler
            disposition: truncateField(cspReport.disposition),
            effectiveDirective,
            blockedUri,
            documentUri: toOriginAndPath(cspReport.documentURL || cspReport['document-uri']),
            violatedDirective: truncateField(cspReport.violatedDirective || cspReport['violated-directive']),
            sourceFile,
            lineNumber: typeof lineNumber === 'number' ? lineNumber : undefined,
            columnNumber: typeof columnNumber === 'number' ? columnNumber : undefined,
            statusCode: typeof cspReport.statusCode === 'number' ? cspReport.statusCode : undefined,
            // The Reporting API wraps the report with the reporting browser's user agent
            userAgent: truncateField(report?.user_agent) || truncateField(req.get('user-agent')),
            originalPolicy: getPolicyIfBlockedHostWasAllowed(blockedUri, cspReport.originalPolicy || cspReport['original-policy']),
          },
          '[CSP][VIOLATION]',
        );
      }
    } catch {
      // Never fail a report submission.
    }
    res.status(204).end();
  },
);

export default routes;
