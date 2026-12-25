# Changelog

## Unreleased

- Child writes through a non-unique parent key now fail with
  `repo_relationship_not_writable`. The relationship stays readable.
- **Breaking.** Child writes require `ownership: "owned"` or `ownership: "composition"`.
  A missing or different value makes the relationship read-only, even in an
  unscoped session. Changes fail with `repo_relationship_not_writable`.
