const SETTINGS_KEY = "lmstudio_webui_settings_v1";
const HISTORY_KEY = "lmstudio_webui_history_v1";
const UTF8_ENCODER = new TextEncoder();
const AUTO_SCROLL_THRESHOLD_PX = 96;
const THINK_OPEN_TAG = "<think>";
const THINK_CLOSE_TAG = "</think>";

const elements = {
  baseUrl: document.getElementById("base-url"),
  apiKey: document.getElementById("api-key"),
  modelSelect: document.getElementById("model-select"),
  refreshModels: document.getElementById("refresh-models"),
  systemPrompt: document.getElementById("system-prompt"),
  stream: document.getElementById("stream"),
  temperature: document.getElementById("temperature"),
  temperatureOutput: document.getElementById("temperature-output"),
  topP: document.getElementById("top-p"),
  topPOutput: document.getElementById("top-p-output"),
  topK: document.getElementById("top-k"),
  maxTokens: document.getElementById("max-tokens"),
  minP: document.getElementById("min-p"),
  repeatPenalty: document.getElementById("repeat-penalty"),
  presencePenalty: document.getElementById("presence-penalty"),
  frequencyPenalty: document.getElementById("frequency-penalty"),
  seed: document.getElementById("seed"),
  stop: document.getElementById("stop"),
  saveSettings: document.getElementById("save-settings"),
  clearChat: document.getElementById("clear-chat"),
  newChat: document.getElementById("new-chat"),
  statusText: document.getElementById("status-text"),
  messages: document.getElementById("messages"),
  chatForm: document.getElementById("chat-form"),
  userInput: document.getElementById("user-input"),
  sendButton: document.getElementById("send-button"),
  stopButton: document.getElementById("stop-button"),
};

let chatHistory = [];
let isSending = false;
let activeAbortController = null;
let abortedByUserAction = false;

function setStatus(text, tone = "idle") {
  elements.statusText.textContent = text;
  elements.statusText.dataset.tone = tone;
}

function setSendingState(sending) {
  isSending = sending;
  elements.sendButton.disabled = sending;
  elements.stopButton.disabled = !sending;
}

function cancelActiveRequest(reason = "已取消当前请求") {
  if (!isSending || !activeAbortController) {
    return;
  }
  abortedByUserAction = true;
  activeAbortController.abort();
  setStatus(reason, "ok");
}

function numberOrNull(rawValue) {
  if (rawValue === "" || rawValue === null || rawValue === undefined) {
    return null;
  }
  const value = Number(rawValue);
  return Number.isFinite(value) ? value : null;
}

function utf8ByteLength(text) {
  if (typeof text !== "string" || text.length === 0) {
    return 0;
  }
  return UTF8_ENCODER.encode(text).length;
}

function escapeHtml(text) {
  if (typeof text !== "string" || !text) {
    return "";
  }
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, window.location.origin);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:") {
      return parsed.href;
    }
  } catch (_) {
    if (trimmed.startsWith("/")) {
      return trimmed;
    }
  }
  return null;
}

function sanitizeLanguageClass(rawLang) {
  if (typeof rawLang !== "string") {
    return "";
  }
  return rawLang.trim().replace(/[^a-zA-Z0-9_-]/g, "");
}

function renderInlineMarkdown(rawText) {
  const tokens = [];
  const pushToken = (html) => {
    const token = `@@MDTOK_${tokens.length}@@`;
    tokens.push(html);
    return token;
  };

  let text = String(rawText ?? "");

  text = text.replace(/`([^`\n]+)`/g, (_match, code) =>
    pushToken(`<code>${escapeHtml(code)}</code>`),
  );

  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (fullMatch, label, rawUrl) => {
    const safeUrl = sanitizeUrl(rawUrl);
    if (!safeUrl) {
      return fullMatch;
    }
    return pushToken(
      `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noreferrer noopener">${escapeHtml(label)}</a>`,
    );
  });

  text = escapeHtml(text);

  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  text = text.replace(/_([^_\n]+)_/g, "<em>$1</em>");
  text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");

  text = text.replace(/@@MDTOK_(\d+)@@/g, (_match, rawIndex) => {
    const index = Number(rawIndex);
    return tokens[index] ?? "";
  });

  return text;
}

