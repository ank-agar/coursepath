// Pure helpers for the Coursepath app's browser-extension (bridge) UI.
//
// Loaded by index.html before app.js and required directly by the Node-based
// contract tests. Nothing here touches the DOM, the network, or storage.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathBridgeUI = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PROVIDERS = Object.freeze({
    chatgpt: Object.freeze({ id: "chatgpt", label: "ChatGPT", newChatUrl: "https://chatgpt.com/" }),
    claude: Object.freeze({ id: "claude", label: "Claude", newChatUrl: "https://claude.ai/new" }),
  });

  const PREFERRED_PROVIDER_KEY = "coursepath:preferred-browser-provider";

  const COPY = Object.freeze({
    contextGuidance:
      "Start a fresh thread for a new substantial section, or when a chat has grown long: long chats get slower, " +
      "lose track of early material, and use more of your plan. Continue a saved thread when you are still working " +
      "on the same idea. Coursepath never reads your provider messages, so it cannot tell how long a chat is.",
    multiThread:
      "A topic can have any number of saved chats. None of them owns the topic, and linking or unlinking a chat never changes your progress.",
    unlinkHelp:
      "Removes this link from Coursepath only. The conversation stays in your provider history.",
    attachHelp:
      "Paste the conversation's own address, such as https://chatgpt.com/c/… or https://claude.ai/chat/…. " +
      "Public share links are not accepted. A chat started on your phone syncs to your account, so you can open it " +
      "on this Mac and copy the address bar, or use Save current chat in the extension.",
    pairedNote:
      "Opens a new chat tab in your browser, which the extension picks up to attach the lesson PDF and fill in this " +
      "teaching style. Attaching uploads the PDF to the provider before you press Send. Coursepath never presses " +
      "Send: review the message there, then send it. Once sent, the chat appears in your provider history and on your phone.",
    pairedConceptNote:
      "Opens a new chat tab in your browser, which the extension picks up to fill in this topic and teaching style " +
      "(standalone topics have no course PDF). Coursepath never presses Send: review the message there, then send it. " +
      "Once sent, the chat appears in your provider history and on your phone.",
    unpairedNote:
      "Pair the Coursepath Bridge extension to have fresh ChatGPT and Claude chats prepared for you. Until then, " +
      "use Copy prompt and Show in Finder below, then attach the chat link here.",
    unavailableNote:
      "Coursepath could not reach its browser-extension service. Contained chats and Copy prompt still work.",
    privacy:
      "The extension talks only to Coursepath on this Mac (127.0.0.1). On chatgpt.com and claude.ai it reads the page " +
      "address, the page title, the message box, and attachment indicators so it can attach the PDF and fill in the " +
      "prompt. Attaching the PDF uploads it to ChatGPT or Claude right away, before you press Send, as a manual " +
      "attachment would. It never reads your conversation messages, never presses Send, and sends no analytics. " +
      "Coursepath stores only a hash of its access token, and revoking pairing turns it off immediately.",
    masteryRule:
      "Preparing or starting a chat changes no progress. A still-unstarted section moves to in progress only after you " +
      "send the prepared prompt and the extension successfully links that real provider conversation; attaching a chat " +
      "link by hand, including one from your phone, changes nothing. Mark a section covered once you have been taught or read it. " +
      "Mark it mastered only after you answer substantive retrieval or application questions correctly; " +
      "Coursepath never infers mastery from a chat.",
    conceptProgress:
      "This topic is not a tracked course section, so there is no course progress to record. Starting or linking chats never changes progress.",
    installApp:
      "Choose Reveal extension folder below, then in Chrome or Brave open chrome://extensions (or brave://extensions), " +
      "turn on Developer mode, choose Load unpacked, and select the revealed Coursepath Bridge folder.",
    installDev:
      "Running outside the Mac app: choose Load unpacked and select the extension folder of your Coursepath checkout, " +
      "or run macos/build_app.sh and use outputs/Coursepath Bridge.",
  });

  function normalizeProvider(value) {
    return value === "claude" ? "claude" : "chatgpt";
  }

  function otherProvider(value) {
    return normalizeProvider(value) === "claude" ? "chatgpt" : "claude";
  }

  function providerLabel(value) {
    return PROVIDERS[value] ? PROVIDERS[value].label : "Chat";
  }

  function newChatUrl(provider) {
    return PROVIDERS[normalizeProvider(provider)].newChatUrl;
  }

  /** Mirror of tracker.normalize_heading, used for concept topic keys. */
  function normalizeHeading(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function cleanConcept(value) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, 300);
  }

  /** A sections topic with ids in course order, matching tracker.normalize_bridge_topic. */
  function sectionsTopic(courseId, sectionIds, courses) {
    const wanted = new Set((sectionIds || []).map(String));
    const course = (courses || []).find((item) => item.id === courseId);
    const ordered = course
      ? course.sections.map((section) => String(section.id)).filter((id) => wanted.has(id))
      : [...wanted];
    return { kind: "sections", course_id: String(courseId), section_ids: ordered };
  }

  function conceptTopic(paperId, concept) {
    return { kind: "concept", paper_id: paperId ? String(paperId) : null, concept: cleanConcept(concept) };
  }

  function topicKey(topic, courses) {
    if (!topic) return "";
    if (topic.kind === "sections") {
      const normalized = sectionsTopic(topic.course_id, topic.section_ids, courses);
      return `sections:${normalized.course_id}:${normalized.section_ids.join(",")}`;
    }
    if (topic.kind === "thread") return `thread:${topic.thread_id}`;
    if (topic.kind === "concept") return `concept:${topic.paper_id || ""}:${normalizeHeading(cleanConcept(topic.concept))}`;
    return "";
  }

  function conversationsForTopic(conversations, topic, courses) {
    const key = topicKey(topic, courses);
    if (!key) return [];
    return (conversations || []).filter((item) => item && item.topic_key === key);
  }

  function timeValue(iso) {
    const value = Date.parse(iso || "");
    return Number.isFinite(value) ? value : 0;
  }

  /**
   * Number conversations by creation order (Thread 1 is the oldest), so numbers
   * stay stable when an older thread is reopened or archived. Returns active
   * threads most-recently-opened first, followed by archived ones.
   */
  function numberConversations(conversations) {
    const ordered = [...(conversations || [])].sort(
      (left, right) =>
        timeValue(left.created_at) - timeValue(right.created_at) || String(left.id).localeCompare(String(right.id)),
    );
    const numbered = ordered.map((item, index) => ({
      ...item,
      number: index + 1,
      label: `Thread ${index + 1} · ${providerLabel(item.provider)}`,
    }));
    const recency = (left, right) =>
      timeValue(right.last_opened_at || right.created_at) - timeValue(left.last_opened_at || left.created_at) ||
      right.number - left.number;
    return [
      ...numbered.filter((item) => !item.archived).sort(recency),
      ...numbered.filter((item) => item.archived).sort(recency),
    ];
  }

  function latestActiveConversation(numbered) {
    return (numbered || []).find((item) => !item.archived) || null;
  }

  function savedChatCountForTopic(conversations, topic, courses) {
    return conversationsForTopic(conversations, topic, courses).filter((item) => !item.archived).length;
  }

  /**
   * Active saved chats for exactly this one section (topic key match), so the
   * course map count always equals the list the section's study dialog shows.
   * A chat saved for a multi-section group is counted under that group only.
   */
  function savedChatCountForSection(conversations, courseId, sectionId, courses) {
    return savedChatCountForTopic(conversations, sectionsTopic(courseId, [sectionId], courses), courses);
  }

  function clipText(value, limit) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, limit);
  }

  /**
   * The paper context for a course-section launch from a prerequisite
   * flowchart node: exactly the fields tracker.validate_bridge_study_context
   * accepts, clipped to its limits. Display-only fields such as confidence
   * and study_order are dropped. Returns null when there is no usable context.
   */
  function bridgeStudyContext(raw) {
    if (!raw || typeof raw !== "object") return null;
    const paperTitle = clipText(raw.paper_title, 300);
    const priority = String(raw.priority || "");
    if (!paperTitle || !["required", "helpful", "optional"].includes(priority)) return null;
    const concepts = [];
    (Array.isArray(raw.concepts) ? raw.concepts : []).forEach((item) => {
      const concept = clipText(item, 120);
      if (concept && !concepts.includes(concept) && concepts.length < 12) concepts.push(concept);
    });
    return { paper_title: paperTitle, priority, reason: clipText(raw.reason, 1500), concepts };
  }

  function teachingStylePayload(style) {
    if (!style || typeof style !== "object") return null;
    const features = {};
    Object.entries(style.features || {}).forEach(([id, enabled]) => { features[id] = Boolean(enabled); });
    return { preset: String(style.preset || "custom"), depth: String(style.depth || "full-course"), features, custom: String(style.custom || "") };
  }

  /** Body for POST /api/bridge/launches. */
  function launchPayload({ provider, topic, title = "", purpose = "", prompt = "", teachingStyle = null, includeReview = true, reason = "", studyContext = null }) {
    if (!PROVIDERS[provider]) throw new Error("Choose ChatGPT or Claude");
    if (!topic || !topic.kind) throw new Error("Choose what to study");
    const payload = {
      provider,
      topic,
      title: String(title || "").trim().slice(0, 200),
      purpose: String(purpose || "").trim().slice(0, 500),
      include_review: includeReview !== false,
    };
    const editedPrompt = String(prompt || "").trim();
    if (editedPrompt) payload.prompt = editedPrompt.slice(0, 30_000);
    const style = teachingStylePayload(teachingStyle);
    if (style) payload.teaching_style = style;
    if (topic.kind === "concept" && String(reason || "").trim()) payload.reason = String(reason).trim().slice(0, 2000);
    if (topic.kind === "sections") {
      const context = bridgeStudyContext(studyContext);
      if (context) payload.study_context = context;
    }
    return payload;
  }

  /** Client-side hint only; the server validates every URL exactly. */
  function detectConversationProvider(url) {
    let parsed;
    try { parsed = new URL(String(url || "").trim()); } catch (_error) { return null; }
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "chatgpt.com" && /^\/(?:g\/g-[A-Za-z0-9-]+\/)?c\/[0-9a-f-]{36}\/?$/i.test(parsed.pathname)) return "chatgpt";
    if (host === "claude.ai" && /^\/chat\/[0-9a-f-]{36}\/?$/i.test(parsed.pathname)) return "claude";
    return null;
  }

  /** Body for POST /api/bridge/conversations. */
  function conversationPayload({ topic, url, title = "", purpose = "" }) {
    const text = String(url || "").trim();
    if (!text) throw new Error("Paste a ChatGPT or Claude conversation link first");
    if (!topic || !topic.kind) throw new Error("Choose what this conversation is about");
    const payload = { topic, url: text };
    const provider = detectConversationProvider(text);
    if (provider) payload.provider = provider;
    if (String(title || "").trim()) payload.title = String(title).trim().slice(0, 200);
    if (String(purpose || "").trim()) payload.purpose = String(purpose).trim().slice(0, 500);
    return payload;
  }

  function formatWhen(iso, now = Date.now()) {
    const value = timeValue(iso);
    if (!value) return "never";
    const seconds = Math.round((now - value) / 1000);
    if (seconds < 45) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days === 1) return "yesterday";
    if (days < 7) return `${days} days ago`;
    return formatDate(iso, now);
  }

  function formatDate(iso, now = Date.now()) {
    const value = timeValue(iso);
    if (!value) return "unknown date";
    const date = new Date(value);
    const sameYear = date.getFullYear() === new Date(now).getFullYear();
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
  }

  function launchSentMessage(provider, hasPdf = true) {
    const label = providerLabel(provider);
    const attached = hasPdf
      ? "attaches the lesson PDF (this uploads it to the provider) and fills in the prompt"
      : "fills in the prompt";
    return `Sent to Coursepath Bridge. A new ${label} tab opens in your browser, and the extension ${attached}. ` +
      `Coursepath never presses Send: review it there and send it yourself. Progress changes only after you send ` +
      `and the extension links the new conversation. If nothing appears within about 10 seconds, open the extension panel.`;
  }

  function pairingSummary(status) {
    if (!status) return { label: "Checking…", tone: "", detail: "" };
    if (status.available === false) {
      return { label: "Unavailable", tone: "", detail: COPY.unavailableNote };
    }
    if (status.paired) {
      const id = String(status.origin || "").replace("chrome-extension://", "");
      const when = status.paired_at ? ` on ${formatDate(status.paired_at)}` : "";
      return {
        label: "Paired",
        tone: "connected",
        detail: `Paired${when} (extension id ${id ? `${id.slice(0, 8)}…` : "unknown"}). Fresh chats are prepared automatically in Chrome or Brave.`,
      };
    }
    if (status.code_pending) {
      return { label: "Waiting for code", tone: "", detail: "A pairing code is active. Enter it on the extension's options page." };
    }
    return { label: "Not paired", tone: "", detail: "Load the extension, create a one-time code here, then enter it on the extension's options page." };
  }

  return Object.freeze({
    PROVIDERS,
    PREFERRED_PROVIDER_KEY,
    COPY,
    normalizeProvider,
    otherProvider,
    providerLabel,
    newChatUrl,
    normalizeHeading,
    sectionsTopic,
    conceptTopic,
    topicKey,
    conversationsForTopic,
    numberConversations,
    latestActiveConversation,
    savedChatCountForSection,
    savedChatCountForTopic,
    bridgeStudyContext,
    teachingStylePayload,
    launchPayload,
    detectConversationProvider,
    conversationPayload,
    formatWhen,
    formatDate,
    launchSentMessage,
    pairingSummary,
  });
});
