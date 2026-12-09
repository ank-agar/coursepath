const state = {
  data: null,
  providers: null,
  activeHandoff: null,
  launchTeachingStyle: null,
  mcqAnswers: (() => {
    try { return JSON.parse(localStorage.getItem("coursepath:mcq-answers") || "{}"); }
    catch { return {}; }
  })(),
  threadQuery: "",
  view: { type: "home", id: null },
  lastRevision: null,
  webHandoff: null,
  checkpointPreview: null,
  offline: false,
  bridge: null,
  activeTopic: null,
  preferredProvider: "chatgpt",
  showArchivedChats: false,
  pendingUnlinkId: null,
  pairingCode: null,
};

const BridgeUI = window.CoursepathBridgeUI;

const el = (id) => document.getElementById(id);
const mainViewport = el("mainContent");
const main = el("learningPane");
const courseDialog = el("courseDialog");
const paperDialog = el("paperDialog");
const handoffDialog = el("handoffDialog");
const storageDialog = el("storageDialog");
const accountsDialog = el("accountsDialog");
const webHandoffDialog = el("webHandoffDialog");
const checkpointDialog = el("checkpointDialog");
const appShell = el("appShell");
let paperFlowResizeHandler = null;

const LEARNING_ZOOM_KEY = "coursepath-learning-pane-zoom";
const LEARNING_ZOOM_MIN = .8;
const LEARNING_ZOOM_MAX = 1.6;
const LEARNING_ZOOM_STEP = .1;
let learningPaneZoom = 1;

function clampLearningPaneZoom(value) {
  return Math.min(LEARNING_ZOOM_MAX, Math.max(LEARNING_ZOOM_MIN, Math.round(Number(value) * 10) / 10));
}

function applyLearningPaneZoom(value, persist = true) {
  learningPaneZoom = clampLearningPaneZoom(value);
  main.style.removeProperty("transform");
  main.style.removeProperty("transform-origin");
  main.style.removeProperty("width");
  main.style.removeProperty("height");
  main.style.setProperty("--learning-font-size", `${16 * learningPaneZoom}px`);
  mainViewport.setAttribute("aria-label", `Learning pane, ${Math.round(learningPaneZoom * 100)}% text size`);
  if (persist) {
    try { localStorage.setItem(LEARNING_ZOOM_KEY, String(learningPaneZoom)); }
    catch { /* Zoom should still work when local storage is unavailable. */ }
  }
  requestAnimationFrame(() => paperFlowResizeHandler?.());
}

function initializeLearningPaneZoom() {
  try {
    const saved = Number(localStorage.getItem(LEARNING_ZOOM_KEY));
    if (Number.isFinite(saved) && saved > 0) learningPaneZoom = saved;
  } catch { /* Use actual size. */ }
  applyLearningPaneZoom(learningPaneZoom, false);
}

window.coursepathAdjustLearningZoom = (direction) => {
  applyLearningPaneZoom(learningPaneZoom + Math.sign(Number(direction) || 0) * LEARNING_ZOOM_STEP);
};
window.coursepathResetLearningZoom = () => applyLearningPaneZoom(1);

const SIDEBAR_WIDTH_KEY = "coursepath-sidebar-width";
const SIDEBAR_COLLAPSED_KEY = "coursepath-sidebar-collapsed";
const SIDEBAR_DEFAULT_WIDTH = 230;
const SIDEBAR_MIN_WIDTH = 190;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_MOBILE_QUERY = "(max-width: 820px)";
let desiredSidebarWidth = SIDEBAR_DEFAULT_WIDTH;
let sidebarCollapsed = false;

function applySidebarCollapsed(collapsed, persist = true) {
  sidebarCollapsed = Boolean(collapsed);
  appShell.classList.toggle("sidebar-collapsed", sidebarCollapsed);
  const button = el("sidebarToggle");
  const label = sidebarCollapsed ? "Show sidebar" : "Hide sidebar";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.setAttribute("aria-pressed", String(sidebarCollapsed));
  if (persist) {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(sidebarCollapsed)); }
    catch { /* Sidebar toggling should still work without local storage. */ }
  }
  requestAnimationFrame(() => paperFlowResizeHandler?.());
}

function initializeSidebarCollapse() {
  try { sidebarCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true"; }
  catch { /* Keep the sidebar visible. */ }
  applySidebarCollapsed(sidebarCollapsed, false);
  el("sidebarToggle").addEventListener("click", () => applySidebarCollapsed(!sidebarCollapsed));
}

window.coursepathToggleSidebar = () => applySidebarCollapsed(!sidebarCollapsed);

function sidebarWidthLimit() {
  const minimumMainWidth = 560;
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(
      SIDEBAR_MAX_WIDTH,
      Math.floor(window.innerWidth * .45),
      Math.floor(window.innerWidth - minimumMainWidth),
    ),
  );
}

function clampSidebarWidth(width) {
  return Math.min(sidebarWidthLimit(), Math.max(SIDEBAR_MIN_WIDTH, Number(width) || SIDEBAR_DEFAULT_WIDTH));
}

function applySidebarWidth(width = desiredSidebarWidth, persist = false) {
  const clamped = clampSidebarWidth(width);
  desiredSidebarWidth = clamped;
  document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
  const handle = el("sidebarResizer");
  handle?.setAttribute("aria-valuemax", String(sidebarWidthLimit()));
  handle?.setAttribute("aria-valuenow", String(Math.round(clamped)));
  if (persist) {
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(clamped))); }
    catch { /* Resizing should still work if local storage is unavailable. */ }
  }
  requestAnimationFrame(() => paperFlowResizeHandler?.());
}

function initializeSidebarResizer() {
  const handle = el("sidebarResizer");
  if (!handle) return;
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved > 0) desiredSidebarWidth = saved;
  } catch { /* Use the default width. */ }
  applySidebarWidth();

  let drag = null;
  const endDrag = (event) => {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.pointerId)) return;
    if (handle.hasPointerCapture?.(drag.pointerId)) handle.releasePointerCapture(drag.pointerId);
    drag = null;
    document.body.classList.remove("resizing-sidebar");
    applySidebarWidth(desiredSidebarWidth, true);
  };

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || window.matchMedia(SIDEBAR_MOBILE_QUERY).matches) return;
    event.preventDefault();
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: clampSidebarWidth(desiredSidebarWidth) };
    handle.setPointerCapture?.(event.pointerId);
    document.body.classList.add("resizing-sidebar");
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    applySidebarWidth(drag.startWidth + event.clientX - drag.startX);
  });
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
  handle.addEventListener("dblclick", () => applySidebarWidth(SIDEBAR_DEFAULT_WIDTH, true));
  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 24 : 8;
    if (event.key === "ArrowLeft") applySidebarWidth(clampSidebarWidth(desiredSidebarWidth) - step, true);
    else if (event.key === "ArrowRight") applySidebarWidth(clampSidebarWidth(desiredSidebarWidth) + step, true);
    else if (event.key === "Home") applySidebarWidth(SIDEBAR_DEFAULT_WIDTH, true);
    else return;
    event.preventDefault();
  });
  window.addEventListener("resize", () => applySidebarWidth(), { passive: true });
}

const STYLE_FEATURES = [
  ["lesson_roadmap", "Lesson roadmap"],
  ["foundations", "Basics first"],
  ["interactive_mcq", "Clickable MCQs"],
  ["frequent_checks", "Frequent checks"],
  ["diagrams", "Diagrams"],
  ["python_examples", "Python examples"],
  ["analogies", "Analogies"],
  ["section_checks", "Section checks"],
];

const STYLE_PROMPTS = {
  lesson_roadmap: "At the beginning of each lesson, make a roadmap/list of topics you will teach and in which order.",
  foundations: "Teach for intuition before formalism. Before the excerpt's details, give me the simplest big-picture mental model and any prerequisite ideas it assumes. Introduce each new concept in plain language with a concrete, relatable example or visual, then add notation and formal details one small step at a time so nothing feels like a leap. Build on Skimmed or Done material after a quick recall check.",
  interactive_mcq: "Use clickable multiple-choice checks that reveal whether my answer is correct and explain why.",
  diagrams: "Create diagrams (e.g. Mermaid, SVG) to explain things that would benefit from a diagram or visual.",
  python_examples: "When relevant, and only after the underlying concept is clear, show a small Python example and its output. Ask me to predict or analyze it when that would help me learn.",
  analogies: "Use analogies sometimes to explain concepts.",
  section_checks: "End each substantial section with a few questions that test my level of understanding.",
};

const LEARNING_DEPTHS = {
  "main-ideas": {
    label: "Main ideas",
    description: "Learn the big picture efficiently, then move on.",
    goal: "Learn the main ideas, intuition, and essential vocabulary efficiently.",
    prompt: "Focus on the main ideas, intuition, and essential vocabulary. Move on once I can explain the big picture; avoid exhaustive derivations, edge cases, and problem-set depth unless they are necessary for understanding.",
  },
  prerequisite: {
    label: "Prerequisite depth",
    description: "Build a durable working understanding without exhaustive course intensity.",
    goal: "Build a durable working understanding of the core concepts, notation, and standard applications, without exhaustive course or problem-set intensity.",
    prompt: "Teach to prerequisite depth: build a durable working understanding of the core concepts, notation, and standard applications, without exhaustive course or problem-set intensity. This controls depth, not topic framing; teach the assigned subject on its own terms instead of narrowing or reframing it around a later course.",
  },
  "full-course": {
    label: "Full course depth",
    description: "Cover every assigned concept at the level of a strong course student.",
    goal: "Learn every assigned concept at full course depth, including key derivations, assumptions, connections, and representative problems.",
    prompt: "Teach to full course depth. Cover every concept in the assigned material at the level expected of a strong student who completed the course, including important derivations, assumptions, connections, and representative problem solving. Do not skip concepts for the sake of speed.",
  },
  "intensive-mastery": {
    label: "Intensive depth",
    description: "Use maximal rigor, hard applications, and repeated understanding checks.",
    goal: "Learn the material at maximum rigor and depth, including proofs or derivations, edge cases, difficult applications, and repeated practice.",
    prompt: "Teach at intensive depth. Go to the full rigor and depth supported by the course, including derivations or proofs, subtle assumptions, edge cases, difficult applications, and challenging problems. Revisit weak points and require repeated retrieval and application before treating the material as done.",
  },
};

const FREQUENT_MCQ_PROMPT = "- Insert comprehension checks frequently, not only at the end. Make these checks multiple-choice unless I explicitly ask for open-ended questions.";
const FREQUENT_OPEN_PROMPT = "- Insert short open-ended comprehension checks frequently, not only at the end.";
const FREQUENT_CLICKABLE_PROMPT = "- Use frequent clickable multiple-choice checks that reveal whether my answer is correct and explain why.";
const LEGACY_MANAGED_INSTRUCTION_BLOCKS = [
  "- Start from the conceptual basics and build upward without assuming prior knowledge.",
  "- Use compact text diagrams whenever relationships, sequences, or systems are easier to see than describe.",
  "- Use concrete analogies, and explicitly map each part of the analogy back to the real concept.",
  "- End each substantial section with a question that tests the level of understanding I need for my goal.",
  "- For each clickable multiple-choice check, use exactly this block so Coursepath can render it with immediate feedback:\n  [[MCQ]]\n  Question: ...\n  A: ...\n  B: ...\n  C: ...\n  Answer: A\n  Why: ...\n  [[/MCQ]]",
];

const STYLE_PRESETS = {
  "my-learning-style": {
    name: "My learning style",
    depth: "full-course",
    features: Object.fromEntries(STYLE_FEATURES.map(([id]) => [id, true])),
    custom: "",
  },
  "straight-explanation": {
    name: "Straight explanation",
    depth: "main-ideas",
    features: Object.fromEntries(STYLE_FEATURES.map(([id]) => [id, false])),
    custom: "",
  },
  "exam-practice": {
    name: "Exam practice",
    depth: "full-course",
    features: { lesson_roadmap: true, foundations: false, frequent_checks: true, interactive_mcq: true, diagrams: false, analogies: false, section_checks: true },
    custom: "",
  },
};

function styleFromPreset(preset = "my-learning-style") {
  const source = STYLE_PRESETS[preset] || STYLE_PRESETS["my-learning-style"];
  return { preset, depth: source.depth || "full-course", features: { ...source.features }, custom: source.custom || "" };
}

function managedInstructionBlocks(style) {
  const features = style?.features || {};
  const lines = STYLE_FEATURES
    .filter(([id]) => features[id] && id !== "frequent_checks")
    .map(([id]) => {
      if (id === "interactive_mcq" && features.frequent_checks) {
        return FREQUENT_CLICKABLE_PROMPT;
      }
      return `- ${STYLE_PROMPTS[id]}`;
    });
  if (features.frequent_checks && !features.interactive_mcq) lines.push(FREQUENT_OPEN_PROMPT);
  return lines;
}

function teachingPrompt(style, includeDepth = true) {
  const depth = LEARNING_DEPTHS[style?.depth] || LEARNING_DEPTHS["full-course"];
  const lines = [...(includeDepth ? [`- Learning depth: ${depth.prompt}`] : []), ...managedInstructionBlocks(style)];
  if (style?.custom?.trim()) lines.push(`- ${style.custom.trim()}`);
  return lines.length ? `Teaching instructions:\n${lines.join("\n")}` : "";
}

function applyLearningDepthGoal(base, style) {
  const depth = LEARNING_DEPTHS[style?.depth] || LEARNING_DEPTHS["full-course"];
  return /^- Goal:.*$/m.test(base)
    ? base.replace(/^- Goal:.*$/m, `- Goal: ${depth.goal}`)
    : base;
}

