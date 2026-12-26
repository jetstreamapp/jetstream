/** Fixed client messages for every `type` that body-parser, raw-body and our gzip passthrough put on a client error */
const REQUEST_BODY_ERROR_MESSAGES = new Map<string, string>([
  ['charset.unsupported', 'The request body encoding is not supported.'],
  ['encoding.invalid', 'The request body could not be decoded.'],
  ['encoding.unsupported', 'The request body encoding is not supported.'],
  ['entity.parse.failed', 'The request body could not be parsed.'],
  ['entity.too.large', 'The request body is too large.'],
  ['entity.verify.failed', 'The request body could not be verified.'],
  ['parameters.too.many', 'The request body has too many parameters.'],
  ['querystring.parse.rangeError', 'The request body could not be parsed.'],
  ['request.aborted', 'The request body was not fully received.'],
  ['request.size.invalid', 'The request body was not fully received.'],
]);
const DEFAULT_REQUEST_BODY_ERROR_MESSAGE = 'The request body could not be processed.';

type RequestBodySizeInfo = Partial<Record<'expected' | 'length' | 'limit' | 'received', number>>;

/** A request body that could not be read, described without any of its content so it can be logged and returned to the client */
export class RequestBodyError extends Error {
  override readonly name = 'RequestBodyError';
  readonly expose = true;

  constructor(
    readonly type: string,
    readonly status: number,
    readonly sizeInfo: RequestBodySizeInfo = {},
  ) {
    super(REQUEST_BODY_ERROR_MESSAGES.get(type) ?? DEFAULT_REQUEST_BODY_ERROR_MESSAGE);
  }
}

function getSizeInfo(error: Error): RequestBodySizeInfo {
  const { expected, length, limit, received } = error as RequestBodySizeInfo;
  return Object.fromEntries(Object.entries({ expected, length, limit, received }).filter(([, value]) => typeof value === 'number'));
}

/**
 * Replaces an error raised while reading a request body with a `RequestBodyError`, and returns anything else unchanged.
 *
 * Only the type, status and size details are carried over. The message is fixed for each type, and the original stack is
 * dropped because it only points into the parser.
 */
export function toSafeRequestBodyError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof RequestBodyError) {
    return error;
  }
  const { type, status, expose } = error as { type?: unknown; status?: unknown; expose?: unknown };
  const errorType = typeof type === 'string' ? type : 'unknown';
  // A parser can set its own `type`, so an http-errors client error that carries a body counts as well
  if (!REQUEST_BODY_ERROR_MESSAGES.has(errorType) && !(expose === true && 'body' in error)) {
    return error;
  }
  const isClientErrorStatus = typeof status === 'number' && status >= 400 && status < 500;
  return new RequestBodyError(errorType, isClientErrorStatus ? status : 400, getSizeInfo(error));
}
