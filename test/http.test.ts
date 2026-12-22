import assert from "node:assert/strict";
import test from "node:test";
import {
  REPO_ERROR_CODES,
  RepoError,
  httpStatusForError,
} from "../src/index.js";
import {
  errorResponse,
  fetchIfMatch,
  formatETag,
  rowsResponse,
} from "../src/http.js";

void test("fetchIfMatch enforces strong single ETag preconditions", () => {
  const cases: readonly {
    name: string;
    header?: string;
    wantToken?: string;
    wantStatus?: number;
  }[] = [
    { name: "missing", wantStatus: 428 },
    { name: "wildcard", header: "*", wantStatus: 422 },
    { name: "weak", header: 'W/"sr1_abc"', wantStatus: 422 },
    { name: "weak_lower", header: 'w/"sr1_abc"', wantStatus: 422 },
    { name: "multiple", header: '"sr1_a", "sr1_b"', wantStatus: 422 },
    { name: "empty_quotes", header: '""', wantStatus: 422 },
    { name: "strong_quoted", header: '"sr1_valid_123"', wantToken: "sr1_valid_123" },
    { name: "strong_bare", header: "sr1_valid_456", wantToken: "sr1_valid_456" },
  ];

  for (const tc of cases) {
    const headers = new Headers();
    if (tc.header !== undefined) headers.set("If-Match", tc.header);
    const req = new Request("https://example.test/cones/1", {
      method: "PATCH",
      headers,
    });
    if (tc.wantToken !== undefined) {
      assert.equal(fetchIfMatch(req), tc.wantToken, tc.name);
    } else {
      assert.throws(
        () => fetchIfMatch(req),
        (err) => httpStatusForError(err) === tc.wantStatus,
        tc.name,
      );
    }
  }
  assert.equal(formatETag("sr1_xyz"), '"sr1_xyz"');
});

void test("rowsResponse and errorResponse emit canonical HTTP responses", async () => {
  const rowsRes = rowsResponse([{ id: 1n, title: "Meals" }]);
  assert.equal(rowsRes.status, 200);
  assert.equal(rowsRes.headers.get("etag"), null);
  const rowsBody = (await rowsRes.json()) as { data: unknown[] };
  assert.deepEqual(rowsBody.data, [{ id: 1, title: "Meals" }]);

  const errorCases: readonly [unknown, number][] = [
    [new RepoError(REPO_ERROR_CODES.MISSING_TENANT, "missing tenant"), 403],
    [new RepoError(REPO_ERROR_CODES.RECORD_NOT_FOUND, "not found"), 404],
    [new RepoError(REPO_ERROR_CODES.CHILD_OMITTED, "omitted"), 409],
    [new RepoError(REPO_ERROR_CODES.STALE_REVISION, "stale"), 412],
    [new RepoError(REPO_ERROR_CODES.IDENTITY_CHANGE, "pk change"), 422],
    [new RepoError(REPO_ERROR_CODES.ROW_REVISION_REQUIRED, "missing rev"), 428],
    [new Error("unexpected boom"), 500],
  ];

  for (const [err, wantStatus] of errorCases) {
    const res = errorResponse(err);
    assert.equal(res.status, wantStatus);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.ok(body.error?.code);
  }
});
