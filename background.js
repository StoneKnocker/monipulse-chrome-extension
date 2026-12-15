// MoniPulse Manifest V3 Service Worker — 负责通过 Gemini 或 OpenAI 兼容接口发起流式 SSE 请求

const FALLBACK_CONFIG = {
  apiFormat: "gemini",
  baseUrl: "https://api.aicodemirror.net",
  apiKey: '',
  model: "gemini-4-hydrogen",
  maxTokens: 4096
};

async function loadConfig() {
  const stored = await chrome.storage.sync.get(Object.keys(FALLBACK_CONFIG));
  const cfg = { ...FALLBACK_CONFIG, ...stored };
  if (!stored.apiFormat) {
    cfg.apiFormat = detectApiFormat(cfg.baseUrl, cfg.model);
  }
  return cfg;
}

function detectApiFormat(baseUrl, model) {
  const url = String(baseUrl || '');
  const name = String(model || '');
  if (url.includes('aicodemirror.net') || /^gemini/i.test(name)) return 'gemini';
  return 'openai';
}

function resolveApiFormat(apiFormat, baseUrl, model) {
  if (apiFormat === 'gemini' || apiFormat === 'openai') return apiFormat;
  return detectApiFormat(baseUrl, model);
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || FALLBACK_CONFIG.baseUrl).trim().replace(/\/+$/, '');
}

function buildGeminiUrl(baseUrl, model, stream) {
  const clean = normalizeBaseUrl(baseUrl);
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const encodedModel = encodeURIComponent(String(model || FALLBACK_CONFIG.model).trim());
  if (/\/models\/[^/]+:(?:stream)?generateContent(?:\?|$)/.test(clean)) return clean;
  if (/\/v1beta$/i.test(clean)) return `${clean}/models/${encodedModel}:${action}`;
  return `${clean}/v1beta/models/${encodedModel}:${action}`;
}

function buildCompletionsUrl(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (clean.endsWith('/chat/completions')) return clean;
  return clean + '/chat/completions';
}

function isLocalEndpoint(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch (_) {
    return false;
  }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
  }
  return content == null ? '' : String(content);
}

function buildGeminiBody(messages, maxTokens) {
  const systemParts = [];
  const contents = [];

  for (const message of messages || []) {
    const role = message?.role;
    const text = messageText(message?.content);
    if (!text) continue;

    if (role === 'system') {
      systemParts.push({ text });
      continue;
    }

    const geminiRole = role === 'assistant' || role === 'model' ? 'model' : 'user';
    const last = contents[contents.length - 1];
    if (last && last.role === geminiRole) {
      last.parts.push({ text });
    } else {
      contents.push({ role: geminiRole, parts: [{ text }] });
    }
  }

  const body = {
    contents,
    generationConfig: {
      maxOutputTokens: Number(maxTokens) || FALLBACK_CONFIG.maxTokens,
    },
  };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }
  return body;
}

