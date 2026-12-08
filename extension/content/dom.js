/*
 * Coursepath bridge: DOM helpers shared by the provider content scripts.
 *
 * These helpers only touch the composer (message box), file inputs, and
 * attachment indicators. They never read conversation messages or replies.
 * The text and ranking helpers are pure and are tested in Node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathDom = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const FINGERPRINT_WORDS = 12;

  // -- Pure text helpers ------------------------------------------------------

  /**
   * Formatting-insensitive text: letters and digits only, lower-cased, single
   * spaces. Editors may turn "- item" into a bullet or "# Title" into a
   * heading, so verification compares words, not markup.
   */
  function looseText(value) {
    return String(value == null ? "" : value)
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  }

  function promptFingerprint(text) {
    const words = looseText(text).split(" ").filter(Boolean);
    const take = Math.min(FINGERPRINT_WORDS, words.length);
    const middleStart = Math.max(0, Math.floor(words.length / 2) - Math.floor(take / 2));
    return {
      text: words.join(" "),
      head: words.slice(0, take).join(" "),
      middle: words.slice(middleStart, middleStart + take).join(" "),
      tail: words.slice(words.length - take).join(" "),
      words: words.length,
    };
  }

  function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      count += 1;
      index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
  }

  /**
   * Classify the composer's current text against the prompt:
   * "empty", "full" (exactly one complete copy), "duplicate" (more than one
   * copy), "partial" (our prompt's start without its end), or "other"
   * (unrelated text the user typed).
   */
  function promptPresence(composerText, fingerprint) {
    const text = looseText(composerText);
    if (!text) return "empty";
    if (!fingerprint || !fingerprint.head) return "other";
    if (text === fingerprint.text) return "full";
    const heads = countOccurrences(text, fingerprint.head);
    const hasTail = text.includes(fingerprint.tail);
    const hasMiddle = text.includes(fingerprint.middle);
    if (heads > 1 || countOccurrences(text, fingerprint.tail) > 1) return "duplicate";
    if (heads === 1 || hasTail || hasMiddle) return "partial";
    return "other";
  }

  /** True only when the composer contains one complete prompt from `prompts`. */
  function matchesKnownPrompt(composerText, prompts) {
    const current = looseText(composerText);
    return Boolean(current) && (prompts || []).some((prompt) => current === looseText(prompt));
  }

  function fileStem(name) {
    return String(name || "").replace(/\.pdf$/i, "");
  }

  /** Does an indicator's text name this exact file (full name or stem)? */
  function namesFile(text, name) {
    const haystack = String(text || "").toLowerCase();
    const full = String(name || "").toLowerCase();
    if (!full) return false;
    return haystack.includes(full) || haystack.includes(fileStem(full));
  }

  /** Does an indicator's text look like a truncated version of this file name? */
  function namesFilePrefix(text, name) {
    const haystack = String(text || "").toLowerCase();
    const stem = fileStem(name).toLowerCase();
    return stem.length > 16 && haystack.includes(stem.slice(0, 16));
  }

  /**
   * Rank candidate file inputs for a PDF upload. Inputs restricted to images
   * or disabled are excluded. Works on any objects with getAttribute/disabled.
   */
  function rankFileInputs(inputs) {
    const scored = [];
    (inputs || []).forEach((input, index) => {
      if (!input || input.disabled) return;
      const accept = String((input.getAttribute && input.getAttribute("accept")) || "").toLowerCase().trim();
      let score;
      if (!accept || accept.includes("*/*")) score = 2;
      else if (accept.includes("application/pdf") || accept.includes(".pdf")) score = 3;
      else if (accept.split(",").every((item) => item.trim().startsWith("image/") || /^\.(png|jpe?g|gif|webp|heic)$/.test(item.trim()))) return;
      else score = 1;
      if (input.multiple) score += 0.5;
      scored.push({ input, score, index });
    });
    scored.sort((left, right) => right.score - left.score || left.index - right.index);
    return scored.map((item) => item.input);
  }

  // -- DOM helpers (browser only) -------------------------------------------

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    if (!element.getClientRects().length) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  function queryAll(rootNode, selectors) {
    const found = [];
    const seen = new Set();
    for (const selector of selectors || []) {
      let matches = [];
      try {
        matches = rootNode.querySelectorAll(selector);
      } catch (_error) {
        continue;
      }
      for (const element of matches) {
        if (!seen.has(element)) {
          seen.add(element);
          found.push(element);
        }
      }
    }
    return found;
  }

  function firstVisible(rootNode, selectors) {
    for (const selector of selectors || []) {
      let matches = [];
      try {
        matches = rootNode.querySelectorAll(selector);
      } catch (_error) {
        continue;
      }
      for (const element of matches) if (isVisible(element)) return element;
    }
    return null;
  }

  function isTextarea(element) {
    return Boolean(element) && element.tagName === "TEXTAREA";
  }

  function isEditableComposer(element) {
    if (!element) return false;
    if (isTextarea(element)) return !element.disabled && !element.readOnly;
    return element.isContentEditable;
  }

  function closestContainer(element, selectors) {
    for (const selector of selectors || []) {
      try {
        const match = element.closest(selector);
        if (match) return match;
      } catch (_error) {
        // Ignore unsupported selectors.
      }
    }
    let node = element;
    for (let depth = 0; depth < 4 && node.parentElement; depth += 1) node = node.parentElement;
    return node;
  }

  function composerText(element) {
    if (!element) return "";
    if (isTextarea(element)) return element.value || "";
    return element.innerText || element.textContent || "";
  }

  function caretToEnd(element) {
    element.focus();
    if (isTextarea(element)) {
      element.selectionStart = element.selectionEnd = element.value.length;
      return;
    }
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function setNativeValue(element, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** Remove the composer's contents (only used when the contents are ours). */
  function clearComposer(element) {
    if (isTextarea(element)) {
      setNativeValue(element, "");
      return;
    }
    element.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("delete", false);
    if (looseText(composerText(element))) {
      const paragraph = document.createElement("p");
      paragraph.appendChild(document.createElement("br"));
      element.replaceChildren(paragraph);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  /** Text insertion strategies, tried in the order the provider adapter lists. */
  const insertStrategies = {
    textarea(element, text) {
      if (!isTextarea(element)) return false;
      setNativeValue(element, (element.value ? element.value + "\n\n" : "") + text);
      return true;
    },
    execCommand(element, text) {
      if (isTextarea(element)) return false;
      caretToEnd(element);
      return document.execCommand("insertText", false, text);
    },
    paste(element, text) {
      if (isTextarea(element)) return false;
      caretToEnd(element);
      const data = new DataTransfer();
      data.setData("text/plain", text);
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      return true;
    },
    paragraphs(element, text) {
      if (isTextarea(element)) return false;
      element.focus();
      const blocks = String(text).split("\n").map((line) => {
        const paragraph = document.createElement("p");
        if (line) paragraph.textContent = line;
        else paragraph.appendChild(document.createElement("br"));
        return paragraph;
      });
      element.replaceChildren(...blocks);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      return true;
    },
  };

  function makePdfFile(bytes, name) {
    return new File([bytes], name, { type: "application/pdf", lastModified: Date.now() });
  }

  function fileTransfer(file) {
    const data = new DataTransfer();
    data.items.add(file);
    return data;
  }

  /**
   * File attachment strategies, tried in the order the provider adapter lists.
   * Each sets context.executed = true just before dispatching the event that
   * hands the file to the page. From then on the provider may already be
   * uploading it, so the agent must not try another method (that could upload
   * a second copy). A strategy that returns false or throws before that point
   * handed nothing over.
   */
  const attachStrategies = {
    input(context, file) {
      const input = context.fileInput;
      if (!input) return false;
      input.files = fileTransfer(file).files;
      if (!input.files || input.files.length !== 1) return false;
      context.executed = true;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    paste(context, file) {
      const target = context.composer;
      if (!target) return false;
      const event = new ClipboardEvent("paste", {
        clipboardData: fileTransfer(file),
        bubbles: true,
        cancelable: true,
      });
      target.focus();
      context.executed = true;
      target.dispatchEvent(event);
      return true;
    },
    drop(context, file) {
      const target = context.dropTarget || context.container || context.composer;
      if (!target) return false;
      const data = fileTransfer(file);
      const rect = target.getBoundingClientRect();
      const point = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
      const events = ["dragenter", "dragover", "drop"].map(
        (type) => new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, ...point })
      );
      context.executed = true;
      for (const event of events) target.dispatchEvent(event);
      return true;
    },
  };

  /** Text an attachment indicator exposes, excluding anything inside the composer. */
  function indicatorText(element, composer) {
    const parts = [element.getAttribute("aria-label"), element.getAttribute("title")];
    if (!composer || !element.contains(composer)) parts.push(element.textContent);
    return parts.filter(Boolean).join(" ");
  }

  /**
   * Count attachment indicators in scope: total indicators, ones naming this
   * file exactly, and ones that look like a truncated version of its name.
   */
  function attachmentState(scope, selectors, name, composer) {
    const elements = queryAll(scope, selectors).filter(
      (element) => element !== composer && !(composer && composer.contains(element))
    );
    let exact = 0;
    let prefix = 0;
    for (const element of elements) {
      const text = indicatorText(element, composer);
      if (namesFile(text, name)) exact += 1;
      else if (namesFilePrefix(text, name)) prefix += 1;
    }
    return { total: elements.length, exact, prefix };
  }

  /**
   * Whether a new attach request may hand the PDF to the page again, given
   * the previous hand-over in this document ({ name, method, verified } or
   * null) and the attachment indicators now. "attached": the file is visibly
   * there; "blocked": an unverified hand-over of this file must not be
   * repeated without the user's explicit confirmation (force); "proceed":
   * nothing was handed over unverified, so attaching cannot duplicate it.
   */
  function repeatAttachDecision(previous, name, state, force) {
    if (state && state.exact > 0) return "attached";
    if (previous && previous.name === name && !previous.verified && force !== true) return "blocked";
    return "proceed";
  }

  function waitFor(check, timeoutMs = 5000, intervalMs = 150) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        let value = null;
        try {
          value = check();
        } catch (_error) {
          value = null;
        }
        if (value) return resolve(value);
        if (Date.now() >= deadline) return resolve(null);
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }

  return Object.freeze({
    looseText,
    promptFingerprint,
    promptPresence,
    matchesKnownPrompt,
    countOccurrences,
    namesFile,
    namesFilePrefix,
    rankFileInputs,
    isVisible,
    queryAll,
    firstVisible,
    isTextarea,
    isEditableComposer,
    closestContainer,
    composerText,
    clearComposer,
    insertStrategies,
    attachStrategies,
    makePdfFile,
    attachmentState,
    repeatAttachDecision,
    waitFor,
  });
});
