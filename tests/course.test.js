const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const BridgeUI = require("../static/bridge-ui.js");
const source = fs.readFileSync(require.resolve("../static/app.js"), "utf8");
const helpers = source.slice(source.indexOf("const courseFilters"), source.indexOf("function renderCourse"));

test("resume prioritizes recent work, then unread material, then review", () => {
  const app = vm.createContext({ window: {} });
  vm.runInContext(helpers, app);
  const sections = [
    { status: "covered" }, { status: "unstarted" },
    { status: "studying", updated_at: "2025-02-03" }, { status: "studying", updated_at: "2025-02-04" },
  ];
  for (const index of [3, 2, 1, 0]) {
    assert.equal(app.nextCourseSection({ sections }), sections[index]);
    sections[index].status = "mastered";
  }
  assert.equal(app.nextCourseSection({ sections }), undefined);
});

test("resume opens the latest active chat for the exact section", () => {
  const app = vm.createContext({ window: {}, BridgeUI, bridgeConversations: () => [
    { id: "active", topic_key: "sections:c:a", created_at: "2025-01-01", last_opened_at: "2025-01-04" },
    { id: "old", topic_key: "sections:c:a", created_at: "2025-01-03" },
    { id: "group", topic_key: "sections:c:a,b", created_at: "2025-01-05" },
    { id: "hidden", topic_key: "sections:c:a", created_at: "2025-01-06", archived: true },
  ] });
  vm.runInContext(helpers, app);
  assert.equal(app.latestSectionChat({ id: "c" }, { id: "a" }).id, "active");
  assert.equal(app.latestSectionChat({ id: "c" }, { id: "b" }), null);
});

test("chapter and page search combine with status and global navigation reveals hidden rows", () => {
  const nodes = {};
  const el = id => nodes[id] ??= {
    hidden: false, addEventListener(type, fn) { this[type] = fn; }, focus() {}, scrollIntoView() {},
    classList: { contains: name => name === (id.startsWith("header") ? "course-chapter" : "has-chapter") },
  };
  const rows = [el("a"), el("b"), el("c")];
  const headers = [el("header1"), el("header2")];
  rows[0].previousElementSibling = headers[0];
  rows[1].previousElementSibling = rows[0];
  rows[2].previousElementSibling = headers[1];
  el("courseSections").querySelectorAll = selector => selector === ".course-chapter" ? headers : rows;
  el("courseSections").querySelector = () => ({ closest: () => rows[0] });
  const app = vm.createContext({ window: {}, el, CSS: { escape: value => value } });
  vm.runInContext(helpers, app);
  const course = { id: "test", sections: [
    { chapter_title: "Algebra", status: "covered", start_page: 1, end_page: 6 },
    { chapter_title: "Algebra", status: "studying", start_page: 7, end_page: 10 },
    { chapter_title: "Calculus", status: "studying", start_page: 11, end_page: 16 },
  ] };
  app.bindCourseFilters(course);
  const search = el("courseSearch");
  search.value = "algebra";
  el("courseStatusFilter").value = "studying";
  search.input();
  assert.deepEqual(rows.map(row => row.hidden), [true, false, true]);
  assert.deepEqual(headers.map(row => row.hidden), [false, true]);
  search.value = "page 14";
  search.input();
  app.bindCourseFilters(course);
  assert.deepEqual(rows.map(row => row.hidden), [true, true, false]);
  assert.deepEqual(headers.map(row => row.hidden), [true, false]);
  assert.equal(app.window.coursepathShowSection("a"), true);
  assert.deepEqual(rows.map(row => row.hidden), [false, false, false]);
  assert.equal(search.value, "");
  assert.equal(el("courseStatusFilter").value, "");
});
