/**
 * Typed service errors.
 *
 * TARGET.md outcome 3 fails on "generic errors": every failure the user can hit
 * must name a cause and a next step. Each error here carries both, plus a stable
 * `code` the UI can branch on without string matching.
 */

export class ServiceError extends Error {
  /**
   * @param {string} code      stable machine code, e.g. 'quota_exhausted'
   * @param {number} status    HTTP status to send
   * @param {string} message   what went wrong, in plain language
   * @param {string} next      what the user should do about it
   */
  constructor(code, status, message, next) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.status = status;
    this.next = next;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, next: this.next } };
  }
}

export const errors = {
  clientCredentialRejected: () =>
    new ServiceError(
      'client_credential_rejected',
      400,
      'This service does not accept a provider API key from the browser.',
      'Remove the apiKey field. Generation is billed against your subscription and the key stays on the server.',
    ),

  unauthenticated: () =>
    new ServiceError(
      'unauthenticated',
      401,
      'No valid session was presented.',
      'Sign in, then retry. Editing and export keep working while signed out.',
    ),

  missingRequestId: () =>
    new ServiceError(
      'missing_request_id',
      400,
      'The request is missing an idempotency key.',
      'Send a stable requestId per generation so a retry cannot be billed twice.',
    ),

  quotaExhausted: (balance) =>
    new ServiceError(
      'quota_exhausted',
      402,
      `Your generation balance is ${balance} token${balance === 1 ? '' : 's'}, which is not enough for this request.`,
      'Reduce the image count, or top up the subscription. Nothing was charged.',
    ),

  rateLimited: (retryAfterSeconds) =>
    new ServiceError(
      'rate_limited',
      429,
      'Too many generation requests in a short window.',
      `Wait ${retryAfterSeconds}s and retry. Nothing was charged.`,
    ),

  providerUnavailable: (detail) =>
    new ServiceError(
      'provider_unavailable',
      502,
      `The image provider rejected the request: ${detail}`,
      'Retry in a moment. Your balance was not charged for this attempt.',
    ),

  providerTimeout: () =>
    new ServiceError(
      'provider_timeout',
      504,
      'The image provider did not respond in time.',
      'Retry. Your balance was not charged for this attempt.',
    ),

  resultExpired: () =>
    new ServiceError(
      'result_expired',
      410,
      'This generation was already produced and charged, but its images are no longer held.',
      'Start a new generation. The earlier one was billed once and will not be billed again.',
    ),

  invalidImage: () =>
    new ServiceError(
      'invalid_image',
      400,
      'A supplied image was not a valid PNG, JPEG, or WEBP data URL under 50 MB.',
      'Re-export the sprite and try again.',
    ),
};

/** Maps an unknown throw into a ServiceError so no raw stack reaches a client. */
export function toServiceError(error) {
  if (error instanceof ServiceError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/timed? out|ETIMEDOUT|AbortError/i.test(message)) return errors.providerTimeout();
  return errors.providerUnavailable(message.slice(0, 300));
}
