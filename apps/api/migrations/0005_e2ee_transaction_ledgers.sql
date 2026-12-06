-- Phase 6 immutable operation ledger. `docs/PHASE_6.md` requires an exact
-- committed retry for a rotation and a revocation and forbids reusing an
-- operation identifier for a different body. The rows a rotation writes are not
-- a durable identity: a later enrollment reissues memberships, confirmations,
-- and wraps, and a later rotation closes the epoch. A revocation leaves no
-- per-operation marker at all. The ledger journals one immutable fingerprint
-- and one committed response per (document, kind, operation id) so a lost
-- response is recovered byte-for-byte and an identifier can never be reused for
-- a different request.
--
-- `request_digest` is a SHA-256 over a canonical request identity. `result_json`
-- is the exact committed transaction result. Neither contains a key, plaintext,
-- or a value that the transaction's own tables do not already store.
CREATE TABLE e2ee_operation_ledger (
  document_id TEXT NOT NULL REFERENCES documents(id),
  operation_kind TEXT NOT NULL
    CONSTRAINT ledger_operation_kind CHECK (
      operation_kind IN ('rotation', 'revocation')
    ),
  operation_id TEXT NOT NULL
    CONSTRAINT ledger_operation_identifier_shape CHECK (
      length(operation_id) = 22
      AND operation_id NOT GLOB '*[^A-Za-z0-9_-]*'
    ),
  request_digest BLOB NOT NULL
    CONSTRAINT ledger_request_digest_shape CHECK (
      typeof(request_digest) = 'blob' AND length(request_digest) = 32
    ),
  result_json BLOB NOT NULL
    CONSTRAINT ledger_result_shape CHECK (
      typeof(result_json) = 'blob' AND length(result_json) BETWEEN 2 AND 1048576
    ),
  committed_at INTEGER NOT NULL
    CONSTRAINT ledger_committed_at_range CHECK (
      typeof(committed_at) = 'integer'
      AND committed_at BETWEEN 0 AND 9007199254740991
    ),
  PRIMARY KEY (document_id, operation_kind, operation_id)
);

-- A committed operation is immutable history. It is neither updated nor
-- deleted: Phase 6 never deletes a document, and the idempotency fence would be
-- incomplete if a row could be removed and its identifier reused.
CREATE TRIGGER e2ee_operation_ledger_immutable
BEFORE UPDATE ON e2ee_operation_ledger
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable');
END;

CREATE TRIGGER e2ee_operation_ledger_immutable_delete
BEFORE DELETE ON e2ee_operation_ledger
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable');
END;

CREATE INDEX e2ee_operation_ledger_committed
  ON e2ee_operation_ledger(document_id, committed_at);
