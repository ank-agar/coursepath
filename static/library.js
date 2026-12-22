// Library navigation and links to real provider conversations.
const libraryIcons = {
  back: "M15 5l-7 7 7 7", forward: "M9 5l7 7-7 7",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  home: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  connections: "M4 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6ZM19 2a3 3 0 1 0 0 6 3 3 0 1 0 0-6ZM19 16a3 3 0 1 0 0 6 3 3 0 1 0 0-6ZM7 11l9-5M7 13l9 5",
  chats: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 3V7a3 3 0 0 1 3-3ZM8 9h8M8 13h5",
  course: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  paper: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h5",
  section: "M5 4v16M10 6h10M10 12h7M10 18h10",
  storage: "M4 5h6l2 3h9v12H3V5h1Z",
  browser: "M3 5h18v15H3ZM3 10h18M7 7.5h.1M10 7.5h.1",
  open: "M6 18 18 6M7 6h11v11",
  pin: "M9 3h6l-1 8 4 4H6l4-4zM12 15v6",
};

function libraryIcon(name) {
  return `<svg class="library-icon" width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${libraryIcons[name]}"/></svg>`;
}

function savedLibraryChats() {
  return BridgeUI.numberConversations(bridgeConversations());
}

function chatLessonTopic(chat) {
  const topic = chat.topic || {};
  if (topic.kind !== "thread") return topic;
  const thread = state.data.threads?.find(item => item.id === topic.thread_id);
  if (!thread) return topic;
  return thread.course_id && thread.assigned_section_ids?.length
    ? {kind: "sections", course_id: thread.course_id, section_ids: thread.assigned_section_ids}
    : BridgeUI.conceptTopic(thread.paper_id, thread.title);
}

function chatSubject(chat) {
  const topic = chatLessonTopic(chat);
  if (topic.kind === "concept") {
    const paper = state.data.papers.find(item => item.id === topic.paper_id);
    return [topic.concept, paper?.title].filter(Boolean).join(" · ");
  }
  const {course, sections} = topicSections(topic);
  if (!course) return "";
  return [course.code, ...sections.map(section => section.title)].join(" · ");
}

function chatName(chat) {
  return chat.title || chatSubject(chat) || BridgeUI.providerLabel(chat.provider);
}

function sectionsInProgress() {
  return state.data.courses.flatMap(course => course.sections
    .filter(section => section.status === "studying")
    .map(section => ({course, section})))
    .sort((a, b) => (b.section.updated_at || "").localeCompare(a.section.updated_at || ""));
}

function showLibrarySection(courseId, sectionId) {
  navigate("course", courseId);
  window.coursepathShowSection?.(sectionId);
}

async function saveSectionStatus(select, courseId, sectionId, before) {
  const after = select.value;
  const path = `/api/courses/${encodeURIComponent(courseId)}/sections/${encodeURIComponent(sectionId)}`;
  const save = (status, expected_status) => request(path, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify({status, expected_status}),
  });
  select.disabled = true;
  try {
    await save(after, before);
    await loadState();
    toast(`Marked ${statusLabel(after)}`, async () => {
      try {
        await save(before, after);
        toast("Progress restored");
      } catch (error) { toast(error.message); }
      await loadState();
    });
  } catch (error) {
    select.value = before;
    toast(error.message);
    await loadState();
  } finally { select.disabled = false; }
}