function splitPromptTerminator(prompt) {
  const trimmed = String(prompt || "").trim();
  const hasTerminator = /\nStart now\.\s*$/.test(trimmed);
  return {
    prompt: hasTerminator ? trimmed.replace(/\nStart now\.\s*$/, "").trim() : trimmed,
    hasTerminator,
  };
}

const ALL_MANAGED_INSTRUCTION_BLOCKS = [
  ...Object.values(LEARNING_DEPTHS).map((depth) => `- Learning depth: ${depth.prompt}`),
  ...Object.values(STYLE_PROMPTS).map((prompt) => `- ${prompt}`),
  FREQUENT_MCQ_PROMPT,
  FREQUENT_OPEN_PROMPT,
  FREQUENT_CLICKABLE_PROMPT,
  ...LEGACY_MANAGED_INSTRUCTION_BLOCKS,
].sort((a, b) => b.length - a.length);

function splitEditablePrompt(prompt) {
  const marker = "Teaching instructions:";
  const markerIndex = prompt.indexOf(marker);
  if (markerIndex < 0) return { base: prompt.trim(), manualInstructions: "" };
  const base = prompt.slice(0, markerIndex).trim();
  let manualInstructions = prompt.slice(markerIndex + marker.length).trim();
  ALL_MANAGED_INSTRUCTION_BLOCKS.forEach((block) => {
    manualInstructions = manualInstructions.split(block).join("");
  });
  manualInstructions = manualInstructions.replace(/\n{3,}/g, "\n\n").trim();
  return { base, manualInstructions };
}

function syncStylePrompt(scope) {
  const preview = el(scope === "launch" ? "launchPromptPreview" : "threadStylePrompt");
  const label = el("composerStyleLabel");
  const style = collectStyleEditor(scope);
  if (preview) {
    const ending = splitPromptTerminator(preview.value);
    const split = splitEditablePrompt(ending.prompt);
    const hasGoal = /^- Goal:.*$/m.test(split.base);
    const base = applyLearningDepthGoal(split.base, style);
    const depth = LEARNING_DEPTHS[style?.depth] || LEARNING_DEPTHS["full-course"];
    const instructionBlocks = [
      ...(hasGoal ? [] : [`- Learning depth: ${depth.prompt}`]),
      ...managedInstructionBlocks(style),
    ];
    if (split.manualInstructions) instructionBlocks.push(split.manualInstructions);
    const instructions = instructionBlocks.length ? `Teaching instructions:\n${instructionBlocks.join("\n")}` : "";
    preview.value = [base, instructions, ending.hasTerminator ? "Start now." : ""].filter(Boolean).join("\n\n");
  }
  if (scope === "thread" && label) {
    const count = Object.values(style.features).filter(Boolean).length;
    label.textContent = `Teaching prompt · ${count} on`;
  }
}

function styleEditorChanged(scope) {
  syncStylePrompt(scope);
}

function styleOptions() {
  return `${Object.entries(STYLE_PRESETS).map(([id, preset]) => `<option value="${id}">${escapeHtml(preset.name)}</option>`).join("")}<option value="custom">Custom</option>`;
}

function setStyleEditor(scope, value) {
  const style = value || styleFromPreset();
  const preset = el(`${scope}StylePreset`);
  const depth = el(`${scope}StyleDepth`);
  const chips = el(`${scope}StyleChips`);
  const custom = el(`${scope}StyleCustom`);
  if (!preset || !chips) return;
  preset.innerHTML = styleOptions();
  preset.value = STYLE_PRESETS[style.preset] ? style.preset : "custom";
  if (depth) {
    depth.innerHTML = Object.entries(LEARNING_DEPTHS).map(([id, option]) => `<option value="${id}">${escapeHtml(option.label)}</option>`).join("");
    depth.value = LEARNING_DEPTHS[style.depth] ? style.depth : "full-course";
    const description = el(`${scope}DepthDescription`);
    if (description) description.textContent = LEARNING_DEPTHS[depth.value].description;
    depth.onchange = () => {
      preset.value = "custom";
      if (description) description.textContent = LEARNING_DEPTHS[depth.value].description;
      styleEditorChanged(scope);
    };
  }
  chips.innerHTML = STYLE_FEATURES.map(([id, label]) => `<label class="style-check"><input type="checkbox" data-style-feature="${id}" ${style.features?.[id] ? "checked" : ""} /><span>${label}</span></label>`).join("");
  if (custom) custom.value = style.custom || "";
  preset.onchange = () => {
    if (preset.value !== "custom") {
      setStyleEditor(scope, styleFromPreset(preset.value));
      styleEditorChanged(scope);
    }
  };
  chips.querySelectorAll("[data-style-feature]").forEach((checkbox) => checkbox.addEventListener("change", () => {
    preset.value = "custom";
    styleEditorChanged(scope);
  }));
  if (custom) custom.oninput = () => { preset.value = "custom"; styleEditorChanged(scope); };
}

function collectStyleEditor(scope) {
  const preset = el(`${scope}StylePreset`);
  const depth = el(`${scope}StyleDepth`);
  const custom = el(`${scope}StyleCustom`);
  const features = {};
  el(`${scope}StyleChips`)?.querySelectorAll("[data-style-feature]").forEach((checkbox) => {
    features[checkbox.dataset.styleFeature] = checkbox.checked;
  });
  return { preset: preset?.value || "custom", depth: depth?.value || "full-course", features, custom: custom?.value.trim() || "" };
}

function draftKey(threadId) {
  return `coursepath:draft:${threadId}`;
}

function readDraft(threadId) {
  try { return localStorage.getItem(draftKey(threadId)) || ""; }
  catch { return ""; }
}

function writeDraft(threadId, value) {
  try {
    if (value) localStorage.setItem(draftKey(threadId), value);
    else localStorage.removeItem(draftKey(threadId));
  } catch { /* A draft failure should never block the lesson. */ }
}

function disclosureKey(threadId) {
  return `coursepath:disclosures:${threadId}`;
}

function readDisclosureState(threadId) {
  try { return JSON.parse(localStorage.getItem(disclosureKey(threadId)) || "[]"); }
  catch { return []; }
}

