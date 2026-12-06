const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_HIGHLIGHT_STYLE = 'dot';
const VALID_HIGHLIGHT_STYLES = new Set(['dot', 'bold-last', 'highlight']);
const RETIRED_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.0-flash-lite']);
const INTER_REQUEST_DELAY_MS = 1500;
const REQUEST_TIMEOUT_MS = 30000;
const SW_KEEPALIVE_INTERVAL_MS = 20000;
const MAX_RETRIES = 4;
const BASE_BACKOFF_MS = 2000;
const MAX_STORED_TAB_STATES = 30;

let runCounter = 0;
const activeRunByTab = new Map();
const activeAbortByTab = new Map();

function lockStorageAccess() {
  if (chrome.storage?.local?.setAccessLevel) {
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(lockStorageAccess);
chrome.runtime.onStartup.addListener(lockStorageAccess);
lockStorageAccess();

function startKeepAlive() {
  const timerId = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
  }, SW_KEEPALIVE_INTERVAL_MS);
  return () => clearInterval(timerId);
}

function isRunActive(tabId, runId) {
  return activeRunByTab.get(tabId) === runId;
}

function abortTabNetwork(tabId) {
  const controller = activeAbortByTab.get(tabId);
  if (controller) {
    controller.abort();
    activeAbortByTab.delete(tabId);
  }
}

function sleepWithAbort(ms, tabId, runId) {
  return new Promise((resolve, reject) => {
    const stepMs = 500;
    let remaining = ms;

    const tick = () => {
      if (!isRunActive(tabId, runId)) {
        reject(new Error('Analiza została przerwana.'));
        return;
      }
      if (remaining <= 0) {
        resolve();
        return;
      }
      const chunk = Math.min(stepMs, remaining);
      remaining -= chunk;
      setTimeout(tick, chunk);
    };

    tick();
  });
}

async function setAnalysisState(tabId, message, type = 'info', isRunning = false) {
  const { analysisStateByTab = {} } = await chrome.storage.local.get('analysisStateByTab');
  const nextStates = {
    ...analysisStateByTab,
    [String(tabId)]: {
      message,
      type,
      isRunning,
      updatedAt: Date.now()
    }
  };

  const keys = Object.keys(nextStates);
  if (keys.length > MAX_STORED_TAB_STATES) {
    keys
      .sort((a, b) => (nextStates[a]?.updatedAt || 0) - (nextStates[b]?.updatedAt || 0))
      .slice(0, keys.length - MAX_STORED_TAB_STATES)
      .forEach((oldKey) => {
        delete nextStates[oldKey];
      });
  }

  await chrome.storage.local.set({ analysisStateByTab: nextStates });
}

async function ensureContentScriptAndSend(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_err) {
    // Wstrzyknij content.js na żądanie przez activeTab + scripting
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

function buildGeminiPayload(question) {
  const optionsText = question.options
    .map((opt, idx) => `[${idx}] ${opt || '(Opcja obrazkowa — patrz załączony obraz poniżej)'}`)
    .join('\n');

  const selectionRule = question.isMultipleChoice
    ? 'To pytanie wielokrotnego wyboru (może mieć jedną lub więcej poprawnych odpowiedzi).'
    : 'To pytanie jednokrotnego wyboru (wybierz dokładnie jeden poprawny indeks).';

  const promptText = [
    'Przeanalizuj poniższe pytanie testowe z platformy Moodle i wskaż indeksy (liczone od 0) poprawnych odpowiedzi.',
    selectionRule,
    '',
    'Pytanie:',
    question.questionText || '(Brak tekstu — odpowiedź wynika z załączonego obrazu)',
    '',
    'Opcje odpowiedzi:',
    optionsText
  ].join('\n');

  const parts = [{ text: promptText }];

  if (Array.isArray(question.images)) {
    for (const img of question.images) {
      if (!img || !img.data || !img.mimeType) {
        continue;
      }
      if (Number.isInteger(img.optionIndex)) {
        parts.push({ text: `Obraz dla opcji [${img.optionIndex}]:` });
      } else {
        parts.push({ text: 'Obraz z treści pytania:' });
      }
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.data
        }
      });
    }
  }

  return {
    systemInstruction: {
      parts: [
        {
          text: 'Jesteś precyzyjnym ekspertem akademickim. Zwracaj wyłącznie poprawny obiekt JSON zgodny ze schematem, zawierający indeksy poprawnych odpowiedzi.'
        }
      ]
    },
    contents: [
      {
        role: 'user',
        parts
      }
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 1024,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          correctIndices: {
            type: 'ARRAY',
            items: {
              type: 'INTEGER'
            },
            description: 'Tablica indeksów (od 0) poprawnych opcji odpowiedzi.'
          }
        },
        required: ['correctIndices']
      }
    }
  };
}

