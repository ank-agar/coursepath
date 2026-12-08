/* Coursepath Bridge: helpers shared by the side panel, popup, and options page. */
(function (root) {
  "use strict";

  /** Create an element. Text children are always inserted as text, never HTML. */
  function h(tag, props, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") element.className = value;
      else if (key === "text") element.textContent = value;
      else if (key === "dataset") Object.assign(element.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") element.addEventListener(key.slice(2), value);
      else if (value === true) element.setAttribute(key, "");
      else element.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      element.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return element;
  }

  /** Send a message to the service worker; rejects with its error message. */
  async function send(type, payload = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response) throw new Error("The Coursepath extension did not respond. Reload it and try again.");
    if (!response.ok) {
      const error = new Error(response.error || "Something went wrong");
      error.code = response.code;
      throw error;
    }
    return response;
  }

  function showNotice(element, message, level = "error", timeoutMs = 0) {
    if (!element) return;
    clearTimeout(element._timer);
    if (!message) {
      element.hidden = true;
      return;
    }
    element.className = `notice ${level}`;
    element.textContent = message;
    element.hidden = false;
    if (timeoutMs) element._timer = setTimeout(() => (element.hidden = true), timeoutMs);
  }

  /** Run an async action while disabling the button that triggered it. */
  async function busy(button, task) {
    if (button) button.disabled = true;
    try {
      return await task();
    } finally {
      if (button && button.isConnected) button.disabled = false;
    }
  }

  root.CoursepathUi = Object.freeze({ h, send, showNotice, busy });
})(globalThis);
