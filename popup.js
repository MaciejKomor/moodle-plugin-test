const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_HIGHLIGHT_STYLE = 'dot';
const VALID_HIGHLIGHT_STYLES = new Set(['dot', 'bold-last', 'highlight']);
const RETIRED_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.0-flash-lite']);
const STALE_STATE_MS = 45000;

const apiKeyInput = document.getElementById('apiKey');
const toggleKeyBtn = document.getElementById('toggleKeyBtn');
const saveKeyBtn = document.getElementById('saveKeyBtn');
const modelInput = document.getElementById('modelInput');
const refreshModelsBtn = document.getElementById('refreshModelsBtn');
const modelSuggestions = document.getElementById('modelSuggestions');
const markStyleSelect = document.getElementById('markStyleSelect');
const analyzeBtn = document.getElementById('analyzeBtn');
const analyzeNextBtn = document.getElementById('analyzeNextBtn');
const clearBtn = document.getElementById('clearBtn');
const statusBox = document.getElementById('statusBox');
const analyzeShortcutEl = document.getElementById('analyzeShortcut');
const analyzeNextShortcutEl = document.getElementById('analyzeNextShortcut');
const clearShortcutEl = document.getElementById('clearShortcut');

let activeTabId = null;

function renderStatus(message, type = 'info', isRunning = false) {
  statusBox.textContent = message;
  statusBox.className = 'status';
  if (type === 'success') {
    statusBox.classList.add('success');
  } else if (type === 'error') {
    statusBox.classList.add('error');
  }
  analyzeBtn.disabled = isRunning;
  analyzeNextBtn.disabled = isRunning;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function getSelectedModel() {
  return (modelInput.value || '').trim() || DEFAULT_MODEL;
}

function getSelectedHighlightStyle() {
  const val = markStyleSelect.value;
  return VALID_HIGHLIGHT_STYLES.has(val) ? val : DEFAULT_HIGHLIGHT_STYLE;
}

async function loadShortcutLabels() {
  if (!chrome.commands?.getAll) {
    return;
  }
  try {
    const commands = await chrome.commands.getAll();
    for (const cmd of commands) {
      if (cmd.name === 'analyze-page') {
        analyzeShortcutEl.textContent = cmd.shortcut || 'nieprzypisany';
      } else if (cmd.name === 'analyze-next') {
        analyzeNextShortcutEl.textContent = cmd.shortcut || 'nieprzypisany';
      } else if (cmd.name === 'clear-highlights') {
        clearShortcutEl.textContent = cmd.shortcut || 'nieprzypisany';
      }
    }
  } catch (_err) {
    // Pozostaw domyślne etykiety
  }
}

async function loadSettingsAndState() {
  const [tab, stored] = await Promise.all([
    getActiveTab(),
    chrome.storage.local.get(['geminiApiKey', 'geminiModel', 'highlightStyle', 'analysisStateByTab'])
  ]);

  activeTabId = tab?.id ?? null;

  if (stored.geminiApiKey) {
    apiKeyInput.value = stored.geminiApiKey;
  }

  let savedModel = (stored.geminiModel || '').trim() || DEFAULT_MODEL;
  let migrated = false;
  if (RETIRED_MODELS.has(savedModel)) {
    savedModel = DEFAULT_MODEL;
    migrated = true;
    await chrome.storage.local.set({ geminiModel: savedModel });
  }
  modelInput.value = savedModel;

  markStyleSelect.value = VALID_HIGHLIGHT_STYLES.has(stored.highlightStyle)
    ? stored.highlightStyle
    : DEFAULT_HIGHLIGHT_STYLE;

  const tabState =
    activeTabId !== null ? stored.analysisStateByTab?.[String(activeTabId)] : null;
  if (tabState && tabState.message) {
    const isStale = Date.now() - (tabState.updatedAt || 0) > STALE_STATE_MS;
    renderStatus(tabState.message, tabState.type, isStale ? false : Boolean(tabState.isRunning));
  } else if (migrated) {
    renderStatus(`Zaktualizowano wycofany model do ${DEFAULT_MODEL}.`, 'info', false);
  }

  await loadShortcutLabels();
}

toggleKeyBtn.addEventListener('click', () => {
  const isPassword = apiKeyInput.type === 'password';
  apiKeyInput.type = isPassword ? 'text' : 'password';
  toggleKeyBtn.textContent = isPassword ? 'Ukryj' : 'Pokaż';
});

saveKeyBtn.addEventListener('click', async () => {
  const apiKey = apiKeyInput.value.trim();
  const model = getSelectedModel();
  const highlightStyle = getSelectedHighlightStyle();
  modelInput.value = model;

  await chrome.storage.local.set({
    geminiApiKey: apiKey,
    geminiModel: model,
    highlightStyle
  });

  if (apiKey) {
    renderStatus(`Zapisano klucz API oraz ustawienia (${model}).`, 'success', false);
  } else {
    renderStatus('Klucz API został wyczyszczony.', 'info', false);
  }
});

modelInput.addEventListener('change', async () => {
  const model = getSelectedModel();
  modelInput.value = model;
  await chrome.storage.local.set({ geminiModel: model });
  renderStatus(`Wybrano model: ${model}.`, 'info', false);
});

markStyleSelect.addEventListener('change', async () => {
  const highlightStyle = getSelectedHighlightStyle();
  await chrome.storage.local.set({ highlightStyle });
  renderStatus('Zapisano styl zaznaczania.', 'info', false);
});

refreshModelsBtn.addEventListener('click', async () => {
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    renderStatus('Najpierw wpisz klucz Google Gemini API, aby pobrać modele.', 'error', false);
    return;
  }

  refreshModelsBtn.disabled = true;
  renderStatus('Pobieranie listy aktywnych modeli z Gemini API...', 'info', false);

  try {
    const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const err = await resp.json();
        if (err?.error?.message) {
          msg = `${msg}: ${err.error.message}`;
        }
      } catch (_e) {}
      throw new Error(msg);
    }

    const data = await resp.json();
    const models = (data.models || [])
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          typeof m.name === 'string'
      )
      .map((m) => m.name.replace(/^models\//, ''))
      .filter((name) => name.includes('gemini'));

    if (models.length === 0) {
      throw new Error('Brak dostępnych modeli generateContent dla tego klucza.');
    }

    modelSuggestions.replaceChildren();
    for (const name of models) {
      const opt = document.createElement('option');
      opt.value = name;
      modelSuggestions.appendChild(opt);
    }

    const current = getSelectedModel();
    if (!models.includes(current)) {
      const preferred =
        models.find((m) => m === DEFAULT_MODEL) ||
        models.find((m) => m.includes('flash')) ||
        models[0];
      modelInput.value = preferred;
      await chrome.storage.local.set({ geminiModel: preferred });
    }

    renderStatus(`Pobrano ${models.length} aktywnych modeli. Rozwiń pole modelu, aby wybrać.`, 'success', false);
  } catch (err) {
    renderStatus(`Nie udało się pobrać modeli: ${err.message}`, 'error', false);
  } finally {
    refreshModelsBtn.disabled = false;
  }
});

