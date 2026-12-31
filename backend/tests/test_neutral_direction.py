from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ImportRecord, Transaction

from .conftest import make_xlsx


def _import_csv(client: TestClient) -> None:
    # Synthetic Alipay rows: neutral direction must not become an expense,
    # including when the platform category matches a built-in expense label.
    csv = (
        "交易时间,收/支,交易订单号,交易对方,交易状态,金额,交易分类\n"
        "2026-07-15 12:00:00,收入,synthetic-in,测试商户,交易成功,100,工资\n"
        "2026-07-15 12:00:00,支出,synthetic-out,测试商户,交易成功,20,餐饮\n"
        "2026-07-16 12:00:00,不计收支,synthetic-neutral,测试商户,交易成功,200,餐饮\n"
        "2026-07-17 12:00:00,待确认,synthetic-unknown,测试商户,交易成功,45,餐饮\n"
    )
    response = client.post("/api/import", files={"files": ("synthetic.csv", csv.encode(), "text/csv")})
    assert response.status_code == 200, response.text


def test_neutral_import_reconciles_income_expense_views_and_retains_source(client: TestClient) -> None:
    _import_csv(client)
    # A slash in WeChat's direction field is already normalized to 不计收支.
    statement = make_xlsx([
        ["交易时间", "交易类型", "交易对方", "商品", "收/支", "金额(元)",
         "支付方式", "当前状态", "交易单号", "商户单号", "备注"],
        [46234.97545, "转账", "测试商户", "测试转账", "/", 300, "零钱", "支付成功", "synthetic-wx", "/", "/"],
    ])
    response = client.post("/api/import", files={"files": ("synthetic.xlsx", statement)})
    assert response.status_code == 200, response.text

    for range_params in (
        {},
        {"month": "2026-07"},
        {"year": 2026},
        {"start_date": "2026-07-15", "end_date": "2026-07-31"},
    ):
        for granularity in ("day", "week", "month"):
            payload = client.get("/api/dashboard", params={**range_params, "trend_granularity": granularity}).json()
            assert payload["summary"] == {"income": 100, "expense": 20, "net": 80}
            assert sum(point["income"] for point in payload["trend"]) == 100
            assert sum(point["expense"] for point in payload["trend"]) == 20
            assert len(payload["trend"]) == 1  # neutral-only dates add no financial buckets
            assert sum(item["value"] for item in payload["categories"]) == 20
            assert sum(item["value"] for item in payload["channels"]) == 20
            distributions = {group["key"]: group["items"] for group in payload["distributions"]}
            assert sum(item["value"] for item in distributions["income_category"]) == 100
            assert sum(item["value"] for item in distributions["expense_category"]) == 20
            # General movement/tag amounts retain their existing semantics.
            assert sum(item["value"] for item in distributions["business_type"]) == 665
            assert payload["baseline"]["expense"] == round(20 / payload["baseline"]["unitCount"], 2)
            if not range_params:
                assert payload["baseline"]["startDate"] == "2026-07-15"
                assert payload["baseline"]["endDate"] == "2026-07-31"
            recent = {item["transactionId"]: item for item in payload["recent"]}
            assert recent["synthetic-in"]["direction"] == "income"
            assert recent["synthetic-out"]["direction"] == "expense"
            for transaction_id, source_direction in (
                ("synthetic-neutral", "不计收支"),
                ("synthetic-unknown", "待确认"),
                ("synthetic-wx", "不计收支"),
            ):
                assert recent[transaction_id]["direction"] == "neutral"
                assert recent[transaction_id]["sourceDirection"] == source_direction
                assert recent[transaction_id]["category"] == "不适用"
            assert recent["synthetic-neutral"]["sourceCategory"] == "餐饮"

    heatmaps = client.get("/api/heatmaps", params={"year": 2026}).json()
    assert sum(point["value"] for point in heatmaps["income"]) == 100
    assert sum(point["value"] for point in heatmaps["expense"]) == 20
    assert sum(point["count"] for point in heatmaps["income"]) == 1
    assert sum(point["count"] for point in heatmaps["expense"]) == 1

    neutral_only = client.get("/api/dashboard", params={"start_date": "2026-07-16", "end_date": "2026-07-16"}).json()
    assert neutral_only["summary"] == {"income": 0, "expense": 0, "net": 0}
    assert neutral_only["trend"] == []
    assert neutral_only["recent"][0]["amount"] == 200
    assert neutral_only["baseline"]["income"] == neutral_only["baseline"]["expense"] == 0

    legacy_filter = client.get("/api/transactions", params={"direction": "neutral", "month": "2026-07"}).json()
    assert legacy_filter["total"] == 3
    assert client.get("/api/transactions", params={"direction": "expense"}).json()["total"] == 1
    search = client.post("/api/transactions/search", json={"filters": [
        {"field": "direction", "operator": "equals", "mode": "include", "value": "不计收支"},
    ]}).json()
    assert {item["transactionId"] for item in search["items"]} == {"synthetic-neutral", "synthetic-wx"}
    with Session(client.app.state.engine) as session:
        original = session.scalar(select(ImportRecord).where(ImportRecord.transaction_id == "synthetic-neutral"))
        assert original.direction == "不计收支"
        assert original.source_category == "餐饮"
        assert original.amount == 200