function renderMarkdownToHtml(markdown) {
  const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
  const blockTokens = [];
  const pushBlockToken = (html) => {
    const token = `@@MDBLOCK_${blockTokens.length}@@`;
    blockTokens.push(html);
    return token;
  };

  const fencedExtracted = normalized.replace(
    /```([^\n`]*)\n([\s\S]*?)```/g,
    (_match, rawLang, code) => {
      const languageClass = sanitizeLanguageClass(rawLang);
      const classAttr = languageClass ? ` class="language-${languageClass}"` : "";
      const body = escapeHtml(code.replace(/\n$/, ""));
      return pushBlockToken(`<pre><code${classAttr}>${body}</code></pre>`);
    },
  );

  const lines = fencedExtracted.split("\n");
  const html = [];
  let paragraphLines = [];
  let inUnorderedList = false;
  let inOrderedList = false;

  const closeLists = () => {
    if (inUnorderedList) {
      html.push("</ul>");
      inUnorderedList = false;
    }
    if (inOrderedList) {
      html.push("</ol>");
      inOrderedList = false;
    }
  };

  const flushParagraph = () => {
    if (paragraphLines.length === 0) {
      return;
    }
    const joined = paragraphLines.join("\n");
    const paragraphHtml = renderInlineMarkdown(joined).replace(/\n/g, "<br />");
    html.push(`<p>${paragraphHtml}</p>`);
    paragraphLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      closeLists();
      continue;
    }

    if (/^@@MDBLOCK_\d+@@$/.test(trimmed)) {
      flushParagraph();
      closeLists();
      html.push(trimmed);
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      flushParagraph();
      closeLists();
      const level = headingMatch[1].length;
      const headingContent = renderInlineMarkdown(headingMatch[2].trim());
      html.push(`<h${level}>${headingContent}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      closeLists();
      html.push("<hr />");
      continue;
    }

    const blockquoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (blockquoteMatch) {
      flushParagraph();
      closeLists();
      html.push(`<blockquote><p>${renderInlineMarkdown(blockquoteMatch[1])}</p></blockquote>`);
      continue;
    }

    const unorderedMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    if (unorderedMatch) {
      flushParagraph();
      if (inOrderedList) {
        html.push("</ol>");
        inOrderedList = false;
      }
      if (!inUnorderedList) {
        html.push("<ul>");
        inUnorderedList = true;
      }
      html.push(`<li>${renderInlineMarkdown(unorderedMatch[1])}</li>`);
      continue;
    }

    const orderedMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (orderedMatch) {
      flushParagraph();
      if (inUnorderedList) {
        html.push("</ul>");
        inUnorderedList = false;
      }
      if (!inOrderedList) {
        html.push("<ol>");
        inOrderedList = true;
      }
      html.push(`<li>${renderInlineMarkdown(orderedMatch[1])}</li>`);
      continue;
    }

    paragraphLines.push(line);
  }

  flushParagraph();
  closeLists();

  let rendered = html.join("\n");
  rendered = rendered.replace(/@@MDBLOCK_(\d+)@@/g, (_match, rawIndex) => {
    const index = Number(rawIndex);
    return blockTokens[index] ?? "";
  });

  return rendered;
}

function splitAssistantOutput(rawText) {
  const source = String(rawText ?? "");
  const thoughts = [];
  let answer = "";
  let cursor = 0;

  while (cursor < source.length) {
    const openIndex = source.indexOf(THINK_OPEN_TAG, cursor);
    if (openIndex === -1) {
      answer += source.slice(cursor);
      break;
    }

    answer += source.slice(cursor, openIndex);
    const thoughtStart = openIndex + THINK_OPEN_TAG.length;
    const closeIndex = source.indexOf(THINK_CLOSE_TAG, thoughtStart);
    if (closeIndex === -1) {
      thoughts.push({
        content: source.slice(thoughtStart),
        closed: false,
      });
      cursor = source.length;
      break;
    }

    thoughts.push({
      content: source.slice(thoughtStart, closeIndex),
      closed: true,
    });
    cursor = closeIndex + THINK_CLOSE_TAG.length;
  }

  return { answer, thoughts };
}