function writeDisclosureState(threadId, values) {
  try { localStorage.setItem(disclosureKey(threadId), JSON.stringify(values)); }
  catch { /* Disclosure state is a convenience, never a learning record. */ }
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function toast(message) {
  const target = el("toast");
  target.textContent = message;
  target.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => target.classList.remove("show"), 2400);
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

function segmentedBar(course, label = true) {
  const segments = course.sections.map((section) => {
    const weight = Math.max(1, section.end_page - section.start_page + 1);
    return `<span class="segment ${section.status}" style="--weight:${weight}" title="${escapeHtml(section.title)} — ${escapeHtml(statusLabel(section.status))}"></span>`;
  }).join("");
  return `<div class="segmented-bar" aria-label="Course progress">${segments}</div>${label ? `<div class="course-meta"><span>${course.metrics.coverage}% skimmed or done</span><span>${course.metrics.mastery}% done</span></div>` : ""}`;
}

function statusLabel(status) {
  return ({ unstarted: "Not started", studying: "In progress", covered: "Skimmed", mastered: "Done" })[status] || status;
}

function statusLegend() {
  return `<div class="status-legend" aria-label="Learning status legend"><span><i class="studying"></i>In progress</span><span><i class="covered"></i>Skimmed</span><span><i class="mastered"></i>Done</span></div>`;
}

function renderSidebar() {
  const courses = state.data?.courses || [];
  const papers = state.data?.papers || [];
  el("courseCount").textContent = courses.length;
  el("courseNav").innerHTML = courses.map((course) => `<button class="nav-item ${state.view.type === "course" && state.view.id === course.id ? "active" : ""}" data-course="${course.id}"><span>${escapeHtml(course.code)}</span><b>${course.metrics.coverage}%</b></button>`).join("") || `<span class="nav-item">No courses yet</span>`;
  el("paperNav").innerHTML = papers.map((paper) => `<button class="nav-item ${state.view.type === "paper" && state.view.id === paper.id ? "active" : ""}" data-paper="${paper.id}"><span>${escapeHtml(paper.title)}</span><b>${paper.status === "ready" ? "✓" : "…"}</b></button>`).join("") || `<span class="nav-item">No papers yet</span>`;
  document.querySelectorAll("[data-course]").forEach((button) => button.addEventListener("click", () => navigate("course", button.dataset.course)));
  document.querySelectorAll("[data-paper]").forEach((button) => button.addEventListener("click", () => navigate("paper", button.dataset.paper)));
}

function renderHome() {
  const courses = state.data.courses;
  const papers = state.data.papers;
  const totalPages = courses.reduce((sum, course) => sum + course.page_count, 0);
  const required = papers.flatMap((paper) => paper.recommendations || []).filter((item) => item.priority === "required").length;
  main.innerHTML = `
    <div class="page-heading">
      <div><h1>Courses</h1><p class="subtitle">Keep your place across focused ChatGPT and Claude study chats.</p></div>
    </div>
    <div class="summary-grid">
      <div class="metric-card"><strong>${courses.length}</strong><span>courses</span></div>
      <div class="metric-card"><strong>${totalPages.toLocaleString()}</strong><span>indexed pages</span></div>
      <div class="metric-card"><strong>${required}</strong><span>required sections for papers</span></div>
    </div>
    ${courses.length ? `
      <div class="section-heading"><h2>Your courses</h2>${statusLegend()}</div>
      <div class="course-grid">${courses.map((course) => `
        <article class="course-card" data-open-course="${course.id}" tabindex="0">
          <div class="course-card-top"><div><span class="course-code">${escapeHtml(course.code)}</span><h3>${escapeHtml(course.name)}</h3></div><span class="percentage">${course.metrics.coverage}%</span></div>
          ${segmentedBar(course)}
        </article>`).join("")}</div>` : `
      <div class="empty-state"><h2>Import your first course reader</h2><p>It will be split into trackable page segments and made searchable from fresh Codex chats.</p><button class="button primary" id="emptyImport">Import course</button></div>`}
    ${papers.length ? `<div class="section-heading"><h2>Research papers</h2><p>Mapped to your course readers.</p></div><div class="paper-list">${papers.map((paper) => paperRow(paper)).join("")}</div>` : ""}
  `;
  document.querySelectorAll("[data-open-course]").forEach((card) => card.addEventListener("click", () => navigate("course", card.dataset.openCourse)));
  document.querySelectorAll("[data-open-paper]").forEach((card) => card.addEventListener("click", () => navigate("paper", card.dataset.openPaper)));
  el("emptyImport")?.addEventListener("click", () => openImportDialog(courseDialog, el("courseForm"), el("courseFormStatus")));
}

function paperRow(paper) {
  const detail = paper.status === "ready" ? `${paper.recommendations.length} course sections recommended` : "Waiting for a Codex analysis chat";
  return `<article class="paper-row" data-open-paper="${paper.id}"><div><h3>${escapeHtml(paper.title)}</h3><p>${detail}</p></div><span class="status-pill ${paper.status}">${paper.status === "ready" ? "Mapped" : "Analyze"}</span></article>`;
}

function courseSectionList(course) {
  const chapterRanges = new Map();
  course.sections.forEach((section) => {
    const chapterNumber = String(section.chapter_number || "").trim();
    if (!chapterNumber) return;
    const current = chapterRanges.get(chapterNumber) || {
      title: String(section.chapter_title || "").trim(),
      start: Number(section.chapter_start_page || section.start_page),
      end: Number(section.chapter_end_page || section.end_page),
    };
    current.start = Math.min(current.start, Number(section.chapter_start_page || section.start_page));
    current.end = Math.max(current.end, Number(section.chapter_end_page || section.end_page));
    chapterRanges.set(chapterNumber, current);
  });

  let previousChapter = null;
  return course.sections.map((section) => {
    const chapterNumber = String(section.chapter_number || "").trim();
    let chapterHeader = "";
    if (chapterNumber && chapterNumber !== previousChapter) {
      const chapter = chapterRanges.get(chapterNumber);
      chapterHeader = `<div class="course-chapter">
        <strong>${escapeHtml(chapterNumber)} ${escapeHtml(chapter?.title || "")}</strong>
        <small>PDF pages ${chapter?.start}–${chapter?.end}</small>
      </div>`;
    }
    previousChapter = chapterNumber || null;
    return `${chapterHeader}<div class="section-row${chapterNumber ? " has-chapter" : ""}">
      <div class="section-title"><span class="status-block ${section.status}"></span><div><strong>${escapeHtml(section.title)}</strong><small>PDF pages ${section.start_page}–${section.end_page}${savedChatLabel(BridgeUI.savedChatCountForSection(bridgeConversations(), course.id, section.id, state.data.courses))}</small></div></div>
      <select class="section-status" data-section="${section.id}" aria-label="Status for ${escapeHtml(section.title)}">
        ${["unstarted", "studying", "covered", "mastered"].map((status) => `<option value="${status}" ${section.status === status ? "selected" : ""}>${statusLabel(status)}</option>`).join("")}
      </select>
      <div class="section-actions"><button class="button ghost small" data-study-section="${section.id}">Study this section</button></div>
    </div>`;
  }).join("");
}

function renderCourse(course) {
  main.innerHTML = `
    <div class="page-heading"><div><h1>${escapeHtml(course.name)}</h1><p class="subtitle">${escapeHtml(course.code)} · ${course.page_count} PDF pages · ${course.sections.length} sections</p></div></div>
    <section class="course-hero"><div class="course-hero-grid"><div>${segmentedBar(course, false)}</div><div class="hero-stats"><div class="hero-stat"><strong>${course.metrics.coverage}%</strong><span>skimmed or done</span></div><div class="hero-stat"><strong>${course.metrics.mastery}%</strong><span>done</span></div></div></div></section>
    <div class="action-strip">
      <button class="button primary" id="prepareStudy">Prepare study chat</button>
      <label class="pages-control">about <input id="studyPages" type="number" min="1" max="100" value="10" /> pages</label>
      <a class="button ghost" href="/api/courses/${encodeURIComponent(course.id)}/pdf" target="_blank">Open reader</a>
    </div>
    <div class="section-heading"><h2>Course map</h2>${statusLegend()}</div>
    <div class="section-list">${courseSectionList(course)}</div>
  `;
  el("prepareStudy").addEventListener("click", () => prepareStudy(course.id, Number(el("studyPages").value || 10)));
  document.querySelectorAll(".section-status").forEach((select) => select.addEventListener("change", async () => {
    try {
      await request(`/api/courses/${encodeURIComponent(course.id)}/sections/${encodeURIComponent(select.dataset.section)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: select.value }) });
      await loadState(true);
      toast("Progress updated");
    } catch (error) { toast(error.message); }
  }));
  document.querySelectorAll("[data-study-section]").forEach((button) => button.addEventListener("click", () => {
    const section = course.sections.find((item) => item.id === button.dataset.studySection);
    prepareStudy(course.id, section.end_page - section.start_page + 1, [section.id]);
  }));
}

function renderPaper(paper) {
  const recommendations = paper.recommendations || [];
  main.innerHTML = `
    <div class="page-heading paper-heading"><div><h1>${escapeHtml(paper.title)}</h1><p class="subtitle">${paper.page_count} pages · ${paper.status === "ready" ? "mapped to your imported curriculum" : "awaiting prerequisite analysis"}</p></div><a class="button ghost" href="/api/papers/${encodeURIComponent(paper.id)}/pdf" target="_blank">Open paper</a></div>
    ${paper.status !== "ready" ? `<div class="empty-state"><h2>The analysis handoff is ready</h2><p>Run one fresh Codex chat to identify the minimal prerequisite path across your course readers.</p><button class="button primary" id="paperHandoff">Show handoff</button></div>` : `
      <div class="paper-summary">${escapeHtml(paper.paper_summary || "Prerequisite map completed.")}</div>
      ${recommendations.length ? paperStudyPath(recommendations) : `<div class="empty-state"><h2>No course sections were recommended</h2><p>This paper may rely mainly on material outside the courses you imported.</p></div>`}
      ${(paper.uncovered_prerequisites || []).length ? `<section class="uncovered-study-section"><div class="section-heading"><div><h2>Not covered by your courses</h2><p>Learn these directly in a standalone teaching chat.</p></div></div><div class="uncovered-study-grid">${paper.uncovered_prerequisites.map((item, index) => `<article class="uncovered-study-card"><h3>${escapeHtml(item.concept)}</h3><p>${escapeHtml(item.reason)}</p>${savedChatLabel(BridgeUI.savedChatCountForTopic(bridgeConversations(), BridgeUI.conceptTopic(paper.id, item.concept), state.data.courses), "saved-chat-count")}<button class="button ghost small" type="button" data-study-topic="${index}">Start study session</button></article>`).join("")}</div></section>` : ""}
    `}
  `;
  el("paperHandoff")?.addEventListener("click", () => showHandoff(
    paper.prompt || "Open the handoff file created when this paper was imported.",
    "Paper-analysis chat ready",
    { title: paper.title, paper_id: paper.id },
  ));
  document.querySelectorAll("[data-paper-study-section]").forEach((button) => button.addEventListener("click", () => {
    const course = state.data.courses.find((candidate) => candidate.id === button.dataset.paperStudyCourse);
    const section = course?.sections.find((candidate) => candidate.id === button.dataset.paperStudySection);
    if (!course || !section) return toast("That course section is no longer available");
    const recommendation = recommendations.find((item) => item.section_id === section.id && item.course_id === course.id);
    prepareStudy(course.id, section.end_page - section.start_page + 1, [section.id], recommendation ? {
      paper_title: paper.title,
      priority: recommendation.priority,
      reason: recommendation.reason,
      concepts: recommendation.concepts,
      confidence: recommendation.confidence,
      study_order: recommendation.study_order,
    } : null);
  }));
  document.querySelectorAll("[data-study-topic]").forEach((button) => button.addEventListener("click", async () => {
    const topic = paper.uncovered_prerequisites?.[Number(button.dataset.studyTopic)];
    if (!topic) return;
    button.disabled = true;
    button.textContent = "Preparing…";
    try {
      const result = await request("/api/sessions/prepare-topic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paper_id: paper.id, concept: topic.concept, reason: topic.reason }),
      });
      showHandoff(result.prompt, "Topic study chat ready", { title: `${topic.concept} study`, paper_id: paper.id }, {
        topic: BridgeUI.conceptTopic(paper.id, topic.concept),
        title: `${topic.concept} study`,
        reason: topic.reason || "",
      });
      button.disabled = false;
      button.textContent = "Start study session";
    } catch (error) {
      toast(error.message);
      button.disabled = false;
      button.textContent = "Start study session";
    }
  }));
  if (paperFlowResizeHandler) window.removeEventListener("resize", paperFlowResizeHandler);
  if (recommendations.length) {
    paperFlowResizeHandler = () => drawPaperPathEdges(recommendations);
    window.addEventListener("resize", paperFlowResizeHandler, { passive: true });
    requestAnimationFrame(paperFlowResizeHandler);
  }
}

function recommendationContext(item) {
  const course = state.data.courses.find((candidate) => candidate.id === item.course_id);
  const section = course?.sections.find((candidate) => candidate.id === item.section_id);
  return { course, section };
}

function paperStudyStages(recommendations) {
  const bySection = new Map(recommendations.map((item) => [item.section_id, item]));
  const courseOrder = new Map();
  recommendations.forEach((item) => {
    if (!courseOrder.has(item.course_id)) courseOrder.set(item.course_id, []);
    courseOrder.get(item.course_id).push(item);
  });
  courseOrder.forEach((items) => items.sort((a, b) => Number(a.start_page || 0) - Number(b.start_page || 0)));

  const cache = new Map();
  const stageFor = (item, visiting = new Set()) => {
    if (cache.has(item.section_id)) return cache.get(item.section_id);
    const explicit = Number(item.study_order);
    if (Number.isInteger(explicit) && explicit > 0) {
      cache.set(item.section_id, explicit);
      return explicit;
    }
    if (visiting.has(item.section_id)) return 1;
    const nextVisiting = new Set(visiting).add(item.section_id);
    const dependencyIds = Array.isArray(item.depends_on) ? item.depends_on : [];
    const dependencies = dependencyIds.map((id) => bySection.get(id)).filter(Boolean);
    if (dependencies.length) {
      const stage = 1 + Math.max(...dependencies.map((dependency) => stageFor(dependency, nextVisiting)));
      cache.set(item.section_id, stage);
      return stage;
    }
    const siblings = courseOrder.get(item.course_id) || [];
    const index = siblings.indexOf(item);
    const stage = index > 0 ? stageFor(siblings[index - 1], nextVisiting) + 1 : 1;
    cache.set(item.section_id, stage);
    return stage;
  };

  const grouped = new Map();
  recommendations.forEach((item) => {
    const stage = stageFor(item);
    if (!grouped.has(stage)) grouped.set(stage, []);
    grouped.get(stage).push(item);
  });
  return [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stage, items]) => ({ stage, items }));
}

function dependencyLabel(sectionId, recommendations) {
  const dependency = recommendations.find((item) => item.section_id === sectionId);
  if (!dependency) return sectionId;
  const { course, section } = recommendationContext(dependency);
  return `${course?.code || dependency.course_id} ${section?.title || sectionId}`;
}

function effectiveDependencyIds(item, recommendations) {
  const explicit = Array.isArray(item.depends_on) ? item.depends_on.filter(Boolean) : [];
  if (explicit.length) return explicit;
  const siblings = recommendations
    .filter((candidate) => candidate.course_id === item.course_id)
    .sort((a, b) => Number(a.start_page || 0) - Number(b.start_page || 0));
  const index = siblings.findIndex((candidate) => candidate.section_id === item.section_id);
  return index > 0 ? [siblings[index - 1].section_id] : [];
}

function paperPathNode(item, recommendations, position) {
  const { course, section } = recommendationContext(item);
  const courseCode = course?.code || item.course_id;
  const sectionTitle = section?.title || item.section_id;
  const status = section?.status || "unstarted";
  const action = status === "mastered" ? "Review this section" : status === "covered" ? "Practice this section" : "Start study session";
  return `<button type="button" class="paper-path-node ${escapeHtml(item.priority || "helpful")}" style="left:${position.x}px;top:${position.y}px" data-flow-node="${escapeHtml(item.section_id)}" data-paper-study-course="${escapeHtml(item.course_id)}" data-paper-study-section="${escapeHtml(item.section_id)}" aria-label="${escapeHtml(`${action}: ${courseCode} ${sectionTitle}, PDF pages ${item.start_page} through ${item.end_page}`)}">
    <span class="path-node-top"><span class="path-course">${escapeHtml(courseCode)}</span><span class="path-priority ${escapeHtml(item.priority || "helpful")}">${escapeHtml(item.priority || "helpful")}</span></span>
    <strong>${escapeHtml(sectionTitle)}</strong>
    <span class="path-pages">PDF pages ${item.start_page}–${item.end_page}</span>
    <span class="path-reason">${escapeHtml(item.reason || "Recommended background for this paper.")}</span>
    <span class="path-node-footer"><span class="path-status ${status}">${escapeHtml(statusLabel(status))}</span><span class="path-action">${escapeHtml(action)}</span></span>
  </button>`;
}

function paperStudyPath(recommendations) {
  const stages = paperStudyStages(recommendations);
  const nodeWidth = 226;
  const nodeHeight = 132;
  const columnGap = 104;
  const rowGap = 16;
  const canvasPadding = 14;
  const labelHeight = 38;
  const maxRows = Math.max(...stages.map(({ items }) => items.length), 1);
  const canvasWidth = canvasPadding * 2 + stages.length * nodeWidth + Math.max(0, stages.length - 1) * columnGap;
  const canvasHeight = labelHeight + canvasPadding * 2 + maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;
  const nodes = [];
  const labels = [];
  stages.forEach(({ items }, stageIndex) => {
    const x = canvasPadding + stageIndex * (nodeWidth + columnGap);
    const occupiedHeight = items.length * nodeHeight + Math.max(0, items.length - 1) * rowGap;
    const availableHeight = maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;
    const startY = labelHeight + canvasPadding + (availableHeight - occupiedHeight) / 2;
    labels.push(`<div class="flowchart-stage-label" style="left:${x}px;top:0;width:${nodeWidth}px"><strong>${stageIndex === 0 ? "Start with foundations" : `Next · step ${stageIndex + 1}`}</strong></div>`);
    items.forEach((item, rowIndex) => {
      nodes.push(paperPathNode(item, recommendations, { x, y: startY + rowIndex * (nodeHeight + rowGap) }));
    });
  });
  return `<section class="paper-path-section">
    <div class="section-heading"><div><h2>Study path</h2><p>Follow the connecting lines. Unconnected starting nodes can be learned in either order.</p></div><p>${recommendations.length} section${recommendations.length === 1 ? "" : "s"}</p></div>
    <div class="path-legend" aria-label="Priority legend"><span><i class="required"></i>Required</span><span><i class="helpful"></i>Helpful</span><span><i class="optional"></i>Optional</span></div>
    <div class="paper-path-scroll">
      <div class="paper-flowchart-canvas" style="width:${canvasWidth}px;height:${canvasHeight}px" role="list" aria-label="Paper prerequisite dependency flowchart">
        <svg class="paper-flowchart-edges" width="${canvasWidth}" height="${canvasHeight}" aria-hidden="true"><defs><marker id="paper-flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z"></path></marker></defs></svg>
        ${labels.join("")}
        ${nodes.join("")}
      </div>
    </div>
  </section>`;
}

function drawPaperPathEdges(recommendations) {
  const canvas = document.querySelector(".paper-flowchart-canvas");
  const svg = canvas?.querySelector(".paper-flowchart-edges");
  if (!canvas || !svg) return;
  svg.querySelectorAll(".flowchart-edge").forEach((path) => path.remove());
  const elements = new Map([...canvas.querySelectorAll("[data-flow-node]")].map((node) => [node.dataset.flowNode, node]));
  recommendations.forEach((item) => {
    const target = elements.get(item.section_id);
    if (!target) return;
    effectiveDependencyIds(item, recommendations).forEach((dependencyId) => {
      const source = elements.get(dependencyId);
      if (!source) return;
      const startX = source.offsetLeft + source.offsetWidth;
      const startY = source.offsetTop + source.offsetHeight / 2;
      const endX = target.offsetLeft;
      const endY = target.offsetTop + target.offsetHeight / 2;
      const bend = Math.max(58, (endX - startX) * 0.46);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("class", "flowchart-edge");
      path.setAttribute("d", `M ${startX} ${startY} C ${startX + bend} ${startY}, ${endX - bend} ${endY}, ${endX - 8} ${endY}`);
      path.setAttribute("marker-end", "url(#paper-flow-arrow)");
      svg.appendChild(path);
    });
  });
}

function parseMcq(block) {
  const fields = {};
  block.split(/\r?\n/).forEach((line) => {
    const match = line.match(/^(Question|[A-D]|Answer|Why):\s*(.*)$/i);
    if (match) fields[match[1].toUpperCase()] = match[2].trim();
  });
  const options = ["A", "B", "C", "D"].filter((letter) => fields[letter]);
  if (!fields.QUESTION || options.length < 2 || !fields.ANSWER) return null;
  return { question: fields.QUESTION, options, choices: Object.fromEntries(options.map((letter) => [letter, fields[letter]])), answer: fields.ANSWER.toUpperCase().slice(0, 1), why: fields.WHY || "" };
}

function renderInlineMarkdown(value) {
  const codeSpans = [];
  let source = String(value || "").replace(/<code>([\s\S]*?)<\/code>/gi, "`$1`");
  source = source.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });
  let output = escapeHtml(source);
  output = output.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  output = output.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  output = output.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  output = output.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  output = output.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  output = output.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");
  codeSpans.forEach((html, index) => { output = output.replace(`\u0000CODE${index}\u0000`, html); });
  return output;
}

function renderMarkdownTable(lines, start) {
  if (start + 1 >= lines.length || !lines[start].includes("|")) return null;
  const separator = lines[start + 1].trim();
  if (!/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(separator)) return null;
  const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  const headers = cells(lines[start]);
  const rows = [];
  let cursor = start + 2;
  while (cursor < lines.length && lines[cursor].includes("|") && lines[cursor].trim()) {
    rows.push(cells(lines[cursor]));
    cursor += 1;
  }
  const head = `<thead><tr>${headers.map((cell) => `<th>${renderInlineMarkdown(cell)}</th>`).join("")}</tr></thead>`;
  const body = rows.length ? `<tbody>${rows.map((row) => `<tr>${headers.map((_, index) => `<td>${renderInlineMarkdown(row[index] || "")}</td>`).join("")}</tr>`).join("")}</tbody>` : "";
  return { html: `<div class="markdown-table-wrap"><table>${head}${body}</table></div>`, next: cursor };
}

function parseChoiceSummary(value) {
  const match = String(value || "").trim().match(/^(?:\*\*)?([A-H])(?:[.):])(?:\*\*)?\s+(.+)$/i);
  return match ? { letter: match[1].toUpperCase(), text: match[2] } : null;
}

function choiceDetailsAt(lines, start) {
  if (!/^<details\s*>$/i.test(String(lines[start] || "").trim())) return null;
  let cursor = start + 1;
  while (cursor < lines.length && !lines[cursor].trim()) cursor += 1;
  const summary = String(lines[cursor] || "").trim().match(/^<summary>([\s\S]*)<\/summary>$/i);
  return summary ? parseChoiceSummary(summary[1]) : null;
}

function renderMarkdown(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const output = [];
  let paragraph = [];
  let listType = null;
  let quizGroupOpen = false;
  let insideChoiceDetails = false;
  const flushParagraph = () => {
    if (!paragraph.length) return;
    output.push(`<p>${paragraph.map((line) => renderInlineMarkdown(line.trim())).join("<br>")}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (!listType) return;
    output.push(`</${listType}>`);
    listType = null;
  };
  const closeQuizGroup = () => {
    if (!quizGroupOpen) return;
    output.push("</div>");
    quizGroupOpen = false;
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    const choiceDetails = choiceDetailsAt(lines, index);
    if (quizGroupOpen && !insideChoiceDetails && trimmed && !choiceDetails) closeQuizGroup();
    const fence = trimmed.match(/^(```|~~~)([^`]*)$/);
    if (fence) {
      flushParagraph(); closeList();
      const marker = fence[1];
      const language = fence[2].trim().replace(/[^a-zA-Z0-9_+-]/g, "");
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(marker)) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      const codeText = code.join("\n");
      if (language.toLowerCase() === "mermaid") {
        output.push(`<div class="mermaid-shell"><pre class="mermaid">${escapeHtml(codeText)}</pre><div class="mermaid-fallback" hidden><p>This diagram could not be rendered.</p><pre><code>${escapeHtml(codeText)}</code></pre></div></div>`);
      } else {
        output.push(`<div class="code-block"><div class="code-header"><span class="code-language">${escapeHtml(language || "Code")}</span><button class="code-copy" type="button">Copy</button></div><pre><code>${escapeHtml(codeText)}</code></pre></div>`);
      }
      continue;
    }
    if (!trimmed) {
      flushParagraph(); closeList(); index += 1; continue;
    }
    const table = renderMarkdownTable(lines, index);
    if (table) {
      flushParagraph(); closeList(); output.push(table.html); index = table.next; continue;
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList();
      const level = Math.min(6, heading[1].length + 1);
      output.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      index += 1; continue;
    }
    if (/^<details\s*>$/i.test(trimmed)) {
      flushParagraph(); closeList();
      if (choiceDetails) {
        if (!quizGroupOpen) {
          output.push('<div class="interactive-quiz-card" role="group" aria-label="Answer choices">');
          quizGroupOpen = true;
        }
        output.push('<details class="markdown-details quiz-choice-details">');
        insideChoiceDetails = true;
      } else {
        closeQuizGroup();
        output.push('<details class="markdown-details">');
      }
      index += 1; continue;
    }
    if (/^<\/details\s*>$/i.test(trimmed)) {
      flushParagraph(); closeList(); output.push("</details>"); insideChoiceDetails = false; index += 1; continue;
    }
    const summary = trimmed.match(/^<summary>([\s\S]*)<\/summary>$/i);
    if (summary) {
      flushParagraph(); closeList();
      const choice = parseChoiceSummary(summary[1]);
      output.push(choice && insideChoiceDetails
        ? `<summary class="quiz-choice-summary"><span class="mcq-letter" aria-hidden="true">${choice.letter}</span><span>${renderInlineMarkdown(choice.text)}</span></summary>`
        : `<summary>${renderInlineMarkdown(summary[1])}</summary>`);
      index += 1; continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
      flushParagraph(); closeList(); output.push("<hr>"); index += 1; continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      flushParagraph(); closeList();
      const quoted = [];
      while (index < lines.length) {
        const match = lines[index].match(/^\s*>\s?(.*)$/);
        if (!match) break;
        quoted.push(match[1]); index += 1;
      }
      output.push(`<blockquote>${renderMarkdown(quoted.join("\n"))}</blockquote>`);
      continue;
    }
    const unordered = line.match(/^\s*[-+*]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const nextType = ordered ? "ol" : "ul";
      if (listType !== nextType) { closeList(); listType = nextType; output.push(`<${listType}>`); }
      output.push(`<li>${renderInlineMarkdown((ordered || unordered)[1])}</li>`);
      index += 1; continue;
    }
    closeList();
    paragraph.push(line);
    index += 1;
  }
  flushParagraph(); closeList(); closeQuizGroup();
  return output.join("");
}

let activeMermaidTheme = null;

function renderMathExpressions(root = document) {
  if (!window.renderMathInElement) return;
  window.renderMathInElement(root, {
    delimiters: [
      { left: "$$", right: "$$", display: true },
      { left: "\\[", right: "\\]", display: true },
      { left: "\\(", right: "\\)", display: false },
      { left: "$", right: "$", display: false },
    ],
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
}

async function renderMermaidDiagrams(root = document) {
  const shells = [...root.querySelectorAll(".mermaid-shell:not([data-mermaid-ready])")];
  if (!shells.length) return;
  if (!window.mermaid) {
    shells.forEach((shell) => {
      shell.querySelector(".mermaid").hidden = true;
      shell.querySelector(".mermaid-fallback").hidden = false;
    });
    return;
  }
  const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "default";
  if (activeMermaidTheme !== theme) {
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme,
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif',
      flowchart: { curve: "basis", htmlLabels: false, useMaxWidth: true },
    });
    activeMermaidTheme = theme;
  }
  for (const shell of shells) {
    const diagram = shell.querySelector(".mermaid");
    const fallback = shell.querySelector(".mermaid-fallback");
    try {
      await window.mermaid.run({ nodes: [diagram], suppressErrors: true });
      if (!diagram.querySelector("svg")) throw new Error("Mermaid did not produce an SVG");
      shell.dataset.mermaidReady = "true";
    } catch (error) {
      diagram.hidden = true;
      fallback.hidden = false;
      shell.dataset.mermaidReady = "error";
    }
  }
}

function renderMessageContent(text, keyPrefix) {
  const pattern = /\[\[MCQ\]\]\s*([\s\S]*?)\s*\[\[\/MCQ\]\]/g;
  let output = "";
  let cursor = 0;
  let index = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    output += renderMarkdown(text.slice(cursor, match.index));
    const quiz = parseMcq(match[1]);
    if (!quiz) {
      output += escapeHtml(match[0]);
    } else {
      const key = `${keyPrefix}-${index++}`;
      output += `<section class="mcq-card" role="group" aria-label="${escapeHtml(quiz.question)}" data-mcq-key="${escapeHtml(key)}" data-mcq-answer="${quiz.answer}">
        <p class="mcq-question">${escapeHtml(quiz.question)}</p>
        <div class="mcq-options">${quiz.options.map((letter) => `<button type="button" class="mcq-option" data-choice="${letter}" aria-pressed="false"><span class="mcq-letter" aria-hidden="true">${letter}</span><span class="mcq-choice">${escapeHtml(quiz.choices[letter])}</span></button>`).join("")}</div>
        <p class="mcq-feedback" role="status" aria-live="polite" hidden><strong data-mcq-result></strong>${quiz.why ? ` ${escapeHtml(quiz.why)}` : ""}</p>
      </section>`;
    }
    cursor = pattern.lastIndex;
  }
  return output + renderMarkdown(text.slice(cursor));
}

function applyMcqSelection(card, choice) {
  const answer = card.dataset.mcqAnswer;
  card.querySelectorAll(".mcq-option").forEach((button) => {
    button.disabled = true;
    button.setAttribute("aria-pressed", String(button.dataset.choice === choice));
    if (button.dataset.choice === choice) button.classList.add("selected");
    if (button.dataset.choice === answer) button.classList.add("correct");
    if (button.dataset.choice === choice && choice !== answer) button.classList.add("incorrect");
  });
  const feedback = card.querySelector(".mcq-feedback");
  feedback.hidden = false;
  feedback.querySelector("[data-mcq-result]").textContent = choice === answer ? "Correct." : `Not quite—the answer is ${answer}.`;
}

function bindMcqs() {
  document.querySelectorAll("[data-mcq-key]").forEach((card) => {
    const prior = state.mcqAnswers[card.dataset.mcqKey];
    if (prior) applyMcqSelection(card, prior);
    card.querySelectorAll(".mcq-option").forEach((button) => button.addEventListener("click", () => {
      state.mcqAnswers[card.dataset.mcqKey] = button.dataset.choice;
      try { localStorage.setItem("coursepath:mcq-answers", JSON.stringify(state.mcqAnswers)); }
      catch { /* Quiz UI state should not block the lesson. */ }
      applyMcqSelection(card, button.dataset.choice);
    }));
  });
}

function renderThread(chatThread) {
  const provider = chatThread.provider === "claude" ? "Claude Code" : "Codex";
  const liveResponse = String(chatThread.streaming_response || "").trim();
  const status = chatThread.status === "running" ? (liveResponse ? "Responding…" : "Working…") : chatThread.status === "failed" ? "Needs attention" : "Ready";
  const activity = chatThread.activity || `${provider} is working…`;
  const activeStyleCount = Object.values(chatThread.teaching_style?.features || {}).filter(Boolean).length;
  const savedDraft = readDraft(chatThread.id);
  const sameThread = main.dataset.threadId === chatThread.id;
  const priorMessages = sameThread ? el("chatMessages") : null;
  const priorInput = sameThread ? el("chatInput") : null;
  const priorActiveElement = document.activeElement;
  const priorScrollTop = priorMessages?.scrollTop || 0;
  const nearBottom = !priorMessages || priorMessages.scrollHeight - priorMessages.scrollTop - priorMessages.clientHeight < 220;
  const shouldFollow = !priorMessages || nearBottom;
  const priorUi = {
    panelOpen: Boolean(sameThread && el("composerStylePanel") && !el("composerStylePanel").hidden),
    detailsOpen: priorMessages ? [...priorMessages.querySelectorAll("details")].map((details) => details.open) : [],
    codeScrolls: priorMessages ? [...priorMessages.querySelectorAll("pre")].map((pre) => pre.scrollLeft) : [],
    inputFocused: sameThread && priorActiveElement?.id === "chatInput",
    selectionStart: priorInput?.selectionStart ?? savedDraft.length,
    selectionEnd: priorInput?.selectionEnd ?? savedDraft.length,
    renameOpen: Boolean(sameThread && el("threadTitleInput") && !el("threadTitleInput").hidden),
    renameValue: el("threadTitleInput")?.value || chatThread.title,
  };
  main.dataset.threadId = chatThread.id;
  main.innerHTML = `
    <section class="thread-view" id="threadView">
    <header class="thread-heading">
      <div class="thread-title-block">
        <h1 id="threadTitleDisplay">${escapeHtml(chatThread.title)}</h1>
        <input class="thread-title-input" id="threadTitleInput" value="${escapeHtml(chatThread.title)}" maxlength="120" aria-label="Chat title" hidden />
        <p class="subtitle">${provider} · ${status}</p>
      </div>
      <div class="thread-heading-actions">
        <button class="button ghost small" type="button" id="continueOnMobile" ${chatThread.status === "running" ? "disabled" : ""}>Continue on mobile</button>
        <button class="quiet-icon-button" type="button" id="renameThread" aria-label="Rename chat" title="Rename chat">✎</button>
        <button class="button ghost small" type="button" id="archiveThread" ${chatThread.status === "running" ? "disabled" : ""}>${chatThread.archived ? "Restore" : "Archive"}</button>
      </div>
    </header>
    <div class="chat-messages" id="chatMessages">
      ${chatThread.messages.map((message, index) => message.role === "system" ? `<div class="chat-message system">${escapeHtml(message.text)}</div>` : `<article class="chat-message ${message.role}" data-message-index="${index}">
        <div class="message-label">${message.role === "assistant" ? provider : index === 0 ? "Prompt sent" : "You"}</div>
        <div class="message-text">${renderMessageContent(message.text, `${chatThread.id}-${index}`)}</div>
        ${message.role === "assistant" ? `<div class="message-actions"><button class="message-action" type="button" data-copy-message="${index}" aria-label="Copy response">Copy</button></div>` : ""}
      </article>`).join("")}
      ${chatThread.status === "running" && liveResponse ? `<article class="chat-message assistant live-response"><div class="message-label">${provider} · live</div><div class="message-text">${renderMessageContent(liveResponse, `${chatThread.id}-live`)}</div></article>` : ""}
      ${chatThread.status === "running" ? `<div class="thinking"><span></span><span></span><span></span><span class="thinking-label">${escapeHtml(activity)}</span></div>` : ""}
      ${chatThread.error ? `<div class="thread-error" role="alert"><span>${escapeHtml(chatThread.error)}</span><button class="message-action" type="button" id="copyThreadError">Copy error</button></div>` : ""}
    </div>
    <button class="jump-latest" type="button" id="jumpToLatest" hidden>Latest</button>
    <div class="thread-composer-dock">
    <form class="chat-composer" id="chatComposer">
      <div class="composer-style-panel" id="composerStylePanel" role="region" aria-label="Teaching prompt controls" hidden>
        <div class="style-toolbar"><label for="threadStylePreset">Add teaching instructions</label><select id="threadStylePreset" aria-label="Teaching style preset"></select></div>
        <div class="style-checklist" id="threadStyleChips"></div>
        <label class="style-custom-label" for="threadStyleCustom">Anything else?</label>
        <input id="threadStyleCustom" class="style-custom" placeholder="e.g. relate examples to tomato farming" />
        <p class="style-note">Checked options are added to the text below. You can edit it before adding it to your message.</p>
        <label class="prompt-preview-label" for="threadStylePrompt">Text to add to your message</label>
        <textarea class="prompt-preview compact" id="threadStylePrompt" rows="7" spellcheck="true"></textarea>
        <div class="style-actions"><button class="button small primary" type="button" id="insertTeachingPrompt">Add to message</button></div>
      </div>
      <label class="visually-hidden" for="chatInput">Message ${provider}</label>
      <textarea id="chatInput" rows="1" placeholder="${chatThread.status === "running" ? `Write while ${provider} responds…` : "Reply to continue…"}">${escapeHtml(savedDraft)}</textarea>
      <div class="composer-footer">
        <button class="composer-style-toggle" type="button" id="toggleComposerStyle" aria-expanded="false" aria-controls="composerStylePanel">
          <span id="composerStyleLabel">Teaching prompt · ${activeStyleCount} on</span><span aria-hidden="true">⌄</span>
        </button>
        ${chatThread.status === "running" ? `<button class="composer-submit stop" type="button" id="stopResponse" aria-label="Stop response" title="Stop response"><span aria-hidden="true">■</span></button>` : `<button class="composer-submit" type="submit" id="sendMessage" aria-label="Send message" title="Send message (Return)" ${savedDraft.trim() ? "" : "disabled"}><span aria-hidden="true">↑</span></button>`}
      </div>
    </form>
    </div>
    </section>
  `;
  setStyleEditor("thread", chatThread.teaching_style || styleFromPreset());
  el("threadStylePrompt").value = teachingPrompt(chatThread.teaching_style || styleFromPreset());
  bindMcqs();
  const messages = el("chatMessages");
  const jumpToLatest = el("jumpToLatest");
  const updateJumpToLatest = () => {
    const awayFromBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight > 180;
    jumpToLatest.hidden = !awayFromBottom;
    jumpToLatest.textContent = awayFromBottom && chatThread.status === "running" ? "New response" : "Latest";
  };
  if (shouldFollow) messages.scrollTop = messages.scrollHeight;
  else messages.scrollTop = priorScrollTop;
  messages.addEventListener("scroll", updateJumpToLatest, { passive: true });
  jumpToLatest.addEventListener("click", () => {
    messages.scrollTo({ top: messages.scrollHeight, behavior: "smooth" });
    jumpToLatest.hidden = true;
  });

  const savedDisclosures = readDisclosureState(chatThread.id);
  const details = [...messages.querySelectorAll("details")];
  details.forEach((item, index) => {
    item.open = priorMessages ? Boolean(priorUi.detailsOpen[index]) : Boolean(savedDisclosures[index]);
    item.addEventListener("toggle", () => writeDisclosureState(chatThread.id, details.map((detailsItem) => detailsItem.open)));
  });
  [...messages.querySelectorAll("pre")].forEach((pre, index) => { pre.scrollLeft = priorUi.codeScrolls[index] || 0; });

  document.querySelectorAll("[data-copy-message]").forEach((button) => button.addEventListener("click", async () => {
    const text = button.closest(".chat-message")?.querySelector(".message-text")?.innerText || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = "Copy"; }, 1400);
    } catch (error) { toast("Could not copy that response"); }
  }));
  document.querySelectorAll(".code-copy").forEach((button) => button.addEventListener("click", async () => {
    const text = button.closest(".code-block")?.querySelector("pre code")?.textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = "Copy"; }, 1400);
    } catch (error) { toast("Could not copy that code"); }
  }));

  requestAnimationFrame(async () => {
    renderMathExpressions(messages);
    await renderMermaidDiagrams(messages);
    if (shouldFollow) messages.scrollTop = messages.scrollHeight;
    else messages.scrollTop = priorScrollTop;
    updateJumpToLatest();
  });
  const titleDisplay = el("threadTitleDisplay");
  const titleInput = el("threadTitleInput");
  el("continueOnMobile").addEventListener("click", () => {
    openWebHandoff(chatThread.id, chatThread.provider === "claude" ? "claude" : "chatgpt");
  });
  el("copyThreadError")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(chatThread.error);
      toast("Error copied");
    } catch { toast("Could not copy the error"); }
  });
  if (priorUi.renameOpen) {
    titleDisplay.hidden = true;
    titleInput.hidden = false;
    titleInput.value = priorUi.renameValue;
  }
  const finishRename = async (save) => {
    const nextTitle = titleInput.value.trim();
    titleInput.hidden = true;
    titleDisplay.hidden = false;
    if (!save || !nextTitle || nextTitle === chatThread.title) return;
    try {
      await request(`/api/threads/${encodeURIComponent(chatThread.id)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: nextTitle }),
      });
      await loadState();
      toast("Chat renamed");
    } catch (error) { toast(error.message); }
  };
  el("renameThread").addEventListener("click", () => {
    titleDisplay.hidden = true;
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  });
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); finishRename(true); }
    if (event.key === "Escape") { event.preventDefault(); titleInput.value = chatThread.title; finishRename(false); }
  });
  el("archiveThread").addEventListener("click", async () => {
    try {
      await request(`/api/threads/${encodeURIComponent(chatThread.id)}/archive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: !chatThread.archived }),
      });
      await loadState();
      if (!chatThread.archived) navigate("home");
      else render();
      toast(chatThread.archived ? "Chat restored" : "Chat archived");
    } catch (error) { toast(error.message); }
  });
  const panel = el("composerStylePanel");
  const panelToggle = el("toggleComposerStyle");
  const closeStylePanel = (returnFocus = false) => {
    panel.hidden = true;
    panelToggle.setAttribute("aria-expanded", "false");
    if (returnFocus) panelToggle.focus();
  };
  if (priorUi.panelOpen) {
    panel.hidden = false;
    panelToggle.setAttribute("aria-expanded", "true");
  }
  panelToggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    panelToggle.setAttribute("aria-expanded", String(!panel.hidden));
  });
  el("threadView").addEventListener("pointerdown", (event) => {
    if (!panel.hidden && !panel.contains(event.target) && !panelToggle.contains(event.target)) closeStylePanel();
  });
  el("chatComposer").addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      closeStylePanel(true);
    }
  });
  el("insertTeachingPrompt").addEventListener("click", async () => {
    const input = el("chatInput");
    const prompt = el("threadStylePrompt").value.trim();
    if (!prompt) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const leading = before && !before.endsWith("\n\n") ? "\n\n" : "";
    const trailing = after && !after.startsWith("\n\n") ? "\n\n" : "\n\n";
    input.value = `${before}${leading}${prompt}${trailing}${after}`;
    input.focus();
    input.selectionStart = input.selectionEnd = before.length + leading.length + prompt.length + trailing.length;
    writeDraft(chatThread.id, input.value);
    closeStylePanel();
    try {
      await request(`/api/threads/${encodeURIComponent(chatThread.id)}/teaching-style`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ teaching_style: collectStyleEditor("thread") }),
      });
      toast("Teaching instructions added to your message");
    } catch (error) { toast(error.message); }
  });
  el("stopResponse")?.addEventListener("click", async () => {
    const button = el("stopResponse");
    button.disabled = true;
    button.innerHTML = '<span aria-hidden="true">…</span>';
    button.title = "Stopping response";
    try {
      await request(`/api/threads/${encodeURIComponent(chatThread.id)}/stop`, { method: "POST" });
      await loadState();
      toast("Response stopped");
    } catch (error) {
      toast(error.message);
      button.disabled = false;
      button.innerHTML = '<span aria-hidden="true">■</span>';
      button.title = "Stop response";
    }
  });
  el("chatComposer").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (chatThread.status === "running") return;
    const message = el("chatInput").value.trim();
    if (!message) return;
    try {
      await request(`/api/threads/${encodeURIComponent(chatThread.id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, teaching_style: collectStyleEditor("thread") }),
      });
      writeDraft(chatThread.id, "");
      await loadState();
    } catch (error) { toast(error.message); }
  });
  const resizeComposerInput = (input) => {
    input.classList.toggle("is-empty", !input.value.trim());
    input.style.height = "36px";
    if (input.value.trim()) input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  };
  el("chatInput").addEventListener("input", (event) => {
    writeDraft(chatThread.id, event.target.value);
    resizeComposerInput(event.target);
    if (el("sendMessage")) el("sendMessage").disabled = !event.target.value.trim();
  });
  requestAnimationFrame(() => {
    const input = el("chatInput");
    resizeComposerInput(input);
    if (priorUi.inputFocused) {
      input.focus();
      input.setSelectionRange(
        Math.min(priorUi.selectionStart, input.value.length),
        Math.min(priorUi.selectionEnd, input.value.length),
      );
    } else if (priorUi.renameOpen) {
      titleInput.focus();
      titleInput.setSelectionRange(titleInput.value.length, titleInput.value.length);
    }
  });
  el("chatInput").addEventListener("keydown", (event) => {
    if (chatThread.status !== "running" && event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      el("chatComposer").requestSubmit();
    }
  });
}

function render() {
  if (!state.data) { main.innerHTML = `<div class="loading">Loading your learning map…</div>`; return; }
  main.dataset.layout = state.view.type === "paper" ? "paper" : state.view.type === "thread" ? "thread" : "standard";
  if (state.view.type !== "thread") delete main.dataset.threadId;
  renderSidebar();
  document.querySelectorAll("[data-view='home']").forEach((button) => button.classList.toggle("active", state.view.type === "home"));
  if (state.view.type === "course") {
    const course = state.data.courses.find((item) => item.id === state.view.id);
    if (course) return renderCourse(course);
  }
  if (state.view.type === "paper") {
    const paper = state.data.papers.find((item) => item.id === state.view.id);
    if (paper) return renderPaper(paper);
  }
  if (state.view.type === "thread") {
    const chatThread = state.data.threads.find((item) => item.id === state.view.id);
    if (chatThread) return renderThread(chatThread);
  }
  state.view = { type: "home", id: null };
  main.dataset.layout = "standard";
  renderHome();
}

function navigate(type, id = null) {
  state.view = { type, id };
  render();
  main.scrollTo({ top: 0, behavior: "smooth" });
}

let stateLoadInFlight = null;

async function loadState(silent = false) {
  if (stateLoadInFlight) {
    if (silent) return stateLoadInFlight;
    try { await stateLoadInFlight; }
    catch { /* The explicit refresh below gets one clean retry. */ }
  }
  const task = (async () => {
    try {
      const data = await request("/api/state");
      const changeToken = data.revision ?? data.updated_at;
      const changed = changeToken !== state.lastRevision;
      state.data = data;
      state.lastRevision = changeToken;
      el("syncLabel").textContent = `Saved locally ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
      document.querySelector(".sync-indicator")?.classList.remove("reconnecting");
      el("appStatus").textContent = state.offline ? "Coursepath reconnected." : "";
      if (state.offline) toast("Coursepath reconnected");
      state.offline = false;
      if (changed || !silent) {
        render();
        if (handoffDialog.open && state.activeTopic) {
          renderBrowserChatChoices();
          renderTopicProgress();
        }
      }
      return data;
    } catch (error) {
      el("syncLabel").textContent = "Reconnecting…";
      document.querySelector(".sync-indicator")?.classList.add("reconnecting");
      el("appStatus").textContent = "Coursepath is reconnecting to its local service.";
      if (!state.data) {
        main.innerHTML = `<div class="empty-state"><h2>Coursepath could not load</h2><p>${escapeHtml(error.message)}</p></div>`;
      } else if (!state.offline) {
        toast("Local service interrupted. Reconnecting…");
      }
      state.offline = true;
      return null;
    }
  })();
  stateLoadInFlight = task;
  try { return await task; }
  finally { if (stateLoadInFlight === task) stateLoadInFlight = null; }
}

