const { test } = require("node:test");
const assert = require("node:assert/strict");
const { index, sides, search, key } = require("../static/connections.js");

function fixture(types) {
  const courses = ["Stats", ...types.map((_, i) => "Course" + i)].map((code, i) => ({
    id: code.toLowerCase(), code, name: code,
    sections: [{id: "one", title: i ? "Lesson " + i : "Probability", status: "unstarted"}],
  }));
  const connections = types.map((type, i) => ({
    from_course: i === 0 ? courses[1].id : "stats", from: "one", from_page: 10,
    to_course: i === 0 ? "stats" : courses[i + 1].id, to: "one", to_page: 2,
    type, reason: i === 1 ? "Uses a sample mean" : "Distribution",
  }));
  return {courses, connections};
}

const kinds = ["prerequisite", "helpful", "overlap"];
test("section IDs are scoped to each course and both endpoints are navigable", () => {
  const data = fixture(kinds);
  const model = index(data);
  assert.equal(model.first.id, key("stats", "one"));
  assert.equal(model.mapped.length, 4);
  assert.equal(model.nodes.get(key("course0", "one")).links[0].to, model.first);
  const {left, right} = sides(model.first, new Set(kinds));
  assert.equal(left[0].edge.type, "prerequisite");
  assert.equal(right[0].edge.type, "helpful");
  assert.equal(left[1].edge.type, "overlap");
  assert.deepEqual(sides(model.first, new Set()), {left: [], right: []});
});
test("search combines course, concept words, rationale and type from either endpoint", () => {
  const {links} = index(fixture(kinds));
  assert.deepEqual(search(links, "stats MEAN", "course1", new Set(kinds)), [links[1]]);
  assert.deepEqual(search(links, "Probability course0", "stats", new Set(kinds)), [links[0]]);
  assert.deepEqual(search(links, "mean", "", new Set(["overlap"])), []);
});
test("large diagrams spread successors without reversing the study order", () => {
  const {first} = index(fixture(Array(8).fill("prerequisite")));
  const {left, right} = sides(first, new Set(kinds));
  assert.equal(left.length, 4);
  assert.equal(right.length, 4);
  assert.equal(new Set([...left, ...right]).size, 8);
  assert.equal([...left, ...right].filter(l => l.from === first).length, 7);
});
test("older libraries and stale endpoints do not produce phantom links", () => {
  const data = fixture(["overlap"]);
  data.courses.pop();
  assert.equal(index(data).first, null);
  delete data.connections;
  assert.equal(index(data).links.length, 0);
});
test("section searches respect numeric boundaries and the course code", () => {
  const data = fixture(kinds);
  data.courses[1].sections[0].title = "1.2 · Outcomes";
  data.courses[2].sections[0].title = "11.2 · Inequalities";
  const {links} = index(data);
  assert.deepEqual(search(links, "1.2", "", new Set(kinds)), [links[0]]);
  assert.deepEqual(search(links, "Course0 1.2", "", new Set(kinds)), [links[0]]);
  assert.deepEqual(search(links, "Stats 1.2", "", new Set(kinds)), []);
});
