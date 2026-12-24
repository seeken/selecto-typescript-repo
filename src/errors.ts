import { SelectoRefusalError } from "@selecto/typescript";

export const REPO_ERROR_CODES = Object.freeze({
  RECORD_NOT_FOUND: "repo_record_not_found",
  MULTIPLE_MATCHES: "repo_multiple_matches",
  MISSING_TENANT: "repo_missing_tenant",
  MISSING_TENANT_SCOPE: "missing_tenant_scope",
  CHILD_OMITTED: "repo_child_omitted",
  DUPLICATE_IDENTITY: "repo_duplicate_identity",
  UNKNOWN_CHILD_IDENTITY: "repo_unknown_child_identity",
  RELATIONSHIP_NOT_SELECTED: "repo_relationship_not_selected",
  RELATIONSHIP_NOT_WRITABLE: "repo_relationship_not_writable",
  RELATIONSHIP_DELETE_FORBIDDEN: "repo_relationship_delete_forbidden",
  FIELD_NOT_UPDATABLE: "repo_field_not_updatable",
  SCOPE_CHANGE_FORBIDDEN: "repo_scope_change_forbidden",
  PARENT_REASSIGNMENT_FORBIDDEN: "repo_parent_reassignment_forbidden",
  IDENTITY_CHANGE: "repo_identity_change",
  UNKNOWN_FIELD: "repo_unknown_field",
  UNKNOWN_RELATIONSHIP: "repo_unknown_relationship",
  QUERY_NOT_UPDATABLE: "repo_query_not_updatable",
  INVALID_ARGUMENT: "repo_invalid_argument",
  INVALID_VALUE: "invalid_value",
  INVALID_IDENTITY: "repo_invalid_identity",
  MISSING_REQUIRED_FIELD: "repo_missing_required_field",
  STALE_REVISION: "stale_revision",
  ROW_REVISION_REQUIRED: "row_revision_required",
  INVALID_ROW_REVISION: "invalid_row_revision",
  HOST_BOUND_FIELD: "host_bound_field",
} as const);

export type RepoErrorCode =
  (typeof REPO_ERROR_CODES)[keyof typeof REPO_ERROR_CODES];

export class RepoError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: string,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RepoError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export function isRepoError(
  error: unknown,
  code?: string,
): error is RepoError | SelectoRefusalError {
  if (error instanceof RepoError || error instanceof SelectoRefusalError) {
    return code === undefined ? true : error.code === code;
  }
  return false;
}

export function effectiveErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  let fallback: string | undefined;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (current instanceof RepoError || current instanceof SelectoRefusalError) {
      if (fallback === undefined) fallback = current.code;
      if (current.code !== "execution_failed" && current.code !== "preview_failed") {
        return current.code;
      }
    }
    if (current instanceof Error && "cause" in current) {
      current = current.cause;
    } else {
      break;
    }
  }
  return fallback;
}

export function httpStatusForError(error: unknown): number {
  switch (effectiveErrorCode(error)) {
    case REPO_ERROR_CODES.RECORD_NOT_FOUND:
      return 404;
    case REPO_ERROR_CODES.STALE_REVISION:
      return 412;
    case REPO_ERROR_CODES.ROW_REVISION_REQUIRED:
      return 428;
    case REPO_ERROR_CODES.MULTIPLE_MATCHES:
    case REPO_ERROR_CODES.CHILD_OMITTED:
    case REPO_ERROR_CODES.DUPLICATE_IDENTITY:
    case REPO_ERROR_CODES.UNKNOWN_CHILD_IDENTITY:
    case "cardinality_mismatch":
    case "database_unique_violation":
      return 409;
    case REPO_ERROR_CODES.RELATIONSHIP_NOT_SELECTED:
    case REPO_ERROR_CODES.RELATIONSHIP_NOT_WRITABLE:
    case REPO_ERROR_CODES.RELATIONSHIP_DELETE_FORBIDDEN:
    case REPO_ERROR_CODES.FIELD_NOT_UPDATABLE:
    case REPO_ERROR_CODES.SCOPE_CHANGE_FORBIDDEN:
    case REPO_ERROR_CODES.PARENT_REASSIGNMENT_FORBIDDEN:
    case REPO_ERROR_CODES.MISSING_TENANT:
    case REPO_ERROR_CODES.HOST_BOUND_FIELD:
    case REPO_ERROR_CODES.MISSING_TENANT_SCOPE:
    case "tenant_mismatch":
      return 403;
    case REPO_ERROR_CODES.IDENTITY_CHANGE:
    case REPO_ERROR_CODES.UNKNOWN_FIELD:
    case REPO_ERROR_CODES.UNKNOWN_RELATIONSHIP:
    case REPO_ERROR_CODES.QUERY_NOT_UPDATABLE:
    case REPO_ERROR_CODES.INVALID_ROW_REVISION:
    case REPO_ERROR_CODES.MISSING_REQUIRED_FIELD:
    case REPO_ERROR_CODES.INVALID_VALUE:
    case "data_rule_failed":
    case "query_rule_violation":
    case "invalid_write":
    case "invalid_write_graph":
    case "invalid_graph":
    case "database_check_violation":
    case "database_foreign_key_violation":
    case "database_not_null_violation":
      return 422;
    case REPO_ERROR_CODES.INVALID_ARGUMENT:
    case REPO_ERROR_CODES.INVALID_IDENTITY:
      return 400;
    case "query_timeout":
      return 504;
    // Never 503: the write may have been saved.
    case "transaction_outcome_unknown":
      return 500;
    default:
      return 500;
  }
}
