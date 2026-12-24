import {
  effectiveErrorCode,
  httpStatusForError,
  REPO_ERROR_CODES,
  RepoError,
} from "./errors.js";
import type { ConePreview } from "./plan.js";
import type { Cone } from "./repo.js";

/**
 * Extracts and validates a strong HTTP `If-Match` header token from a Web Fetch
 * `Request` (or `Headers`).
 *
 * - Missing header -> `row_revision_required` (428)
 * - Weak (`W/...`), wildcard (`*`), multi-tag, or empty -> `invalid_row_revision` (422)
 */
export function fetchIfMatch(requestOrHeaders: Request | Headers): string {
  const headers =
    requestOrHeaders instanceof Headers
      ? requestOrHeaders
      : requestOrHeaders.headers;
  const raw = (headers.get("if-match") ?? "").trim();
  if (!raw) {
    throw new RepoError(
      REPO_ERROR_CODES.ROW_REVISION_REQUIRED,
      "If-Match header is required",
      { header: "If-Match" },
    );
  }
  if (raw === "*" || raw.startsWith("W/") || raw.startsWith("w/")) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ROW_REVISION,
      "If-Match must be a strong revision ETag",
      { header: "If-Match" },
    );
  }
  if (raw.includes(",")) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ROW_REVISION,
      "If-Match must contain a single strong ETag",
      { header: "If-Match" },
    );
  }
  const token =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1).trim()
      : raw;
  if (!token) {
    throw new RepoError(
      REPO_ERROR_CODES.INVALID_ROW_REVISION,
      "If-Match ETag is empty",
      { header: "If-Match" },
    );
  }
  return token;
}

/** Alias for `fetchIfMatch` matching Express/Hono/Fetch guard naming. */
export const requireIfMatch = fetchIfMatch;

/** Formats an opaque revision token as a strong HTTP ETag header value. */
export function formatETag(revision: string): string {
  return revision ? `"${revision}"` : "";
}

/** Builds a JSON `Response` for an editable Cone with a strong `ETag` header. */
export function coneResponse(cone: Cone, status = 200): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
  });
  if (cone.rowRevision) {
    headers.set("etag", formatETag(cone.rowRevision));
  }
  return new Response(
    jsonStringify({
      data: cone.data(),
      row_revision: cone.rowRevision,
      updatable_relationships: cone.updatableRelationships,
    }),
    { status, headers },
  );
}

/** Builds a JSON `Response` for read-only shaped rows (never emits an ETag). */
export function rowsResponse(
  rows: readonly Record<string, unknown>[],
  status = 200,
): Response {
  return new Response(jsonStringify({ data: rows }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Builds a JSON `Response` for a dry-run ConePreview. */
export function previewResponse(preview: ConePreview, status = 200): Response {
  return new Response(jsonStringify({ preview }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Maps any Selecto or Repo refusal to its canonical HTTP status and JSON body. */
export function errorResponse(error: unknown): Response {
  const status = httpStatusForError(error);
  const code = effectiveErrorCode(error) ?? "internal_error";
  const message =
    error instanceof Error ? error.message : "unexpected repository error";
  const details =
    error instanceof RepoError && Object.keys(error.details).length > 0
      ? error.details
      : code === "transaction_outcome_unknown"
        ? { transaction_state: "unknown" }
        : undefined;

  return new Response(
    jsonStringify({
      error: {
        code,
        message,
        ...(details === undefined ? {} : { details }),
      },
    }),
    {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function jsonStringify(payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === "bigint" ? Number(value) : value,
  );
}
