from __future__ import annotations

import csv
import hashlib
import io
import json
import zipfile
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.models import AuditLog, ImportBatch, ImportRecord, Transaction
from app.main import create_app
from .conftest import make_xlsx


def statement(
    *rows: tuple[str, str, str],
    amount_header: bool = True,
) -> bytes:
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer)
    writer.writerow(["支付宝交易明细"])
    writer.writerow(["交易时间", "收/支", "交易订单号", "交易状态"] + (["金额"] if amount_header else []))
    for identity, direction, amount in rows:
        writer.writerow(["2026-07-15 12:00:00", direction, identity, "交易成功"] + ([amount] if amount_header else []))
    return buffer.getvalue().encode("utf-8")


def post_import(client: TestClient, *files: tuple[str, bytes]):
    return client.post("/api/import", files=[("files", item) for item in files])


def snapshot(client: TestClient) -> tuple[list, list, list, dict]:
    with Session(client.app.state.engine) as session:
        batches = list(session.scalars(select(ImportBatch).order_by(ImportBatch.id)))
        records = list(session.scalars(select(ImportRecord).order_by(ImportRecord.id)))
        transactions = list(session.scalars(select(Transaction).order_by(Transaction.id)))
        return (
            [(b.id, b.original_path, b.sha256, b.row_count, b.inserted_count, b.duplicate_count) for b in batches],
            [(r.id, r.batch_id, r.transaction_id, r.amount, r.direction, r.was_duplicate) for r in records],
            [(t.id, t.transaction_id, t.amount, t.direction) for t in transactions],
            {str(p.relative_to(client.app.state.data_root)): hashlib.sha256(p.read_bytes()).hexdigest()
             for p in client.app.state.data_root.rglob("*") if p.is_file()},
        )


@pytest.mark.parametrize(("bad_statement", "error_line"), [
    (statement(("bad", "支出", "10"), amount_header=False), "第 2 行：缺少必需列"),
    (statement(("bad", "支出", "")), "第 3 行：金额为空"),
    (statement(("bad", "支出", "NaN")), "第 3 行：金额格式无效"),
    (statement(("bad", "支出", "1,23")), "第 3 行：金额千位分隔符"),
    (statement(("bad", "支出", "1000000000000")), "第 3 行：金额超出允许范围"),
])
def test_bad_second_input_does_not_change_existing_ledger(client, bad_statement, error_line) -> None:
    assert post_import(client, ("seed.csv", statement(("seed", "支出", "20")))).status_code == 200
    before = snapshot(client)
    response = post_import(client, ("valid.csv", statement(("valid", "收入", "10"))), ("bad.csv", bad_statement))
    assert response.status_code == 422, response.text
    assert "bad.csv" in response.json()["detail"]
    assert error_line in response.json()["detail"]
    assert snapshot(client) == before
    logs = client.get("/api/audit-logs").json()
    assert logs[0]["eventType"] == "import_failed"
    assert logs[0]["details"]["filename"] == "bad.csv"


def test_wechat_missing_amount_preserves_original_row_number(client) -> None:
    data = make_xlsx([
        ["微信支付账单"],
        ["交易时间", "收/支", "交易单号", "金额(元)"],
        [46234.5, "支出", "bad", ""],
    ])
    response = post_import(client, ("wechat.xlsx", data))
    assert response.status_code == 422
    assert "wechat.xlsx" in response.json()["detail"]
    assert "第 3 行：金额为空" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})


def test_zip_member_context_and_full_request_preflight(client) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("one/same.csv", statement(("ok1", "支出", "20")))
        archive.writestr("two/same.csv", statement(("bad", "支出", "")))
    response = post_import(client, ("first.csv", statement(("ok2", "收入", "10"))), ("bundle.zip", buffer.getvalue()))
    assert response.status_code == 422
    assert "bundle.zip / two/same.csv" in response.json()["detail"]
    assert "第 3 行：金额为空" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})