async function prepareStudy(courseId, pages, sectionIds = [], studyContext = null) {
  try {
    const result = await request("/api/sessions/prepare", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ course_id: courseId, pages, include_review: true, section_ids: sectionIds, study_context: studyContext }) });
    const course = state.data.courses.find((item) => item.id === courseId);
    showHandoff(result.prompt, "Study chat ready", {
      title: studyChatTitle(course, result.sections),
      course_id: courseId,
      section_ids: result.sections.map((section) => section.id),
      portable_prompt: result.portable_prompt,
      portable_char_count: result.portable_char_count,
      excerpt_pdf_path: result.excerpt_pdf_path,
      excerpt_pdf_name: result.excerpt_pdf_name,
      excerpt_pdf_url: result.excerpt_pdf_url,
      excerpt_page_count: result.excerpt_page_count,
      excerpt_page_label: result.excerpt_page_label,
      excerpt_error: result.excerpt_error,
    }, {
      topic: BridgeUI.sectionsTopic(courseId, result.sections.map((section) => section.id), state.data.courses),
      title: studyChatTitle(course, result.sections),
      // Paper flowchart launches keep why the section was assigned; ordinary
      // section launches have no study context and send none.
      studyContext: BridgeUI.bridgeStudyContext(studyContext),
    });
    await loadState(true);
  } catch (error) { toast(error.message); }
}

