import { Expression, type Domain } from "@selecto/typescript";
import { REPO_ERROR_CODES, RepoError } from "./errors.js";

const SCALAR_TYPE =
  /^(?:string|text|varchar|character varying|n?char|nvarchar|character|clob|citext|enum|(?:tiny|small|medium|big)?int|integer|int[248]|(?:small|big)?serial|decimal|numeric|float[48]?|real|double(?: precision)?|bool(?:ean)?|binary|bytea|blob|varbinary|date|time(?:tz)?|time with(?:out)? time zone|datetime|timestamp(?:tz)?|timestamp with(?:out)? time zone|(?:naive|utc)_datetime(?:_usec)?|epoch_datetime|uuid)$/;

/** A list, a plain object, or a query expression; dates, bytes and exact numbers are scalars. */
function isStructured(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    Array.isArray(value) ||
    value instanceof Expression ||
    prototype === Object.prototype ||
    prototype === null
  );
}

/**
 * Refuses an object or list for a scalar field, and as an element of an array of
 * scalars. The engine refuses them too, but a child's only once the rows before
 * it are written.
 */
export function checkValue(
  domain: Domain,
  field: string,
  value: unknown,
  relationship?: string,
): void {
  const declared = domain.fields.get(field);
  if (declared === undefined || !isStructured(value)) return;
  let type = declared.toLowerCase().trim();
  let values: unknown[] = [value];
  let valid = true;
  while (valid && (type === "array" || type.endsWith("[]"))) {
    const lists = values.filter(isStructured);
    valid = lists.every((item) => Array.isArray(item));
    values = lists.flat();
    const items =
      type === "array" ? domain.columnMetadata(field).items : type.slice(0, -2);
    type = typeof items === "string" ? items : "unknown";
  }
  if (
    valid &&
    !(
      SCALAR_TYPE.test(type.replace(/\([^)]*\)/g, "").trim()) &&
      values.some(isStructured)
    )
  )
    return;
  throw new RepoError(
    REPO_ERROR_CODES.INVALID_VALUE,
    `an object or list is no value of ${field}, which is of type ${declared}`,
    { field, type: declared, ...(relationship ? { relationship } : {}) },
  );
}

/** Checks each value of a new row. */
export function checkValues(
  domain: Domain,
  row: Readonly<Record<string, unknown>>,
  relationship?: string,
): void {
  for (const [field, value] of Object.entries(row))
    checkValue(domain, field, value, relationship);
}

export function canonicalId(value: unknown): string {
  if (value === null || value === undefined) return "<null>";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : String(value);
  }
  return String(value);
}
