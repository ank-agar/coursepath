/* Coursepath Bridge: side panel (and popup fallback) controller. */
(function () {
  "use strict";

  const { h, send, showNotice, busy } = globalThis.CoursepathUi;
  const Topics = globalThis.CoursepathTopics;
  const Urls = globalThis.CoursepathUrls;
  const Bytes = globalThis.CoursepathBytes;

  const isPopup = document.body.classList.contains("popup");
  const RENDER_LIMIT = 30;
  const PHASE_LABELS = {
    claimed: "Starting",
    opening: "Opening chat",
    preparing: "Preparing",
    ready: "Ready: review, then press Send",
    "needs-attention": "Needs attention",
    linked: "Linked",
    closed: "Closed",
    failed: "Failed",
  };
  const STEP_ICONS = { done: "✓", failed: "✕", uncertain: "?", working: "…", pending: "○", skipped: "–" };

  const view = {
    state: null,
    topics: [],
    searchEntries: [],
    saving: false,
    topicRequest: 0,
    stateRequest: 0,
    launchSignature: "",
    topicsLoaded: false,
    topicsError: "",
    topicsDirty: false,
    expanded: new Set(),
    showArchived: new Set(),
    editing: null,
    confirming: null,
    drafts: new Map(),
    query: "",
    filter: "all",
    limit: RENDER_LIMIT,
  };

  const els = {
    connection: document.getElementById("connection"),
    notice: document.getElementById("notice"),
    setup: document.getElementById("setup"),
    currentTab: document.getElementById("current-tab"),
    launchArea: document.getElementById("launch-area"),
    launchSummary: document.getElementById("launch-summary"),
    launchList: document.getElementById("launch-list"),
    browse: document.getElementById("browse"),
    search: document.getElementById("search"),
    filter: document.getElementById("filter"),
    topics: document.getElementById("topics"),
    conceptStart: document.getElementById("concept-start"),
    providerButtons: [...document.querySelectorAll("[data-provider]")],
    footer: document.getElementById("popup-footer"),
    copySheet: document.getElementById("copy-fallback"),
    copyText: document.getElementById("copy-text"),
  };

  const notify = (message, level = "error", timeoutMs = level === "ok" ? 4000 : 0) =>
    showNotice(els.notice, message, level, timeoutMs);

  const connected = () => Boolean(view.state && view.state.paired && view.state.connection.ok);
  const provider = () => (view.state && view.state.settings.provider) || "chatgpt";
  function currentChatUrl() {
    const tab = view.state?.currentTab;
    return connected() && tab?.provider && !tab.temporary && !tab.signedOut ? tab.conversationUrl : null;
  }

  function linkedChat(topic, url) {
    return url && topic.conversations?.find((chat) => chat.url === url);
  }

  // -------------------------------------------------------------------------
  // Data loading
  // -------------------------------------------------------------------------

  async function loadState(refresh = false) {
    const request = ++view.stateRequest;
    try {
      const state = await send("cp:state", { refresh });
      if (request !== view.stateRequest) return;
      const wasConnected = connected();
      const previousUrl = currentChatUrl();
      const previousTitle = view.state?.currentTab?.title;
      view.state = state;
      const changed = wasConnected !== connected() || previousUrl !== currentChatUrl();
      renderChrome();
      if (!connected()) {
        view.topicRequest++;
        view.topicsLoaded = false;
        view.topics = [];
        view.searchEntries = [];
        view.topicsError = "";
        return;
      }
      if (changed || refresh) {
        renderCurrentTab();
        renderTopics({ force: changed });
        if (isPopup && !wasConnected && currentChatUrl()) els.search.focus({ preventScroll: true });
        await loadTopics();
      } else if (!currentChatUrl() || previousTitle !== state.currentTab?.title) {
        renderCurrentTab();
        renderTopics();
      }
    } catch (error) {
      if (request === view.stateRequest) notify(error.message);
    }
  }

  async function loadTopics() {
    if (!connected()) return;
    const request = ++view.topicRequest;
    try {
      const result = await send("cp:topics");
      if (request !== view.topicRequest) return;
      view.topics = result.topics || [];
      const courses = new Map((result.courses || []).map((course) => [course.id, course]));
      // Keep lessons in reading order within each group, even after saving a link.
      view.searchEntries = view.topics.map((topic) => {
        const course = courses.get(topic.topic.course_id);
        const label = [topic.label, course?.name, course?.code].join(" ");
        return { ...topic, label, original: topic };
      }).sort((a, b) => Number(b.status === "studying") - Number(a.status === "studying"));
      view.topicsLoaded = true;
      view.topicsError = "";
    } catch (error) {
      if (request !== view.topicRequest) return;
      view.topicsError = error.message;
    }
    renderCurrentTab();
    renderTopics();
  }

  // -------------------------------------------------------------------------
  // Rendering: header, setup, current tab, launches
  // -------------------------------------------------------------------------

  function renderChrome() {
    const state = view.state;
    const ok = connected();
    els.connection.textContent = !state.paired
      ? "Not paired"
      : ok
        ? "Connected"
        : state.connection.code === "offline"
          ? "Not running"
          : "Error";
    els.connection.className = `pill ${ok ? "ok" : "bad"}`;
    els.connection.title = state.connection.message || "";
    for (const button of els.providerButtons) {
      button.setAttribute("aria-checked", String(button.dataset.provider === provider()));
    }
    els.footer.hidden = !isPopup;
    renderSetup();
    els.currentTab.hidden = !ok;
    renderLaunches();
    els.browse.hidden = !ok;
  }

  function renderSetup() {
    const state = view.state;
    const openOptions = () => chrome.runtime.openOptionsPage();
    let content = null;
    if (!state.paired) {
      content = [
        h("h3", { text: "Pair with Coursepath" }),
        h("span", {
          class: "small muted",
          text: "Pair this browser once with the Coursepath app on this Mac. The pairing token stays in this extension's private storage in this browser profile.",
        }),
        h("div", { class: "actions" }, h("button", { class: "button primary", type: "button", onclick: openOptions }, "Open pairing")),
      ];
    } else if (!state.connection.ok) {
      const offline = state.connection.code === "offline";
      content = [
        h("h3", { text: offline ? "Coursepath is not running" : "Coursepath needs attention" }),
        h("span", { class: "small muted", text: state.connection.message }),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "button", type: "button", onclick: (event) => busy(event.currentTarget, () => loadState(true)) }, "Try again"),
          state.connection.code === "unpaired"
            ? h("button", { class: "button primary", type: "button", onclick: openOptions }, "Pair again")
            : null
        ),
      ];
    }
    els.setup.replaceChildren(...(content || []));
    els.setup.hidden = !content;
  }

  function renderCurrentTab() {
    const tab = view.state.currentTab;
    const url = currentChatUrl();
    const label = Urls.providerLabel(tab?.provider);
    const heading = h("h1", { text: "Link this chat" });
    if (!url) {
      let hint = "Open a conversation in ChatGPT or Claude to link it to a lesson.";
      if (tab?.signedOut) hint = `Sign in to ${label} and open a saved conversation.`;
      else if (tab?.temporary) hint = `Temporary or incognito chats cannot be linked. Open a saved ${label} conversation.`;
      else if (tab?.isNewChat) hint = `Send your first message in ${label} to get a conversation link.`;
      els.currentTab.replaceChildren(heading, h("span", { class: "muted", text: hint }));
      return;
    }
    const links = [];
    for (const topic of view.topics) {
      const chat = linkedChat(topic, url);
      if (!chat) continue;
      const action = chat.archived ? "Restore" : "Archive";
      links.push(h("li", { class: chat.archived ? "archived" : "" },
        h("span", {}, h("strong", { text: chat.archived ? "Archived · " : "Linked · " }), topic.label),
        h("button", {
          class: "button link", type: "button", "aria-label": `${action} link to ${topic.label}`,
          onclick: (event) => updateConversation(event.currentTarget, chat.id, { archived: !chat.archived }),
        }, action)
      ));
    }
    const title = Topics.suggestedTitle(tab.title, tab.provider) || url.split("/").pop().slice(0, 8);
    els.currentTab.replaceChildren(heading, h("div", { class: "chat-title", title: url },
      h("span", { class: "muted", text: label + " · " }), title),
      ...(links.length ? [h("ul", { class: "lesson-links" }, links)] : [])
    );
  }

  function renderLaunches() {
    const state = view.state;
    const signature = JSON.stringify([state.pending, state.launches, currentChatUrl()]);
    if (view.launchSignature === signature) return;
    view.launchSignature = signature;
    const show = els.launchArea.hidden || !currentChatUrl();
    const cards = [];
    for (const pending of state.pending || []) cards.push(pendingCard(pending));
    for (const launch of state.launches || []) cards.push(launchCard(launch));
    const attention = state.launches?.some((launch) => launch.savePrompt || launch.error || launch.phase === "needs-attention");
    els.launchArea.hidden = !cards.length;
    els.launchSummary.textContent = `Lesson launches (${cards.length})${attention ? " · Needs attention" : ""}`;
    if (show) els.launchArea.open = !currentChatUrl() && Boolean(state.pending?.length ||
      state.launches?.some((launch) => launch.phase !== "linked" && launch.phase !== "closed"));
    els.launchList.replaceChildren(...cards);
  }

  function pendingCard(launch) {
    return h(
      "div",
      { class: "card launch" },
      h("div", { class: "launch-head" }, h("h3", { text: launch.title || "Coursepath launch" }), h("span", { class: "phase", text: "Waiting" })),
      h("span", { class: "meta", text: `${Urls.providerLabel(launch.provider)} · waiting to open` }),
      h(
        "div",
        { class: "actions" },
        h(
          "button",
          {
            class: "button primary",
            type: "button",
            onclick: (event) =>
              act(event.currentTarget, "cp:start-pending", { launchId: launch.id }, `Opening ${Urls.providerLabel(launch.provider)}…`),
          },
          `Start in ${Urls.providerLabel(launch.provider)}`
        )
      )
    );
  }

  function stepRow(label, step) {
    const state = (step && step.state) || "pending";
    return h(
      "li",
      {},
      h("span", { class: `step-icon ${state}`, "aria-hidden": "true", text: STEP_ICONS[state] || "○" }),
      h("span", {}, h("strong", { text: `${label}: ` }), (step && step.message) || (state === "pending" ? "waiting" : state))
    );
  }

  function launchCard(launch) {
    const label = Urls.providerLabel(launch.provider);
    const working = ["claimed", "opening", "preparing"].includes(launch.phase);
    const phaseClass = working ? "working" : launch.phase;
    const id = launch.id;
    const finished = ["closed", "failed"].includes(launch.phase);
    // A closed or failed launch can still be prepared again in a new tab while
    // its prompt is known; only a linked launch is done for good.
    const canPrepare = !launch.url && launch.hasPrompt;
    const expectedUrl = currentChatUrl();
    const canSaveCurrent = launch.topic && expectedUrl && !launch.url;

    const button = (text, onclick, extra = {}) => h("button", { class: "button", type: "button", onclick, ...extra }, text);
    const fallbacks = [];
    if (launch.hasPrompt) fallbacks.push(button("Copy prompt", (event) => copyPrompt(event.currentTarget, id)));
    if (canPrepare) {
      fallbacks.push(button("Insert text only", (event) => act(event.currentTarget, "cp:insert-only", { launchId: id }, "Inserting the prompt…")));
    }
    if (launch.hasPdf && canPrepare) {
      const retryAttach = (target, confirmed = false) =>
        act(target, "cp:retry-attach", { launchId: id, confirmed }, "Attaching the PDF again…");
      // An unconfirmed attachment may already be in the chat (and uploading):
      // ask for a second click after checking, and only then attach again.
      fallbacks.push(
        launch.attach && launch.attach.state === "uncertain"
          ? confirmButton(`retry-attach:${id}`, "Retry attachment", "Checked: attach again", (target) => retryAttach(target, true))
          : button("Retry attachment", (event) => retryAttach(event.currentTarget))
      );
    }
    if (launch.hasPdf) {
      fallbacks.push(button("Download PDF", (event) => downloadPdf(event.currentTarget, id)));
      fallbacks.push(button("Reveal PDF in Finder", (event) => act(event.currentTarget, "cp:reveal-pdf", { launchId: id }, "Revealed in Finder.")));
    }
    if (canSaveCurrent) {
      fallbacks.push(
        button("Save current chat", (event) =>
          saveCurrent(event.currentTarget, launch.topic, { title: launch.title, purpose: launch.purpose, expectedUrl })
        )
      );
    }

    const primary = [];
    if (launch.url) {
      primary.push(
        h("button", { class: "button primary", type: "button", onclick: (event) => openConversation(event.currentTarget, launch.url, launch.conversation && launch.conversation.id) }, "Open chat")
      );
      if (launch.conversation) {
        primary.push(confirmButton(`unlink-launch:${id}`, "Unlink (wrong chat)", "Confirm unlink", (target) =>
          act(target, "cp:unlink-launch", { launchId: id }, "Link removed.")
        ));
      }
    } else if (canPrepare) {
      if (!finished) primary.push(button("Go to tab", (event) => act(event.currentTarget, "cp:focus-launch-tab", { launchId: id })));
      primary.push(button("Retry launch", (event) => act(event.currentTarget, "cp:retry-launch", { launchId: id }, "Retrying…")));
    }
    primary.push(button(finished || launch.url ? "Remove" : "Cancel", (event) => act(event.currentTarget, "cp:dismiss-launch", { launchId: id })));

    const chatLink = launch.url
      ? { state: "done", message: launch.savedManually ? `${launch.url} (saved by you)` : launch.url }
      : launch.capturedUrl
        ? { state: "working", message: "saving the new chat's link…" }
        : launch.sentAt
          ? { state: "pending", message: `sent; waiting for ${label} to give the new chat its address` }
          : launch.phase === "ready"
            ? { state: "pending", message: `appears after you press Send in ${label}` }
            : { state: "pending" };

    const needsHelp = launch.phase === "needs-attention" || launch.phase === "failed" || launch.error || (launch.warnings || []).length;
    const statusText = launch.phase === "ready"
      ? `Prompt${launch.hasPdf ? " and PDF" : ""} added. Review the message in ${label}, then press Send.`
      : launch.phase === "linked"
        ? "Chat saved to Coursepath."
        : PHASE_LABELS[launch.phase] || launch.phase;
    return h(
      "div",
      { class: `card launch compact-launch${needsHelp ? " needs-help" : ""}` },
      h("div", { class: "launch-head" }, h("h3", { text: launch.title || "Coursepath launch" }), h("span", { class: `phase ${phaseClass}`, text: PHASE_LABELS[launch.phase] || launch.phase })),
      h("span", { class: "meta", text: [label, launch.pdfPageLabel, launch.purpose].filter(Boolean).join(" · ") }),
      h("span", { class: needsHelp ? "small error-text-inline" : "small muted", text: statusText }),
      launch.savePrompt && !launch.url ? savePromptBlock(launch, label) : null,
      h("div", { class: "actions" }, primary),
      fallbacks.length || needsHelp
        ? h("details", { class: "launch-help", open: needsHelp || undefined },
            h("summary", { text: needsHelp ? "Fix this launch" : "Manual controls" }),
            h("ul", { class: "steps" }, launch.hasPdf || launch.attach ? stepRow("PDF", launch.attach) : null, stepRow("Prompt", launch.insert), stepRow("Chat link", chatLink)),
            ...(launch.warnings || []).map((warning) => h("div", { class: "warning", text: warning })),
            launch.error ? h("div", { class: "error-text", text: launch.error }) : null,
            fallbacks.length ? h("div", { class: "actions fallbacks" }, fallbacks) : null)
        : null
    );
  }

  /** The launch's tab shows a chat Coursepath did not see the user start from this launch. */
  function savePromptBlock(launch, label) {
    const id = launch.id;
    return h(
      "div",
      { class: "save-prompt" },
      h("strong", { text: "Save this chat?" }),
      h("span", {
        class: "small",
        text:
          `This ${label} tab now shows a chat that Coursepath did not see you start from this launch, so it was not linked. ` +
          "Save it to this topic if it is the right one. Retry launch opens a fresh chat instead.",
      }),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "button primary", type: "button", onclick: (event) => saveLaunchChat(event.currentTarget, id) }, "Save this chat"),
        h("button", { class: "button", type: "button", onclick: (event) => act(event.currentTarget, "cp:dismiss-save-prompt", { launchId: id }) }, "Not this chat")
      )
    );
  }

  // -------------------------------------------------------------------------
  // Rendering: topics
  // -------------------------------------------------------------------------

  function topicsHaveFocus() {
    const active = document.activeElement;
    return Boolean(active && els.topics.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
  }

  function matchingLessons() {
    // A section number like 1.2 also matches 1.2.1, but excludes 11.2 and 1.20.
    const numbers = view.query.trim().split(/\s+/).filter((word) => /^\d+(?:\.\d+)+$/.test(word));
    return Topics.searchTopics(view.searchEntries, view.query, view.filter)
      .map((item) => item.original)
      .filter((topic) => view.filter !== "studying" || topic.status === "studying")
      .filter((topic) => !numbers.length || numbers.every((number) =>
        topic.label.match(/\d+(?:\.\d+)+/g)?.some((part) => part === number || part.startsWith(number + "."))));
  }

  function renderTopics({ force = false } = {}) {
    if (!force && topicsHaveFocus()) {
      view.topicsDirty = true;
      return;
    }
    view.topicsDirty = false;
    renderConceptStart();
    if (view.topicsError) {
      els.topics.replaceChildren(h("li", { class: "empty", text: view.topicsError }));
      return;
    }
    if (!view.topicsLoaded) {
      els.topics.replaceChildren(h("li", { class: "empty", text: "Loading lessons…" }));
      return;
    }
    const matches = matchingLessons();
    if (!matches.length) {
      els.topics.replaceChildren(
        h("li", { class: "empty", text: view.topics.length ? "No matching lessons. Try a different search or filter." : "Import a course in Coursepath to see its lessons here." })
      );
      return;
    }
    const tab = view.state.currentTab;
    const bound = view.state.launches?.find(launch => launch.tabId === tab?.tabId && !launch.url &&
      !launch.capturedUrl && ["ready", "needs-attention"].includes(launch.phase));
    const suggestion = currentChatUrl() && !view.query && view.filter === "all"
      ? bound?.topicKey || Topics.suggestedLesson(matches, tab.title) : null;
    if (suggestion) matches.sort((a, b) => Number(b.topic_key === suggestion) - Number(a.topic_key === suggestion));
    const items = matches.slice(0, view.limit).map(topic => topicItem(topic, topic.topic_key === suggestion));
    if (matches.length > view.limit) {
      items.push(
        h("li", { class: "empty" }, h("button", { class: "button link", type: "button", onclick: () => { view.limit += RENDER_LIMIT; renderTopics({ force: true }); } }, `Show more (${matches.length - view.limit} hidden)`))
      );
    }
    els.topics.replaceChildren(...items);
  }

  function renderConceptStart() {
    const query = view.query.trim().replace(/\s+/g, " ");
    const exact = view.topics.some((topic) => (topic.label || "").toLowerCase() === query.toLowerCase());
    if (query.length < 2 || exact) {
      els.conceptStart.hidden = true;
      return;
    }
    const topic = { kind: "concept", concept: query.slice(0, 300) };
    const expectedUrl = currentChatUrl();
    els.conceptStart.replaceChildren(
      h(
        "div",
        { class: "card" },
        h("span", { class: "small muted", text: "Study something that is not in the list as a concept topic:" }),
        h("strong", { text: query }),
        h(
          "div",
          { class: "actions" },
          h("button", { class: "button primary", type: "button", onclick: (event) => startFresh(event.currentTarget, topic, "") }, `Start fresh thread in ${Urls.providerLabel(provider())}`),
          expectedUrl ? h("button", { class: "button", type: "button", onclick: (event) => saveCurrent(event.currentTarget, topic, { expectedUrl, label: query }) }, "Link this chat") : null
        )
      )
    );
    els.conceptStart.hidden = false;
  }

  function topicItem(topic, suggested = false) {
    const key = topic.topic_key;
    const open = view.expanded.has(key);
    const active = Topics.activeConversations(topic.conversations);
    const sub = [Array.isArray(topic.pages) ? `pp. ${topic.pages[0]}–${topic.pages[1]}` : Topics.kindLabel(topic)];
    if (active.length) sub.push(`${active.length} chat${active.length === 1 ? "" : "s"}`);
    const status = Topics.statusLabel(topic.status);
    const expectedUrl = currentChatUrl();
    const linked = linkedChat(topic, expectedUrl);
    if (suggested && !linked) sub.unshift("Suggested");
    const action = linked?.archived ? "Restore" : "Link";
    const link = linked && !linked.archived
      ? h("span", { class: "linked", text: "✓ Linked" })
      : h("button", {
          type: "button", class: "button lesson-link", disabled: view.saving,
          "aria-label": linked ? `Restore link to ${topic.label}` : `Link this chat to ${topic.label}`,
          onclick: (event) => linked
            ? updateConversation(event.currentTarget, linked.id, { archived: false })
            : saveCurrent(event.currentTarget, topic.topic, { expectedUrl, label: topic.label, purpose: view.drafts.get(key) }),
        }, action);
    const head = h(
      "button",
      {
        class: "topic-head",
        type: "button",
        "aria-expanded": String(open),
        onclick: () => {
          if (open) view.expanded.delete(key);
          else view.expanded.add(key);
          renderTopics({ force: true });
        },
      },
      h("span", { class: "topic-label", text: topic.label }),
      h("span", { class: "disclosure", "aria-hidden": "true", text: open ? "⌄" : "›" }),
      h("span", { class: "topic-sub" }, sub.join(" · "), status ? " · " : "", status ? h("span", { class: `status ${topic.status}`, text: status }) : null)
    );
    return h("li", { class: "topic" }, h("div", { class: "lesson-row" }, head, expectedUrl ? link : null), open ? topicBody(topic) : null);
  }

  function topicBody(topic) {
    const key = topic.topic_key;
    const showArchived = view.showArchived.has(key);
    const archivedCount = (topic.conversations || []).filter((item) => item.archived).length;
    const threads = Topics.numberedConversations(topic.conversations, showArchived);
    const purposeInput = h("input", {
      type: "text",
      placeholder: "Purpose (optional), e.g. practice problems",
      maxlength: "500",
      value: view.drafts.get(key) || "",
      oninput: (event) => view.drafts.set(key, event.currentTarget.value),
      onblur: () => view.topicsDirty && setTimeout(() => renderTopics(), 0),
    });
    return h(
      "div",
      { class: "topic-body" },
      threads.length
        ? h("ul", { class: "thread-list" }, threads.map((thread) => threadItem(topic, thread)))
        : h("span", { class: "small muted", text: "No saved chats for this topic yet." }),
      archivedCount
        ? h("button", { class: "button link", type: "button", onclick: () => { if (showArchived) view.showArchived.delete(key); else view.showArchived.add(key); renderTopics({ force: true }); } },
            showArchived ? "Hide archived" : `Show archived (${archivedCount})`)
        : null,
      h("label", { class: "field" }, "Purpose for a new or saved chat", purposeInput),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "button primary", type: "button", onclick: (event) => startFresh(event.currentTarget, topic.topic, view.drafts.get(key) || "") }, `Start fresh thread in ${Urls.providerLabel(provider())}`)
      )
    );
  }

  function threadItem(topic, thread) {
    if (view.editing === thread.id) return threadEditor(thread);
    const dates = [
      `Created ${Topics.formatWhen(thread.created_at)}`,
      `last opened ${Topics.formatWhen(thread.last_opened_at)}`,
      thread.source === "auto" ? "started from Coursepath" : "saved manually",
    ];
    return h(
      "li",
      { class: `thread${thread.archived ? " archived" : ""}` },
      h("div", { class: "thread-top" }, h("span", { class: "thread-number", text: thread.label }), h("span", { class: "thread-title", text: thread.title || topic.label })),
      thread.purpose ? h("span", { class: "thread-purpose", text: `Purpose: ${thread.purpose}` }) : null,
      h("span", { class: "thread-dates", text: dates.join(" · ") }),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "button primary", type: "button", onclick: (event) => openConversation(event.currentTarget, thread.url, thread.id) }, "Continue"),
        h("button", { class: "button", type: "button", onclick: () => { view.editing = thread.id; renderTopics({ force: true }); } }, "Edit"),
        h("button", { class: "button", type: "button", onclick: (event) => updateConversation(event.currentTarget, thread.id, { archived: !thread.archived }) }, thread.archived ? "Restore" : "Archive"),
        confirmButton(`unlink:${thread.id}`, "Unlink", "Confirm unlink", (target) => unlinkConversation(target, thread.id))
      )
    );
  }

  function threadEditor(thread) {
    const title = h("input", { type: "text", maxlength: "200", value: thread.title || "" });
    const purpose = h("input", { type: "text", maxlength: "500", value: thread.purpose || "" });
    const close = () => {
      view.editing = null;
      renderTopics({ force: true });
    };
    return h(
      "li",
      { class: "thread" },
      h("span", { class: "thread-number", text: thread.label }),
      h("label", { class: "field" }, "Title", title),
      h("label", { class: "field" }, "Purpose", purpose),
      h(
        "div",
        { class: "actions" },
        h("button", {
          class: "button primary",
          type: "button",
          onclick: async (event) => {
            const saved = await updateConversation(event.currentTarget, thread.id, { title: title.value, purpose: purpose.value });
            if (saved) close();
          },
        }, "Save"),
        h("button", { class: "button", type: "button", onclick: close }, "Cancel")
      )
    );
  }

  /** A button that needs a second click within 4 seconds to run. */
  function confirmButton(key, label, confirmLabel, run) {
    const armed = view.confirming === key;
    return h(
      "button",
      {
        class: "button danger",
        type: "button",
        onclick: (event) => {
          if (view.confirming === key) {
            view.confirming = null;
            run(event.currentTarget);
            return;
          }
          view.confirming = key;
          event.currentTarget.textContent = confirmLabel;
          setTimeout(() => {
            if (view.confirming === key) {
              view.confirming = null;
              if (event.target.isConnected) event.target.textContent = label;
            }
          }, 4000);
        },
      },
      armed ? confirmLabel : label
    );
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async function act(button, type, payload, successMessage) {
    return busy(button, async () => {
      try {
        const result = await send(type, payload);
        if (successMessage) notify(successMessage, "ok");
        await loadState();
        if (type === "cp:unlink-launch") await loadTopics();
        return result;
      } catch (error) {
        notify(error.message);
        return null;
      }
    });
  }

  async function startFresh(button, topic, purpose) {
    const label = Urls.providerLabel(provider());
    const result = await act(button, "cp:start-fresh", { topic, provider: provider(), purpose }, `Opening a fresh ${label} chat…`);
    if (result) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function saveCurrent(button, topic, { title, purpose, expectedUrl, label }) {
    if (view.saving) return;
    if (!expectedUrl || expectedUrl !== currentChatUrl()) {
      notify("The active chat changed. Check its title and try again.");
      return;
    }
    const tab = view.state.currentTab;
    view.saving = true;
    const original = button.textContent;
    button.textContent = "Linking…";
    try {
      const result = await act(button, "cp:save-current", {
        topic, expectedUrl, title: title || Topics.suggestedTitle(tab.title, tab.provider), purpose: purpose || "",
      });
      if (!result) return await loadState(true);
      notify(result.created ? `Linked to ${label || title || "this lesson"}` : "This chat is already linked here.", "ok");
      await loadTopics();
    } finally {
      view.saving = false;
      button.textContent = original;
      renderTopics();
    }
  }

  async function saveLaunchChat(button, launchId) {
    const result = await act(button, "cp:save-launch-chat", { launchId });
    if (result) {
      notify(result.created ? "Saved this chat to the launch's topic." : "That chat was already saved here; marked as opened.", "ok");
      await loadTopics();
    }
  }

  async function openConversation(button, url, conversationId) {
    const result = await act(button, "cp:open-conversation", { url, conversationId });
    if (result) await loadTopics();
  }

  async function updateConversation(button, conversationId, updates) {
    const message = "archived" in updates ? (updates.archived ? "Link archived." : "Link restored.") : "Changes saved.";
    const result = await act(button, "cp:update-conversation", { conversationId, updates }, message);
    if (result) await loadTopics();
    return result;
  }

  async function unlinkConversation(button, conversationId) {
    const result = await act(button, "cp:unlink-conversation", { conversationId }, "Unlinked. The chat itself was not deleted.");
    if (result) await loadTopics();
  }

  async function copyPrompt(button, launchId) {
    await busy(button, async () => {
      try {
        const { prompt } = await send("cp:copy-prompt", { launchId });
        try {
          await navigator.clipboard.writeText(prompt);
          notify("Prompt copied. Paste it into the message box.", "ok");
        } catch (_error) {
          els.copyText.value = prompt;
          els.copySheet.hidden = false;
          els.copyText.focus();
          els.copyText.select();
        }
      } catch (error) {
        notify(error.message);
      }
    });
  }

  async function downloadPdf(button, launchId) {
    await busy(button, async () => {
      try {
        const { name, base64 } = await send("cp:download-pdf", { launchId });
        const blob = new Blob([Bytes.base64ToBytes(base64)], { type: "application/pdf" });
        const url = URL.createObjectURL(blob);
        const link = h("a", { href: url, download: name });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        notify(`Downloaded ${name}. Drag it into the chat if it is not attached.`, "ok");
      } catch (error) {
        notify(error.message);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  document.getElementById("refresh").addEventListener("click", (event) =>
    busy(event.currentTarget, async () => {
      notify("");
      await loadState(true);
    })
  );
  document.getElementById("open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
  document.getElementById("open-tab").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("ui/sidepanel.html") });
    window.close();
  });
  document.getElementById("copy-close").addEventListener("click", () => {
    els.copySheet.hidden = true;
    els.copyText.value = "";
  });
  els.search.addEventListener("input", () => {
    view.query = els.search.value;
    view.limit = RENDER_LIMIT;
    els.topics.scrollTop = 0;
    renderTopics({ force: true });
  });
  els.filter.addEventListener("change", () => {
    view.filter = els.filter.value;
    view.limit = RENDER_LIMIT;
    els.topics.scrollTop = 0;
    renderTopics({ force: true });
  });
  for (const button of els.providerButtons) {
    button.addEventListener("click", async () => {
      try {
        const result = await send("cp:settings", { update: { provider: button.dataset.provider } });
        view.state.settings = result.settings;
        renderChrome();
        renderTopics({ force: true });
      } catch (error) {
        notify(error.message);
      }
    });
  }

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return;
    if (!view.state) return;
    if (message.type === "cp:launch-updated" && message.launch) {
      const launches = view.state.launches.filter((item) => item.id !== message.launch.id);
      launches.unshift(message.launch);
      launches.sort((left, right) => Date.parse(right.startedAt || 0) - Date.parse(left.startedAt || 0));
      view.state.launches = launches;
      view.state.pending = (view.state.pending || []).filter((item) => item.id !== message.launch.id);
      renderLaunches();
      if (message.launch.phase === "linked") loadTopics();
    } else if (message.type === "cp:launch-removed") {
      view.state.launches = view.state.launches.filter((item) => item.id !== message.launchId);
      renderLaunches();
    } else if (message.type === "cp:notice" && typeof message.message === "string") {
      notify(message.message, message.level === "ok" ? "ok" : "error");
    }
  });

  // Poll while visible: connection, pending app launches, and the current tab.
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    loadState(false);
  }, 3000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") loadState(true);
  });

  loadState(true);
})();
