/** Client-safe error carrying an HTTP status and a stable machine-readable code. */
export class ApiException extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly errors?: FieldViolation[],
  ) {
    super(message);
    this.name = 'ApiException';
  }

  static notFound(what: string) {
    return new ApiException(404, 'NOT_FOUND', `${what} not found`);
  }
  static badRequest(message: string) {
    return new ApiException(400, 'BAD_REQUEST', message);
  }
  static conflict(message: string) {
    return new ApiException(409, 'CONFLICT', message);
  }
  static forbidden(message: string) {
    return new ApiException(403, 'FORBIDDEN', message);
  }
  static unauthorized(message: string) {
    return new ApiException(401, 'UNAUTHORIZED', message);
  }
  static tooManyRequests() {
    return new ApiException(429, 'RATE_LIMITED', 'Too many requests, slow down');
  }
  static validation(errors: FieldViolation[]) {
    return new ApiException(400, 'VALIDATION_FAILED', 'Request validation failed', errors);
  }
}

export interface FieldViolation {
  field: string;
  message: string;
}

/** Wire format of every error response (identical to the former Spring `ApiError` record). */
export interface ApiErrorBody {
  timestamp: string;
  status: number;
  code: string;
  message: string;
  path: string;
  correlationId?: string;
  errors?: FieldViolation[];
}