function parseGeminiResult(responseJson, question) {
  if (responseJson?.promptFeedback?.blockReason) {
    throw new Error(`Zapytanie zablokowane przez API: ${responseJson.promptFeedback.blockReason}`);
  }

  const candidate = responseJson?.candidates?.[0];
  if (!candidate) {
    throw new Error('Brak odpowiedzi kandydata z Gemini API.');
  }

  const textParts = (candidate.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('')
    .trim();

  if (!textParts) {
    throw new Error(`Pusta odpowiedź modelu (finishReason: ${candidate.finishReason || 'unknown'}).`);
  }

  const parsed = JSON.parse(textParts);
  if (!Array.isArray(parsed.correctIndices)) {
    throw new Error('Odpowiedź JSON nie zawiera tablicy correctIndices.');
  }

  const valid = [...new Set(parsed.correctIndices)].filter(
    (idx) => Number.isInteger(idx) && idx >= 0 && idx < question.options.length
  );

  if (valid.length === 0) {
    throw new Error('Model nie zwrócił poprawnego indeksu z zakresu dostępnych opcji.');
  }

  return question.isMultipleChoice ? valid : [valid[0]];
}

function parseGeminiError(status, errBody) {
  const err = errBody?.error || {};
  const details = Array.isArray(err.details) ? err.details : [];
  const message = err.message || `HTTP ${status}`;

  const retryInfo = details.find((d) => String(d['@type'] || '').endsWith('RetryInfo'));
  let retryDelayMs = 0;
  if (typeof retryInfo?.retryDelay === 'string') {
    const match = retryInfo.retryDelay.match(/^([\d.]+)s$/i);
    if (match) {
      retryDelayMs = Math.ceil(parseFloat(match[1]) * 1000);
    }
  }

  const errorInfo = details.find((d) => String(d['@type'] || '').endsWith('ErrorInfo'));
  const quotaFailure = details.find((d) => String(d['@type'] || '').endsWith('QuotaFailure'));
  const violations = Array.isArray(quotaFailure?.violations) ? quotaFailure.violations : [];

  const isAuthOrConfigError =
    status === 401 ||
    status === 403 ||
    status === 404 ||
    errorInfo?.reason === 'API_KEY_INVALID' ||
    /API key not valid|API_KEY_INVALID/i.test(message);

  const isDailyQuotaExhausted =
    status === 429 &&
    violations.some((v) => /PerDay|Daily/i.test(`${v.quotaId || ''} ${v.description || ''}`));

  return { status, message, retryDelayMs, isAuthOrConfigError, isDailyQuotaExhausted };
}

async function queryGeminiWithRetry(apiKey, model, question, tabId, runId) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = buildGeminiPayload(question);

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (!isRunActive(tabId, runId)) {
      throw new Error('Analiza została przerwana.');
    }

    const controller = new AbortController();
    activeAbortByTab.set(tabId, controller);
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } catch (netErr) {
      clearTimeout(timeoutId);
      if (activeAbortByTab.get(tabId) === controller) {
        activeAbortByTab.delete(tabId);
      }

      if (!isRunActive(tabId, runId)) {
        throw new Error('Analiza została przerwana.');
      }

      if (attempt < MAX_RETRIES) {
        const waitMs = BASE_BACKOFF_MS * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
        await setAnalysisState(
          tabId,
          `Błąd połączenia/timeout. Ponawiam za ${(waitMs / 1000).toFixed(1)} s...`,
          'info',
          true
        );
        await sleepWithAbort(waitMs, tabId, runId);
        continue;
      }

      throw new Error(
        netErr?.name === 'AbortError'
          ? 'Przekroczono limit czasu zapytania do Gemini API.'
          : netErr?.message || 'Błąd sieciowy.'
      );
    }

    clearTimeout(timeoutId);
    if (activeAbortByTab.get(tabId) === controller) {
      activeAbortByTab.delete(tabId);
    }

    if (response.ok) {
      let data;
      try {
        data = await response.json();
      } catch (_jsonErr) {
        throw new Error('Nieprawidłowa odpowiedź JSON z serwera (sprawdź połączenie lub logowanie).');
      }
      return parseGeminiResult(data, question);
    }

    let errBody = null;
    try {
      errBody = await response.json();
    } catch (_err) {
      // Ignoruj brak JSON w treści błędu
    }

    const parsedErr = parseGeminiError(response.status, errBody);

    if (parsedErr.isAuthOrConfigError) {
      const fatal = new Error(`HTTP ${response.status}: ${parsedErr.message}`);
      fatal.isFatal = true;
      throw fatal;
    }

    if (parsedErr.isDailyQuotaExhausted) {
      const fatal = new Error(`Wyczerpano dzienny limit API (HTTP 429): ${parsedErr.message}`);
      fatal.isFatal = true;
      throw fatal;
    }

    const isRetryable = [429, 500, 502, 503, 504].includes(response.status);
    if (isRetryable && attempt < MAX_RETRIES) {
      const retryAfterSec = Number(response.headers.get('Retry-After'));
      const headerMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0;
      const exponentialMs = BASE_BACKOFF_MS * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
      const waitMs = Math.max(parsedErr.retryDelayMs, headerMs, exponentialMs);

      await setAnalysisState(
        tabId,
        `Limit/błąd API (HTTP ${response.status}). Ponawiam za ${(waitMs / 1000).toFixed(1)} s...`,
        'info',
        true
      );
      await sleepWithAbort(waitMs, tabId, runId);
      continue;
    }

    throw new Error(`HTTP ${response.status}: ${parsedErr.message}`);
  }

  throw new Error('Przekroczono maksymalną liczbę ponowień zapytania do API.');
}