function renderThinkBlocks(container, thoughts) {
  if (!container) {
    return;
  }

  container.innerHTML = "";
  if (!Array.isArray(thoughts) || thoughts.length === 0) {
    return;
  }

  thoughts.forEach((thought, index) => {
    const box = document.createElement("section");
    box.className = "message-think";

    const title = document.createElement("div");
    title.className = "message-think-title";
    const baseTitle = thoughts.length > 1 ? `思考内容 ${index + 1}` : "思考内容";
    title.textContent = thought.closed ? baseTitle : `${baseTitle}（生成中）`;

    const body = document.createElement("div");
    body.className = "message-think-content";
    const thoughtText = String(thought.content ?? "");
    if (thoughtText.trim()) {
      body.innerHTML = renderMarkdownToHtml(thoughtText);
    } else if (thought.closed) {
      body.textContent = "（空）";
    } else {
      body.textContent = "（思考中...）";
    }

    box.append(title, body);
    container.append(box);
  });
}

function setThinkPanelCollapsed(panel, collapsed) {
  if (!panel) {
    return;
  }
  panel.dataset.collapsed = collapsed ? "true" : "false";
  const body = panel.querySelector(".message-think-panel-body");
  const toggle = panel.querySelector(".message-think-toggle");
  if (body) {
    body.style.display = collapsed ? "none" : "flex";
  }
  if (toggle) {
    toggle.textContent = collapsed ? "展开" : "折叠";
  }
}

function renderThinkPanel(panel, message, thoughts) {
  if (!panel) {
    return;
  }

  panel.innerHTML = "";
  if (!Array.isArray(thoughts) || thoughts.length === 0) {
    panel.style.display = "none";
    return;
  }
  panel.style.display = "block";

  const meta = sanitizeAssistantMeta(message.meta, message.content);
  const header = document.createElement("div");
  header.className = "message-think-header";

  const title = document.createElement("div");
  title.className = "message-think-header-title";
  const isThinking = thoughts.some((item) => !item.closed);
  title.textContent = isThinking ? "思考内容（生成中）" : "思考内容";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "message-think-toggle";
  toggle.addEventListener("click", () => {
    const currentMeta = sanitizeAssistantMeta(message.meta, message.content);
    const nextCollapsed = !currentMeta.thinkCollapsed;
    message.meta = { ...currentMeta, thinkCollapsed: nextCollapsed };
    setThinkPanelCollapsed(panel, nextCollapsed);
  });

  header.append(title, toggle);

  const body = document.createElement("div");
  body.className = "message-think-panel-body";
  renderThinkBlocks(body, thoughts);

  panel.append(header, body);
  setThinkPanelCollapsed(panel, meta.thinkCollapsed);
}

function sanitizeAssistantMeta(meta, content) {
  const fallbackBytes = utf8ByteLength(content || "");
  if (!meta || typeof meta !== "object") {
    return {
      model: "",
      thinkCollapsed: false,
      outputBytes: fallbackBytes,
      durationMs: 0,
      speedBps: 0,
    };
  }
  const model = typeof meta.model === "string" ? meta.model.trim() : "";
  const thinkCollapsed = meta.thinkCollapsed === true;
  const outputBytes = Number(meta.outputBytes);
  const durationMs = Number(meta.durationMs);
  const speedBps = Number(meta.speedBps);
  return {
    model,
    thinkCollapsed,
    outputBytes: Number.isFinite(outputBytes) && outputBytes >= 0 ? outputBytes : fallbackBytes,
    durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0,
    speedBps: Number.isFinite(speedBps) && speedBps >= 0 ? speedBps : 0,
  };
}