def test_conflicts_preserve_first_immutable_ledger_row_and_full_audit(client) -> None:
    original = statement(("same-id", "支出", "20.00"))
    assert post_import(client, ("seed.csv", original)).status_code == 200
    with Session(client.app.state.engine) as session:
        existing = session.scalar(select(Transaction))
        ledger_id, timestamp = existing.id, existing.updated_at
    response = post_import(
        client,
        ("another.csv", statement(("same-id", "支出", "20"), ("same-id", "支出", "50"))),
        ("direction.csv", statement(("same-id", "收入", "20"))),
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert (result["imported"], result["merged"], result["skipped"], result["identical"], result["conflicted"]) == (3, 0, 3, 1, 2)
    assert [batch["conflicted"] for batch in result["batches"]] == [1, 1]
    assert [conflict["changedFields"] for conflict in result["conflicts"]] == [["amount"], ["direction"]]
    assert result["conflicts"][0]["amount"] == {"existing": "20.00", "imported": "50.00"}
    assert result["conflicts"][0]["recordNumber"] == 2
    assert not result["conflictsTruncated"]
    with Session(client.app.state.engine) as session:
        ledger = session.scalar(select(Transaction))
        assert (ledger.id, ledger.amount, ledger.direction, ledger.updated_at) == (ledger_id, Decimal("20.00"), "支出", timestamp)
        records = list(session.scalars(select(ImportRecord).order_by(ImportRecord.id)))
        assert [(record.amount, record.direction, record.was_duplicate) for record in records] == [
            (Decimal("20.00"), "支出", False), (Decimal("20.00"), "支出", True),
            (Decimal("50.00"), "支出", True), (Decimal("20.00"), "收入", True),
        ]
        logs = list(session.scalars(select(AuditLog).where(AuditLog.event_type == "duplicate_import").order_by(AuditLog.id)))
        assert [json.loads(log.details_json)["conflict"] for log in logs] == [False, True, True]
        for detail, record in zip(result["conflicts"], records[2:], strict=True):
            assert detail["importRecordId"] == record.id
            assert detail["ledgerId"] == ledger_id


def test_same_request_duplicates_and_bounded_preview_are_audited(client, monkeypatch) -> None:
    from app import services
    monkeypatch.setattr(services, "MAX_CONFLICT_PREVIEW", 1)
    response = post_import(
        client,
        ("first.csv", statement(("id", "收入", "0.00"), ("id", "收入", "-50"))),
        ("second.csv", statement(("id", "收入", "1,234.56"))),
    )
    assert response.status_code == 200
    result = response.json()
    assert (result["merged"], result["skipped"], result["conflicted"]) == (1, 2, 2)
    assert len(result["conflicts"]) == 1
    assert result["conflictsTruncated"]
    logs = client.get("/api/audit-logs").json()
    assert len([log for log in logs if log["eventType"] == "duplicate_import"]) == 2


@pytest.mark.parametrize("fault", ["file", "database"])
def test_write_failure_rolls_back_all_new_files_and_database_rows(tmp_path, monkeypatch, fault) -> None:
    app = create_app(database_url=f"sqlite:///{tmp_path / 'ledger.db'}", data_root=tmp_path / "data")
    with TestClient(app, raise_server_exceptions=False) as client:
        assert post_import(client, ("seed.csv", statement(("seed", "收入", "10")))).status_code == 200
        before = snapshot(client)
        first_file = ("first.csv", statement(("first", "支出", "20")))
        second_file = ("second.csv", statement(("second", "支出", "30")))
        if fault == "file":
            original_write = Path.write_bytes

            def broken_write(path, data):
                result = original_write(path, data)
                if path.name == "second.csv":
                    raise OSError("synthetic storage fault after write")
                return result

            with monkeypatch.context() as patch:
                patch.setattr(Path, "write_bytes", broken_write)
                response = post_import(client, first_file, second_file)
        else:
            insert_count = 0

            def broken_insert(conn, cursor, sql, params, context, executemany):
                nonlocal insert_count
                if sql.lstrip().upper().startswith("INSERT INTO TRANSACTIONS"):
                    insert_count += 1
                    if insert_count == 2:
                        raise OperationalError("synthetic insert", {}, RuntimeError("fault"))

            event.listen(app.state.engine, "before_cursor_execute", broken_insert)
            try:
                response = post_import(client, first_file, second_file)
            finally:
                event.remove(app.state.engine, "before_cursor_execute", broken_insert)
        assert response.status_code == 500
        assert "本次账单未入账" in response.json()["detail"]
        assert snapshot(client) == before
        assert post_import(client, first_file, second_file).json()["merged"] == 2


def test_successful_zip_preserves_archive_identity_for_same_named_members(client) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("first/statement.csv", statement(("id", "支出", "20")))
        archive.writestr("second/statement.csv", statement(("id", "支出", "50")))
    contents = buffer.getvalue()
    response = post_import(client, ("bills.zip", contents))
    assert response.status_code == 200
    result = response.json()
    assert result["merged"] == result["conflicted"] == 1
    assert [batch["memberName"] for batch in result["batches"]] == ["first/statement.csv", "second/statement.csv"]
    assert result["conflicts"][0]["filename"] == "bills.zip / second/statement.csv"
    with Session(client.app.state.engine) as session:
        batches = list(session.scalars(select(ImportBatch)))
        assert len(batches) == 2
        assert all(Path(batch.original_path).read_bytes() == contents for batch in batches)
        assert all(batch.sha256 == hashlib.sha256(contents).hexdigest() for batch in batches)


@pytest.mark.parametrize("filename", ["missing.csv", "missing.xlsx"])
def test_missing_timestamp_and_id_does_not_discard_recognizable_transaction(client, filename) -> None:
    if filename.endswith(".csv"):
        contents = (
            "交易时间,收/支,交易订单号,金额,商品说明\n"
            "2026-07-15 12:00:00,支出,good,10,meal\n"
            ",支出,,20,coffee\n"
        ).encode()
    else:
        contents = make_xlsx([
            ["交易时间", "收/支", "交易单号", "金额(元)", "商品"],
            [46234.5, "支出", "good", 10, "meal"],
            ["", "支出", "", 20, "coffee"],
        ])
    assert post_import(client, ("seed.csv", statement(("seed", "支出", "3")))).status_code == 200
    before = snapshot(client)
    response = post_import(client, (filename, contents))
    assert response.status_code == 422, response.text
    assert filename in response.json()["detail"]
    assert "第 3 行" in response.json()["detail"]
    assert snapshot(client) == before


def test_duplicate_named_metadata_column_is_not_silently_overwritten(client) -> None:
    contents = (
        "交易时间,收/支,交易订单号,金额,商品说明,商品说明\n"
        "2026-07-15 12:00:00,支出,good,10,meal,coffee\n"
    ).encode()
    response = post_import(client, ("duplicate.csv", contents))
    assert response.status_code == 422
    assert "列重复: 商品说明" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})