async function startTabAnalysis(messageType) {
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    renderStatus('Wpisz i zapisz swój klucz Google Gemini API przed analizą.', 'error', false);
    return;
  }

  const model = getSelectedModel();
  const highlightStyle = getSelectedHighlightStyle();
  modelInput.value = model;

  await chrome.storage.local.set({
    geminiApiKey: apiKey,
    geminiModel: model,
    highlightStyle
  });

  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    renderStatus('Nie znaleziono aktywnej karty przeglądarki.', 'error', false);
    return;
  }
  activeTabId = tab.id;

  renderStatus('Rozpoczynanie analizy...', 'info', true);

  chrome.runtime.sendMessage(
    { type: messageType, tabId: tab.id },
    (response) => {
      if (chrome.runtime.lastError) {
        renderStatus(`Błąd komunikacji: ${chrome.runtime.lastError.message}`, 'error', false);
        return;
      }
      if (response && !response.ok) {
        renderStatus(response.error || 'Nie udało się uruchomić analizy.', 'error', false);
      }
    }
  );
}

analyzeBtn.addEventListener('click', () => startTabAnalysis('START_ANALYSIS'));
analyzeNextBtn.addEventListener('click', () => startTabAnalysis('START_NEXT_ANALYSIS'));

clearBtn.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    renderStatus('Nie znaleziono aktywnej karty przeglądarki.', 'error', false);
    return;
  }
  activeTabId = tab.id;

  chrome.runtime.sendMessage(
    { type: 'CLEAR_HIGHLIGHTS', tabId: tab.id },
    (response) => {
      if (chrome.runtime.lastError) {
        renderStatus(`Błąd: ${chrome.runtime.lastError.message}`, 'error', false);
        return;
      }
      if (response && response.ok) {
        renderStatus('Wyczyszczono wszystkie podświetlenia ze strony.', 'info', false);
      } else {
        renderStatus(response?.error || 'Nie udało się wyczyścić podświetleń.', 'error', false);
      }
    }
  );
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.analysisStateByTab?.newValue || activeTabId === null) {
    return;
  }
  const tabState = changes.analysisStateByTab.newValue[String(activeTabId)];
  if (tabState?.message) {
    renderStatus(tabState.message, tabState.type, Boolean(tabState.isRunning));
  }
});

document.addEventListener('DOMContentLoaded', loadSettingsAndState);
