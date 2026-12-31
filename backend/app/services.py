from __future__ import annotations

import hashlib
import json
import shutil
import uuid
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from .importers import NormalizedTransaction, PreparedImport
from .annotations import audit, save_manual_annotation
from .models import ImportBatch, ImportRecord, Transaction


def safe_filename(filename: str) -> str:
    name = Path(filename.replace("\\", "/")).name.strip()
    return name if name not in {"", ".", ".."} else "upload"


# Keep the response bounded even when many old rows differ. The complete audit
# and immutable snapshots are still stored for every duplicate.
MAX_CONFLICT_PREVIEW = 50


class ImportCleanupError(OSError):
    """Database rollback succeeded, but some new evidence could not be removed."""


def persist_imports(
    session: Session,
    *,
    prepared: list[PreparedImport],
    data_root: Path,
) -> dict[str, object]:
    """Persist one prevalidated request in one transaction.

    Ordinary write/flush/commit failures roll back the database and remove
    only evidence directories created by this request.
    """
    batches: list[dict] = []
    conflicts: list[dict] = []
    created_dirs: list[Path] = []
    imported = merged = skipped = conflicted = 0
    try:
        for item in prepared:
            upload, source, rows = item.upload, item.source, item.rows
            batch_id = str(uuid.uuid4())
            batch_dir = data_root / "imports" / batch_id
            batch_dir.mkdir(parents=True, exist_ok=False)
            created_dirs.append(batch_dir)
            original_path = batch_dir / safe_filename(upload.original_filename)
            original_path.write_bytes(upload.original_content)
            batch = ImportBatch(
                id=batch_id,
                source_platform=source,
                original_filename=original_path.name,
                original_path=str(original_path),
                sha256=hashlib.sha256(upload.original_content).hexdigest(),
                row_count=len(rows),
            )
            session.add(batch)
            session.flush()
            inserted = duplicates = batch_conflicts = 0
            for record_number, normalized in enumerate(rows, 1):
                existing = session.scalar(select(Transaction).where(
                    Transaction.source_platform == source,
                    Transaction.transaction_id == normalized.transaction_id,
                ))
                snapshot = ImportRecord(
                    batch_id=batch_id, was_duplicate=existing is not None, **normalized.as_dict()
                )
                session.add(snapshot)
                if existing is None:
                    session.add(Transaction(first_import_batch_id=batch_id, **normalized.as_dict()))
                    session.flush()
                    inserted += 1
                    continue

                duplicates += 1
                changed_fields = [
                    field for field, value in normalized.as_dict().items()
                    if getattr(existing, field) != value
                ]
                # Same key with differing normalized facts is not an exact
                # repeat. Retain the new snapshot, but never overwrite the ledger.
                session.flush()
                details = {
                    "batchId": batch_id,
                    "sourcePlatform": source,
                    "transactionId": normalized.transaction_id,
                    "importRecordId": snapshot.id,
                    "filename": upload.display_name,
                    "recordNumber": record_number,
                    "conflict": bool(changed_fields),
                    "changedFields": changed_fields,
                }
                audit(session, "duplicate_import", "transaction", existing.id, details)
                if changed_fields:
                    batch_conflicts += 1
                    if len(conflicts) < MAX_CONFLICT_PREVIEW:
                        # No merchant/account/description text in the preview.
                        # File/member + record ordinal and both internal IDs
                        # locate the original immutable evidence for inspection.
                        preview = {
                            "batchId": batch_id,
                            "filename": upload.display_name,
                            "sourcePlatform": source,
                            "recordNumber": record_number,
                            "importRecordId": snapshot.id,
                            "ledgerId": existing.id,
                            "changedFields": changed_fields,
                        }
                        if "amount" in changed_fields:
                            preview["amount"] = {
                                "existing": str(existing.amount),
                                "imported": str(normalized.amount),
                            }
                        conflicts.append(preview)
            batch.inserted_count = inserted
            batch.duplicate_count = duplicates
            imported += len(rows)
            merged += inserted
            skipped += duplicates
            conflicted += batch_conflicts
            batches.append({
                "batchId": batch.id, "sourcePlatform": source, "filename": batch.original_filename,
                "memberName": upload.member_name, "imported": len(rows), "merged": inserted,
                "skipped": duplicates, "conflicted": batch_conflicts,
            })

        result = {
            "batchId": batches[0]["batchId"] if len(batches) == 1 else None,
            "batches": batches,
            "imported": imported, "merged": merged, "skipped": skipped,
            "identical": skipped - conflicted, "conflicted": conflicted,
            "conflicts": conflicts, "conflictsTruncated": conflicted > len(conflicts),
        }
        session.commit()
    except Exception as exc:
        session.rollback()
        cleanup_failed = False
        for batch_dir in reversed(created_dirs):
            try:
                shutil.rmtree(batch_dir)
            except FileNotFoundError:
                pass
            except OSError:
                cleanup_failed = True
        if cleanup_failed:
            raise ImportCleanupError("导入未入账，但部分新建原件目录清理失败") from exc
        raise
    return result


def persist_manual_transaction(
    session: Session,
    *,
    normalized: NormalizedTransaction,
    evidence: dict[str, object],
    label_ids: list[int],
    data_root: Path,
) -> Transaction:
    existing = session.scalar(select(Transaction.id).where(
        Transaction.source_platform == normalized.source_platform,
        Transaction.transaction_id == normalized.transaction_id,
    ))
    if existing is not None:
        raise ValueError("这条手动流水已经记录过了")

    batch_id = str(uuid.uuid4())
    batch_dir = data_root / "manual" / batch_id
    batch_dir.mkdir(parents=True, exist_ok=False)
    evidence_content = json.dumps(evidence, ensure_ascii=False, sort_keys=True).encode("utf-8")
    original_path = batch_dir / "manual-entry.json"
    original_path.write_bytes(evidence_content)
    batch = ImportBatch(
        id=batch_id,
        source_platform=normalized.source_platform,
        original_filename="manual-entry.json",
        original_path=str(original_path),
        sha256=hashlib.sha256(evidence_content).hexdigest(),
        row_count=1,
        inserted_count=1,
    )
    transaction = Transaction(first_import_batch_id=batch_id, **normalized.as_dict())
    try:
        session.add(batch)
        session.flush()
        session.add(ImportRecord(batch_id=batch_id, was_duplicate=False, **normalized.as_dict()))
        session.add(transaction)
        session.flush()
        audit(session, "manual_transaction_created", "transaction", transaction.id, {
            "batchId": batch_id,
            "transactionTime": normalized.transaction_time.isoformat(sep=" "),
            "direction": normalized.direction,
            "amount": str(normalized.amount),
        })
        save_manual_annotation(session, transaction, label_ids)
    except Exception:
        session.rollback()
        shutil.rmtree(batch_dir, ignore_errors=True)
        raise
    return transaction