@pytest.mark.parametrize("encoding", ["invalid-encoding", "GB18030"])
def test_bad_xlsx_xml_encoding_is_contextual_format_error(client, encoding) -> None:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("xl/worksheets/sheet1.xml", f'<?xml version="1.0" encoding="{encoding}"?><sheet/>')
    response = post_import(client, ("first.csv", statement(("first", "支出", "10"))), ("invalid.xlsx", buffer.getvalue()))
    assert response.status_code == 422
    assert "invalid.xlsx" in response.json()["detail"]
    assert "不是有效的 XLSX" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})


def test_corrupt_lzma_zip_member_is_contextual_format_error(client) -> None:
    import struct

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_LZMA) as archive:
        archive.writestr("broken.csv", "transaction,test,data\n" * 50)
    damaged = bytearray(buffer.getvalue())
    filename_size, extra_size = struct.unpack_from("<HH", damaged, 26)
    # Local file header + variable-length fields + LZMA property header.
    payload_offset = 30 + filename_size + extra_size
    damaged[payload_offset + 10] ^= 0xff
    response = post_import(client, ("first.csv", statement(("first", "支出", "10"))), ("broken.zip", bytes(damaged)))
    assert response.status_code == 422
    assert "broken.zip" in response.json()["detail"]
    assert "broken.csv" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})


def test_duplicate_xlsx_cell_is_not_silently_overwritten(client) -> None:
    contents = make_xlsx([
        ["交易时间", "收/支", "交易单号", "金额(元)"],
        [46234.5, "支出", "good", 10],
    ])
    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(contents)) as original, zipfile.ZipFile(buffer, "w") as modified:
        sheet = original.read("xl/worksheets/sheet1.xml")
        sheet = sheet.replace(b'<c r="D2"><v>10</v></c>', b'<c r="D2"><v>10</v></c><c r="D2"><v>20</v></c>')
        modified.writestr("xl/worksheets/sheet1.xml", sheet)
    response = post_import(client, ("duplicate.xlsx", buffer.getvalue()))
    assert response.status_code == 422
    assert "第 2 行" in response.json()["detail"]
    assert "单元格重复" in response.json()["detail"]
    assert snapshot(client) == ([], [], [], {})
