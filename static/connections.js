// Focus on a single section, with direct links out to other courses.
const Connections = (() => {
  const labels = {prerequisite: "Prerequisite", helpful: "Helpful first", overlap: "Similar material"};
  const key = (course, section) => JSON.stringify([course, section]);

  function index(data) {
    const nodes = new Map();
    for (const course of data.courses) {
      for (const section of course.sections) {
        const id = key(course.id, section.id);
        nodes.set(id, {id, course, section, links: []});
      }
    }
    const links = [];
    for (const edge of data.connections || []) {
      const from = nodes.get(key(edge.from_course, edge.from));
      const to = nodes.get(key(edge.to_course, edge.to));
      if (!from || !to || !Object.hasOwn(labels, edge.type)) continue;
      const link = {from, to, edge};
      links.push(link);
      from.links.push(link);
      to.links.push(link);
    }
    const mapped = [...nodes.values()].filter(n => n.links.length);
    // Prefer a starting point that shows both earlier and later material.
    function score(node) {
      const kinds = new Set(node.links.map(l => l.edge.type)).size;
      const directed = node.links.filter(l => l.edge.type !== "overlap");
      const through = directed.some(l => l.from === node) && directed.some(l => l.to === node);
      return kinds * 10 + (through ? 4 : 0) + Math.min(6, node.links.length);
    }
    const first = mapped.reduce((best, n) => !best || score(n) > score(best) ? n : best, null);
    return {nodes, mapped, first, links};
  }

  function sides(node, visible) {
    const left = [], right = [], similar = [];
    for (const link of node.links) {
      if (!visible.has(link.edge.type)) continue;
      if (link.edge.type === "overlap") similar.push(link);
      else (link.to === node ? left : right).push(link);
    }
    for (const link of similar) (left.length <= right.length ? left : right).push(link);
    // Keep the focus on screen even when a foundational topic has many successors.
    while (Math.abs(left.length - right.length) > 1 && Math.max(left.length, right.length) >= 3) {
      if (left.length > right.length) right.push(left.pop()); else left.push(right.pop());
    }
    return {left, right};
  }

  function matchesWords(nodes, words, reason = "") {
    const fields = n => [n.course.code, n.course.name, n.section.title, n.section.chapter_title];
    const text = [...nodes.flatMap(fields), reason].join(" ").toLowerCase();
    const named = nodes.filter(n => words.includes(n.course.code.toLowerCase()));
    return words.every(word => {
      if (!/^\d+(?:\.\d+)*$/.test(word)) return text.includes(word);
      // A query like "CS109 1.2" must match that course's own section.
      return (named.length ? named : nodes).some(n => n.section.title.match(/\d+(?:\.\d+)*/g)?.includes(word));
    });
  }

  function search(links, query, course, visible) {
    const words = query.toLowerCase().trim().split(/\s+/);
    return links.filter(({from, to, edge}) => {
      if (!visible.has(edge.type)) return false;
      if (course && from.course.id !== course && to.course.id !== course) return false;
      return matchesWords([from, to], words, edge.reason);
    });
  }

  function uniqueMatch(results, query, courseId) {
    if (!query.trim()) return null;
    const words = query.toLowerCase().trim().split(/\s+/);
    const candidates = new Set(results.flatMap(l => [l.from, l.to]));
    const matched = [...candidates].filter(n => (!courseId || n.course.id === courseId) && matchesWords([n], words));
    return matched.length === 1 ? matched[0] : null;
  }

  function shortcut(course, section, count) {
    return count ? `<button class="section-connections" data-connect="${escapeHtml(key(course.id, section.id))}"
      aria-label="Show connections for ${escapeHtml(section.title)}">${libraryIcon("connections")}${count} connection${count === 1 ? "" : "s"}</button>` : "";
  }
  function page(node, p) {
    const label = escapeHtml(node.course.code + " p. " + p);
    return `<a href="/api/courses/${encodeURIComponent(node.course.id)}/pdf#page=${Number(p)}" target="_blank"
      title="Open ${label} in the reader">${label}</a>`;
  }
  function evidence({from, to, edge}) {
    return `<div class="cx-evidence">${page(from, edge.from_page)}<span>·</span>${page(to, edge.to_page)}</div>`;
  }
  function title(node) {
    return `<button class="cx-title" data-connect="${escapeHtml(node.id)}" title="Explore connections for ${escapeHtml(node.section.title)}">${escapeHtml(node.section.title)} ${libraryIcon("forward")}</button>`;
  }
  function launch(node, primary = false) {
    return `<button class="button small${primary ? " primary" : ""}" data-resume-study="${escapeHtml(node.section.id)}"
      data-resume-course="${escapeHtml(node.course.id)}" aria-label="Study ${escapeHtml(node.course.code)} · ${escapeHtml(node.section.title)}">Study</button>`;
  }
  function focus({section, course}) {
    const chat = latestSectionChat(course, section);
    return `<article class="cx-focus">
      <strong>${escapeHtml(course.code)}</strong>
      <h2>${escapeHtml(section.title)}</h2>
      <span>Pages ${section.start_page}–${section.end_page} · ${statusLabel(section.status)}</span>
      <div class="cx-actions">${launch({section, course}, true)}
        <button class="button small" data-resume-map="${escapeHtml(section.id)}"
          data-resume-course="${escapeHtml(course.id)}">Course map</button>
        ${chat ? `<button class="button small" data-open-chat="${escapeHtml(chat.id)}">Open chat</button>` : ""}
      </div>
    </article>`;
  }
  function card(link, node, dense) {
    const {from, to, edge} = link;
    const other = node === from ? to : from;
    const outgoing = node === from && edge.type !== "overlap";
    const label = outgoing ? (edge.type === "helpful" ? "Suggested next" : "Builds on this") : labels[edge.type];
    return `<article class="cx-node ${edge.type}" data-link="${edge.type}" data-out="${outgoing}">
      <div class="cx-meta"><strong>${escapeHtml(other.course.code)}</strong><span>${label}</span></div>
      ${title(other)}
      ${dense ? `<details><summary>Why they connect</summary><p>${escapeHtml(edge.reason)}</p></details>`
        : `<p>${escapeHtml(edge.reason)}</p>`}
      ${evidence(link)}
      <div class="cx-actions"><span class="cx-status"><i class="status-block ${escapeHtml(other.section.status)}"></i>${statusLabel(other.section.status)}</span>${launch(other)}</div>
    </article>`;
  }

  // Measure actual cards after wrapping, zoom, sidebar drags and resizing.
  function draw(canvas) {
    const svg = canvas.querySelector(".cx-edges");
    const hub = canvas.querySelector(".cx-focus").getBoundingClientRect();
    const frame = canvas.getBoundingClientRect();
    const narrow = getComputedStyle(canvas).display === "flex";
    const paths = [];
    const cards = [...canvas.querySelectorAll(".cx-node")];
    for (const [i, item] of cards.entries()) {
      const box = item.getBoundingClientRect();
      const left = box.left < hub.left;
      let x = (left ? hub.left : hub.right) - frame.left;
      const group = narrow ? cards : [...item.parentElement.children];
      const position = (group.indexOf(item) + 1) / (group.length + 1);
      let y = hub.top + hub.height * position - frame.top;
      let endX = (left ? box.right : box.left) - frame.left;
      let endY = box.top + box.height / 2 - frame.top;
      if (narrow) x = endX = box.left - frame.left;
      const kind = item.dataset.link;
      const overlap = kind === "overlap";
      if (item.dataset.out === "false") {
        [x, endX] = [endX, x];
        [y, endY] = [endY, y];
      }
      const sign = narrow || endX > x ? 1 : -1;
      const tip = endX - sign * (overlap ? 4 : 9);
      const mid = (x + tip) / 2;
      const rail = 7 + 23 * (1 - i / cards.length);
      const path = narrow ? `M${x} ${y} Q${rail} ${y} ${rail} ${y + Math.sign(endY-y)*18} V${endY - Math.sign(endY-y)*18} Q${rail} ${endY} ${tip} ${endY}`
        : `M${x} ${y} C${mid} ${y} ${mid} ${endY} ${tip} ${endY}`;
      paths.push(`<g class="${kind}"><path d="${path}" fill="none" stroke="currentColor" stroke-width="2"${kind === "helpful" ? ' stroke-dasharray="6 5"' : ""}/>
        ${overlap ? `<circle cx="${x}" cy="${y}" r="4"/><circle cx="${tip}" cy="${endY}" r="4"/>` :
          `<path d="M${endX} ${endY} l${-sign * 10} -5 v10 Z"/>`}</g>`);
    }
    svg.innerHTML = paths.join("");
  }

  const visible = new Set(Object.keys(labels));
  let observer, lastFocus;
  const camera = {x:.5, y:.5, zoom:1};
  function stop() {
    observer?.disconnect();
    observer = null;
  }
  let query = "", courseId = "";
  function graph(node) {
    const {left, right} = sides(node, visible);
    const dense = left.length + right.length > 4;
    const column = items => items.length ? `<div class="cx-column">${items.map(l => card(l, node, dense)).join("")}</div>` : "";
    if (!left.length && !right.length) return '<p class="cx-empty">No matches for this section. <button data-reset>Show all types</button></p>';
    return `<div class="cx-canvas${left.length && right.length ? "" : " cx-pair"}">
      <svg class="cx-edges" aria-hidden="true"></svg>
      ${column(left)}${focus(node)}${column(right)}
    </div>`;
  }
  function pair({from, to, edge}) {
    const endpoint = n => `<div><strong>${escapeHtml(n.course.code)}</strong>${title(n)}</div>`;
    return `<article class="cx-row ${edge.type}">
      ${endpoint(from)}<span class="cx-kind">${edge.type === "overlap" ? "Similar material" : edge.type === "helpful" ? "Helpful before →" : "Prerequisite for →"}</span>${endpoint(to)}
      <p>${escapeHtml(edge.reason)}</p>${evidence({from, to, edge})}</article>`;
  }
  async function mapPrompt() {
    try {
      const {prompt} = await request("/api/connections/prompt");
      showHandoff(prompt, "Map courses with Codex", {title: "Paste this into a local Codex chat with access to your course files. New links appear here when Codex saves them."});
    } catch (error) { toast(error.message); }
  }

  function renderPage() {
    const model = index(state.data);
    const browse = state.view.id === "browse";
    const network = !state.view.id || state.view.id === "network";
    const detail = !network && !browse;
    const node = model.nodes.get(state.view.id)?.links.length ? model.nodes.get(state.view.id) : model.first;
    const courses = state.data.courses;
    const ids = new Set(model.mapped.map(n => n.course.id));
    if (!ids.has(courseId)) courseId = "";
    if (detail && node) state.view.id = node.id;
    const intro = `<div class="page-heading"><div><h1>Connections</h1><p class="subtitle">${model.links.length} links · ${model.mapped.length} sections · ${ids.size} of ${courses.length} courses</p></div>
      ${courses.length >= 2 ? '<button class="button" data-map>Map courses with Codex</button>' : ""}</div>`;
    if (!node) {
      main.innerHTML = `<section class="cx">${intro}<div class="cx-empty">${courses.length < 2 ? "Import at least two courses to connect their sections." : "Choose Map courses with Codex to compare your PDFs and find prerequisites, helpful background and similar sections."}</div></section>`;
      main.querySelector("[data-map]")?.addEventListener("click", mapPrompt);
      return;
    }
    const buttons = Object.entries(labels).map(([type, label]) => `<button class="${type}" data-kind="${type}" aria-pressed="${visible.has(type)}"><i></i>${label}</button>`).join("");
    main.innerHTML = `<section class="cx${network ? " cx-network" : ""}">${intro}
      <div class="cx-tools">
        <div class="cx-switch"><button aria-pressed="${network}" data-network>Network</button><button aria-pressed="${detail}" data-diagram>Section</button><button aria-pressed="${browse}" data-browse>Browse all</button></div>
        <input type="search" id="cxSearch" placeholder="Find a section or concept" aria-label="Search all connections" value="${!detail ? escapeHtml(query) : ""}">
        <select id="cxCourse" aria-label="Find connections by course"><option value="">All courses</option>${courses.map(c =>
          `<option value="${escapeHtml(c.id)}" ${!detail && courseId === c.id ? "selected" : ""} ${ids.has(c.id) ? "" : "disabled"}>${escapeHtml(c.code)}${ids.has(c.id) ? "" : " · Unmapped"}</option>`).join("")}</select>
      </div>
      <div class="cx-options" role="group" aria-label="Show connection types">${buttons}</div>
      <div id="cxResults"></div></section>`;
    const field = el("cxSearch"), filter = el("cxCourse"), result = el("cxResults");
    let preferred;
    if (network) observer = CourseNetwork.mount(result, model, camera, open);
    function update() {
      if (network) {
        const results = search(model.links, query, courseId, visible);
        preferred = uniqueMatch(results, query, courseId);
        return observer.filter(results, preferred);
      }
      stop();
      if (browse) {
        const links = search(model.links, query, courseId, visible);
        result.innerHTML = `<p class="cx-hint" role="status">${links.length} of ${model.links.length} connections · Select a section to see its map.</p>${links.length ? links.map(pair).join("") : '<p class="cx-empty">No matching connections. <button data-reset>Clear filters</button></p>'}`;
        return;
      }
      result.innerHTML = `<p class="cx-hint">Arrows point to the later lesson. Select a title to explore it or a page number to check the source.</p>${graph(node)}`;
      const canvas = result.querySelector(".cx-canvas");
      if (canvas) {
        observer = new ResizeObserver(() => { if (canvas.isConnected) draw(canvas); });
        for (const item of [canvas, ...canvas.querySelectorAll("article")]) observer.observe(item);
        draw(canvas);
      }
    }
    function find() {
      query = field.value;
      courseId = filter.value;
      if (!detail) return update();
      const typing = document.activeElement === field;
      navigate("connections", "browse");
      if (typing) {
        const next = el("cxSearch");
        next.focus({preventScroll:true});
        next.setSelectionRange(query.length, query.length);
      }
    }
    field.oninput = filter.onchange = find;
    field.onkeydown = event => {
      if (event.key === "Enter" && preferred && !event.isComposing) open(preferred.id);
    };
    const root = main.querySelector(".cx");
    root.querySelector("[data-map]").onclick = mapPrompt;
    root.querySelector("[data-network]").onclick = () => {
      if (!network) navigate("connections", "network");
    };
    root.querySelector("[data-browse]").onclick = () => {
      if (!browse) navigate("connections", "browse");
    };
    root.querySelector("[data-diagram]").onclick = () => {
      if (!detail) open(preferred?.id || (model.nodes.get(lastFocus)?.links.length ? lastFocus : node.id));
    };
    if (detail) lastFocus = node.id;
    root.onclick = event => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.hasAttribute("data-reset")) {
        query = courseId = field.value = filter.value = "";
        Object.keys(labels).forEach(type => visible.add(type));
      } else if (button.dataset.kind) {
        const type = button.dataset.kind;
        if (visible.has(type)) visible.delete(type); else visible.add(type);
      } else return;
      root.querySelectorAll("[data-kind]").forEach(b => b.setAttribute("aria-pressed", String(visible.has(b.dataset.kind))));
      update();
    };
    update();
  }
  function open(id) {
    Object.keys(labels).forEach(type => visible.add(type));
    if (!id) {
      query = courseId = "";
      Object.assign(camera, {x:.5, y:.5, zoom:1});
    }
    navigate("connections", id || "network");
  }
  return {key, index, sides, search, uniqueMatch, open, renderPage, stop, shortcut};
})();
if (typeof module === "object") module.exports = Connections;