function studyChatTitle(course, sections = []) {
  const code = course?.code || course?.id || "Course";
  const assigned = Array.isArray(sections) ? sections : [];
  const lectureNumbers = assigned.map((section) => {
    const match = String(section?.title || "").match(/^\s*(?:lecture|lec\.?)[\s#-]*(\d+)/i);
    return match ? Number(match[1]) : null;
  });
  if (lectureNumbers.length && lectureNumbers.every(Number.isFinite)) {
    const ordered = [...lectureNumbers].sort((a, b) => a - b);
    const consecutive = ordered.every((value, index) => index === 0 || value === ordered[index - 1] + 1);
    if (ordered.length === 1) return `${code} · Lecture ${ordered[0]}`;
    if (consecutive) return `${code} · Lectures ${ordered[0]}–${ordered[ordered.length - 1]}`;
  }
  const starts = assigned.map((section) => Number(section?.start_page)).filter(Number.isFinite);
  const ends = assigned.map((section) => Number(section?.end_page)).filter(Number.isFinite);
  if (starts.length && ends.length) {
    const start = Math.min(...starts);
    const end = Math.max(...ends);
    return start === end ? `${code} · p${start}` : `${code} · p${start}–${end}`;
  }
  return `${code} study`;
}

function showHandoff(prompt, title = "Ready for Codex", metadata = {}, studyTopic = null) {
  state.activeHandoff = { prompt, basePrompt: prompt, title: metadata.title || title, ...metadata };
  state.activeTopic = studyTopic?.topic ? studyTopic : null;
  state.showArchivedChats = false;
  state.pendingUnlinkId = null;
  el("handoffSubtitle").textContent = "Choose a teaching style, then start the lesson.";
  el("threadPurpose").value = "";
  el("attachChatUrl").value = "";
  el("attachChatDetails").open = false;
  el("handoffChatHistory")?.removeAttribute("open");
  el("handoffPromptDetails")?.removeAttribute("open");
  el("handoffProgress")?.removeAttribute("open");
  el("manualHandoffDetails")?.removeAttribute("open");
  el("handoffOtherOptions")?.removeAttribute("open");
  el("browserChatStatus").textContent = "";
  state.launchTeachingStyle ||= styleFromPreset("my-learning-style");
  el("handoffTitle").textContent = title;
  el("handoffPrompt").value = prompt;
  const attachment = el("handoffAttachment");
  const hasExcerpt = Boolean(metadata.excerpt_pdf_path);
  attachment.hidden = !hasExcerpt;
  el("handoffPdfName").textContent = metadata.excerpt_pdf_name || "Lesson excerpt.pdf";
  el("handoffPdfPages").textContent = metadata.excerpt_page_label || "Assigned pages";
  el("revealHandoffPdf").disabled = !hasExcerpt;
  el("handoffCopyNote").textContent = hasExcerpt
    ? "For a website or mobile chat: copy the prompt, show the lesson PDF in Finder, then drag the PDF into ChatGPT or Claude and paste the prompt."
    : metadata.excerpt_error
      ? `Coursepath could not make the lesson PDF: ${metadata.excerpt_error}`
      : "Copy this prompt to use it outside Coursepath.";
  setStyleEditor("launch", state.launchTeachingStyle);
  const providerPrompt = String(metadata.portable_prompt || prompt).trim();
  const ending = splitPromptTerminator(providerPrompt);
  const depthAwarePrompt = applyLearningDepthGoal(ending.prompt, state.launchTeachingStyle);
  el("launchPromptPreview").value = [
    depthAwarePrompt,
    teachingPrompt(state.launchTeachingStyle, false),
    ending.hasTerminator ? "Start now." : "",
  ].filter(Boolean).join("\n\n");
  renderBrowserChatChoices();
  renderTopicProgress();
  handoffDialog.showModal();
  if (state.activeTopic) loadBridgeStatus();
}

// ---------------------------------------------------------------------------
// Browser extension (Coursepath Bridge): pairing, fresh real chats, and the
// many saved provider conversations a topic can have. Linking chats never
// changes progress; Covered and Mastered stay explicit learner actions.
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "Content-Type": "application/json" };
let pairingCountdownTimer = null;
let pairingPollTimer = null;
let revokeConfirmTimer = null;

function bridgeConversations() {
  return Array.isArray(state.data?.bridge_conversations) ? state.data.bridge_conversations : [];
}

function savedChatLabel(count, className = "") {
  if (!count) return "";
  const text = `${count} saved chat${count === 1 ? "" : "s"}`;
  return className ? `<span class="${className}">${text}</span>` : ` · ${text}`;
}

function readPreferredProvider() {
  try { return BridgeUI.normalizeProvider(localStorage.getItem(BridgeUI.PREFERRED_PROVIDER_KEY)); }
  catch { return "chatgpt"; }
}

function savePreferredProvider(provider) {
  state.preferredProvider = BridgeUI.normalizeProvider(provider);
  try { localStorage.setItem(BridgeUI.PREFERRED_PROVIDER_KEY, state.preferredProvider); }
  catch { /* The preference is a convenience only. */ }
  document.querySelectorAll("[data-preferred-provider]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.preferredProvider === state.preferredProvider));
  });
}

