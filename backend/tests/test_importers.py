from __future__ import annotations

import pytest

from app.importers import ImportFormatError, archive_password_candidates, parse_alipay_csv, parse_amount, parse_wechat_xlsx

from .conftest import make_alipay_csv, make_wechat_xlsx


def test_parse_wechat_xlsx_normalizes_and_derives_fields() -> None:
    rows = parse_wechat_xlsx(make_wechat_xlsx())

    assert len(rows) == 2
    assert rows[0].transaction_time.strftime("%Y-%m-%d %H:%M:%S") == "2026-07-31 23:24:39"
    assert str(rows[0].amount) == "4.00"
    assert rows[0].payment_channel == "微信零钱"
    assert rows[0].status_category == "成功"
    assert rows[0].note is None
    assert rows[1].status_category == "退款"
    assert rows[1].payment_channel is None


def test_parse_alipay_gb18030_and_source_specific_fields() -> None:
    rows = parse_alipay_csv(make_alipay_csv())

    assert len(rows) == 1
    assert rows[0].source_platform == "支付宝"
    assert rows[0].source_category == "交通出行"
    assert rows[0].counterparty_account == "***"
    assert rows[0].payment_channel == "支付宝银行卡"
    assert rows[0].status_category == "成功"


def test_archive_password_candidates_accepts_labeled_multiline_text() -> None:
    candidates = archive_password_candidates("微信：first\n支付宝：second")

    assert b"first" in candidates
    assert b"second" in candidates
    assert b"\xe5\xbe\xae\xe4\xbf\xa1\xef\xbc\x9afirst\n\xe6\x94\xaf\xe4\xbb\x98\xe5\xae\x9d\xef\xbc\x9asecond" in candidates


@pytest.mark.parametrize(("value", "expected"), [
    ("0", "0.00"), ("-50", "-50.00"), ("123.456", "123.46"),
    ("￥1,234.56", "1234.56"), ("-¥1,234.56", "-1234.56"),
    ("1.25E+3", "1250.00"), ("999999999999.99", "999999999999.99"),
])
def test_amount_preserves_valid_export_values(value, expected) -> None:
    assert str(parse_amount(value)) == expected


@pytest.mark.parametrize("value", [
    None, "", " ", "/", "-", "NaN", "-Infinity", "1e999999", "1000000000000",
    "1,23", "1¥2", "1_000", "¥12￥", "$12", "1 2",
])
def test_invalid_amount_is_not_silently_normalized(value) -> None:
    with pytest.raises(ImportFormatError):
        parse_amount(value)


def test_csv_with_trailing_empty_columns_and_blank_timestamp_footer() -> None:
    data = (
        "交易时间,收/支,交易订单号,金额,\n"
        "2026-07-15 12:00:00,支出,fixture,12.34,,\n"
        ",,,12.34,\n"
    ).encode()
    rows = parse_alipay_csv(data)
    assert len(rows) == 1
    assert str(rows[0].amount) == "12.34"


def test_csv_malformed_unquoted_thousands_group_does_not_drop_extra_fields() -> None:
    data = (
        "交易时间,收/支,交易订单号,金额\n"
        "2026-07-15 12:00:00,支出,fixture,1,23\n"
    ).encode()
    with pytest.raises(ImportFormatError, match="超出表头"):
        parse_alipay_csv(data)
