const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("../static/app.js"), "utf8");
const helpers = source.slice(source.indexOf("let paperPathView"), source.indexOf("function parseMcq"));
const escapeHtml = source.slice(source.indexOf("function escapeHtml"), source.indexOf("function toast"));

const sections = ["a", "b", "c", "d"].map((id, i) => ({
  id, title: "Part & " + id, start_page: i + 1, end_page: i + 1,
  status: ["unstarted", "studying", "covered", "mastered"][i],
}));
const recommendations = sections.map(({ id, start_page, end_page }, i) => ({
  course_id: "math", section_id: id, start_page, end_page,
  depends_on: [[], [], ["a", "b"], ["a", "c"]][i],
  priority: i === 0 ? "helpful" : "required", reason: "For x < y", concepts: ["A & B"],
}));

function paperApp(globals = {}) {
  const app = vm.createContext({
    state: { data: { courses: [{ id: "math", code: "M", sections }] } },
    statusLabel: value => value, ...globals,
  });
  vm.runInContext(escapeHtml + helpers, app);
  return app;
}

test("independent sections in one course share a stage and explicit stages take precedence", () => {
  const app = paperApp();
  const stages = app.paperStudyStages(recommendations);
  assert.deepEqual(Array.from(stages, s => Array.from(s.items, item => item.section_id)), [["a", "b"], ["c"], ["d"]]);
  const reordered = recommendations.map(item => item.section_id === "c" ? { ...item, study_order: 4 } : item);
  assert.deepEqual(Array.from(app.paperStudyStages(reordered), s => s.stage), [1, 4, 5]);
});

test("legacy plans infer dependencies by page within a course only", () => {
  const app = paperApp();
  const legacy = recommendations.map(({ depends_on, ...item }) => item).reverse();
  legacy[1].course_id = "other";
  assert.deepEqual(Array.from(app.effectiveDependencyIds(legacy[0], legacy)), ["b"]);
  assert.deepEqual(Array.from(app.effectiveDependencyIds(legacy[1], legacy)), []);
});

test("graph draws only declared dependencies and routes the skipped stage above cards", () => {
  const stages = [{}, {}, {}];
  stages.forEach((stage, i) => stage.nextElementSibling = stages[i + 1]);
  const cards = sections.map(({ id }, i) => ({
    dataset: { flowNode: id }, closest: () => stages[[0, 0, 1, 2][i]],
    offsetLeft: [4, 4, 260, 516][i], offsetTop: [40, 180, 110, 110][i],
    offsetWidth: 212, offsetHeight: 132,
  }));
  const paths = [];
  const svg = { querySelectorAll: () => [], appendChild: path => paths.push(path) };
  const canvas = {
    querySelector: selector => selector === ".path-stage-items" ? { offsetTop: 40 } : svg,
    querySelectorAll: () => cards,
  };
  const app = paperApp({ document: {
    querySelector: () => canvas,
    createElementNS: () => ({ setAttribute(name, value) { this[name] = value; } }),
  } });
  app.drawPaperPathEdges(recommendations);
  assert.equal(paths.length, 4);
  assert.ok(paths.every(path => path.d.includes("C ") && path["marker-end"] === "url(#paper-flow-arrow)"));
  assert.equal(paths.filter(path => path.d.includes("H ")).length, 1);
});

test("responsive graph and list preserve explicit choice, readable details and launch context", () => {
  const button = dataset => ({
    dataset, addEventListener(type, fn) { this[type] = fn; }, setAttribute(key, value) { this[key] = value; },
  });
  const controls = ["graph", "list"].map(pathMode => button({ pathMode }));
  const launch = button({ paperStudyCourse: "math", paperStudySection: "c" });
  const path = { dataset: {}, isConnected: true, clientWidth: 480, querySelectorAll: () => controls, querySelector: () => ({}) };
  const main = { querySelector: () => path };
  const launches = [];
  const app = paperApp({
    main, el: () => null, prepareStudy: (...args) => launches.push(args),
    document: { querySelectorAll: selector => selector === "[data-paper-study-section]" ? [launch] : [] },
    ResizeObserver: class { observe() {} },
  });
  app.drawPaperPathEdges = () => {};
  app.renderPaper({ id: "p", title: "Demo", status: "ready", recommendations });
  assert.equal(path.dataset.pathView, "list");
  assert.equal(controls[1]["aria-pressed"], "true");
  assert.equal(main.innerHTML.match(/data-paper-study-section=/g).length, 4);
  assert.match(main.innerHTML, /After M Part &amp; a · M Part &amp; b/);
  assert.match(main.innerHTML, /For x &lt; y/);
  assert.match(main.innerHTML, /A &amp; B/);
  launch.click();
  path.clientWidth = 950;
  app.paperFlowResizeHandler();
  assert.equal(path.dataset.pathView, "graph");
  launch.click();
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0], launches[1]);
  assert.equal(launches[0][3].paper_title, "Demo");
  assert.equal(launches[0][3].reason, "For x < y");
  controls[1].click();
  app.paperFlowResizeHandler();
  assert.equal(path.dataset.pathView, "list");
  assert.equal(controls[0]["aria-pressed"], "false");
});
