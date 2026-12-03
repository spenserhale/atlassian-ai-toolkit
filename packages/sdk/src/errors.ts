export class AtlassianError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode?: number,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "AtlassianError";
  }
}

export class AtlassianAuthError extends AtlassianError {
  /**
   * `statusCode` is 401 for bad credentials and 403 for valid credentials without permission. `code` is
   * `AUTH_ERROR`, or an `oauth_*` code that says how an OAuth sign-in failed (for example
   * `oauth_session_expired` or `oauth_scope_missing`).
   */
  constructor(
    message = "Authentication failed. Check ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN.",
    statusCode = 401,
    code = "AUTH_ERROR",
    details?: unknown
  ) {
    super(message, code, statusCode, details);
    this.name = "AtlassianAuthError";
  }
}

export class AtlassianNotFoundError extends AtlassianError {
  constructor(message = "Resource not found.") {
    super(message, "NOT_FOUND", 404);
    this.name = "AtlassianNotFoundError";
  }
}

export class AtlassianRateLimitError extends AtlassianError {
  constructor(
    message = "Atlassian rate limit exceeded. Retry after the indicated delay.",
    public readonly retryAfter?: number
  ) {
    super(message, "RATE_LIMITED", 429);
    this.name = "AtlassianRateLimitError";
  }
}

/**
 * A field edit rejected before it reached Jira. `details` carries what the caller needs to recover
 * (the issue's settable fields, or a field's allowed values) rather than leaving them to retry blind.
 */
export class AtlassianFieldError extends AtlassianError {
  constructor(message: string, code: string, details?: unknown) {
    super(message, code, 400, details);
    this.name = "AtlassianFieldError";
  }
}

/**
 * Configuration the toolkit cannot work with, such as an unreachable OS keychain. `hint` says how to
 * fix it; the CLI maps this error to exit code 3.
 */
export class AtlassianConfigError extends AtlassianError {
  constructor(
    message: string,
    public readonly hint?: string,
    public readonly reason?: string
  ) {
    super(message, "CONFIG_ERROR", undefined, reason === undefined ? undefined : { reason });
    this.name = "AtlassianConfigError";
  }
}

/** A required credential no source supplied. `missing` lists the env var names. */
export class AtlassianMissingCredentialsError extends AtlassianConfigError {
  constructor(public readonly missing: readonly string[]) {
    super(
      `Missing Atlassian credentials: ${missing.join(", ")}`,
      "Store them in the OS keychain (preferred), put them in a .env file in the working folder, or export them as environment variables."
    );
    this.name = "AtlassianMissingCredentialsError";
  }
}