def test_neutral_annotation_previews_only_compatible_labels_and_accepts_common_labels(client: TestClient) -> None:
    _import_csv(client)
    items = {item["transactionId"]: item for item in client.get("/api/transactions").json()["items"]}
    neutral_id, expense_id = items["synthetic-neutral"]["id"], items["synthetic-out"]["id"]
    catalog = {dimension["key"]: dimension for dimension in client.get("/api/label-catalog").json()}
    food = next(label for label in catalog["expense_category"]["labels"] if label["name"] == "餐饮")
    salary = next(label for label in catalog["income_category"]["labels"] if label["name"] == "工资")
    transfer = next(label for label in catalog["business_type"]["labels"] if label["name"] == "转账")
    path = f"/api/transactions/{neutral_id}/annotation"
    defaults = client.get(path).json()["assignments"]["rule"]
    # On old code this included 餐饮 and the default save failed.
    assert {label["dimensionKey"] for label in defaults} == {"business_type"}
    saved = client.put(path, json={"label_ids": [label["id"] for label in defaults]})
    assert saved.status_code == 200, saved.text
    assert saved.json()["transaction"]["direction"] == "neutral"
    assert saved.json()["transaction"]["labelSource"] == "manual"
    category_dimensions = {catalog["income_category"]["id"], catalog["expense_category"]["id"]}
    assert set(saved.json()["assignments"]["confirmedDimensionIds"]).isdisjoint(category_dimensions)

    rule = client.post("/api/rules", json={
        "name": "合成规则", "counterparty_exact": "测试商户",
        "label_ids": [food["id"], salary["id"], transfer["id"]],
    })
    assert rule.status_code == 201, rule.text
    assert client.post(f"/api/rules/{rule.json()['id']}/apply").status_code == 200
    preview = client.get(path).json()["assignments"]
    assert [label["id"] for label in preview["rule"]] == [transfer["id"]]
    assert [label["id"] for label in preview["manual"]] == [label["id"] for label in defaults]
    assert preview["effective"][0]["source"] == "manual"

    for label in (food, salary):
        assert client.put(path, json={"label_ids": [label["id"]]}).status_code == 422

    # A batch mixed with a neutral transaction is still atomic: if the first
    # expense can accept a category but the neutral cannot, neither is changed.
    response = client.put("/api/annotations/batch", json={
        "transaction_ids": [expense_id, neutral_id], "label_ids": [food["id"]],
    })
    assert response.status_code == 422
    with Session(client.app.state.engine) as session:
        assert session.get(Transaction, expense_id).labeled_at is None
    assert client.get(path).json()["assignments"]["manual"] == preview["manual"]

    applied = client.put("/api/annotations/batch", json={
        "transaction_ids": [expense_id, neutral_id], "label_ids": [transfer["id"]],
    })
    assert applied.status_code == 200 and applied.json()["updated"] == 2
    assert client.get(path).json()["assignments"]["effective"][0]["id"] == transfer["id"]
    for transaction_id in (expense_id, neutral_id):
        assert transaction_id not in {
            row["id"] for row in client.get("/api/transactions", params={"annotation_status": "pending"}).json()["items"]
        }
