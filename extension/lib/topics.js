/*
 * Coursepath bridge: pure topic and conversation helpers for the UI.
 */
(function (root, factory) {
  const urls = typeof module === "object" && module.exports ? require("./urls.js") : root.CoursepathUrls;
  const api = factory(urls);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathTopics = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (urls) {
  "use strict";

  function fold(text) {
    return String(text || "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase();
  }

  function haystack(topic) {
    const parts = [topic.label, topic.topic_key];
    const inner = topic.topic || {};
    if (inner.concept) parts.push(inner.concept);
    if (inner.course_id) parts.push(inner.course_id);
    for (const conversation of topic.conversations || []) {
      parts.push(conversation.title, conversation.purpose, urls.providerLabel(conversation.provider));
    }
    return fold(parts.filter(Boolean).join(" \u0001 "));
  }

  /**
   * Filter topics by a free-text query (every word must match somewhere in the
   * label, concept, or a linked conversation's title/purpose) and a kind filter:
   * "all", "linked" (has saved chats), "sections", "concept", "thread".
   */
  function searchTopics(topics, query, filter = "all") {
    const words = fold(query).split(/\s+/).filter(Boolean);
    return (topics || []).filter((topic) => {
      const kind = topic.topic && topic.topic.kind;
      const active = activeConversations(topic.conversations);
      if (filter === "linked" && !active.length) return false;
      if (["sections", "concept", "thread"].includes(filter) && kind !== filter) return false;
      if (!words.length) return true;
      const text = haystack(topic);
      return words.every((word) => text.includes(word));
    });
  }

  function activeConversations(conversations) {
    return (conversations || []).filter((item) => !item.archived);
  }

  function timeValue(iso) {
    const value = Date.parse(iso || "");
    return Number.isFinite(value) ? value : 0;
  }

  /**
   * Number a topic's conversations by creation order (Thread 1 is the oldest)
   * and return them most-recently-opened first. Numbers stay stable when an
   * older thread is reopened. Archived threads keep their number but are
   * omitted unless includeArchived is true.
   */
  function numberedConversations(conversations, includeArchived = false) {
    const ordered = [...(conversations || [])].sort(
      (left, right) => timeValue(left.created_at) - timeValue(right.created_at) || String(left.id).localeCompare(String(right.id))
    );
    const numbered = ordered.map((item, index) => ({
      ...item,
      number: index + 1,
      label: `Thread ${index + 1} · ${urls.providerLabel(item.provider)}`,
    }));
    return numbered
      .filter((item) => includeArchived || !item.archived)
      .sort(
        (left, right) =>
          timeValue(right.last_opened_at || right.created_at) - timeValue(left.last_opened_at || left.created_at) ||
          right.number - left.number
      );
  }

  /** Most recent activity on a topic, used to float active topics up. */
  function lastActivity(topic) {
    return Math.max(
      0,
      ...activeConversations(topic.conversations).map((item) => timeValue(item.last_opened_at || item.created_at))
    );
  }

  /** Topics with recent conversations first; otherwise keep the server order. */
  function orderTopics(topics) {
    return (topics || [])
      .map((topic, index) => ({ topic, index, activity: lastActivity(topic) }))
      .sort((left, right) => right.activity - left.activity || left.index - right.index)
      .map((entry) => entry.topic);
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
    const date = new Date(value);
    const sameYear = date.getFullYear() === new Date(now).getFullYear();
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
  }

  const STATUS_LABELS = Object.freeze({
    unstarted: "Not started",
    studying: "In progress",
    covered: "Skimmed",
    mastered: "Done",
  });

  function statusLabel(status) {
    return STATUS_LABELS[status] || "";
  }

  function kindLabel(topic) {
    const kind = topic && topic.topic && topic.topic.kind;
    if (kind === "sections") return "Course section";
    if (kind === "thread") return "Coursepath chat";
    if (kind === "concept") return "Concept";
    return "Topic";
  }

  /** A sensible default title for a manual save, ignoring generic tab titles. */
  function suggestedTitle(documentTitle, provider) {
    const title = String(documentTitle || "")
      .replace(/\s*[|\-–\u2014]\s*(ChatGPT|Claude)\s*$/i, "")
      .trim();
    const generic = ["", "chatgpt", "claude", "new chat", "new conversation"];
    if (generic.includes(title.toLowerCase())) return "";
    return title.slice(0, 200) || urls.providerLabel(provider);
  }

  // Rank suggestions locally using only the visible tab title and lesson
  // labels. A suggestion never writes a link or changes progress.
  function suggestedLesson(topics, title) {
    const tokens = text => fold(text).match(/[\p{L}\p{N}]+(?:\.\d+)*/gu) || [];
    const words = new Set(tokens(title));
    const candidates = [];
    for (const entry of topics) {
      if (entry.topic?.kind !== "sections") continue;
      const [code, ...rest] = String(entry.label || "").split(" · ");
      const terms = tokens(rest.join(" ")).filter(word => word.length >= 3 &&
        !/^[\d.]+$/.test(word) && !["the", "and", "for", "lecture", "section"].includes(word));
      const hits = terms.filter(term => words.has(term)).length;
      const numbered = rest[0]?.match(/^\d+(?:\.\d+)+$/)?.[0];
      const exact = numbered && words.has(numbered) && tokens(code).every(word => words.has(word));
      if (exact || (hits >= 2 && hits * 2 >= terms.length)) {
        candidates.push({ key: entry.topic_key, score: exact ? 1000 : hits + hits / terms.length });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.length && candidates[0].score !== candidates[1]?.score ? candidates[0].key : null;
  }

  return Object.freeze({
    suggestedLesson,
    searchTopics,
    activeConversations,
    numberedConversations,
    orderTopics,
    formatWhen,
    statusLabel,
    kindLabel,
    suggestedTitle,
  });
});