function formatSpeed(speedBps) {
  if (!Number.isFinite(speedBps) || speedBps <= 0) {
    return "0 B/s";
  }
  if (speedBps < 1024) {
    return `${speedBps.toFixed(1)} B/s`;
  }
  if (speedBps < 1024 * 1024) {
    return `${(speedBps / 1024).toFixed(1)} KB/s`;
  }
  return `${(speedBps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatAssistantStats(message) {
  const meta = sanitizeAssistantMeta(message.meta, message.content);
  const modelPart = meta.model ? `模型：${meta.model}` : "模型：未知";
  return `${modelPart} / 总输出字节：${meta.outputBytes} B / 输出速度：${formatSpeed(meta.speedBps)}`;
}

function finalizeAssistantStats(message, startedAtMs) {
  const meta = sanitizeAssistantMeta(message.meta, "");
  const elapsedMs = Math.max(performance.now() - startedAtMs, 1);
  const outputBytes = meta.outputBytes;
  message.meta = {
    model: meta.model,
    thinkCollapsed: meta.thinkCollapsed,
    outputBytes,
    durationMs: elapsedMs,
    speedBps: outputBytes / (elapsedMs / 1000),
  };
}

function parseStopValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }
  const parts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  if (parts.length === 1) {
    return parts[0];
  }
  return parts;
}

function readSettings() {
  const fallback = {
    baseUrl: "",
    model: "",
    systemPrompt: "",
    stream: true,
    temperature: 0.7,
    topP: 1,
    topK: "",
    maxTokens: 512,
    minP: "",
    repeatPenalty: "",
    presencePenalty: 0,
    frequencyPenalty: 0,
    seed: "",
    stop: "",
  };

  const savedRaw = localStorage.getItem(SETTINGS_KEY);
  if (!savedRaw) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(savedRaw);
    return { ...fallback, ...parsed };
  } catch (_) {
    return fallback;
  }
}

function saveSettings(showStatus = true) {
  const settings = {
    baseUrl: elements.baseUrl.value.trim(),
    model: elements.modelSelect.value,
    systemPrompt: elements.systemPrompt.value,
    stream: elements.stream.checked,
    temperature: Number(elements.temperature.value),
    topP: Number(elements.topP.value),
    topK: elements.topK.value,
    maxTokens: elements.maxTokens.value,
    minP: elements.minP.value,
    repeatPenalty: elements.repeatPenalty.value,
    presencePenalty: elements.presencePenalty.value,
    frequencyPenalty: elements.frequencyPenalty.value,
    seed: elements.seed.value,
    stop: elements.stop.value,
  };

  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  if (showStatus) {
    setStatus("设置已保存", "ok");
  }
}

function loadHistory() {
  const raw = localStorage.getItem(HISTORY_KEY);
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (msg) =>
          msg &&
          typeof msg === "object" &&
          (msg.role === "user" || msg.role === "assistant") &&
          typeof msg.content === "string",
      )
      .map((msg) => {
        const item = {
          role: msg.role,
          content: msg.content,
        };
        if (msg.role === "assistant") {
          item.meta = sanitizeAssistantMeta(msg.meta, msg.content);
        }
        return item;
      });
  } catch (_) {
    return [];
  }
}

function saveHistory() {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(chatHistory));
}

function clearHistory() {
  chatHistory = [];
  saveHistory();
  renderMessages();
}

function syncRangeOutputs() {
  elements.temperatureOutput.value = Number(elements.temperature.value).toFixed(2);
  elements.topPOutput.value = Number(elements.topP.value).toFixed(2);
}

function isNearBottom(container) {
  if (!container) {
    return true;
  }
  const distanceToBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight;
  return distanceToBottom <= AUTO_SCROLL_THRESHOLD_PX;
}

function scrollToBottom(container) {
  if (!container) {
    return;
  }
  container.scrollTop = container.scrollHeight;
}

function renderMessages(options = {}) {
  const container = elements.messages;
  const forceScrollBottom = options.forceScrollBottom === true;
  const shouldStickBottom = forceScrollBottom || isNearBottom(container);
  const previousBottomOffset = container.scrollHeight - container.scrollTop;

  container.innerHTML = "";

  if (chatHistory.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = "<p>输入第一条消息开始对话。</p>";
    container.append(empty);
    return;
  }

  chatHistory.forEach((message) => {
    const block = document.createElement("article");
    block.className = `message message-${message.role}`;

    const role = document.createElement("span");
    role.className = "message-role";
    role.textContent = message.role === "user" ? "User" : "Assistant";

    const content = document.createElement("div");
    content.className = "message-content";
    if (message.role === "assistant") {
      const parsedOutput = splitAssistantOutput(message.content);
      const answerText = parsedOutput.answer.trim();
      content.innerHTML = answerText ? renderMarkdownToHtml(parsedOutput.answer) : "";

      const thinkPanel = document.createElement("section");
      thinkPanel.className = "message-think-panel";
      renderThinkPanel(thinkPanel, message, parsedOutput.thoughts);

      block.append(role, thinkPanel, content);
    } else {
      content.textContent = message.content;
      block.append(role, content);
    }

    if (message.role === "assistant") {
      const stats = document.createElement("div");
      stats.className = "message-stats";
      stats.textContent = formatAssistantStats(message);
      block.append(stats);
    }
    container.append(block);
  });

  if (shouldStickBottom) {
    scrollToBottom(container);
    return;
  }
  container.scrollTop = Math.max(container.scrollHeight - previousBottomOffset, 0);
}

function updateLastAssistantContent(message) {
  const container = elements.messages;
  const shouldStickBottom = isNearBottom(container);
  const blocks = container.querySelectorAll(".message-assistant");
  const last = blocks[blocks.length - 1];
  if (!last) {
    renderMessages();
    return;
  }

  const parsedOutput = splitAssistantOutput(message.content);
  const contentBlock = last.querySelector(".message-content");
  let thinkPanel = last.querySelector(".message-think-panel");
  const statsBlock = last.querySelector(".message-stats");
  if (contentBlock) {
    const answerText = parsedOutput.answer.trim();
    contentBlock.innerHTML = answerText ? renderMarkdownToHtml(parsedOutput.answer) : "";
  }
  if (!thinkPanel) {
    thinkPanel = document.createElement("section");
    thinkPanel.className = "message-think-panel";
    if (contentBlock) {
      last.insertBefore(thinkPanel, contentBlock);
    } else {
      last.append(thinkPanel);
    }
  }
  renderThinkPanel(thinkPanel, message, parsedOutput.thoughts);

  if (!parsedOutput.answer.trim() && contentBlock) {
    contentBlock.innerHTML = "";
  }
  if (statsBlock) {
    statsBlock.textContent = formatAssistantStats(message);
  }
  if (shouldStickBottom) {
    scrollToBottom(container);
  }
}

function getSelectedModel() {
  const model = elements.modelSelect.value;
  return model ? model.trim() : "";
}

function buildRequestMessages() {
  const messages = [];
  const systemPrompt = elements.systemPrompt.value.trim();
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  return messages.concat(chatHistory);
}

function buildParams() {
  return {
    temperature: Number(elements.temperature.value),
    top_p: Number(elements.topP.value),
    top_k: numberOrNull(elements.topK.value),
    max_tokens: numberOrNull(elements.maxTokens.value),
    min_p: numberOrNull(elements.minP.value),
    repeat_penalty: numberOrNull(elements.repeatPenalty.value),
    presence_penalty: numberOrNull(elements.presencePenalty.value),
    frequency_penalty: numberOrNull(elements.frequencyPenalty.value),
    seed: numberOrNull(elements.seed.value),
    stop: parseStopValue(elements.stop.value),
  };
}

function extractAssistantText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

async function parseErrorResponse(response) {
  try {
    const data = await response.json();
    if (typeof data?.detail === "string") {
      return data.detail;
    }
    return JSON.stringify(data);
  } catch (_) {
    return response.statusText || `HTTP ${response.status}`;
  }
}

async function refreshModels() {
  cancelActiveRequest("已取消当前请求（刷新模型）");

  const query = new URLSearchParams();
  if (elements.baseUrl.value.trim()) {
    query.set("base_url", elements.baseUrl.value.trim());
  }
  if (elements.apiKey.value.trim()) {
    query.set("api_key", elements.apiKey.value.trim());
  }

  setStatus("正在拉取模型列表...", "busy");
  elements.refreshModels.disabled = true;

  try {
    const response = await fetch(`/api/models?${query.toString()}`);
    if (!response.ok) {
      throw new Error(await parseErrorResponse(response));
    }

    const payload = await response.json();
    const models = Array.isArray(payload.models) ? payload.models : [];
    if (models.length === 0) {
      throw new Error("没有拉取到可用模型。");
    }

    const previous = elements.modelSelect.value;
    elements.modelSelect.innerHTML = "";
    models.forEach((model) => {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.id;
      elements.modelSelect.append(option);
    });

    if (previous && models.some((model) => model.id === previous)) {
      elements.modelSelect.value = previous;
    }

    setStatus(`已加载 ${models.length} 个模型`, "ok");
    saveSettings(false);
  } catch (error) {
    setStatus(`模型加载失败：${error.message}`, "error");
  } finally {
    elements.refreshModels.disabled = false;
  }
}

function buildBasePayload(model, messages) {
  return {
    base_url: elements.baseUrl.value.trim() || null,
    api_key: elements.apiKey.value.trim() || null,
    model,
    messages,
    params: buildParams(),
  };
}

async function sendNonStreaming(payload, signal) {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    throw new Error(await parseErrorResponse(response));
  }
  return response.json();
}

async function sendStreaming(payload, onDelta, signal, onModel) {
  const response = await fetch("/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    throw new Error(await parseErrorResponse(response));
  }
  if (!response.body) {
    throw new Error("浏览器不支持流式响应。");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";

    for (const eventBlock of events) {
      const lines = eventBlock.split("\n");
      let eventName = "message";
      const dataParts = [];

      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
          continue;
        }
        if (line.startsWith("data:")) {
          dataParts.push(line.slice(5).trim());
        }
      }

      const data = dataParts.join("\n");
      if (!data) {
        continue;
      }

      if (eventName === "error") {
        let message = data;
        try {
          const parsed = JSON.parse(data);
          message = parsed.error || data;
        } catch (_) {
          // Keep raw string as message.
        }
        throw new Error(message);
      }

      if (data === "[DONE]") {
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch (_) {
        continue;
      }

      const responseModel = parsed?.model;
      if (typeof responseModel === "string" && responseModel.trim()) {
        if (typeof onModel === "function") {
          onModel(responseModel.trim());
        }
      }

      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === "string") {
        onDelta(delta);
        continue;
      }

      if (Array.isArray(delta)) {
        const text = delta
          .map((part) => {
            if (typeof part === "string") {
              return part;
            }
            if (part && typeof part === "object" && typeof part.text === "string") {
              return part.text;
            }
            return "";
          })
          .join("");
        if (text) {
          onDelta(text);
        }
      }
    }
  }
}

async function handleSend(event) {
  event.preventDefault();
  if (isSending) {
    return;
  }

  const prompt = elements.userInput.value.trim();
  if (!prompt) {
    return;
  }

  const model = getSelectedModel();
  if (!model) {
    setStatus("请先刷新并选择模型。", "error");
    return;
  }

  chatHistory.push({ role: "user", content: prompt });
  elements.userInput.value = "";

  const requestMessages = buildRequestMessages();
  const assistantMessage = {
    role: "assistant",
    content: "",
    meta: { model, thinkCollapsed: false, outputBytes: 0, durationMs: 0, speedBps: 0 },
  };
  chatHistory.push(assistantMessage);
  renderMessages({ forceScrollBottom: true });

  const payload = buildBasePayload(model, requestMessages);
  const useStream = elements.stream.checked;
  const controller = new AbortController();
  activeAbortController = controller;
  abortedByUserAction = false;
  const startedAtMs = performance.now();

  setSendingState(true);
  setStatus("模型生成中...", "busy");
  saveSettings(false);

  try {
    if (useStream) {
      await sendStreaming(
        payload,
        (chunk) => {
          assistantMessage.content += chunk;
          assistantMessage.meta.outputBytes += utf8ByteLength(chunk);
          const elapsedMs = Math.max(performance.now() - startedAtMs, 1);
          assistantMessage.meta.durationMs = elapsedMs;
          assistantMessage.meta.speedBps =
            assistantMessage.meta.outputBytes / (elapsedMs / 1000);
          updateLastAssistantContent(assistantMessage);
        },
        controller.signal,
        (responseModel) => {
          assistantMessage.meta.model = responseModel;
          updateLastAssistantContent(assistantMessage);
        },
      );
    } else {
      const data = await sendNonStreaming(payload, controller.signal);
      assistantMessage.content = extractAssistantText(data) || "(模型未返回文本内容)";
      assistantMessage.meta.outputBytes = utf8ByteLength(assistantMessage.content);
      if (typeof data?.model === "string" && data.model.trim()) {
        assistantMessage.meta.model = data.model.trim();
      }
    }

    if (!assistantMessage.content.trim()) {
      assistantMessage.content = "(模型没有返回可显示的文本)";
    }

    finalizeAssistantStats(assistantMessage, startedAtMs);
    setStatus("响应完成", "ok");
  } catch (error) {
    const isAbortError =
      abortedByUserAction ||
      (error && typeof error === "object" && error.name === "AbortError");
    if (isAbortError) {
      const index = chatHistory.indexOf(assistantMessage);
      if (index !== -1 && !assistantMessage.content.trim()) {
        chatHistory.splice(index, 1);
      }
      if (index !== -1) {
        finalizeAssistantStats(assistantMessage, startedAtMs);
      }
      if (!elements.statusText.textContent.includes("取消")) {
        setStatus("当前请求已取消", "ok");
      }
    } else {
      assistantMessage.content = `请求失败：${error.message}`;
      finalizeAssistantStats(assistantMessage, startedAtMs);
      setStatus("请求失败", "error");
    }
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
    abortedByUserAction = false;
    renderMessages();
    saveHistory();
    setSendingState(false);
  }
}

async function bootstrap() {
  const settings = readSettings();
  let backendDefaultModel = "";
  elements.baseUrl.value = settings.baseUrl;
  elements.apiKey.value = "";
  elements.systemPrompt.value = settings.systemPrompt;
  elements.stream.checked = settings.stream;
  elements.temperature.value = String(settings.temperature);
  elements.topP.value = String(settings.topP);
  elements.topK.value = settings.topK;
  elements.maxTokens.value = settings.maxTokens;
  elements.minP.value = settings.minP;
  elements.repeatPenalty.value = settings.repeatPenalty;
  elements.presencePenalty.value = settings.presencePenalty;
  elements.frequencyPenalty.value = settings.frequencyPenalty;
  elements.seed.value = settings.seed;
  elements.stop.value = settings.stop;
  syncRangeOutputs();

  chatHistory = loadHistory();
  renderMessages();

  try {
    const response = await fetch("/api/config");
    if (response.ok) {
      const data = await response.json();
      if (!elements.baseUrl.value.trim() && data.default_base_url) {
        elements.baseUrl.value = data.default_base_url;
      }
      if (typeof data.default_model === "string" && data.default_model.trim()) {
        backendDefaultModel = data.default_model.trim();
      }
    }
  } catch (_) {
    // Ignore config bootstrap failure.
  }

  await refreshModels();

  if (settings.model) {
    const option = [...elements.modelSelect.options].find(
      (entry) => entry.value === settings.model,
    );
    if (option) {
      elements.modelSelect.value = settings.model;
    }
  } else if (backendDefaultModel) {
    const option = [...elements.modelSelect.options].find(
      (entry) => entry.value === backendDefaultModel,
    );
    if (option) {
      elements.modelSelect.value = backendDefaultModel;
    }
  }

  saveSettings(false);
}

elements.temperature.addEventListener("input", syncRangeOutputs);
elements.topP.addEventListener("input", syncRangeOutputs);
elements.refreshModels.addEventListener("click", refreshModels);
elements.stopButton.addEventListener("click", () =>
  cancelActiveRequest("已停止生成"),
);
elements.saveSettings.addEventListener("click", () => saveSettings(true));
elements.clearChat.addEventListener("click", () => {
  cancelActiveRequest("已取消当前请求并清空聊天");
  clearHistory();
  setStatus("聊天已清空", "ok");
});
elements.newChat.addEventListener("click", () => {
  cancelActiveRequest("已取消当前请求并开启新会话");
  clearHistory();
  setStatus("已开启新会话", "ok");
});
elements.chatForm.addEventListener("submit", handleSend);
elements.userInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    elements.chatForm.requestSubmit();
  }
});

[
  elements.baseUrl,
  elements.apiKey,
  elements.modelSelect,
  elements.systemPrompt,
  elements.stream,
  elements.temperature,
  elements.topP,
  elements.topK,
  elements.maxTokens,
  elements.minP,
  elements.repeatPenalty,
  elements.presencePenalty,
  elements.frequencyPenalty,
  elements.seed,
  elements.stop,
].forEach((element) => {
  element.addEventListener("change", () => saveSettings(false));
});

elements.modelSelect.addEventListener("change", () => {
  cancelActiveRequest("已取消当前请求（切换模型）");
});

bootstrap();