function chatLessonLinks(chat, expanded) {
  const topic = chatLessonTopic(chat);
  if (topic.kind === "concept") {
    const paper = state.data.papers.find(item => item.id === topic.paper_id);
    if (!paper) return "";
    const index = paper.uncovered_prerequisites?.findIndex(item =>
      BridgeUI.topicKey(BridgeUI.conceptTopic(paper.id, item.concept)) === BridgeUI.topicKey(topic));
    return `<button class="lesson-link" data-paper="${escapeHtml(paper.id)}" ${index >= 0 ? `data-paper-concept="${index}"` : ""}>
      ${libraryIcon("paper")}${escapeHtml(chatSubject(chat))}</button>`;
  }
  const {course, sections} = topicSections(topic);
  if (!sections.length) return "";
  const code = escapeHtml(course.code || course.id);
  const rows = sections.map(section => {
    const subject = `${code} · ${escapeHtml(section.title)}`;
    return `<div class="linked-lesson">
      <button class="lesson-link" data-resume-map="${escapeHtml(section.id)}" data-resume-course="${escapeHtml(course.id)}"
        aria-label="Show ${subject} in course map">${libraryIcon("course")}${subject}</button>
      <select data-lesson-section="${escapeHtml(section.id)}" data-lesson-course="${escapeHtml(course.id)}"
        data-before="${escapeHtml(section.status)}" aria-label="Status for ${subject}">
        ${courseStatuses.map(status => `<option value="${status}" ${status === section.status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}
      </select>
    </div>`;
  }).join("");
  return sections.length === 1 ? rows :
    `<details data-lessons="${escapeHtml(chat.id)}" ${expanded ? "open" : ""}><summary>${code} · ${sections.length} linked sections</summary>${rows}</details>`;
}

function chatRow(chat, compact = false, expanded = false) {
  const subject = chatSubject(chat);
  const provider = BridgeUI.providerLabel(chat.provider);
  const name = chatName(chat);
  const lessons = compact ? "" : chatLessonLinks(chat, expanded);
  const detail = [provider, !lessons && subject !== name ? subject : "", BridgeUI.formatWhen(chat.last_opened_at || chat.created_at)].filter(Boolean).join(" · ");
  const destination = `<button class="chat-destination" data-open-chat="${escapeHtml(chat.id)}" title="Open in ${provider}">
      ${libraryIcon("chats")}<span><strong>${escapeHtml(name)}</strong><small>${escapeHtml(detail)}</small>
      ${chat.purpose ? `<span class="library-note">${escapeHtml(chat.purpose)}</span>` : ""}</span>${libraryIcon("open")}
    </button>`;
  if (compact) return `<div class="library-chat">${destination}</div>`;
  return `<div class="library-chat">
    <div class="library-chat-content">${destination}${lessons && `<div class="chat-lessons">${lessons}</div>`}</div>
    <button class="button small" data-edit-chat="${escapeHtml(chat.id)}">Edit</button>
    <button class="button small" data-archive-chat="${escapeHtml(chat.id)}">${chat.archived ? "Restore" : "Archive"}</button>
  </div>`;
}

function renderContinue() {
  const chats = savedLibraryChats().filter(chat => !chat.archived);
  const pending = sectionsInProgress().filter(({course, section}) => !chats.slice(0, 2).some(chat =>
    chat.topic?.course_id === course.id && chat.topic.section_ids?.includes(section.id)));
  const items = chats.slice(0, 2).map(chat => chatRow(chat, true));
  for (const {course, section} of pending.slice(0, 3 - items.length)) {
    items.push(`<div class="library-chat">
      <button class="chat-destination" data-resume-map="${escapeHtml(section.id)}" data-resume-course="${escapeHtml(course.id)}">
        ${libraryIcon("course")}<span><strong>${escapeHtml(section.title)}</strong>
        <small>${escapeHtml(course.code)} · Pages ${section.start_page}–${section.end_page} · In progress</small></span>
      </button><button class="button small primary" data-resume-study="${escapeHtml(section.id)}" data-resume-course="${escapeHtml(course.id)}">Resume</button>
    </div>`);
  }
  if (!items.length) return "";
  return `<section class="continue-section"><h1>Continue studying</h1><div class="continue-list">${items.join("")}</div></section>`;
}

const chatFilters = {query: "", provider: "", archived: false};
function renderChatLibrary() {
  const expanded = new Set([...main.querySelectorAll("details[data-lessons][open]")].map(item => item.dataset.lessons));
  main.innerHTML = `<section class="chat-library">
    <div class="page-heading"><h1>Saved chats</h1>
      <button class="button primary" id="linkChat" ${state.data.courses.length ? "" : "disabled"}>Link chat</button>
    </div>
    <div class="library-filters">
      <input id="filterChats" type="search" placeholder="Search chats, courses and notes" aria-label="Search saved chats" />
      <select id="filterProvider" aria-label="Provider"><option value="">All providers</option><option value="chatgpt">ChatGPT</option><option value="claude">Claude</option></select>
      <label><input id="filterArchived" type="checkbox" /> Archived</label>
    </div><div id="libraryChats"></div></section>`;
  el("linkChat").onclick = () => editChatLink();
  el("filterChats").value = chatFilters.query;
  el("filterProvider").value = chatFilters.provider;
  el("filterArchived").checked = chatFilters.archived;
  function filter() {
    chatFilters.query = el("filterChats").value;
    chatFilters.provider = el("filterProvider").value;
    chatFilters.archived = el("filterArchived").checked;
    const chats = savedLibraryChats();
    const matches = chats.filter(chat => chat.archived === chatFilters.archived &&
      (!chatFilters.provider || chatFilters.provider === chat.provider) &&
      matchesQuery([chatName(chat), chatSubject(chat), chat.purpose].join(" "), chatFilters.query));
    const empty = !state.data.courses.length ? "Import a course to start linking study chats." :
      !chats.length ? "Link a ChatGPT or Claude conversation to a section, or send a lesson with the browser extension to save it here." :
      chatFilters.archived && !chats.some(chat => chat.archived) ? "No archived chats." : "No chats match these filters.";
    el("libraryChats").innerHTML = matches.length ? matches.map(chat => chatRow(chat, false, expanded.has(chat.id))).join("") : `<p class="library-empty">${empty}</p>`;
  }
  el("libraryChats").onchange = event => {
    const select = event.target;
    const {lessonCourse, lessonSection, before} = select.dataset;
    if (lessonSection) return saveSectionStatus(select, lessonCourse, lessonSection, before);
  };
  main.querySelector(".library-filters").oninput = filter;
  filter();
}

function editChatLink(chat = null) {
  const form = el("chatLinkForm");
  form.reset();
  el("chatLinkError").textContent = "";
  el("chatLinkHeading").textContent = chat ? "Edit saved chat" : "Link a chat";
  el("saveChatLink").textContent = chat ? "Save changes" : "Link chat";
  el("chatLinkTopic").hidden = Boolean(chat);
  el("chatLinkUrl").value = chat?.url || "";
  el("chatLinkProvider").textContent = chat ? BridgeUI.providerLabel(chat.provider) + " conversation URL" : "ChatGPT or Claude conversation URL";
  el("chatTitleLabel").textContent = chat ? "Title" : "Title (optional)";
  el("chatLinkName").value = chat?.title || "";
  el("chatLinkName").required = Boolean(chat);
  el("chatLinkNote").value = chat?.purpose || "";
  const course = el("chatLinkCourse");
  const section = el("chatLinkSection");
  const courses = state.data.courses;
  course.replaceChildren(...courses.map(item => new Option(item.code + " · " + item.name, item.id)));
  course.onchange = () => {
    const selected = courses.find(item => item.id === course.value);
    section.replaceChildren(...(selected?.sections || []).map(row => new Option(row.title, row.id)));
  };
  course.onchange();
  form.onsubmit = async event => {
    event.preventDefault();
    const save = el("saveChatLink");
    save.disabled = true;
    try {
      const values = {url: el("chatLinkUrl").value.trim(), title: el("chatLinkName").value.trim(), purpose: el("chatLinkNote").value.trim()};
      const payload = chat ? values : BridgeUI.conversationPayload({...values, topic: BridgeUI.sectionsTopic(course.value, [section.value], courses)});
      const route = "/api/bridge/conversations" + (chat ? "/" + encodeURIComponent(chat.id) : "");
      const result = await request(route, {method: "POST", headers: JSON_HEADERS, body: JSON.stringify(payload)});
      el("chatLinkDialog").close();
      if (!chat) Object.assign(chatFilters, {query: "", provider: "", archived: false});
      await loadState();
      toast(chat ? "Chat updated" : result.created === false ? "Already linked. Use Edit to change its title or note." : "Chat linked");
    } catch (error) { el("chatLinkError").textContent = error.message; }
    finally { save.disabled = false; }
  };
  el("chatLinkDialog").showModal();
}

function matchesQuery(text, query) {
  const haystack = text.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => haystack.includes(word));
}

function libraryEntries() {
  const {courses, papers} = state.data;
  const chats = savedLibraryChats().filter(chat => !chat.archived).map(chat => ({
    icon: "chats", name: chatName(chat), detail: [BridgeUI.providerLabel(chat.provider), chatSubject(chat), chat.purpose].filter(Boolean).join(" · "),
    open: () => openSavedConversation(chat.id),
  }));
  const entries = [
    ...courses.map(course => ({icon: "course", name: course.code + " · " + course.name, detail: "Course", open: () => navigate("course", course.id)})),
    ...papers.map(paper => ({icon: "paper", name: paper.title, detail: "Research paper", open: () => navigate("paper", paper.id)})),
    ...chats,
  ];
  for (const course of courses) {
    for (const section of course.sections) {
      entries.push({
        icon: "section", name: section.title, detail: `${course.code} · pp. ${section.start_page}–${section.end_page} · ${statusLabel(section.status)}`,
        keywords: [course.name, section.chapter_title].join(" "),
        open: () => showLibrarySection(course.id, section.id),
      });
    }
  }
  return entries;
}

function openLibrarySearch() {
  if (!state.data || document.querySelector("dialog[open]")) return;
  const dialog = el("librarySearch");
  const input = el("libraryQuery");
  const list = el("searchMatches");
  const entries = libraryEntries();
  let results = [];
  let index = 0;
  function select(next) {
    if (!results.length) return;
    list.children[index]?.setAttribute("aria-selected", "false");
    index = (next + results.length) % results.length;
    const row = list.children[index];
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({block: "nearest"});
  }
  function choose(i) {
    if (!results[i]) return;
    dialog.close();
    results[i].open();
  }
  function update() {
    const q = input.value.trim().toLowerCase();
    results = entries.filter(item => matchesQuery([item.name, item.detail, item.keywords].join(" "), q));
    if (q) results.sort((a, b) => Number(b.name.toLowerCase().includes(q)) - Number(a.name.toLowerCase().includes(q)));
    input.removeAttribute("aria-activedescendant");
    list.innerHTML = results.map((item, i) => `<div id="match-${i}" data-index="${i}" role="option" aria-selected="false">
      ${libraryIcon(item.icon)}<span><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.detail)}</small></span>
    </div>`).join("") || `<p class="library-empty">No matches</p>`;
    select(0);
  }
  input.oninput = update;
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); choose(index); }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(index + (event.key === "ArrowDown" ? 1 : -1));
    }
  };
  list.onclick = event => {
    const option = event.target.closest("[data-index]");
    if (option) choose(Number(option.dataset.index));
  };
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  input.value = "";
  dialog.showModal();
  update();
  input.focus();
}

const pinnedCourses = new Set();
const previousViews = [];
const nextViews = [];

function isPinned(course) {
  return pinnedCourses.has(course.id);
}

function orderedCourses() {
  return [...state.data.courses].sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)));
}

function currentLocation() {
  return {...state.view, top: main.scrollTop};
}

function visitLocation(location) {
  state.view = {type: location.type, id: location.id};
  render();
  main.scrollTop = location.top || 0;
  el("goBack").disabled = !previousViews.length;
  el("goForward").disabled = !nextViews.length;
}

function stepHistory(direction) {
  if (document.querySelector("dialog[open]")) return;
  const [from, to] = direction < 0 ? [previousViews, nextViews] : [nextViews, previousViews];
  if (!from.length) return;
  to.push(currentLocation());
  visitLocation(from.pop());
}

function bindLibrary() {
  try {
    const ids = JSON.parse(localStorage.getItem("coursepath:pins") || "[]");
    if (Array.isArray(ids)) ids.forEach(id => pinnedCourses.add(id));
  } catch { /* Treat invalid preferences as an empty pin list. */ }
  el("goBack").innerHTML = libraryIcon("back");
  el("goForward").innerHTML = libraryIcon("forward");
  el("goBack").onclick = () => stepHistory(-1);
  el("goForward").onclick = () => stepHistory(1);
  el("findAnything").onclick = openLibrarySearch;
  for (const [selector, icon] of [["#findAnything", "search"], [".sidebar [data-view=home]", "home"], [".sidebar [data-view=chats]", "chats"], [".sidebar [data-view=connections]", "connections"], ["#accountsButton", "browser"], ["#settingsButton", "storage"], [".search-field", "search"]]) {
    document.querySelector(selector).insertAdjacentHTML("afterbegin", libraryIcon(icon));
  }
  appShell.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    const data = button.dataset;
    if (data.connect || data.view === "connections") return Connections.open(data.connect);
    if (data.view) navigate(data.view);
    if (data.course) navigate("course", data.course);
    if (data.paper) {
      navigate("paper", data.paper);
      if (data.paperConcept !== undefined) {
        const card = main.querySelector(`[data-study-topic="${data.paperConcept}"]`)?.closest(".uncovered-study-card");
        if (card) {
          card.tabIndex = -1;
          card.focus({preventScroll: true});
          card.scrollIntoView({block: "center"});
        }
      }
    }
    if (data.pin) {
      if (pinnedCourses.has(data.pin)) pinnedCourses.delete(data.pin);
      else pinnedCourses.add(data.pin);
      try { localStorage.setItem("coursepath:pins", JSON.stringify([...pinnedCourses])); }
      catch { toast("Pins are available for this session only"); }
      render();
      main.querySelector(`[data-pin="${CSS.escape(data.pin)}"]`)?.focus({preventScroll: true});
    }
    if (data.resumeMap) showLibrarySection(data.resumeCourse, data.resumeMap);
    if (data.resumeStudy) prepareStudy(data.resumeCourse, 1, [data.resumeStudy]);
    if (data.openChat) openSavedConversation(data.openChat);
    if (data.editChat) editChatLink(findSavedConversation(data.editChat));
    if (data.archiveChat) archiveSavedConversation(data.archiveChat, !chatFilters.archived);
  });
  document.addEventListener("keydown", event => {
    if (event.isComposing || document.querySelector("dialog[open]")) return;
    if (event.metaKey || event.ctrlKey) {
      const key = event.key.toLowerCase();
      if (key === "k") openLibrarySearch();
      else if (key === "f") focusSearch();
      else if (key === "[" || key === "]") stepHistory(key === "[" ? -1 : 1);
      else return;
      event.preventDefault();
    }
  });
  bindPdfDrop();
}

function focusSearch() {
  if (document.querySelector("dialog[open]")) return;
  const field = el("courseSearch") || el("filterChats") || el("cxSearch");
  if (!field) return openLibrarySearch();
  field.focus();
  field.select();
}

function bindPdfDrop() {
  const overlay = el("dropOverlay");
  const picker = el("dropChoice");
  let droppedFile;
  function showImport(kind, file) {
    const dialog = el(kind + "Dialog");
    if (!dialog.open) openImportDialog(dialog, el(kind + "Form"), el(kind + "FormStatus"));
    const transfer = new DataTransfer();
    transfer.items.add(file);
    el(kind + "File").files = transfer.files;
    if (kind === "course" && !el("courseName").value) el("courseName").value = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ");
  }
  for (const kind of ["Course", "Paper"]) {
    el("drop" + kind).onclick = () => {
      picker.close();
      showImport(kind.toLowerCase(), droppedFile);
    };
  }
  picker.addEventListener("close", () => { droppedFile = null; });
  document.addEventListener("dragover", event => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    if (!document.querySelector("dialog[open]")) overlay.hidden = false;
  });
  document.addEventListener("dragleave", event => {
    if (!event.relatedTarget) overlay.hidden = true;
  });
  document.addEventListener("drop", event => {
    overlay.hidden = true;
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    const files = event.dataTransfer.files;
    if (files.length !== 1 || !/\.pdf$/i.test(files[0].name)) return toast("Drop one PDF at a time");
    if (courseDialog.open || paperDialog.open) return showImport(courseDialog.open ? "course" : "paper", files[0]);
    if (document.querySelector("dialog[open]")) return;
    droppedFile = files[0];
    el("dropFileName").textContent = droppedFile.name;
    picker.showModal();
  });
}
