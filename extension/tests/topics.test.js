"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Topics = require("../lib/topics.js");

test("suggestions match clear titles or explicit course numbers, never ambiguous matches", () => {
  const entries = ["CS101 · 1.1 · Probability", "CS101 · 1.2 · Equally Likely Outcomes"]
    .map((label, i) => ({label, topic_key: "k" + i, topic: {kind: "sections"}}));
  assert.equal(Topics.suggestedLesson(entries, "Teach Equally Likely Outcomes"), "k1");
  assert.equal(Topics.suggestedLesson(entries, "CS101 1.1 review"), "k0");
  assert.equal(Topics.suggestedLesson(entries, "Teach me probability"), null);
  assert.equal(Topics.suggestedLesson([...entries, {...entries[1], topic_key:"k2"}], "Equally likely outcomes"), null);
});

const topics = [
  {
    topic_key: "sections:cs:cs-1",
    topic: { kind: "sections", course_id: "cs", section_ids: ["cs-1"] },
    label: "CS 101 · Lecture 1 Invariants",
    status: "mastered",
    pages: [1, 5],
    conversations: [],
  },
  {
    topic_key: "sections:cs:cs-3",
    topic: { kind: "sections", course_id: "cs", section_ids: ["cs-3"] },
    label: "CS 101 · Lecture 3 Induction",
    status: "studying",
    pages: [11, 15],
    conversations: [
      {
        id: "bc-000000000002",
        provider: "claude",
        title: "Phone practice",
        purpose: "Practice proofs",
        created_at: "2026-12-02T10:00:00Z",
        last_opened_at: "2026-12-06T10:00:00Z",
        archived: false,
      },
      {
        id: "bc-000000000001",
        provider: "chatgpt",
        title: "First lesson",
        purpose: "",
        created_at: "2026-12-01T10:00:00Z",
        last_opened_at: "2026-12-01T11:00:00Z",
        archived: false,
      },
      {
        id: "bc-000000000003",
        provider: "chatgpt",
        title: "Old",
        purpose: "",
        created_at: "2026-12-03T10:00:00Z",
        last_opened_at: "2026-12-03T10:00:00Z",
        archived: true,
      },
    ],
  },
  {
    topic_key: "concept::lagrange multipliers",
    topic: { kind: "concept", paper_id: null, concept: "Lagrange multipliers" },
    label: "Lagrange multipliers",
    conversations: [],
  },
];

const keys = (list) => list.map((item) => item.topic_key);

test("search matches labels, concepts, and saved chat titles/purposes", () => {
  assert.deepEqual(keys(Topics.searchTopics(topics, "induction")), ["sections:cs:cs-3"]);
  assert.deepEqual(keys(Topics.searchTopics(topics, "practice proofs")), ["sections:cs:cs-3"]);
  assert.deepEqual(keys(Topics.searchTopics(topics, "LAGRANGE")), ["concept::lagrange multipliers"]);
  assert.deepEqual(keys(Topics.searchTopics(topics, "claude lecture")), ["sections:cs:cs-3"]);
  assert.equal(Topics.searchTopics(topics, "").length, 3);
  assert.equal(Topics.searchTopics(topics, "", "linked").length, 1);
  assert.equal(Topics.searchTopics(topics, "", "concept").length, 1);
  assert.equal(Topics.searchTopics(topics, "nothing here").length, 0);
});

test("threads are numbered by creation and listed by last opened", () => {
  const threads = Topics.numberedConversations(topics[1].conversations);
  assert.deepEqual(
    threads.map((item) => [item.id, item.number]),
    [
      ["bc-000000000002", 2],
      ["bc-000000000001", 1],
    ]
  );
  assert.equal(threads[0].label, "Thread 2 · Claude");
  const withArchived = Topics.numberedConversations(topics[1].conversations, true);
  assert.equal(withArchived.find((item) => item.archived).number, 3);
});

test("topics with recent chats float to the top, otherwise server order", () => {
  assert.deepEqual(keys(Topics.orderTopics(topics)), [
    "sections:cs:cs-3",
    "sections:cs:cs-1",
    "concept::lagrange multipliers",
  ]);
});

test("relative dates", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  assert.equal(Topics.formatWhen(null, now), "never");
  assert.equal(Topics.formatWhen("2026-12-07T11:59:50Z", now), "just now");
  assert.equal(Topics.formatWhen("2026-12-07T11:30:00Z", now), "30 min ago");
  assert.equal(Topics.formatWhen("2026-12-07T09:00:00Z", now), "3 h ago");
  assert.equal(Topics.formatWhen("2026-12-06T10:00:00Z", now), "yesterday");
  assert.equal(Topics.formatWhen("2026-12-03T12:00:00Z", now), "4 days ago");
  assert.equal(Topics.formatWhen("2026-11-01T12:00:00Z", now), "Nov 1");
  assert.equal(Topics.formatWhen("2025-11-01T12:00:00Z", now), "Nov 1, 2025");
});

test("labels and suggested titles", () => {
  assert.equal(Topics.statusLabel("mastered"), "Done");
  assert.equal(Topics.kindLabel(topics[2]), "Concept");
  assert.equal(Topics.suggestedTitle("ChatGPT", "chatgpt"), "");
  assert.equal(Topics.suggestedTitle("Induction proofs - Claude", "claude"), "Induction proofs");
  assert.equal(Topics.suggestedTitle("Induction proofs | ChatGPT", "chatgpt"), "Induction proofs");
});