async function loadBridgeStatus() {
  try {
    state.bridge = { ...(await request("/api/bridge/pairing")), available: true };
  } catch (error) {
    state.bridge = { available: false, paired: false, error: error.message };
  }
  renderBridgeSettings();
  if (handoffDialog.open) renderBrowserChatChoices();
  return state.bridge;
}

function renderBridgeSettings() {
  const summary = BridgeUI.pairingSummary(state.bridge);
  const label = el("bridgeStatusLabel");
  const code = state.pairingCode && state.pairingCode.expiresAt > Date.now() ? state.pairingCode : null;
  label.textContent = code && !state.bridge?.paired ? "Waiting for the extension" : summary.label;
  label.classList.toggle("connected", summary.tone === "connected");
  el("bridgeStatusDetail").textContent = summary.detail;
  el("bridgePrivacy").textContent = `Privacy: ${BridgeUI.COPY.privacy}`;
  const canReveal = Boolean(window.webkit?.messageHandlers?.revealBridgeExtension);
  el("revealBridgeExtension").hidden = !canReveal;
  el("bridgeInstallNote").textContent = canReveal ? BridgeUI.COPY.installApp : BridgeUI.COPY.installDev;
  const available = state.bridge?.available !== false;
  el("createPairingCode").disabled = !available;
  el("createPairingCode").textContent = code ? "Create a new code" : state.bridge?.paired ? "Pair a different extension" : "Create pairing code";
  el("revokeBridge").hidden = !state.bridge?.paired;
  el("pairingCodeBox").hidden = !code;
  if (code) {
    el("pairingCode").textContent = code.code;
    const remaining = Math.max(0, Math.round((code.expiresAt - Date.now()) / 1000));
    el("pairingCodeExpiry").textContent = `Enter it on the extension's options page. Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}.`;
  }
  savePreferredProvider(state.preferredProvider);
}

function stopPairingTimers() {
  clearInterval(pairingCountdownTimer);
  clearInterval(pairingPollTimer);
  pairingCountdownTimer = null;
  pairingPollTimer = null;
}

function startPairingTimers() {
  stopPairingTimers();
  if (!state.pairingCode) return;
  pairingCountdownTimer = setInterval(() => {
    if (state.pairingCode && state.pairingCode.expiresAt <= Date.now()) {
      state.pairingCode = null;
      stopPairingTimers();
      el("bridgeSettingsStatus").textContent = "The pairing code expired. Create a new one when you are ready.";
    }
    renderBridgeSettings();
  }, 1000);
  pairingPollTimer = setInterval(async () => {
    const pairedBefore = state.pairingCode?.pairedBefore ?? null;
    await loadBridgeStatus();
    if (state.bridge?.paired && state.bridge.paired_at !== pairedBefore) {
      state.pairingCode = null;
      stopPairingTimers();
      el("bridgeSettingsStatus").textContent = "Browser extension paired. Fresh chats can now be prepared from any study session.";
      renderBridgeSettings();
      toast("Browser extension paired");
    } else if (state.bridge?.available && !state.bridge.code_pending && state.pairingCode) {
      state.pairingCode = null;
      stopPairingTimers();
      el("bridgeSettingsStatus").textContent = "That pairing code is no longer valid. Create a new one.";
      renderBridgeSettings();
    }
  }, 2000);
}

async function createPairingCode() {
  el("createPairingCode").disabled = true;
  el("bridgeSettingsStatus").textContent = "";
  try {
    const result = await request("/api/bridge/pairing/code", { method: "POST", headers: JSON_HEADERS, body: "{}" });
    state.pairingCode = {
      code: result.code,
      expiresAt: Date.now() + Number(result.expires_in || 300) * 1000,
      pairedBefore: state.bridge?.paired_at ?? null,
    };
    renderBridgeSettings();
    startPairingTimers();
  } catch (error) {
    el("bridgeSettingsStatus").textContent = error.message;
  } finally {
    el("createPairingCode").disabled = state.bridge?.available === false;
  }
}

async function cancelPairingCode() {
  try {
    await request("/api/bridge/pairing/code/revoke", { method: "POST", headers: JSON_HEADERS, body: "{}" });
    state.pairingCode = null;
    stopPairingTimers();
    el("bridgeSettingsStatus").textContent = "Pairing code canceled.";
    await loadBridgeStatus();
  } catch (error) { el("bridgeSettingsStatus").textContent = error.message; }
}

async function revokeBridgePairing() {
  const button = el("revokeBridge");
  if (button.dataset.confirming !== "true") {
    button.dataset.confirming = "true";
    button.textContent = "Confirm revoke";
    el("bridgeSettingsStatus").textContent = "Revoking stops the extension immediately. Your saved chat links stay in Coursepath.";
    clearTimeout(revokeConfirmTimer);
    revokeConfirmTimer = setTimeout(() => {
      button.dataset.confirming = "false";
      button.textContent = "Revoke pairing";
    }, 5000);
    return;
  }
  clearTimeout(revokeConfirmTimer);
  button.dataset.confirming = "false";
  button.textContent = "Revoke pairing";
  try {
    await request("/api/bridge/pairing/revoke", { method: "POST", headers: JSON_HEADERS, body: "{}" });
    state.pairingCode = null;
    stopPairingTimers();
    el("bridgeSettingsStatus").textContent = "Pairing revoked. Saved chat links were kept.";
    await loadBridgeStatus();
    toast("Browser extension pairing revoked");
  } catch (error) { el("bridgeSettingsStatus").textContent = error.message; }
}

function renderBrowserChatChoices() {
  const group = el("browserChatGroup");
  const active = state.activeTopic;
  group.hidden = !active;
  if (!active) return;
  const paired = Boolean(state.bridge?.paired);
  const unavailable = state.bridge?.available === false;
  const preferred = state.preferredProvider;
  const conversations = BridgeUI.numberConversations(
    BridgeUI.conversationsForTopic(bridgeConversations(), active.topic, state.data?.courses || []),
  );
  const latest = BridgeUI.latestActiveConversation(conversations);
  const pill = el("bridgeChoiceStatus");
  pill.textContent = paired ? "Recommended" : unavailable ? "Extension unavailable" : state.bridge ? "Extension not paired" : "Checking extension…";
  pill.classList.toggle("ready", paired);
  const pairedNote = active.topic.kind === "concept"
    ? "Coursepath will add the lesson prompt to a new chat. Review it there, then press Send."
    : "Coursepath will add the lesson prompt and PDF to a new chat. Review it there, then press Send.";
  el("browserChatNote").textContent = paired ? pairedNote : unavailable ? BridgeUI.COPY.unavailableNote : BridgeUI.COPY.unpairedNote;
  el("openBridgeSetup").hidden = paired || !state.bridge;
  el("contextGuidance").textContent = BridgeUI.COPY.contextGuidance;
  el("attachChatHelp").textContent = BridgeUI.COPY.attachHelp;
  const freshButtons = [preferred, BridgeUI.otherProvider(preferred)].map((provider) => {
    const label = BridgeUI.providerLabel(provider);
    const title = paired ? `Open a new ${label} chat prepared by Coursepath Bridge` : "Pair the browser extension in Accounts first";
    return `<button class="button provider-button${provider === preferred ? " primary" : ""}" type="button" data-fresh-provider="${provider}" title="${escapeHtml(title)}" ${paired ? "" : "disabled"}>Start fresh in ${label}</button>`;
  });
  const continueButton = latest
    ? `<button class="button provider-button continue-chat-button" type="button" data-open-conversation="${escapeHtml(latest.id)}" title="${escapeHtml(latest.url)}">Continue existing chat: Thread ${latest.number} in ${BridgeUI.providerLabel(latest.provider)}</button>`
    : "";
  el("freshChatActions").innerHTML = freshButtons.join("") + continueButton;
  el("freshChatActions").querySelectorAll("[data-fresh-provider]").forEach((button) => {
    button.addEventListener("click", () => startFreshBrowserChat(button.dataset.freshProvider));
  });
  el("freshChatActions").querySelectorAll("[data-open-conversation]").forEach((button) => {
    button.addEventListener("click", () => openSavedConversation(button.dataset.openConversation));
  });
  renderSavedChats(conversations);
}

