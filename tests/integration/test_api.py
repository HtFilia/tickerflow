from __future__ import annotations

import asyncio
import hashlib
import re
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from tickerflow.api.main import create_app
from tickerflow.ingestion.csv_loader import load_ohlcv_csv
from tickerflow.ingestion.source_config import OhlcvCsvConfig
from tickerflow.storage.parquet_store import ParquetOhlcvStore

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


async def _get(app: FastAPI, path: str, params: dict[str, str] | None = None) -> httpx.Response:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        return await client.get(path, params=params)


async def _post(app: FastAPI, path: str) -> httpx.Response:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        return await client.post(path)


def test_health_endpoint_reports_ok(tmp_path: Path) -> None:
    response = asyncio.run(_get(create_app(data_root=tmp_path), "/health"))

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_root_redirects_to_demo_ui(tmp_path: Path) -> None:
    response = asyncio.run(_get(create_app(data_root=tmp_path), "/"))

    assert response.status_code == 307
    assert response.headers["location"] == "/demo"


def test_ohlcv_endpoint_returns_symbol_date_range(tmp_path: Path) -> None:
    ingestion = load_ohlcv_csv(
        FIXTURES / "ohlcv_clean.csv",
        OhlcvCsvConfig(source="synthetic_clean"),
    )
    ParquetOhlcvStore(tmp_path).write_ohlcv(ingestion.frame)

    response = asyncio.run(
        _get(
            create_app(data_root=tmp_path),
            "/ohlcv",
            params={
                "symbol": "AAPL",
                "start": "2024-01-02T00:00:00Z",
                "end": "2024-01-04T00:00:00Z",
            },
        )
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["metadata"] == {
        "symbol": "AAPL",
        "start": "2024-01-02T00:00:00Z",
        "end": "2024-01-04T00:00:00Z",
        "row_count": 2,
    }
    assert [row["close"] for row in payload["data"]] == [101.0, 102.0]
    assert payload["data"][0]["timestamp_utc"] == "2024-01-02T14:30:00Z"


def test_catalog_endpoints_list_datasets_and_symbols(tmp_path: Path) -> None:
    ingestion = load_ohlcv_csv(
        FIXTURES / "ohlcv_clean.csv",
        OhlcvCsvConfig(source="synthetic_clean"),
    )
    ParquetOhlcvStore(tmp_path).write_ohlcv(ingestion.frame)
    app = create_app(data_root=tmp_path)

    datasets_response = asyncio.run(_get(app, "/datasets"))
    symbols_response = asyncio.run(_get(app, "/symbols", params={"dataset": "ohlcv"}))

    assert datasets_response.status_code == 200
    assert datasets_response.json() == {"datasets": ["ohlcv"]}
    assert symbols_response.status_code == 200
    assert symbols_response.json() == {"dataset": "ohlcv", "symbols": ["AAPL", "MSFT"]}


def test_app_reads_data_root_from_tickerflow_env_var(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    data_root = tmp_path / "tickerflow-data"
    ingestion = load_ohlcv_csv(
        FIXTURES / "ohlcv_clean.csv",
        OhlcvCsvConfig(source="synthetic_clean"),
    )
    ParquetOhlcvStore(data_root).write_ohlcv(ingestion.frame)
    monkeypatch.setenv("TICKERFLOW_DATA_DIR", str(data_root))

    response = asyncio.run(_get(create_app(), "/datasets"))

    assert response.status_code == 200
    assert response.json() == {"datasets": ["ohlcv"]}


def test_time_bars_endpoint_returns_half_open_hourly_bars(tmp_path: Path) -> None:
    ingestion = load_ohlcv_csv(
        FIXTURES / "ohlcv_intraday.csv",
        OhlcvCsvConfig(source="synthetic_intraday"),
    )
    ParquetOhlcvStore(tmp_path).write_ohlcv(ingestion.frame)

    response = asyncio.run(
        _get(
            create_app(data_root=tmp_path),
            "/bars/time",
            params={
                "symbol": "AAPL",
                "start": "2024-01-02T14:00:00Z",
                "end": "2024-01-02T16:00:00Z",
                "interval": "1h",
            },
        )
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["metadata"] == {
        "symbol": "AAPL",
        "start": "2024-01-02T14:00:00Z",
        "end": "2024-01-02T16:00:00Z",
        "interval": "1h",
        "row_count": 2,
    }
    assert payload["data"] == [
        {
            "bar_start_utc": "2024-01-02T14:00:00Z",
            "bar_end_utc": "2024-01-02T15:00:00Z",
            "symbol": "AAPL",
            "open": 100.0,
            "high": 102.0,
            "low": 99.0,
            "close": 101.0,
            "volume": 100.0,
            "input_rows": 1,
            "source": "time_bar:1h",
        },
        {
            "bar_start_utc": "2024-01-02T15:00:00Z",
            "bar_end_utc": "2024-01-02T16:00:00Z",
            "symbol": "AAPL",
            "open": 101.0,
            "high": 105.0,
            "low": 100.0,
            "close": 104.0,
            "volume": 500.0,
            "input_rows": 2,
            "source": "time_bar:1h",
        },
    ]


def test_demo_page_serves_market_data_ui_shell(tmp_path: Path) -> None:
    response = asyncio.run(_get(create_app(data_root=tmp_path), "/demo"))

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert "TickerFlow" in response.text
    assert "demo-app" in response.text
    assert "/demo-assets/demo.js" in response.text
    script = asyncio.run(_get(create_app(data_root=tmp_path), "/demo-assets/demo.js"))
    assert script.status_code == 200
    assert "/demo/run" in script.text
    assert "Which market-data rows can you trust?" in response.text
    # The link preview that LinkedIn and other sites show is served next to the page.
    preview_url = "https://tickerflow.lucaslebihan.dev/demo-assets/preview.png?v=petrol"
    assert f'property="og:image" content="{preview_url}"' in response.text
    preview = asyncio.run(_get(create_app(data_root=tmp_path), "/demo-assets/preview.png"))
    assert preview.status_code == 200
    assert preview.headers["content-type"] == "image/png"


def test_demo_names_its_author_and_carries_the_portfolio_favicon(tmp_path: Path) -> None:
    app = create_app(data_root=tmp_path)
    page = asyncio.run(_get(app, "/demo")).text

    assert 'href="https://lucaslebihan.dev/en/?ref=tickerflow"' in page
    assert 'href="https://lucaslebihan.dev/cv-en.pdf"' in page
    assert 'href="mailto:contact@lucaslebihan.dev?subject=TickerFlow%20demo"' in page
    assert 'rel="icon" href="/demo-assets/favicon.svg"' in page
    for name, media_type in {
        "brand.css": "text/css",
        "libre-franklin.woff2": "font/woff2",
        "newsreader-display.woff2": "font/woff2",
        "franklin-figures.woff2": "font/woff2",
    }.items():
        asset = asyncio.run(_get(app, f"/demo-assets/{name}"))
        assert asset.status_code == 200
        assert asset.headers["content-type"].startswith(media_type)
    favicon = asyncio.run(_get(app, "/demo-assets/favicon.svg"))
    assert favicon.status_code == 200
    assert favicon.headers["content-type"].startswith("image/svg+xml")
    docs = asyncio.run(_get(app, "/docs")).text
    assert "/demo-assets/favicon.svg" in docs
    assert "fastapi.tiangolo.com/img/favicon" not in docs


def test_demo_seed_endpoint_populates_catalog_and_quality_summary(tmp_path: Path) -> None:
    app = create_app(data_root=tmp_path)

    first_response = asyncio.run(_post(app, "/demo/seed"))
    second_response = asyncio.run(_post(app, "/demo/seed"))
    datasets_response = asyncio.run(_get(app, "/datasets"))
    symbols_response = asyncio.run(_get(app, "/symbols", params={"dataset": "ohlcv"}))
    bars_response = asyncio.run(
        _get(
            app,
            "/bars/time",
            params={
                "symbol": "AAPL",
                "start": "2024-01-02T14:00:00Z",
                "end": "2024-01-02T17:00:00Z",
                "interval": "1h",
            },
        )
    )

    assert first_response.status_code == 200
    assert second_response.status_code == 200
    payload = second_response.json()
    assert payload["dataset"] == "ohlcv"
    assert payload["symbols"] == ["AAPL", "MSFT"]
    assert payload["clean_report"]["valid_rows"] == 5
    assert payload["dirty_report"]["input_rows"] == 7
    assert payload["dirty_report"]["quarantined_rows"] == 6
    assert payload["write_result"]["input_rows"] == 5
    assert datasets_response.json() == {"datasets": ["ohlcv"]}
    assert symbols_response.json() == {"dataset": "ohlcv", "symbols": ["AAPL", "MSFT"]}
    assert bars_response.json()["metadata"]["row_count"] == 3


def test_demo_page_never_pairs_with_a_cached_older_script(tmp_path: Path) -> None:
    app = create_app(data_root=tmp_path)
    page = asyncio.run(_get(app, "/demo"))
    assert page.headers["cache-control"] == "no-cache"
    urls = re.findall(r'(?:src|href)="(/demo-assets/[^"]+\.(?:js|css)[^"]*)"', page.text)
    assert len(urls) == 3
    for url in urls:
        asset = asyncio.run(_get(app, url))
        assert asset.status_code == 200
        assert url.endswith("?v=" + hashlib.sha256(asset.content).hexdigest()[:12])
