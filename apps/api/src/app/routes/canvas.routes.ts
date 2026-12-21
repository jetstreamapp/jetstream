import { ENV } from '@jetstream/api-config';
import express, { Router } from 'express';
import helmet from 'helmet';
import { join } from 'node:path';
import { routeDefinition as canvasController } from '../controllers/canvas.controller';
import { buildHstsConfig } from '../utils/security-headers';
import { setCacheControlForApiRoutes } from './route.middleware';

const ALLOWED_REFERRER_PATTERN = /\.(salesforce\.com|force\.com|salesforce-setup\.com)$/;

/**
 * The Sentry / Better Stack browser SDK sends error events via fetch to the DSN's host. The canvas
 * app runs inside a Salesforce iframe under the CSP below, so the ingest origin must be allow-listed
 * in `connect-src` or the browser blocks the transport. When the DSN is unset, reporting is disabled
 * in the canvas bundle anyway and we keep 'self' only.
 */
const canvasConnectSrc = ENV.CANVAS_SENTRY_INGEST_ORIGIN ? ["'self'", ENV.CANVAS_SENTRY_INGEST_ORIGIN] : ["'self'"];

/**
 * Validates that static asset requests originate from a Salesforce context or from our own host.
 * Canvas is always served in an iframe, so the Referer header should reliably be present.
 * Blocks requests from non-Salesforce origins when the header is present.
 */
function validateCanvasReferer(req: express.Request, res: express.Response, next: express.NextFunction) {
  const origin = req.headers['origin'];
  const referer = req.headers['referer'];
  const requestHost = req.hostname;

  const referrerUrl = origin || referer;

  // Allow requests with no Referer/Origin — some browser privacy extensions strip these headers.
  // The signed request verification on /canvas/app is the real auth gate.
  if (!referrerUrl) {
    next();
    return;
  }

  try {
    const { hostname } = new URL(Array.isArray(referrerUrl) ? referrerUrl[0] : referrerUrl);

    // Allow requests from Salesforce domains or from our own host (self-referencing asset loads)
    if (ALLOWED_REFERRER_PATTERN.test(hostname) || hostname === requestHost) {
      next();
      return;
    }
  } catch {
    // Invalid URL in header
  }

  res.status(403).send('Forbidden');
}

const routes: express.Router = Router();

routes.use(
  helmet({
    crossOriginOpenerPolicy: false,
    // Helmet's default would re-send a 180 day max-age here and overwrite the one-year value set globally
    hsts: buildHstsConfig(),
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", '*.salesforce.com'],
        // Monaco starts its language workers from blob: URLs; without this they fall back to script-src, get
        // blocked, and Monaco runs that work on the main thread instead (matches the main app's policy).
        workerSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Monaco ships its codicon icon font inline as a data: URL
        fontSrc: ["'self'", 'data:'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: canvasConnectSrc,
        frameAncestors: ["'self'", '*.force.com', '*.salesforce.com', '*.salesforce-setup.com'],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        formAction: ["'none'"],
      },
    },
  }),
);

routes.get('/callback', setCacheControlForApiRoutes, canvasController.callbackHandler.controllerFn());
routes.post('/callback', setCacheControlForApiRoutes, canvasController.callbackHandler.controllerFn());

routes.get('/app', setCacheControlForApiRoutes, canvasController.appHandler.controllerFn());
routes.post('/app', setCacheControlForApiRoutes, canvasController.appHandler.controllerFn());

routes.use(validateCanvasReferer, express.static(join(__dirname, '../jetstream-canvas')));

export default routes;