function savedChatRow(item) {
  const provider = BridgeUI.providerLabel(item.provider);
  const confirming = state.pendingUnlinkId === item.id;
  const source = item.source === "auto" ? "Started from Coursepath" : "Attached by link";
  return `<li class="saved-chat-row${item.archived ? " archived" : ""}">
    <span class="saved-chat-number" aria-hidden="true">${item.number}</span>
    <div class="saved-chat-body">
      <strong>Thread ${item.number} · ${escapeHtml(provider)}</strong>
      <span class="saved-chat-title">${escapeHtml(item.title || "Untitled chat")}</span>
      ${item.purpose ? `<span class="saved-chat-purpose">${escapeHtml(item.purpose)}</span>` : ""}
      <small>Created ${escapeHtml(BridgeUI.formatDate(item.created_at))} · Last opened ${escapeHtml(BridgeUI.formatWhen(item.last_opened_at || item.created_at))} · ${source}${item.archived ? " · Archived" : ""}</small>
    </div>
    <div class="saved-chat-actions">
      <button class="button small" type="button" data-open-conversation="${escapeHtml(item.id)}" aria-label="Open Thread ${item.number} in ${escapeHtml(provider)}">Open</button>
      <button class="button small ghost" type="button" data-archive-conversation="${escapeHtml(item.id)}" data-archive-value="${item.archived ? "false" : "true"}">${item.archived ? "Unarchive" : "Archive"}</button>
      <button class="button small ${confirming ? "danger" : "ghost"}" type="button" data-unlink-conversation="${escapeHtml(item.id)}" title="${escapeHtml(BridgeUI.COPY.unlinkHelp)}">${confirming ? "Confirm unlink" : "Unlink wrong chat"}</button>
    </div>
  </li>`;
}

function renderSavedChats(numbered = null) {
  const container = el("savedChatList");
  if (!state.activeTopic) { container.innerHTML = ""; return; }
  const conversations = numbered || BridgeUI.numberConversations(
    BridgeUI.conversationsForTopic(bridgeConversations(), state.activeTopic.topic, state.data?.courses || []),
  );
  const active = conversations.filter((item) => !item.archived);
  const archived = conversations.filter((item) => item.archived);
  const visible = state.showArchivedChats ? conversations : active;
  const counts = [`${active.length} active`, archived.length ? `${archived.length} archived` : ""].filter(Boolean).join(" · ");
  const empty = archived.length && !active.length
    ? "Every saved chat for this topic is archived."
    : "No real chats are saved for this topic yet. Start a fresh one, or attach a link below.";
  container.innerHTML = `
    <div class="saved-chat-heading"><strong>Saved chats for this topic</strong><span>${conversations.length ? counts : ""}</span></div>
    ${visible.length ? `<ol class="saved-chat-rows">${visible.map(savedChatRow).join("")}</ol>` : `<p class="saved-chat-empty">${empty}</p>`}
    ${conversations.length ? `<p class="saved-chat-note">${escapeHtml(BridgeUI.COPY.multiThread)}</p>` : ""}
    ${archived.length ? `<button class="text-button" type="button" id="toggleArchivedChats">${state.showArchivedChats ? "Hide archived chats" : `Show archived chats (${archived.length})`}</button>` : ""}
  `;
  container.querySelectorAll("[data-open-conversation]").forEach((button) => {
    button.addEventListener("click", () => openSavedConversation(button.dataset.openConversation));
  });
  container.querySelectorAll("[data-archive-conversation]").forEach((button) => {
    button.addEventListener("click", () => archiveSavedConversation(button.dataset.archiveConversation, button.dataset.archiveValue === "true"));
  });
  container.querySelectorAll("[data-unlink-conversation]").forEach((button) => {
    button.addEventListener("click", () => unlinkSavedConversation(button.dataset.unlinkConversation));
  });
  el("toggleArchivedChats")?.addEventListener("click", () => {
    state.showArchivedChats = !state.showArchivedChats;
    renderSavedChats();
  });
}

function setBrowserChatStatus(message) {
  el("browserChatStatus").textContent = message;
}

async function refreshAfterBridgeChange() {
  state.pendingUnlinkId = null;
  await loadState();
  if (handoffDialog.open) {
    renderBrowserChatChoices();
    renderTopicProgress();
  }
}

async function startFreshBrowserChat(provider) {
  const active = state.activeTopic;
  if (!active) return;
  if (!state.bridge?.paired) {
    setBrowserChatStatus(BridgeUI.COPY.unpairedNote);
    return;
  }
  savePreferredProvider(provider);
  state.launchTeachingStyle = collectStyleEditor("launch");
  const buttons = [...el("freshChatActions").querySelectorAll("button")];
  buttons.forEach((button) => { button.disabled = true; });
  setBrowserChatStatus(`Preparing a fresh ${BridgeUI.providerLabel(provider)} chat…`);
  try {
    const payload = BridgeUI.launchPayload({
      provider,
      topic: active.topic,
      title: active.title,
      purpose: el("threadPurpose").value,
      prompt: el("launchPromptPreview").value,
      teachingStyle: state.launchTeachingStyle,
      includeReview: true,
      reason: active.reason,
      studyContext: active.studyContext,
    });
    const result = await request("/api/bridge/launches", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(payload) });
    openExternalUrl(BridgeUI.newChatUrl(provider));
    el("threadPurpose").value = "";
    setBrowserChatStatus(BridgeUI.launchSentMessage(provider, Boolean(result.launch?.has_pdf)));
    toast(`Fresh ${BridgeUI.providerLabel(provider)} chat sent to the extension`);
  } catch (error) {
    setBrowserChatStatus(error.message);
  } finally {
    renderBrowserChatChoices();
  }
}

function findSavedConversation(conversationId) {
  return bridgeConversations().find((item) => item.id === conversationId) || null;
}

async function openSavedConversation(conversationId) {
  const conversation = findSavedConversation(conversationId);
  if (!conversation) return setBrowserChatStatus("That saved chat is no longer linked.");
  openExternalUrl(conversation.url);
  setBrowserChatStatus(`Opened ${BridgeUI.providerLabel(conversation.provider)} in your browser.`);
  try {
    await request(`/api/bridge/conversations/${encodeURIComponent(conversationId)}`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ opened: true }),
    });
    await refreshAfterBridgeChange();
  } catch (error) { setBrowserChatStatus(error.message); }
}

async function archiveSavedConversation(conversationId, archived) {
  try {
    await request(`/api/bridge/conversations/${encodeURIComponent(conversationId)}`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ archived }),
    });
    setBrowserChatStatus(archived ? "Chat archived. It stays linked and can be unarchived." : "Chat unarchived.");
    await refreshAfterBridgeChange();
  } catch (error) { setBrowserChatStatus(error.message); }
}

async function unlinkSavedConversation(conversationId) {
  if (state.pendingUnlinkId !== conversationId) {
    state.pendingUnlinkId = conversationId;
    setBrowserChatStatus(BridgeUI.COPY.unlinkHelp);
    renderSavedChats();
    return;
  }
  state.pendingUnlinkId = null;
  try {
    await request(`/api/bridge/conversations/${encodeURIComponent(conversationId)}/unlink`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    setBrowserChatStatus("Chat unlinked from this topic. It is still in your provider history.");
    await refreshAfterBridgeChange();
  } catch (error) { setBrowserChatStatus(error.message); }
}

async function attachConversationLink() {
  const active = state.activeTopic;
  if (!active) return;
  const button = el("attachChatButton");
  button.disabled = true;
  try {
    const payload = BridgeUI.conversationPayload({
      topic: active.topic,
      url: el("attachChatUrl").value,
      purpose: el("threadPurpose").value,
    });
    const result = await request("/api/bridge/conversations", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(payload) });
    const label = BridgeUI.providerLabel(result.conversation?.provider);
    if (result.conversation?.provider) savePreferredProvider(result.conversation.provider);
    el("attachChatUrl").value = "";
    el("threadPurpose").value = "";
    setBrowserChatStatus(result.created
      ? `Attached as a new ${label} thread for this topic.`
      : `That ${label} chat was already attached to this topic. It is marked as opened now.`);
    await refreshAfterBridgeChange();
  } catch (error) {
    setBrowserChatStatus(error.message);
  } finally {
    button.disabled = false;
  }
}

function topicSections(topic) {
  if (topic?.kind !== "sections") return { course: null, sections: [] };
  const course = state.data?.courses.find((item) => item.id === topic.course_id) || null;
  const wanted = new Set(topic.section_ids || []);
  return { course, sections: course ? course.sections.filter((section) => wanted.has(section.id)) : [] };
}

function renderTopicProgress() {
  const box = el("handoffProgress");
  const topic = state.activeTopic?.topic;
  box.hidden = !topic;
  if (!topic) { box.innerHTML = ""; return; }
  if (topic.kind !== "sections") {
    box.innerHTML = `<summary>Progress</summary><p class="study-choice-note">${escapeHtml(BridgeUI.COPY.conceptProgress)}</p>`;
    return;
  }
  const { sections } = topicSections(topic);
  const needsCovered = sections.filter((section) => section.status === "unstarted" || section.status === "studying");
  const needsMastered = sections.filter((section) => section.status !== "mastered");
  const confirmed = el("masteryConfirm")?.checked && needsMastered.length > 0;
  box.innerHTML = `
    <summary>Progress</summary>
    <ul class="topic-progress-list">${sections.map((section) => `<li><span class="status-block ${section.status}" aria-hidden="true"></span><span>${escapeHtml(section.title)}</span><b class="path-status ${section.status}">${escapeHtml(statusLabel(section.status))}</b></li>`).join("")}</ul>
    <p class="study-choice-note">${escapeHtml(BridgeUI.COPY.masteryRule)}</p>
    <label class="mastery-confirm"><input type="checkbox" id="masteryConfirm" ${confirmed ? "checked" : ""} ${needsMastered.length ? "" : "disabled"} /> I demonstrated understanding by answering substantive retrieval or application questions correctly.</label>
    <div class="progress-actions">
      <button class="button small" type="button" id="markTopicCovered" ${needsCovered.length ? "" : "disabled"}>Mark skimmed</button>
      <button class="button small" type="button" id="markTopicMastered" ${confirmed ? "" : "disabled"}>Mark done</button>
    </div>
  `;
  el("masteryConfirm").addEventListener("change", (event) => {
    el("markTopicMastered").disabled = !event.target.checked || !needsMastered.length;
  });
  el("markTopicCovered").addEventListener("click", () => setTopicStatus("covered"));
  el("markTopicMastered").addEventListener("click", () => {
    if (!el("masteryConfirm").checked) return;
    setTopicStatus("mastered");
  });
}

async function setTopicStatus(status) {
  const topic = state.activeTopic?.topic;
  const { course, sections } = topicSections(topic);
  if (!course) return;
  // Never downgrade from this dialog: Covered skips mastered sections.
  const targets = status === "covered"
    ? sections.filter((section) => section.status === "unstarted" || section.status === "studying")
    : sections.filter((section) => section.status !== "mastered");
  if (!targets.length) return;
  try {
    for (const section of targets) {
      await request(`/api/courses/${encodeURIComponent(course.id)}/sections/${encodeURIComponent(section.id)}`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ status }),
      });
    }
    await refreshAfterBridgeChange();
    toast(status === "mastered" ? "Marked done" : "Marked skimmed");
  } catch (error) { toast(error.message); }
}

function selectedWebTarget() {
  return document.querySelector("[data-web-target][aria-pressed='true']")?.dataset.webTarget || "chatgpt";
}

function updateWebHandoffControls(target, result = state.webHandoff) {
  document.querySelectorAll("[data-web-target]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.webTarget === target));
  });
  const label = target === "claude" ? "Claude" : "ChatGPT";
  el("openWebHandoff").textContent = `Copy and open ${label}`;
  el("webHandoffCount").textContent = result ? `${result.char_count.toLocaleString()} characters` : "";
  el("webHandoffTruncatedWarning").hidden = !result?.truncated;
  el("webHandoffLengthWarning").hidden = true;
}