async function resolveConfig() {
  const { geminiApiKey, geminiModel, highlightStyle } = await chrome.storage.local.get([
    'geminiApiKey',
    'geminiModel',
    'highlightStyle'
  ]);

  const apiKey = (geminiApiKey || '').trim();
  let model = (geminiModel || '').trim() || DEFAULT_MODEL;
  if (RETIRED_MODELS.has(model)) {
    model = DEFAULT_MODEL;
    await chrome.storage.local.set({ geminiModel: model });
  }

  const style = VALID_HIGHLIGHT_STYLES.has(highlightStyle)
    ? highlightStyle
    : DEFAULT_HIGHLIGHT_STYLE;

  return { apiKey, model, highlightStyle: style };
}

async function withTabRun(tabId, handler) {
  if (!Number.isInteger(tabId)) {
    return { ok: false, error: 'Nieprawidłowy identyfikator karty.' };
  }

  const runId = ++runCounter;
  activeRunByTab.set(tabId, runId);
  abortTabNetwork(tabId);
  const stopKeepAlive = startKeepAlive();

  try {
    const config = await resolveConfig();
    if (!config.apiKey) {
      await setAnalysisState(
        tabId,
        'Brak klucza Gemini API. Otwórz okno wtyczki i zapisz klucz.',
        'error',
        false
      );
      return { ok: false, error: 'Brak klucza Gemini API.' };
    }
    return await handler({ runId, ...config });
  } catch (unexpectedErr) {
    const msg = unexpectedErr?.message || 'Nieoczekiwany błąd rozszerzenia.';
    await setAnalysisState(tabId, msg, 'error', false);
    return { ok: false, error: msg };
  } finally {
    stopKeepAlive();
    if (isRunActive(tabId, runId)) {
      activeRunByTab.delete(tabId);
    }
    abortTabNetwork(tabId);
  }
}

