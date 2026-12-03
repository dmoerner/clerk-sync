export class UserDeletedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserDeletedError';
  }
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookVerificationError';
  }
}

/** A non-2xx response from the Clerk Backend API. The secret key is never part of the message. */
export class ClerkApiError extends Error {
  readonly status: number;
  constructor(method: string, path: string, status: number, body: string) {
    super(`Clerk Backend API ${method} ${path} failed with ${status}: ${body.slice(0, 500)}`);
    this.name = 'ClerkApiError';
    this.status = status;
  }
}