async function prepareWebHandoff(threadId, target) {
  state.webHandoff = { ...(state.webHandoff || {}), threadId, target, failed: false };
  el("webHandoffStatus").textContent = `Preparing ${target === "claude" ? "Claude" : "ChatGPT"} handoff…`;
  el("openWebHandoff").disabled = true;
  el("copyWebHandoff").disabled = true;
  try {
    const result = await request(`/api/threads/${encodeURIComponent(threadId)}/web-handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    });
    state.webHandoff = { ...result, threadId };
    el("webHandoffPrompt").value = result.prompt;
    el("webHandoffStatus").textContent = "Review the prompt, then open the provider and press Send there.";
    updateWebHandoffControls(target, result);
    el("importMobileCheckpoint").hidden = !result.checkpoint_available;
    el("webHandoffCheckpointNote").textContent = result.checkpoint_available
      ? "Coursepath cannot see later replies from the website automatically. Ask the web chat for a Coursepath checkpoint when you finish."
      : "This standalone lesson does not change tracked course progress, so there is no checkpoint to import.";
    el("openWebHandoff").disabled = false;
    el("copyWebHandoff").disabled = false;
  } catch (error) {
    state.webHandoff = { ...(state.webHandoff || {}), threadId, target, failed: true };
    el("webHandoffStatus").textContent = error.message;
    el("openWebHandoff").textContent = "Try again";
    el("openWebHandoff").disabled = false;
  }
}

function openWebHandoff(threadId, target = "chatgpt") {
  state.webHandoff = { threadId, target };
  el("webHandoffPrompt").value = "";
  updateWebHandoffControls(target, null);
  webHandoffDialog.showModal();
  prepareWebHandoff(threadId, target);
}

function externalHandoffUrl(target, prompt) {
  const encoded = encodeURIComponent(prompt);
  return target === "claude"
    ? "https://claude.ai/new"
    : `https://chatgpt.com/?prompt=${encoded}`;
}

function openExternalUrl(url) {
  if (window.webkit?.messageHandlers?.openExternal) {
    window.webkit.messageHandlers.openExternal.postMessage(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function openCheckpointImport(threadId) {
  state.checkpointPreview = null;
  state.webHandoff = { ...(state.webHandoff || {}), threadId };
  el("checkpointInput").value = "";
  el("checkpointPreview").hidden = true;
  el("checkpointPreview").innerHTML = "";
  el("checkpointStatus").textContent = "";
  el("applyCheckpoint").disabled = true;
  checkpointDialog.showModal();
  requestAnimationFrame(() => el("checkpointInput").focus());
}

function renderCheckpointPreview(checkpoint) {
  const rows = checkpoint.sections.map((section) => `<div class="checkpoint-section-row">
    <div><strong>${escapeHtml(section.title)}</strong><span>${escapeHtml(section.id)}</span>${section.mastery_evidence ? `<p>${escapeHtml(section.mastery_evidence)}</p>` : ""}</div>
    <div class="checkpoint-status-change"><span>${escapeHtml(statusLabel(section.current_status))}</span><b aria-hidden="true">→</b><strong class="${escapeHtml(section.next_status)}">${escapeHtml(statusLabel(section.next_status))}</strong></div>
  </div>`).join("");
  el("checkpointPreview").innerHTML = `<div class="checkpoint-summary"><strong>${escapeHtml(checkpoint.course_code)} checkpoint</strong><p>${escapeHtml(checkpoint.summary)}</p></div>${rows || `<p class="form-note">This checkpoint does not change any section status.</p>`}`;
  el("checkpointPreview").hidden = false;
}

async function reviewMobileCheckpoint() {
  const threadId = state.webHandoff?.threadId;
  const checkpoint = el("checkpointInput").value.trim();
  if (!threadId || !checkpoint) {
    el("checkpointStatus").textContent = "Paste a Coursepath checkpoint first.";
    return;
  }
  el("reviewCheckpoint").disabled = true;
  el("applyCheckpoint").disabled = true;
  try {
    const result = await request(`/api/threads/${encodeURIComponent(threadId)}/mobile-checkpoint/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkpoint }),
    });
    state.checkpointPreview = { threadId, checkpoint, parsed: result.checkpoint };
    renderCheckpointPreview(result.checkpoint);
    el("checkpointStatus").textContent = "Review these changes carefully before applying them.";
    el("applyCheckpoint").disabled = false;
  } catch (error) {
    state.checkpointPreview = null;
    el("checkpointPreview").hidden = true;
    el("checkpointStatus").textContent = error.message;
  } finally {
    el("reviewCheckpoint").disabled = false;
  }
}

async function applyMobileCheckpoint() {
  const preview = state.checkpointPreview;
  if (!preview) return;
  el("applyCheckpoint").disabled = true;
  try {
    await request(`/api/threads/${encodeURIComponent(preview.threadId)}/mobile-checkpoint/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkpoint: preview.checkpoint, confirmed: true }),
    });
    checkpointDialog.close();
    webHandoffDialog.close();
    state.checkpointPreview = null;
    await loadState();
    toast("Mobile progress imported");
  } catch (error) {
    el("checkpointStatus").textContent = error.message;
    el("applyCheckpoint").disabled = false;
  }
}

function openImportDialog(dialog, form, status) {
  form.reset();
  status.textContent = "";
  dialog.showModal();
}

el("importCourseButton").addEventListener("click", () => openImportDialog(courseDialog, el("courseForm"), el("courseFormStatus")));
el("importPaperButton").addEventListener("click", () => openImportDialog(paperDialog, el("paperForm"), el("paperFormStatus")));
async function openAccounts() {
  el("bridgeSettingsStatus").textContent = "";
  renderBridgeSettings();
  accountsDialog.showModal();
  await loadBridgeStatus();
  if (state.pairingCode && state.pairingCode.expiresAt > Date.now()) startPairingTimers();
}
el("accountsButton").addEventListener("click", openAccounts);
accountsDialog.addEventListener("close", () => {
  stopPairingTimers();
  if (handoffDialog.open) loadBridgeStatus();
});
el("createPairingCode").addEventListener("click", createPairingCode);
el("cancelPairingCode").addEventListener("click", cancelPairingCode);
el("revokeBridge").addEventListener("click", revokeBridgePairing);
el("copyPairingCode").addEventListener("click", async () => {
  if (!state.pairingCode) return;
  try {
    await navigator.clipboard.writeText(state.pairingCode.code);
    toast("Pairing code copied");
  } catch { toast("Could not copy the code. Type it into the extension instead."); }
});
document.querySelectorAll("[data-preferred-provider]").forEach((button) => button.addEventListener("click", () => {
  savePreferredProvider(button.dataset.preferredProvider);
  if (handoffDialog.open) renderBrowserChatChoices();
  toast(`${BridgeUI.providerLabel(state.preferredProvider)} is now your preferred chat provider`);
}));
el("openBridgeSetup").addEventListener("click", openAccounts);
el("attachChatButton").addEventListener("click", attachConversationLink);
el("attachChatUrl").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); attachConversationLink(); }
});
handoffDialog.addEventListener("close", () => { state.pendingUnlinkId = null; });
async function openStorageSettings() {
  try {
    const storage = await request("/api/storage");
    el("stateDirectory").textContent = storage.state_directory;
    el("materialsDirectory").textContent = storage.materials_directory;
    storageDialog.showModal();
  } catch (error) { toast(error.message); }
}
window.coursepathOpenStorageSettings = openStorageSettings;
el("settingsButton").addEventListener("click", openStorageSettings);
document.querySelectorAll("[data-choose-storage]").forEach((button) => button.addEventListener("click", () => {
  if (!window.webkit?.messageHandlers?.storageLocation) {
    toast("Folder selection is available in the Coursepath Mac app");
    return;
  }
  storageDialog.close();
  window.webkit.messageHandlers.storageLocation.postMessage(button.dataset.chooseStorage);
}));
document.querySelectorAll("[data-view='home']").forEach((button) => button.addEventListener("click", () => navigate("home")));
el("closeHandoff").addEventListener("click", () => handoffDialog.close());
el("closeHandoffSecondary").addEventListener("click", () => handoffDialog.close());
document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => el(button.dataset.closeDialog).close()));
document.querySelectorAll("[data-web-target]").forEach((button) => button.addEventListener("click", () => {
  if (!state.webHandoff) return;
  state.webHandoff.target = button.dataset.webTarget;
  updateWebHandoffControls(button.dataset.webTarget, {
    ...state.webHandoff,
    char_count: el("webHandoffPrompt").value.length,
  });
}));
el("webHandoffPrompt").addEventListener("input", (event) => {
  el("webHandoffCount").textContent = `${event.target.value.length.toLocaleString()} characters`;
  el("webHandoffLengthWarning").hidden = encodeURIComponent(event.target.value).length <= 13_000;
});
el("importMobileCheckpoint").addEventListener("click", () => {
  const threadId = state.webHandoff?.threadId;
  if (!threadId) return;
  webHandoffDialog.close();
  openCheckpointImport(threadId);
});
el("reviewCheckpoint").addEventListener("click", reviewMobileCheckpoint);
el("applyCheckpoint").addEventListener("click", applyMobileCheckpoint);
el("checkpointInput").addEventListener("input", () => {
  state.checkpointPreview = null;
  el("checkpointPreview").hidden = true;
  el("applyCheckpoint").disabled = true;
  el("checkpointStatus").textContent = "";
});
el("copyWebHandoff").addEventListener("click", async () => {
  const prompt = el("webHandoffPrompt").value.trim();
  if (!prompt) return;
  try {
    await navigator.clipboard.writeText(prompt);
    toast("Mobile handoff copied");
  } catch { toast("Could not copy the handoff"); }
});
el("openWebHandoff").addEventListener("click", async () => {
  if (state.webHandoff?.failed) {
    prepareWebHandoff(state.webHandoff.threadId, selectedWebTarget());
    return;
  }
  const prompt = el("webHandoffPrompt").value.trim();
  if (!prompt) return;
  const target = selectedWebTarget();
  let copied = false;
  try {
    await navigator.clipboard.writeText(prompt);
    copied = true;
  } catch { /* The editable prompt remains available for manual copying. */ }
  openExternalUrl(externalHandoffUrl(target, prompt));
  el("webHandoffStatus").textContent = copied
    ? `Prompt copied. Press Send in ${target === "claude" ? "Claude" : "ChatGPT"} to create the mobile-synced chat.`
    : `Opened ${target === "claude" ? "Claude" : "ChatGPT"}, but copying failed. Copy the prompt manually from the box.`;
});
el("copyHandoff").addEventListener("click", async () => {
  const visiblePrompt = el("launchPromptPreview").value.trim();
  await navigator.clipboard.writeText(visiblePrompt);
  el("copyHandoff").textContent = "Copied";
  toast(state.activeHandoff?.portable_prompt
    ? "Prompt copied — attach the lesson PDF in the website chat"
    : "Full visible prompt copied");
  setTimeout(() => { el("copyHandoff").textContent = "Copy prompt"; }, 1800);
});
el("revealHandoffPdf").addEventListener("click", () => {
  const path = state.activeHandoff?.excerpt_pdf_path;
  if (!path) return;
  if (window.webkit?.messageHandlers?.revealFile) {
    window.webkit.messageHandlers.revealFile.postMessage(path);
  } else if (state.activeHandoff?.excerpt_pdf_url) {
    window.open(state.activeHandoff.excerpt_pdf_url, "_blank");
  }
});
el("revealBridgeExtension").addEventListener("click", () => {
  // The native app copies its bundled, test-free extension to a stable folder
  // and selects it in Finder, ready for Load unpacked.
  if (!window.webkit?.messageHandlers?.revealBridgeExtension) return;
  window.webkit.messageHandlers.revealBridgeExtension.postMessage("reveal");
  el("bridgeSettingsStatus").textContent = "Showing the Coursepath Bridge folder in Finder. Select it in Load unpacked.";
});

function preferredTheme() {
  const saved = localStorage.getItem("coursepath-theme");
  if (saved === "light" || saved === "dark") return saved;
  const hour = new Date().getHours();
  return hour >= 18 || hour < 6 ? "dark" : "light";
}

function applyTheme(theme, persist = false) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  window.webkit?.messageHandlers?.theme?.postMessage(theme);
  const dark = theme === "dark";
  el("themeToggle").setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
  el("themeToggle").title = dark ? "Switch to light mode" : "Switch to dark mode";
  document.querySelector('meta[name="theme-color"]').content = dark ? "#171918" : "#f7f7f5";
  if (persist) localStorage.setItem("coursepath-theme", theme);
}

applyTheme(preferredTheme());
el("themeToggle").addEventListener("click", () => {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
  if (state.data) render();
});

el("courseForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = el("courseFile").files[0];
  if (!file) return;
  const submit = event.submitter;
  submit.disabled = true;
  el("courseFormStatus").textContent = "Indexing pages locally… larger readers can take a moment.";
  try {
    const query = new URLSearchParams({ code: el("courseCode").value, name: el("courseName").value, chunk_size: el("chunkSize").value });
    const result = await request(`/api/courses/import?${query}`, { method: "POST", headers: { "Content-Type": "application/pdf", "X-Filename": file.name }, body: file });
    courseDialog.close();
    event.target.reset();
    await loadState();
    navigate("course", result.course.id);
    toast(`${result.course.code} imported`);
  } catch (error) { el("courseFormStatus").textContent = error.message; }
  finally { submit.disabled = false; }
});

el("paperForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = el("paperFile").files[0];
  if (!file) return;
  const submit = event.submitter;
  submit.disabled = true;
  el("paperFormStatus").textContent = "Preparing a page-addressable paper handoff…";
  try {
    const query = new URLSearchParams({ title: el("paperTitle").value });
    const result = await request(`/api/papers/import?${query}`, { method: "POST", headers: { "Content-Type": "application/pdf", "X-Filename": file.name }, body: file });
    paperDialog.close();
    event.target.reset();
    await loadState();
    navigate("paper", result.paper.id);
    showHandoff(result.prompt, "Paper-analysis chat ready", { title: el("paperTitle").value || result.paper.title, paper_id: result.paper.id });
  } catch (error) { el("paperFormStatus").textContent = error.message; }
  finally { submit.disabled = false; }
});

initializeSidebarResizer();
initializeSidebarCollapse();
initializeLearningPaneZoom();
state.preferredProvider = readPreferredProvider();
loadState();
loadBridgeStatus();
setInterval(() => loadState(true), 2000);