async function runAnalysisForTab(tabId) {
  return withTabRun(tabId, async ({ runId, apiKey, model, highlightStyle }) => {
    await setAnalysisState(tabId, 'Pobieranie pytań ze strony Moodle...', 'info', true);

    let extractResult;
    try {
      extractResult = await ensureContentScriptAndSend(tabId, { type: 'EXTRACT_QUESTIONS' });
    } catch (err) {
      const msg = `Nie można uzyskać dostępu do strony: ${err.message}`;
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    if (!isRunActive(tabId, runId)) {
      return { ok: false, error: 'Przerwano.' };
    }

    if (!extractResult || !extractResult.ok) {
      const msg = extractResult?.error || 'Nie udało się odczytać pytań ze strony.';
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    const questions = extractResult.questions || [];
    if (questions.length === 0) {
      const msg = 'Nie znaleziono obsługiwanych pytań Moodle (.multichoice / .multichoiceset / .truefalse) na tej stronie.';
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    let solvedCount = 0;
    let failedCount = 0;
    let lastError = '';

    for (let i = 0; i < questions.length; i++) {
      if (!isRunActive(tabId, runId)) {
        return { ok: false, error: 'Przerwano.' };
      }

      const question = questions[i];
      await setAnalysisState(
        tabId,
        `Analizowanie pytania ${i + 1} z ${questions.length} (${model})...`,
        'info',
        true
      );

      try {
        const correctIndices = await queryGeminiWithRetry(apiKey, model, question, tabId, runId);

        if (!isRunActive(tabId, runId)) {
          return { ok: false, error: 'Przerwano.' };
        }

        await ensureContentScriptAndSend(tabId, {
          type: 'HIGHLIGHT_ANSWERS',
          questionIndex: question.questionIndex,
          correctIndices,
          style: highlightStyle
        });
        solvedCount++;
      } catch (err) {
        if (!isRunActive(tabId, runId)) {
          return { ok: false, error: 'Przerwano.' };
        }
        failedCount++;
        lastError = err?.message || 'Nieznany błąd API.';
        if (err?.isFatal) {
          await setAnalysisState(tabId, `Błąd API: ${lastError}`, 'error', false);
          return { ok: false, error: lastError };
        }
      }

      if (i < questions.length - 1 && isRunActive(tabId, runId)) {
        try {
          await sleepWithAbort(INTER_REQUEST_DELAY_MS, tabId, runId);
        } catch (_abortErr) {
          return { ok: false, error: 'Przerwano.' };
        }
      }
    }

    if (!isRunActive(tabId, runId)) {
      return { ok: false, error: 'Przerwano.' };
    }

    if (failedCount === 0) {
      await setAnalysisState(
        tabId,
        `Gotowe! Przeanalizowano i zaznaczono ${solvedCount} z ${questions.length} pytań.`,
        'success',
        false
      );
    } else {
      await setAnalysisState(
        tabId,
        `Zakończono: ${solvedCount} OK, ${failedCount} błędów (${lastError}).`,
        solvedCount > 0 ? 'info' : 'error',
        false
      );
    }

    return { ok: true };
  });
}

async function runNextQuestionForTab(tabId) {
  return withTabRun(tabId, async ({ runId, apiKey, model, highlightStyle }) => {
    await setAnalysisState(tabId, 'Szukanie kolejnego pytania na stronie...', 'info', true);

    let extractResult;
    try {
      extractResult = await ensureContentScriptAndSend(tabId, { type: 'EXTRACT_NEXT_QUESTION' });
    } catch (err) {
      const msg = `Nie można uzyskać dostępu do strony: ${err.message}`;
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    if (!isRunActive(tabId, runId)) {
      return { ok: false, error: 'Przerwano.' };
    }

    if (!extractResult || !extractResult.ok) {
      const msg = extractResult?.error || 'Nie udało się odczytać kolejnego pytania.';
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    if (!extractResult.totalCount) {
      const msg = 'Nie znaleziono obsługiwanych pytań Moodle (.multichoice / .multichoiceset / .truefalse) na tej stronie.';
      await setAnalysisState(tabId, msg, 'error', false);
      return { ok: false, error: msg };
    }

    if (extractResult.done || !extractResult.question) {
      const msg = `Wszystkie pytania (${extractResult.totalCount}/${extractResult.totalCount}) zostały już przeanalizowane.`;
      await setAnalysisState(tabId, msg, 'info', false);
      return { ok: true, done: true };
    }

    const { question, currentNumber, totalCount } = extractResult;
    await setAnalysisState(
      tabId,
      `Analizowanie pytania ${currentNumber} z ${totalCount} (${model})...`,
      'info',
      true
    );

    const correctIndices = await queryGeminiWithRetry(apiKey, model, question, tabId, runId);
    if (!isRunActive(tabId, runId)) {
      return { ok: false, error: 'Przerwano.' };
    }

    await ensureContentScriptAndSend(tabId, {
      type: 'HIGHLIGHT_ANSWERS',
      questionIndex: question.questionIndex,
      correctIndices,
      style: highlightStyle
    });

    await setAnalysisState(
      tabId,
      `Gotowe! Zaznaczono pytanie ${currentNumber} z ${totalCount}.`,
      'success',
      false
    );
    return { ok: true };
  });
}

async function clearHighlightsForTab(tabId) {
  if (!Number.isInteger(tabId)) {
    return { ok: false, error: 'Nieprawidłowy identyfikator karty.' };
  }

  activeRunByTab.delete(tabId);
  abortTabNetwork(tabId);

  try {
    await ensureContentScriptAndSend(tabId, { type: 'CLEAR_HIGHLIGHTS' });
    await setAnalysisState(tabId, 'Wyczyszczono wszystkie podświetlenia ze strony.', 'info', false);
    return { ok: true };
  } catch (err) {
    const msg = `Nie można wyczyścić strony: ${err.message}`;
    await setAnalysisState(tabId, msg, 'error', false);
    return { ok: false, error: msg };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) {
    return false;
  }

  if (message.type === 'START_ANALYSIS') {
    runAnalysisForTab(message.tabId).catch(() => {});
    sendResponse({ ok: true, started: true });
    return false;
  }

  if (message.type === 'START_NEXT_ANALYSIS') {
    runNextQuestionForTab(message.tabId).catch(() => {});
    sendResponse({ ok: true, started: true });
    return false;
  }

  if (message.type === 'CLEAR_HIGHLIGHTS') {
    clearHighlightsForTab(message.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Błąd czyszczenia.' }));
    return true;
  }

  return false;
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  let targetTab = tab;
  if (!targetTab || !targetTab.id) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    targetTab = activeTab;
  }
  if (!targetTab || !targetTab.id) {
    return;
  }

  if (command === 'analyze-page') {
    await runAnalysisForTab(targetTab.id);
  } else if (command === 'analyze-next') {
    await runNextQuestionForTab(targetTab.id);
  } else if (command === 'clear-highlights') {
    await clearHighlightsForTab(targetTab.id);
  }
});
