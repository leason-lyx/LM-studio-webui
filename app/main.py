from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse, urlunparse

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
PROJECT_ROOT = APP_DIR.parent
PRIVATE_CONFIG_PATH = Path(
    os.getenv("LM_WEBUI_PRIVATE_CONFIG", str(PROJECT_ROOT / ".webui.private.json"))
).expanduser()


def load_private_config(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    return data


PRIVATE_CONFIG = load_private_config(PRIVATE_CONFIG_PATH)


def get_default_base_url() -> str:
    env_base_url = os.getenv("LM_STUDIO_BASE_URL")
    if env_base_url and env_base_url.strip():
        return env_base_url.strip()
    config_base_url = PRIVATE_CONFIG.get("base_url")
    if isinstance(config_base_url, str) and config_base_url.strip():
        return config_base_url.strip()
    return "http://127.0.0.1:1234/v1"


def get_default_api_key() -> str:
    env_api_key = os.getenv("LM_STUDIO_API_KEY")
    if env_api_key and env_api_key.strip():
        return env_api_key.strip()
    config_api_key = PRIVATE_CONFIG.get("api_key")
    if isinstance(config_api_key, str) and config_api_key.strip():
        return config_api_key.strip()
    return ""


def get_default_model() -> str:
    env_default_model = os.getenv("LM_STUDIO_DEFAULT_MODEL")
    if env_default_model and env_default_model.strip():
        return env_default_model.strip()
    config_default_model = PRIVATE_CONFIG.get("default_model")
    if isinstance(config_default_model, str) and config_default_model.strip():
        return config_default_model.strip()
    return ""


def get_request_timeout() -> float:
    raw_timeout = os.getenv("LM_STUDIO_TIMEOUT")
    if raw_timeout is None:
        raw_timeout = PRIVATE_CONFIG.get("timeout")
    try:
        if raw_timeout is None:
            return 120.0
        return float(raw_timeout)
    except (TypeError, ValueError):
        return 120.0


DEFAULT_BASE_URL = get_default_base_url()
DEFAULT_API_KEY = get_default_api_key()
DEFAULT_MODEL = get_default_model()
REQUEST_TIMEOUT = get_request_timeout()

app = FastAPI(title="LM Studio WebUI", version="0.1.0")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


class ChatMessage(BaseModel):
    role: Literal["system", "user", "assistant", "tool"]
    content: str = Field(min_length=1)


class InferenceParams(BaseModel):
    temperature: float | None = Field(default=0.7, ge=0.0, le=2.0)
    top_p: float | None = Field(default=None, ge=0.0, le=1.0)
    top_k: int | None = Field(default=None, ge=1)
    max_tokens: int | None = Field(default=None, ge=1)
    min_p: float | None = Field(default=None, ge=0.0, le=1.0)
    frequency_penalty: float | None = None
    presence_penalty: float | None = None
    repeat_penalty: float | None = Field(default=None, gt=0.0)
    seed: int | None = None
    stop: str | list[str] | None = None


class ChatRequest(BaseModel):
    model: str = Field(min_length=1)
    messages: list[ChatMessage] = Field(min_length=1)
    params: InferenceParams = Field(default_factory=InferenceParams)
    base_url: str | None = None
    api_key: str | None = None


def normalize_base_url(raw_url: str | None) -> str:
    candidate = (raw_url or DEFAULT_BASE_URL).strip()
    if not candidate:
        raise HTTPException(status_code=400, detail="base_url 不能为空。")

    if "://" not in candidate:
        candidate = f"http://{candidate}"

    parsed = urlparse(candidate)
    if not parsed.scheme or not parsed.netloc:
        raise HTTPException(
            status_code=400,
            detail="base_url 格式不正确，应类似 http://host:1234 或 http://host:1234/v1",
        )

    path = (parsed.path or "").rstrip("/")
    if not path:
        path = "/v1"
    else:
        # Accept accidental full endpoint input and normalize to .../v1
        v1_match = re.search(r"/v1(?:/|$)", path)
        if v1_match:
            path = f"{path[: v1_match.start()]}/v1"
        else:
            for suffix in (
                "/chat/completions",
                "/responses",
                "/embeddings",
                "/completions",
                "/models",
            ):
                if path.endswith(suffix):
                    path = path[: -len(suffix)]
                    break
            path = f"{path}/v1" if path else "/v1"

    return urlunparse((parsed.scheme, parsed.netloc, path, "", "", ""))


def build_headers(api_key: str | None) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    token = (api_key or "").strip() or DEFAULT_API_KEY
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def build_chat_payload(payload: ChatRequest, *, stream: bool) -> dict[str, Any]:
    data: dict[str, Any] = {
        "model": payload.model,
        "messages": [message.model_dump() for message in payload.messages],
        "stream": stream,
    }
    data.update(payload.params.model_dump(exclude_none=True))
    return data


def parse_upstream_error(body: str) -> str:
    try:
        data = json.loads(body)
    except json.JSONDecodeError:
        return body.strip() or "上游服务返回错误。"

    if isinstance(data, dict):
        error_obj = data.get("error")
        if isinstance(error_obj, dict):
            message = error_obj.get("message")
            if isinstance(message, str) and message.strip():
                return message
        if isinstance(error_obj, str) and error_obj.strip():
            return error_obj
        detail = data.get("detail")
        if isinstance(detail, str) and detail.strip():
            return detail

    return body.strip() or "上游服务返回错误。"


def build_upstream_error_message(
    *,
    method: str,
    target_url: str,
    status_code: int,
    body: str,
) -> str:
    detail = parse_upstream_error(body)
    if detail == "上游服务返回错误。":
        return f"上游服务返回错误：HTTP {status_code}（{method} {target_url}）"
    return detail


def sse_error(message: str) -> str:
    payload = json.dumps({"error": message}, ensure_ascii=False)
    return f"event: error\ndata: {payload}\n\n"


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> FileResponse:
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/config")
async def config() -> dict[str, Any]:
    return {
        "default_base_url": DEFAULT_BASE_URL,
        "default_model": DEFAULT_MODEL,
        "has_default_api_key": bool(DEFAULT_API_KEY),
    }


@app.get("/api/models")
async def list_models(
    base_url: str | None = Query(default=None),
    api_key: str | None = Query(default=None),
) -> JSONResponse:
    target_base_url = normalize_base_url(base_url)
    headers = build_headers(api_key)
    target_url = f"{target_base_url}/models"

    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT, trust_env=False) as client:
            response = await client.get(target_url, headers=headers)
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"无法连接到 LM Studio 服务：{exc}",
        ) from exc

    if response.status_code >= 400:
        raise HTTPException(
            status_code=response.status_code,
            detail=build_upstream_error_message(
                method="GET",
                target_url=target_url,
                status_code=response.status_code,
                body=response.text,
            ),
        )

    data = response.json()
    models: list[dict[str, Any]] = []
    for item in data.get("data", []):
        if not isinstance(item, dict):
            continue
        model_id = item.get("id")
        if isinstance(model_id, str) and model_id:
            models.append({"id": model_id})

    return JSONResponse({"base_url": target_base_url, "models": models})