function extractGeminiText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part && part.thought !== true && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'monipulse-openai-stream') return;

  let controller = null;

  port.onDisconnect.addListener(() => {
    if (controller) {
      controller.abort();
      controller = null;
    }
  });

  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'start' || !Array.isArray(msg.messages)) return;

    if (controller) controller.abort();
    controller = new AbortController();

    try {
      const cfg = await loadConfig();
      const model = cfg.model || FALLBACK_CONFIG.model;
      const apiFormat = resolveApiFormat(cfg.apiFormat, cfg.baseUrl, model);
      const isGemini = apiFormat === 'gemini';
      const endpoint = isGemini
        ? buildGeminiUrl(cfg.baseUrl, model, true)
        : buildCompletionsUrl(cfg.baseUrl);

      if (!cfg.apiKey && !isLocalEndpoint(endpoint)) {
        port.postMessage({
          type: 'error',
          error: isGemini
            ? '尚未配置 Gemini API Key。请点击浏览器右上角 MoniPulse 扩展图标完成配置。'
            : '尚未配置 OpenAI 格式 API Key。请点击浏览器右上角 MoniPulse 扩展图标完成配置。',
        });
        return;
      }

      const headers = {
        'Content-Type': 'application/json',
      };
      if (cfg.apiKey) {
        if (isGemini) {
          headers['x-goog-api-key'] = cfg.apiKey.trim();
        } else {
          headers.Authorization = 'Bearer ' + cfg.apiKey.trim();
        }
      }

      const body = isGemini
        ? buildGeminiBody(msg.messages, cfg.maxTokens)
        : {
            model,
            messages: msg.messages,
            stream: true,
            max_tokens: Number(cfg.maxTokens) || FALLBACK_CONFIG.maxTokens,
          };

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = 'HTTP ' + response.status;
        try {
          const errBody = await response.json();
          if (errBody?.error?.message) detail = errBody.error.message;
        } catch (_) {}
        port.postMessage({ type: 'error', error: '接口返回错误：' + detail });
        return;
      }

      if (!response.body) {
        port.postMessage({ type: 'error', error: '当前接口不支持 SSE 流式响应。' });
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let sawDelta = false;
      let finishReason = '';
      let blockReason = '';

      const handleDataLine = (dataStr) => {
        if (dataStr === '[DONE]') return { terminal: 'done' };

        try {
          const parsed = JSON.parse(dataStr);
          if (parsed?.error?.message) {
            return { terminal: 'error', error: parsed.error.message };
          }
          if (isGemini) {
            const feedbackReason = parsed?.promptFeedback?.blockReason;
            if (feedbackReason) blockReason = feedbackReason;
            const candidateFinish = parsed?.candidates?.[0]?.finishReason;
            if (candidateFinish) finishReason = candidateFinish;
            const delta = extractGeminiText(parsed);
            if (delta.length > 0) {
              sawDelta = true;
              port.postMessage({ type: 'delta', content: delta });
            }
          } else {
            const delta = parsed?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta.length > 0) {
              sawDelta = true;
              port.postMessage({ type: 'delta', content: delta });
            }
          }
        } catch (_) {
          // 忽略心跳或非 JSON 注释行
        }
        return null;
      };

      const processLines = (lines) => {
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const result = handleDataLine(line.slice(5).trim());
          if (!result) continue;
          if (result.terminal === 'done') {
            port.postMessage({ type: 'done' });
            return result;
          }
          port.postMessage({ type: 'error', error: result.error });
          return result;
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';

        const handled = processLines(lines);
        if (handled) return;
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        const handled = processLines(buffer.split(/\r?\n/));
        if (handled) return;
      }

      // 流式响应未返回任何正文时，回退到一次性 generateContent 再尝试一次
      if (isGemini && !sawDelta) {
        const fallbackEndpoint = buildGeminiUrl(cfg.baseUrl, model, false);
        const fallbackRes = await fetch(fallbackEndpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildGeminiBody(msg.messages, cfg.maxTokens)),
          signal: controller.signal,
        });
        if (!fallbackRes.ok) {
          let detail = 'HTTP ' + fallbackRes.status;
          try {
            const errJson = await fallbackRes.json();
            if (errJson?.error?.message) detail = errJson.error.message;
          } catch (_) {}
          port.postMessage({ type: 'error', error: '接口返回错误：' + detail });
          return;
        }
        const fallbackData = await fallbackRes.json();
        if (fallbackData?.error?.message) {
          port.postMessage({ type: 'error', error: fallbackData.error.message });
          return;
        }
        const fallbackText = extractGeminiText(fallbackData);
        if (fallbackText.length > 0) {
          port.postMessage({ type: 'delta', content: fallbackText });
          port.postMessage({ type: 'done' });
          return;
        }
        const finalBlockReason = fallbackData?.promptFeedback?.blockReason || blockReason;
        const finalFinishReason = fallbackData?.candidates?.[0]?.finishReason || finishReason;
        if (finalBlockReason) {
          port.postMessage({ type: 'error', error: '模型未返回正文，响应被拦截：' + finalBlockReason });
          return;
        }
        if (finalFinishReason === 'MAX_TOKENS') {
          port.postMessage({ type: 'error', error: '模型输出达到长度上限且未返回正文，请重试或调高 maxTokens。' });
          return;
        }
        if (finalFinishReason) {
          port.postMessage({ type: 'error', error: '模型未返回正文（finishReason: ' + finalFinishReason + '）' });
          return;
        }
      }

      port.postMessage({ type: 'done' });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      port.postMessage({
        type: 'error',
        error: '网络请求失败：' + (err?.message || '请检查 Base URL 与网络连接'),
      });
    }
  });
});

// Popup 测试连接接口
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'MONIPULSE_TEST_API') return false;

  (async () => {
    try {
      const model = message.model || FALLBACK_CONFIG.model;
      const apiFormat = resolveApiFormat(message.apiFormat, message.baseUrl, model);
      const isGemini = apiFormat === 'gemini';
      const endpoint = isGemini
        ? buildGeminiUrl(message.baseUrl, model, false)
        : buildCompletionsUrl(message.baseUrl);
      const headers = { 'Content-Type': 'application/json' };
      if (message.apiKey) {
        if (isGemini) {
          headers['x-goog-api-key'] = message.apiKey.trim();
        } else {
          headers.Authorization = 'Bearer ' + message.apiKey.trim();
        }
      }

      const body = isGemini
        ? {
            contents: [{ role: 'user', parts: [{ text: '回复 OK 即可' }] }],
            generationConfig: { maxOutputTokens: 512 },
          }
        : {
            model,
            messages: [{ role: 'user', content: '回复 OK 即可' }],
            max_tokens: 16,
            stream: false,
          };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        let detail = 'HTTP ' + res.status;
        try {
          const errJson = await res.json();
          if (errJson?.error?.message) detail = errJson.error.message;
        } catch (_) {}
        sendResponse({ ok: false, error: detail });
        return;
      }

      const data = await res.json();
      const text = isGemini
        ? extractGeminiText(data) || 'OK'
        : data?.choices?.[0]?.message?.content || 'OK';
      sendResponse({ ok: true, reply: text.slice(0, 60) });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || '连接失败' });
    }
  })();

  return true;
});
