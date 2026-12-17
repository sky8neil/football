/**
 * API v1 校验与错误映射（阶段 2）。
 *
 * - assertUnknownFields：拒绝请求体中未定义字段（规范 23.4）。
 * - mapErrorToHttp：将 DomainError 映射为 HTTP 状态 + 错误 envelope（规范 23.6/23.7）。
 *   program 判断只使用 code；message 仅供展示。
 * - submitPredictionStatus：预测提交 201 / 幂等重放 200。
 * - makeRequestId：生成 request_id（UUID v4）。
 */
import type { ErrorDetails } from "../../domain/errors.js";
import { DomainError, validationError } from "../../domain/errors.js";
import { newUuid } from "../../domain/ids.js";

export const ISO_UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface HttpErrorEnvelope {
  code: string;
  message: string;
  request_id: string;
  details?: ErrorDetails;
}

export interface MappedHttpError {
  status: number;
  body: HttpErrorEnvelope;
  headers?: Record<string, string>;
}

export function makeRequestId(): string {
  return newUuid();
}

/** 规范 23.4：拒绝所有未定义字段。 */
export function assertUnknownFields(
  payload: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw validationError("请求体必须为 JSON 对象");
  }
  for (const key of Object.keys(payload)) {
    if (!allowedFields.has(key)) {
      throw validationError("请求包含未定义字段", { field: key });
    }
  }
}

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  VALIDATION_ERROR: 422,
  INVALID_PARAMS: 422,
  METHOD_NOT_ALLOWED: 405,
  AUTH_REQUIRED: 401,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  USER_NOT_ACTIVE: 403,
  IDEMPOTENCY_KEY_REUSED: 409,
  PREDICTION_ALREADY_SUBMITTED: 409,
  USER_DELETED: 409,
  MATCH_NOT_PREDICTABLE: 409,
  MATCH_STATE_CONFLICT: 409,
  PREDICTION_LOCKED: 409,
  SETTLEMENT_NOT_READY: 409,
  SETTLEMENT_ALREADY_RUNNING: 409,
  RANKING_REBUILD_ALREADY_RUNNING: 409,
  BOARD_SNAPSHOT_ALREADY_EXISTS: 409,
  USER_STATS_REBUILD_ALREADY_RUNNING: 409,
  SETTLEMENT_FAILED: 409,
  RESULT_UNCHANGED: 409,
  RESULT_VERSION_CONFLICT: 409,
  MATCH_NOT_FINISHED: 409,
  INVALID_RESULT_VERSION: 409,
  MATCH_NOT_SETTLED: 409,
  SETTLEMENT_NOTHING_TO_CORRECT: 409,
  RESULT_VERSION_SKIPPED: 409,
  RESULT_VERSION_STALE: 409,
  PROVIDER_DATA_INVALID: 409,
  PROVIDER_STATE_CONFLICT: 409,
  MATCH_ELIGIBILITY_PENDING: 409,
  ELIGIBILITY_VERSION_CONFLICT: 409,
  ANOMALY_ALREADY_RESOLVED: 409,
  TEAM_MAPPING_CONFLICT: 409,
  TEAM_MAPPING_UNCHANGED: 409,
  TEAM_PROFILE_UNCHANGED: 409,
  GROUP_DISSOLVED: 409,
  GROUP_ALREADY_MEMBER: 409,
  GROUP_NOT_MEMBER: 409,
  GROUP_MEMBER_LIMIT_REACHED: 409,
  GROUP_JOIN_LIMIT_REACHED: 409,
  GROUP_OWNED_LIMIT_REACHED: 409,
  GROUP_OWNER_CANNOT_LEAVE: 409,
  PROVIDER_UNAVAILABLE: 503,
  SERVICE_UNAVAILABLE: 503,
  RATE_LIMITED: 429,
  CONFIG_VERSION_CONFLICT: 409,
  COMMAND_CONFLICT: 409,
  DRILL_ALREADY_ACTIVE: 409,
  OPS_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

/** 将错误映射为 HTTP 响应（status + ErrorEnvelope）。 */
export function mapErrorToHttp(error: unknown, requestId: string): MappedHttpError {
  if (error instanceof DomainError) {
    let status = STATUS_BY_CODE[error.code];
    if (status === undefined && error.code.endsWith("_NOT_FOUND")) {
      status = 404;
    }
    if (status === undefined) {
      status = 500;
    }
    const code = error.code === "AUTH_REQUIRED"
      ? "UNAUTHORIZED"
      : status === 500
        ? "INTERNAL_ERROR"
        : error.code;
    if (status === 500) {
      return {
        status,
        body: {
          code,
          message: "服务器内部错误，请稍后重试",
          request_id: requestId,
        },
      };
    }
    return {
      status,
      body: {
        code,
        message: error.message,
        request_id: requestId,
        details: error.details,
      },
    };
  }
  if (isConnectionUnavailableError(error)) {
    return {
      status: 503,
      body: {
        code: "SERVICE_UNAVAILABLE",
        message: "服务暂时不可用，请稍后重试",
        request_id: requestId,
      },
      headers: { "Retry-After": "1" },
    };
  }
  return {
    status: 500,
    body: {
      code: "INTERNAL_ERROR",
      message: "服务器内部错误，请稍后重试",
      request_id: requestId,
    },
  };
}

/** 预测提交成功响应状态：首次创建 201，幂等重放 200。 */
export function submitPredictionStatus(result: { created: boolean }): 200 | 201 {
  return result.created ? 201 : 200;
}

const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);

/**
 * 判断是否为「取不到数据库连接 / 连接中断」类瞬时错误。
 * 命中后对外返回 503 + Retry-After，而不是 500。
 */
export function isConnectionUnavailableError(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const code = typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof code === "string") {
    const normalized = code.trim().toUpperCase();
    if (CONNECTION_ERROR_CODES.has(normalized) || normalized.startsWith("08")) {
      return true;
    }
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  return /connection terminated due to connection timeout|timeout exceeded when trying to connect|connection terminated unexpectedly|client has encountered a connection error|server closed the connection unexpectedly/i
    .test(message);
}