@app.post("/api/chat")
async def chat(payload: ChatRequest) -> JSONResponse:
    target_base_url = normalize_base_url(payload.base_url)
    headers = build_headers(payload.api_key)
    chat_payload = build_chat_payload(payload, stream=False)
    target_url = f"{target_base_url}/chat/completions"

    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT, trust_env=False) as client:
            response = await client.post(target_url, headers=headers, json=chat_payload)
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"无法连接到 LM Studio 服务：{exc}",
        ) from exc

    if response.status_code >= 400:
        raise HTTPException(
            status_code=response.status_code,
            detail=build_upstream_error_message(
                method="POST",
                target_url=target_url,
                status_code=response.status_code,
                body=response.text,
            ),
        )

    return JSONResponse(response.json())


@app.post("/api/chat/stream")
async def chat_stream(payload: ChatRequest) -> StreamingResponse:
    target_base_url = normalize_base_url(payload.base_url)
    headers = build_headers(payload.api_key)
    chat_payload = build_chat_payload(payload, stream=True)
    target_url = f"{target_base_url}/chat/completions"

    async def event_generator() -> Any:
        try:
            async with httpx.AsyncClient(timeout=None, trust_env=False) as client:
                async with client.stream(
                    "POST",
                    target_url,
                    headers=headers,
                    json=chat_payload,
                ) as response:
                    if response.status_code >= 400:
                        body = (await response.aread()).decode("utf-8", errors="ignore")
                        yield sse_error(
                            build_upstream_error_message(
                                method="POST",
                                target_url=target_url,
                                status_code=response.status_code,
                                body=body,
                            )
                        )
                        return

                    async for line in response.aiter_lines():
                        if not line:
                            continue
                        stripped = line.strip()
                        if not stripped.startswith("data:"):
                            continue
                        payload_line = stripped[5:].strip()
                        yield f"data: {payload_line}\n\n"

                    yield "data: [DONE]\n\n"
        except httpx.RequestError as exc:
            yield sse_error(f"无法连接到 LM Studio 服务：{exc}")

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
