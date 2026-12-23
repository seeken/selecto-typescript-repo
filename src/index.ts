export {
  REPO_ERROR_CODES,
  RepoError,
  isRepoError,
  effectiveErrorCode,
  httpStatusForError,
  type RepoErrorCode,
} from "./errors.js";

export {
  Session,
  createSession,
  type SessionContext,
  type SessionOptions,
  type TenantValue,
} from "./session.js";

export {
  buildSpec,
  type Spec,
  type RimSpec,
  type ChildSpec,
  type QueryMode,
  type SpecQueryInput,
} from "./spec.js";

export {
  diffCone,
  deepClone,
  valuesEqual,
  deepEqualValues,
  type RepoPolicy,
  type UpdateOptions,
  type ChildDelta,
  type DiffResult,
  type DiffableCone,
} from "./diff.js";

export {
  ConePlan,
  prepareConeUpdate,
  type ConePreview,
  type PreviewStatement,
} from "./plan.js";

export { Cone, Repo, RepoQuery, defineRepo } from "./repo.js";
