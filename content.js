(() => {
  if (window.__moodleQuizAssistantLoaded) {
    return;
  }
  window.__moodleQuizAssistantLoaded = true;

  const MAX_IMAGE_DIMENSION = 1600;
  const MAX_DIRECT_IMAGE_BYTES = 3 * 1024 * 1024;
  const IMAGE_LOAD_TIMEOUT_MS = 4000;
  const ALLOWED_GEMINI_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/heic',
    'image/heif'
  ]);

  const STYLE_ELEMENT_ID = 'mqa-injected-styles';
  const CLASS_DOT = 'mqa-mark-dot';
  const CLASS_HIGHLIGHT = 'mqa-mark-highlight';
  const CLASS_BOLD_LAST = 'mqa-bold-last';

  let parsedQuestionRefs = [];
  let nextQuestionCursor = 0;
  const optionMarkUndoMap = new Map();

  function isElementHidden(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    const style = el.getAttribute('style') || '';
    return /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)|font-size\s*:\s*0(?:px|em|rem|%)?\s*(?:;|$))/i.test(
      style
    );
  }

  function cleanTextFromClone(element) {
    if (!element) {
      return '';
    }
    const clone = element.cloneNode(true);

    // 1. Zachowaj źródło LaTeX z MathJax 2 przed usunięciem znaczników <script>
    clone.querySelectorAll('script[type^="math/tex"]').forEach((script) => {
      const tex = (script.textContent || '').trim();
      if (!tex) {
        return;
      }
      const isDisplay = /mode=display/i.test(script.type);
      script.replaceWith(
        document.createTextNode(isDisplay ? `\n$$${tex}$$\n` : `\\(${tex}\\)`)
      );
    });

    // 2. Usuń wyrenderowane duplikaty MathJax, skrypty, style oraz ukryte elementy
    clone
      .querySelectorAll(
        '.accesshide, .sr-only, .visually-hidden, .MathJax, .MathJax_Preview, .MJX_Assistive_MathML, mjx-assistive-mml, script, style, noscript'
      )
      .forEach((el) => el.remove());

    clone.querySelectorAll('*').forEach((el) => {
      if (isElementHidden(el)) {
        el.remove();
      }
    });

    // 3. Zachowaj opisy matematyczne z MathJax 3 oraz alt z renderera TeX / obrazków
    clone.querySelectorAll('mjx-container[aria-label]').forEach((mjx) => {
      const label = (mjx.getAttribute('aria-label') || '').trim();
      mjx.replaceWith(document.createTextNode(label ? ` ${label} ` : ''));
    });

    clone.querySelectorAll('img[alt]').forEach((img) => {
      const alt = (img.getAttribute('alt') || '').trim();
      if (alt) {
        img.replaceWith(document.createTextNode(` ${alt} `));
      }
    });

    // 4. Zachowaj granice akapitów, list i komórek tabel
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    clone.querySelectorAll('td, th').forEach((cell) => cell.append(' | '));
    clone.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, pre').forEach((blk) => {
      blk.append('\n');
    });

    const raw = clone.textContent || '';
    return raw
      .replace(/[ \t\r\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }

  function waitForImage(img) {
    if (img.complete) {
      return Promise.resolve(img.naturalWidth > 0);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        }
      };

      const timer = setTimeout(() => {
        finish(img.complete && img.naturalWidth > 0);
      }, IMAGE_LOAD_TIMEOUT_MS);

      img.addEventListener('load', () => finish(true), { once: true });
      img.addEventListener('error', () => finish(false), { once: true });
    });
  }

  function blobToBase64(blob, forcedMime) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIndex = result.indexOf(',');
        if (commaIndex === -1) {
          reject(new Error('Nieprawidłowy format Data URL.'));
          return;
        }
        resolve({
          mimeType: forcedMime || blob.type || 'image/png',
          data: result.slice(commaIndex + 1)
        });
      };
      reader.onerror = () => reject(new Error('Błąd odczytu danych obrazu.'));
      reader.readAsDataURL(blob);
    });
  }

  function rasterizeViaCanvas(sourceImg, outputMime = 'image/jpeg') {
    const natW = sourceImg.naturalWidth || sourceImg.width;
    const natH = sourceImg.naturalHeight || sourceImg.height;
    if (!natW || !natH) {
      return null;
    }

    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(natW, natH));
    const width = Math.max(1, Math.round(natW * scale));
    const height = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }

    if (outputMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }

    ctx.drawImage(sourceImg, 0, 0, width, height);
    const dataUrl =
      outputMime === 'image/jpeg'
        ? canvas.toDataURL('image/jpeg', 0.85)
        : canvas.toDataURL('image/png');
    const base64Data = dataUrl.split(',')[1];
    if (!base64Data) {
      return null;
    }
    return { mimeType: outputMime, data: base64Data };
  }

  async function extractImageAsBase64(img, optionIndex = null) {
    const loaded = await waitForImage(img);
    if (!loaded || img.naturalWidth === 0 || img.naturalHeight === 0 || !img.src) {
      return null;
    }

    const attachMeta = (result) =>
      result && Number.isInteger(optionIndex) ? { ...result, optionIndex } : result;

    try {
      const isSameOrigin = new URL(img.src, window.location.href).origin === window.location.origin;
      const resp = await fetch(img.src, {
        credentials: isSameOrigin ? 'same-origin' : 'omit'
      });

      if (resp.ok) {
        const blob = await resp.blob();
        const cleanMime = (blob.type || '').split(';')[0].trim().toLowerCase();

        if (ALLOWED_GEMINI_MIMES.has(cleanMime) && blob.size <= MAX_DIRECT_IMAGE_BYTES) {
          return attachMeta(await blobToBase64(blob, cleanMime));
        }

        // GIF, SVG, nietypowy MIME lub duży obraz -> rasteryzacja przez lokalny blob URL
        const blobUrl = URL.createObjectURL(blob);
        try {
          const tmpImg = new Image();
          await new Promise((resolve, reject) => {
            tmpImg.onload = resolve;
            tmpImg.onerror = reject;
            tmpImg.src = blobUrl;
          });
          const targetMime =
            cleanMime === 'image/png' || cleanMime === 'image/svg+xml'
              ? 'image/png'
              : 'image/jpeg';
          return attachMeta(rasterizeViaCanvas(tmpImg, targetMime));
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      }
    } catch (_fetchErr) {
      // Fallback poniżej na bezpośredni canvas z DOM
    }

    try {
      return attachMeta(rasterizeViaCanvas(img, 'image/jpeg'));
    } catch (_canvasErr) {
      return null;
    }
  }

  function resolveAriaLabelledTargets(input, answerContainer) {
    const labelledBy = input.getAttribute('aria-labelledby');
    if (!labelledBy) {
      return [];
    }
    return labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id))
      .filter((el) => el && answerContainer.contains(el));
  }

  function resolveOptionRow(input, answerContainer) {
    const candidate = input.closest('.r0, .r1, .form-check, tr, li');
    if (candidate && answerContainer.contains(candidate) && candidate !== answerContainer) {
      return candidate;
    }
    const parent = input.parentElement;
    if (parent && answerContainer.contains(parent) && parent !== answerContainer) {
      return parent;
    }
    return null;
  }

  function resolveLabelElement(row, input, answerContainer) {
    if (input.id) {
      const forLabel = answerContainer.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if (forLabel) {
        return forLabel;
      }
    }
    const wrappingLabel = input.closest('label');
    if (wrappingLabel && answerContainer.contains(wrappingLabel)) {
      return wrappingLabel;
    }
    if (row) {
      const rowLabel = row.querySelector('label');
      if (rowLabel && answerContainer.contains(rowLabel)) {
        return rowLabel;
      }
    }
    return null;
  }

  function extractOptionText(row, input, answerContainer) {
    // 1. Moodle 4.x (MDL-70032): aria-labelledby wskazuje na div[data-region="answer-label"]
    const ariaTargets = resolveAriaLabelledTargets(input, answerContainer);
    if (ariaTargets.length > 0) {
      const parts = ariaTargets
        .map((target) => {
          const clone = target.cloneNode(true);
          clone.querySelectorAll('.answernumber, .specificfeedback, .feedbackspan').forEach((el) => el.remove());
          return cleanTextFromClone(clone);
        })
        .filter(Boolean);
      if (parts.length > 0) {
        return parts.join(' ');
      }
    }

    // 2. Klasyczny lub True/False Moodle: <label for="..."> / otaczający <label>
    const labelEl = resolveLabelElement(row, input, answerContainer);
    if (labelEl) {
      const clone = labelEl.cloneNode(true);
      clone
        .querySelectorAll('input, .answernumber, .specificfeedback, .feedbackspan')
        .forEach((el) => el.remove());
      const text = cleanTextFromClone(clone);
      if (text) {
        return text;
      }
    }

    // 3. Bezpośrednie .flex-fill w wierszu tej konkretnej opcji
    if (row) {
      const flexFill = row.querySelector('.flex-fill');
      if (flexFill) {
        const text = cleanTextFromClone(flexFill);
        if (text) {
          return text;
        }
      }

      // 4. Fallback: zawartość samego wiersza opcji (bez numeracji i feedbacku)
      const rowClone = row.cloneNode(true);
      rowClone
        .querySelectorAll('input, .answernumber, .specificfeedback, .feedbackspan')
        .forEach((el) => el.remove());
      const fallbackText = cleanTextFromClone(rowClone);
      if (fallbackText) {
        return fallbackText;
      }
    }

    return '';
  }

  function collectOptionImages(row, input, answerContainer) {
    const ariaTargets = resolveAriaLabelledTargets(input, answerContainer);
    const labelEl = resolveLabelElement(row, input, answerContainer);
    const scope = ariaTargets[0] || labelEl || row;
    if (!scope) {
      return [];
    }
    return Array.from(scope.querySelectorAll('img:not(.icon)'));
  }

  function resolveTextScope(row, input, answerContainer, fallbackEl) {
    const ariaTargets = resolveAriaLabelledTargets(input, answerContainer);
    const scope = ariaTargets[0] || resolveLabelElement(row, input, answerContainer) || row || fallbackEl;
    if (!scope) {
      return fallbackEl;
    }
    const flexFill = scope.matches('.flex-fill') ? scope : scope.querySelector('.flex-fill');
    return flexFill || scope;
  }

  function resolveDotTarget(textScope) {
    if (!textScope) {
      return null;
    }
    const blocks = Array.from(textScope.querySelectorAll('p, li')).filter(
      (el) =>
        !el.closest('.answernumber, .specificfeedback, .feedbackspan, .accesshide, .sr-only') &&
        ((el.textContent || '').trim().length > 0 || el.querySelector('img'))
    );
    return blocks.length > 0 ? blocks[blocks.length - 1] : textScope;
  }

  function discoverQuestionSlots() {
    const questionContainers = Array.from(
      document.querySelectorAll('.que.multichoice, .que.multichoiceset, .que.truefalse')
    );

    const refs = [];
    for (const queEl of questionContainers) {
      const qtextEl = queEl.querySelector('.qtext');
      const answerEl = queEl.querySelector('.answer');
      if (!qtextEl || !answerEl) {
        continue;
      }

      const inputs = Array.from(
        answerEl.querySelectorAll('input[type="radio"], input[type="checkbox"]')
      ).filter(
        (inp) =>
          !inp.closest('.qtype_multichoice_clearchoice') &&
          inp.value !== '-1' &&
          !isElementHidden(inp)
      );

      if (inputs.length === 0) {
        continue;
      }

      const isMultipleChoice =
        queEl.classList.contains('multichoiceset') ||
        inputs.some((inp) => inp.type === 'checkbox');
      const options = [];
      const optionElements = [];
      const optionTextScopes = [];
      const optionImageLists = [];

      inputs.forEach((input) => {
        const row = resolveOptionRow(input, answerEl);
        const targetEl = findHighlightTarget(row, input, answerEl);
        const textScope = resolveTextScope(row, input, answerEl, targetEl);

        options.push(extractOptionText(row, input, answerEl));
        optionElements.push(targetEl);
        optionTextScopes.push(textScope);
        optionImageLists.push(collectOptionImages(row, input, answerEl));
      });

      const hasOptionImages = optionImageLists.some((imgs) => imgs.length > 0);
      if (options.every((opt) => opt === '') && !hasOptionImages) {
        continue;
      }

      const questionType = queEl.classList.contains('truefalse')
        ? 'truefalse'
        : queEl.classList.contains('multichoiceset')
          ? 'multichoiceset'
          : 'multichoice';

      refs.push({
        questionIndex: refs.length,
        questionElement: queEl,
        qtextEl,
        questionType,
        isMultipleChoice,
        options,
        optionElements,
        optionTextScopes,
        optionImageLists
      });
    }

    parsedQuestionRefs = refs;
    if (nextQuestionCursor > parsedQuestionRefs.length) {
      nextQuestionCursor = parsedQuestionRefs.length;
    }
    return parsedQuestionRefs;
  }

  async function extractQuestionPayload(slot) {
    const stemImgTasks = Array.from(slot.qtextEl.querySelectorAll('img:not(.icon)')).map((img) =>
      extractImageAsBase64(img, null)
    );
    const optionImageTasks = [];
    slot.optionImageLists.forEach((imgs, optIdx) => {
      for (const optImg of imgs) {
        optionImageTasks.push(extractImageAsBase64(optImg, optIdx));
      }
    });

    const images = (await Promise.all([...stemImgTasks, ...optionImageTasks])).filter(Boolean);

    return {
      questionIndex: slot.questionIndex,
      questionType: slot.questionType,
      isMultipleChoice: slot.isMultipleChoice,
      questionText: cleanTextFromClone(slot.qtextEl),
      options: slot.options,
      images
    };
  }

  async function parseMoodleQuestions() {
    const slots = discoverQuestionSlots();
    return Promise.all(slots.map((slot) => extractQuestionPayload(slot)));
  }

  async function parseNextMoodleQuestion() {
    if (parsedQuestionRefs.length === 0) {
      discoverQuestionSlots();
    }
    if (parsedQuestionRefs.length === 0) {
      return { totalCount: 0, done: false, question: null };
    }
    if (nextQuestionCursor >= parsedQuestionRefs.length) {
      return { totalCount: parsedQuestionRefs.length, done: true, question: null };
    }

    const slot = parsedQuestionRefs[nextQuestionCursor];
    const question = await extractQuestionPayload(slot);
    return {
      totalCount: parsedQuestionRefs.length,
      currentNumber: nextQuestionCursor + 1,
      done: false,
      question
    };
  }

  function ensureInjectedStyles() {
    if (document.getElementById(STYLE_ELEMENT_ID)) {
      return;
    }
    const styleEl = document.createElement('style');
    styleEl.id = STYLE_ELEMENT_ID;
    styleEl.textContent = [
      `.${CLASS_DOT}::after { content: "."; font-weight: 700; opacity: 0.75; }`,
      `.${CLASS_BOLD_LAST} { font-weight: 900; }`,
      `.${CLASS_HIGHLIGHT} { box-shadow: inset 3px 0 0 rgba(40, 167, 69, 0.7); background-color: rgba(40, 167, 69, 0.05); border-radius: 2px; }`
    ].join('\n');
    (document.head || document.documentElement).appendChild(styleEl);
  }

  function removeInjectedStylesIfUnused() {
    if (optionMarkUndoMap.size > 0) {
      return;
    }
    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    if (styleEl) {
      styleEl.remove();
    }
  }

  function addTrackedClass(el, className) {
    const hadClassAttr = el.hasAttribute('class');
    el.classList.add(className);
    return () => {
      el.classList.remove(className);
      if (!hadClassAttr && el.classList.length === 0) {
        el.removeAttribute('class');
      }
    };
  }

  function findLastVisibleTextNode(root) {
    const skipSelector =
      'script, style, noscript, .answernumber, .specificfeedback, .feedbackspan, .accesshide, .sr-only, .visually-hidden, .MathJax, .MathJax_Preview, .MJX_Assistive_MathML, mjx-assistive-mml';

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let lastNode = null;
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !/\S/.test(node.nodeValue)) {
        continue;
      }
      const parentEl = node.parentElement;
      if (!parentEl || parentEl.closest(skipSelector) || isElementHidden(parentEl)) {
        continue;
      }
      lastNode = node;
    }
    return lastNode;
  }

  function findLastTargetCharIndex(text) {
    const chars = Array.from(text);
    let offset = text.length;
    let fallbackIndex = -1;
    let fallbackLength = 0;

    for (let i = chars.length - 1; i >= 0; i--) {
      const ch = chars[i];
      offset -= ch.length;
      if (/[\p{L}\p{N}]/u.test(ch)) {
        return { index: offset, length: ch.length };
      }
      if (fallbackIndex === -1 && /\S/.test(ch)) {
        fallbackIndex = offset;
        fallbackLength = ch.length;
      }
    }

    return fallbackIndex !== -1 ? { index: fallbackIndex, length: fallbackLength } : null;
  }

  function applyBoldLastMark(textScope) {
    const textNode = findLastVisibleTextNode(textScope);
    if (!textNode) {
      return null;
    }

    const match = findLastTargetCharIndex(textNode.nodeValue);
    if (!match) {
      return null;
    }

    const fullText = textNode.nodeValue;
    const before = fullText.slice(0, match.index);
    const targetChar = fullText.slice(match.index, match.index + match.length);
    const after = fullText.slice(match.index + match.length);

    const parent = textNode.parentNode;
    if (!parent) {
      return null;
    }

    const frag = document.createDocumentFragment();
    if (before) {
      frag.appendChild(document.createTextNode(before));
    }
    const span = document.createElement('span');
    span.className = CLASS_BOLD_LAST;
    span.textContent = targetChar;
    frag.appendChild(span);
    if (after) {
      frag.appendChild(document.createTextNode(after));
    }

    parent.replaceChild(frag, textNode);

    return () => {
      if (!span.isConnected) {
        return;
      }
      const spanParent = span.parentNode;
      span.replaceWith(document.createTextNode(span.textContent || ''));
      if (spanParent) {
        spanParent.normalize();
      }
    };
  }

  function restoreOptionMark(keyEl) {
    const undo = optionMarkUndoMap.get(keyEl);
    if (!undo) {
      return;
    }
    undo();
    optionMarkUndoMap.delete(keyEl);
    removeInjectedStylesIfUnused();
  }

  function applyHighlight(questionIndex, correctIndices, style = 'dot') {
    const ref = parsedQuestionRefs[questionIndex];
    if (!ref || !Array.isArray(correctIndices)) {
      return;
    }

    nextQuestionCursor = Math.max(nextQuestionCursor, questionIndex + 1);

    for (const el of ref.optionElements) {
      restoreOptionMark(el);
    }

    ensureInjectedStyles();

    for (const idx of correctIndices) {
      const targetEl = ref.optionElements[idx];
      const textScope = ref.optionTextScopes[idx] || targetEl;
      if (!targetEl || !targetEl.isConnected) {
        continue;
      }

      let undo = null;
      if (style === 'highlight') {
        undo = addTrackedClass(targetEl, CLASS_HIGHLIGHT);
      } else if (style === 'bold-last') {
        undo = applyBoldLastMark(textScope);
        if (!undo) {
          undo = addTrackedClass(resolveDotTarget(textScope) || targetEl, CLASS_DOT);
        }
      } else {
        undo = addTrackedClass(resolveDotTarget(textScope) || targetEl, CLASS_DOT);
      }

      if (undo) {
        optionMarkUndoMap.set(targetEl, undo);
      }
    }
  }

  function clearAllHighlights() {
    for (const keyEl of Array.from(optionMarkUndoMap.keys())) {
      restoreOptionMark(keyEl);
    }
    nextQuestionCursor = 0;
    parsedQuestionRefs = [];
    removeInjectedStylesIfUnused();
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) {
      return false;
    }

    if (message.type === 'EXTRACT_QUESTIONS') {
      parseMoodleQuestions()
        .then((questions) => {
          sendResponse({ ok: true, questions });
        })
        .catch((err) => {
          sendResponse({ ok: false, error: err?.message || 'Błąd parsowania DOM.' });
        });
      return true;
    }

    if (message.type === 'EXTRACT_NEXT_QUESTION') {
      parseNextMoodleQuestion()
        .then((result) => {
          sendResponse({ ok: true, ...result });
        })
        .catch((err) => {
          sendResponse({ ok: false, error: err?.message || 'Błąd parsowania DOM.' });
        });
      return true;
    }

    if (message.type === 'HIGHLIGHT_ANSWERS') {
      applyHighlight(message.questionIndex, message.correctIndices, message.style);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'CLEAR_HIGHLIGHTS') {
      clearAllHighlights();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();

function findHighlightTarget(row, input, answerContainer) {
    if (row && row !== answerContainer) {
      return row;
    }
    const ariaTargets = resolveAriaLabelledTargets(input, answerContainer);
    if (ariaTargets.length > 0) {
      return ariaTargets[0];
    }
    const labelEl = resolveLabelElement(row, input, answerContainer);
    if (labelEl) {
      return labelEl;
    }
    return input.parentElement && input.parentElement !== answerContainer
      ? input.parentElement
      : input;
  }