import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ZodError } from 'zod';

export type ErrorCode =
  | 'VALIDATION_FAILED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'RATE_LIMITED' | 'OTP_INVALID' | 'OTP_EXPIRED'
  | 'AGE_UNDER_18' | 'AGE_UNDER_13' | 'AGE_CHECK_REQUIRED' | 'INVITE_EXPIRED' | 'TEEN_RESTRICTED' | 'KYC_REQUIRED' | 'CONSENT_REQUIRED' | 'COACH_NOT_VERIFIED' | 'POLICE_VERIFICATION_REQUIRED'
  | 'MAX_SPORTS_REACHED' | 'MAX_CHILDREN_REACHED' | 'SEAT_UNAVAILABLE' | 'SPORT_IN_USE' | 'NOT_ELIGIBLE_AGE' | 'NOT_ELIGIBLE_GENDER'
  | 'TRIAL_ALREADY_USED' | 'SLOT_UNAVAILABLE' | 'SLOT_OVERLAP' | 'HOLD_EXPIRED' | 'ALREADY_ENROLLED'
  | 'ATTENDANCE_WINDOW_CLOSED' | 'QR_EXPIRED' | 'ASSESSMENT_INCOMPLETE' | 'REVIEW_NOT_ELIGIBLE'
  | 'REVIEW_EDIT_WINDOW_CLOSED' | 'PAYMENT_FAILED' | 'REFUND_NOT_ALLOWED' | 'ACTIVE_BATCHES_EXIST' | 'CONFLICT' | 'PLAYERS_PENDING' | 'INTERNAL';

const DEFAULT_STATUS: Partial<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, RATE_LIMITED: 429,
  OTP_INVALID: 400, OTP_EXPIRED: 400, CONFLICT: 409, INTERNAL: 500,
  SEAT_UNAVAILABLE: 409, SPORT_IN_USE: 409, SLOT_UNAVAILABLE: 409, SLOT_OVERLAP: 409, ALREADY_ENROLLED: 409, TRIAL_ALREADY_USED: 409,
  HOLD_EXPIRED: 409, ACTIVE_BATCHES_EXIST: 409, INVITE_EXPIRED: 410, TEEN_RESTRICTED: 403,
};

export interface FieldError { field: string; message: string }

export class AppError extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    public readonly detail?: string,
    status?: number,
    public readonly errors?: FieldError[],
  ) {
    super(detail ?? code, status ?? DEFAULT_STATUS[code] ?? 422);
  }
}

const TITLES: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict',
  413: 'Payload Too Large', 422: 'Unprocessable Entity', 429: 'Too Many Requests', 500: 'Internal Server Error',
};

export function zodToErrors(e: ZodError): FieldError[] {
  return e.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Problem');

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const req = host.switchToHttp().getRequest();
    let status = 500;
    let code: ErrorCode = 'INTERNAL';
    let detail: string | undefined;
    let errors: FieldError[] | undefined;

    if (exception instanceof AppError) {
      status = exception.getStatus(); code = exception.code; detail = exception.detail; errors = exception.errors;
    } else if (exception instanceof ZodError) {
      status = 400; code = 'VALIDATION_FAILED'; errors = zodToErrors(exception); detail = 'Request validation failed';
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      detail = exception.message;
      code = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND'
        : status === 429 ? 'RATE_LIMITED' : status === 409 ? 'CONFLICT' : status < 500 ? 'VALIDATION_FAILED' : 'INTERNAL';
    } else if ((exception as any)?.type === 'entity.parse.failed') {
      status = 400; code = 'VALIDATION_FAILED'; detail = 'Malformed JSON body';
    } else if ((exception as any)?.type === 'entity.too.large') {
      status = 413; code = 'VALIDATION_FAILED'; detail = 'Request body is too large';
    } else {
      this.logger.error(`unhandled ${(exception as Error)?.name}: ${(exception as Error)?.message}`, (exception as Error)?.stack);
      detail = 'Unexpected error';
    }
    if (status >= 500) detail = status === 500 ? 'Unexpected error' : detail;

    const body = {
      type: `https://api.khelveer.in/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: TITLES[status] ?? 'Error',
      status,
      detail,
      code,
      ...(errors ? { errors } : {}),
      ...(req?.id ? { requestId: req.id } : {}),
    };
    res.status(status).type('application/problem+json').send(JSON.stringify(body));
  }
}
