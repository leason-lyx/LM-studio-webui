# LM Studio Remote WebUI

一个基于 `FastAPI + 原生前端` 的 ChatGPT 风格 WebUI，用于连接远程 LM Studio（OpenAI 兼容 API）推理服务。

## 功能

- ChatGPT 风格聊天界面，支持多轮上下文
- 模型列表拉取与切换（`GET /v1/models`）
- 流式输出（SSE）与手动停止生成
- 推理参数调节：`temperature`、`top_p`、`top_k`、`max_tokens`、`min_p`、`repeat_penalty`、`presence_penalty`、`frequency_penalty`、`seed`、`stop`
- Markdown 渲染（标题、列表、代码块、引用、链接等）
- 识别模型输出中的 `<think>...</think>`，并在独立思考框展示
- 思考框支持折叠/展开，且位于主要回答内容上方
- 每条回复显示统计信息：模型名、总输出字节、输出速度
- 流式输出时支持“非强制吸底”滚动：上滑查看历史不会被拉回底部
- 浏览器本地保存设置与聊天记录（不保存 API Key）

## 环境要求

- Python 3.11+
- [uv](https://docs.astral.sh/uv/)

## 快速开始

```bash
uv sync
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

浏览器访问：`http://127.0.0.1:8000`

## 私有配置文件（推荐）

将默认地址、默认模型、API Key 等私密信息放在仓库根目录：

```bash
cp .webui.private.example.json .webui.private.json
```

编辑 `/Users/leason/my_projects/llm-webui/.webui.private.json`：

```json
{
  "base_url": "http://your-lm-studio-host:1234/v1",
  "api_key": "",
  "default_model": "",
  "timeout": 120
}
```

`/Users/leason/my_projects/llm-webui/.webui.private.json` 已在 `.gitignore` 中，不会被提交。

## 配置优先级

- `base_url`：前端输入 > `LM_STUDIO_BASE_URL` > `.webui.private.json` > 内置默认 `http://127.0.0.1:1234/v1`
- `api_key`：前端输入 > `LM_STUDIO_API_KEY` > `.webui.private.json`
- 默认模型：`LM_STUDIO_DEFAULT_MODEL` > `.webui.private.json`
- 超时：`LM_STUDIO_TIMEOUT` > `.webui.private.json` > `120`

## 环境变量

```bash
export LM_STUDIO_BASE_URL="http://host:1234/v1"
export LM_STUDIO_API_KEY="sk-..."
export LM_STUDIO_DEFAULT_MODEL="your-model-id"
export LM_STUDIO_TIMEOUT="120"
```

如果你希望把私有配置文件放在其他位置：

```bash
export LM_WEBUI_PRIVATE_CONFIG="/absolute/path/to/private-config.json"
```

## 使用说明

- 服务地址建议填 `http://host:1234` 或 `http://host:1234/v1`
- 不要填写完整聊天端点（例如 `.../v1/chat/completions`）
- 点击“刷新列表”拉取模型后再发送消息
- 流式时可点击“停止”
- 如消息含 `<think>...</think>`，会在“思考内容”框中显示并可折叠

## 后端接口

- `GET /api/health`：健康检查
- `GET /api/config`：返回默认配置（基于私有配置/环境变量）
- `GET /api/models`：代理上游 `GET /v1/models`
- `POST /api/chat`：非流式聊天
- `POST /api/chat/stream`：流式聊天（SSE）

## 目录结构

```text
.
├── app
│   ├── main.py
│   └── static
│       ├── app.js
│       ├── favicon.svg
│       ├── index.html
│       └── style.css
├── .webui.private.example.json
├── pyproject.toml
└── README.md
```

## 常见问题

### 1) 模型列表加载失败（HTTP 502）

先在部署 WebUI 的机器上验证上游是否可达：

```bash
curl -i http://host:1234/v1/models
```

### 2) 地址填了但仍报错

确认地址是 `http://host:1234` 或 `http://host:1234/v1`，而不是完整接口路径。
