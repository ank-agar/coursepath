// Give nearby topics nearby positions. No simulation runs while the map is idle.
const CourseNetwork = (() => {
  function layout(nodes, links, width, height) {
    const count = nodes.length;
    if (!count) return [];
    const positions = new Map(nodes.map((n, i) => [n, i]));
    const adjacent = nodes.map(() => []);
    const edges = links.map(({from, to}) => {
      const a = positions.get(from), b = positions.get(to);
      adjacent[a].push(b);
      adjacent[b].push(a);
      return [a, b];
    });
    // Seed a spiral of connected components, walking each from its busiest section.
    const points = new Array(count);
    const order = nodes.map((_, i) => i).sort((a, b) => adjacent[b].length - adjacent[a].length);
    const unit = Math.min(Math.sqrt(width * height / count), 138);
    const w = width / unit, h = height / unit;
    let rank = 0;
    for (const root of order) {
      if (points[root]) continue;
      const radius = .43 * Math.sqrt(rank / count), angle = 2.4 * rank;
      const x = w * (.5 + radius * Math.cos(angle)), y = h * (.5 + radius * Math.sin(angle));
      const queue = [root];
      for (let k = 0; k < queue.length; ++k) {
        const i = queue[k];
        if (points[i]) continue;
        rank++;
        points[i] = { x: x + .25 * Math.sqrt(k) * Math.cos(k * 2.4),
          y: y + .25 * Math.sqrt(k) * Math.sin(k * 2.4), dx: 0, dy: 0 };
        for (const j of adjacent[i]) if (!points[j]) queue.push(j);
      }
    }
    // Repulsion is local. A spatial grid keeps large libraries responsive.
    const clamp = (x, max) => Math.max(-max, Math.min(2 * max, x));
    const distance = 1.75, stride = Math.ceil(w * 3 / distance) + 3;
    const steps = Math.max(46, Math.min(210, Math.floor(48000 / count)));
    for (let iteration = 0; iteration < steps; iteration++) {
      const grid = new Map();
      const speed = .27 * (1 - iteration / steps) + .01;
      for (const p of points) {
        p.dx = (w / 2 - p.x) * .009 * h / w;
        p.dy = (h / 2 - p.y) * .009 * w / h;
        const cell = Math.floor(p.y / distance) * stride + Math.floor(p.x / distance);
        for (let a = -1; a <= 1; ++a) for (let b = -1; b <= 1; ++b) {
          const neighbors = grid.get(cell + a * stride + b);
          if (!neighbors) continue;
          for (const q of neighbors) {
            const dx = p.x - q.x, dy = p.y - q.y;
            const d = Math.sqrt(dx * dx + dy * dy) || .001;
            if (d >= distance) continue;
            const force = (.11 * (distance - d) / d + Math.max(0, .51 - d) * 1.1) / d;
            p.dx += dx * force; p.dy += dy * force;
            q.dx -= dx * force; q.dy -= dy * force;
          }
        }
        if (!grid.has(cell)) grid.set(cell, []);
        grid.get(cell).push(p);
      }
      for (const [i, j] of edges) {
        const p = points[i], q = points[j];
        const dx = p.x - q.x, dy = p.y - q.y;
        const force = .33 * (1 - .57 / (Math.sqrt(dx * dx + dy * dy) || .001));
        p.dx -= dx * force; p.dy -= dy * force;
        q.dx += dx * force; q.dy += dy * force;
      }
      for (const p of points) {
        const factor = Math.min(.68, speed / (Math.sqrt(p.dx * p.dx + p.dy * p.dy) || .001));
        p.x = clamp(p.x + factor * p.dx, w);
        p.y = clamp(p.y + factor * p.dy, h);
      }
    }
    // Fit the layout only after it settles so leaves never stack on a hard boundary.
    function fit(axis, size) {
      const values = points.map(p => p[axis]);
      const min = Math.min(...values), max = Math.max(...values);
      const scale = Math.min(158, (size - 46) / (max - min || 1));
      return value => size / 2 + (value - (min + max) / 2) * scale;
    }
    const x = fit("x", width), y = fit("y", height);
    return points.map(p => ({x: x(p.x), y: y(p.y)}));
  }

  function describe(link, node) {
    if (link.edge.type === "overlap") return "Similar to";
    if (link.edge.type === "helpful") return link.from === node ? "Helps with" : "Helpful first";
    return link.from === node ? "Prerequisite for" : "Requires";
  }

  function previewLinks(node, matches) {
    const filtered = node.links.filter(link => matches.has(link));
    return filtered.length ? filtered : node.links;
  }

  function mount(root, model, camera, open) {
    const nodes = model.mapped, links = model.links;
    const ids = new Map(nodes.map((n, i) => [n, i]));
    const label = n => n.course.code + " · " + n.section.title;
    const statuses = ["unstarted", "studying", "covered", "mastered"];
    root.innerHTML = `<div class="net-stage">
      <svg class="net-graph" role="group" aria-label="Course network. Use arrow keys to explore sections and Enter to open." xmlns="http://www.w3.org/2000/svg">
        <defs>${["prerequisite","helpful"].map(kind => `<marker class="${kind}" id="net-${kind}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0,0 L8,4 L0,8Z" fill="var(--edge)"/></marker>`).join("")}</defs>
        <g class="net-links">${links.map(l => `<line class="${l.edge.type}"/>`).join("")}</g>
        <g class="net-nodes">${nodes.map((n, i) => `<g role="button" tabindex="-1" data-dot="${i}" aria-label="${escapeHtml(label(n) + ', ' + statusLabel(n.section.status) + ', ' + n.links.length + ' connections')}">
          <circle class="net-hit" r="12"/><circle class="net-dot ${escapeHtml(n.section.status)}"/></g>`).join("")}</g>
      </svg>
      <div class="net-tip" hidden></div>
    </div>
    <div class="net-footer"><div>${statuses.map(s => `<span><i class="net-dot ${s}"></i>${statusLabel(s)}</span>`).join("")}</div>
    <span class="net-count" role="status"></span>
    <span class="net-none" hidden>No matches. <button data-reset>Clear filters</button></span>
      <div class="net-controls"><button data-zoom="out" aria-label="Zoom out" title="Zoom out">−</button><button data-zoom="in" aria-label="Zoom in" title="Zoom in">+</button><button data-zoom="fit" title="Fit all sections">Fit</button></div></div>`;
    const stage = root.querySelector(".net-stage"), svg = stage.querySelector("svg");
    const tip = stage.querySelector(".net-tip");
    const dots = [...svg.querySelectorAll("[data-dot]")], lines = [...svg.querySelectorAll("line")];
    const dotRadius = i => 4 + Math.min(4, Math.sqrt(nodes[i].links.length) * 1.5 - 1);
    let width, height, points, screen, active = -1, drag, matches = new Set(links);
    let allowed = new Set(nodes);
    const dotIndex = target => Number(target.closest("[data-dot]")?.dataset.dot ?? -1);

    function display() {
      const {zoom, x, y} = camera;
      screen = points.map(p => ({x: (p.x / width - x) * width * zoom + width / 2,
        y: (p.y / height - y) * height * zoom + height / 2}));
      dots.forEach((dot, i) => {
        dot.setAttribute("transform", `translate(${screen[i].x} ${screen[i].y})`);
        dot.lastElementChild.setAttribute("r", dotRadius(i));
      });
      lines.forEach((line, i) => {
        const a = ids.get(links[i].from), b = ids.get(links[i].to);
        const p = screen[a], q = screen[b];
        const d = Math.hypot(q.x - p.x, q.y - p.y) || 1;
        const start = (dotRadius(a) + 1) / d, end = (dotRadius(b) + 2) / d;
        line.setAttribute("x1", p.x + (q.x - p.x) * start);
        line.setAttribute("y1", p.y + (q.y - p.y) * start);
        line.setAttribute("x2", q.x + (p.x - q.x) * end);
        line.setAttribute("y2", q.y + (p.y - q.y) * end);
      });
      root.querySelector("[data-zoom=out]").disabled = zoom <= 1;
      root.querySelector("[data-zoom=in]").disabled = zoom >= 5;
      stage.classList.toggle("zoomed", zoom > 1);
    }

    function highlight(index) {
      if (index === active) return;
      active = index;
      const n = nodes[index];
      // Filters dim unrelated sections. Hovering one temporarily reveals its own links.
      const related = n ? previewLinks(n, matches) : [];
      const nearby = new Set(related.flatMap(l => [l.from, l.to]));
      svg.classList.toggle("inspecting", !!n);
      dots.forEach((dot, i) => {
        dot.classList.toggle("selected", index === i);
        dot.classList.toggle("nearby", nearby.has(nodes[i]));
      });
      lines.forEach((line, i) => {
        const type = links[i].edge.type;
        const on = related.includes(links[i]);
        line.classList.toggle("lit", on);
        if (on && type !== "overlap") line.setAttribute("marker-end", `url(#net-${type})`);
        else line.removeAttribute("marker-end");
      });
      tip.hidden = !n;
      if (!n) return;
      const limit = Math.max(1, Math.min(5, Math.floor((height - 134) / 52)));
      tip.innerHTML = `<div>${escapeHtml(n.course.code)} · ${escapeHtml(statusLabel(n.section.status))}</div>
        <strong>${escapeHtml(n.section.title)}</strong>
        ${related.slice(0,limit).map(l => `<p class="${l.edge.type}"><b>${describe(l, n)}</b> ${escapeHtml(label(n === l.to ? l.from : l.to))}</p>`).join("")}
        <small>${related.length > limit ? `+${related.length-limit} more · ` : ""}Click to explore</small>`;
      // Place the preview away from connected dots where space permits.
      const p = screen[index], w = tip.offsetWidth, h = tip.offsetHeight;
      const options = [20, 75, 140, 215].flatMap(d => [
        [p.x+d,p.y-h/2], [p.x-w-d,p.y-h/2], [p.x-w/2,p.y+d], [p.x-w/2,p.y-h-d],
      ]);
      const boxes = options.map(([x,y]) => {
        x = Math.max(8,Math.min(width-w-8,x)); y = Math.max(8,Math.min(height-h-8,y));
        const inside = q => q.x > x-10 && q.x < x+w+10 && q.y > y-10 && q.y < y+h+10;
        const cost = (inside(p) ? 100 : 0) + [...nearby].filter(v => inside(screen[ids.get(v)])).length;
        return {x,y,cost};
      });
      const best = boxes.sort((a,b) => a.cost-b.cost)[0];
      tip.style.left = best.x + "px"; tip.style.top = best.y + "px";
    }

    function filter(results, preferred) {
      highlight(-1);
      matches = new Set(results);
      allowed = new Set(results.flatMap(l => [l.from, l.to]));
      lines.forEach((line, i) => line.classList.toggle("muted", !matches.has(links[i])));
      if (camera.zoom > 1 && matches.size && screen && !screen.some((p, i) =>
        allowed.has(nodes[i]) && p.x > 0 && p.x < width && p.y > 0 && p.y < height)) center(.5, .5, 1);
      const first = preferred ? ids.get(preferred) : nodes.findIndex(n => allowed.has(n));
      dots.forEach((dot, i) => {
        dot.classList.toggle("muted", !allowed.has(nodes[i]));
        dot.setAttribute("tabindex", i === Math.max(first, 0) ? "0" : "-1");
      });
      root.querySelector(".net-count").textContent = results.length === links.length
        ? "Hover to preview · Click to explore" : `${allowed.size} sections · ${matches.size} links`;
      root.querySelector(".net-count").hidden = matches.size === 0;
      root.querySelector(".net-none").hidden = matches.size > 0;
      if (preferred && screen) {
        if (screen[first].x < 12 || screen[first].x > width-12 || screen[first].y < 12 || screen[first].y > height-12)
          center(points[first].x / width, points[first].y / height, camera.zoom);
        highlight(first);
      }
    }

    function center(x, y, zoom) {
      highlight(-1);
      const cap = t => Math.max(.5 / zoom, Math.min(1 - .5 / zoom, t));
      Object.assign(camera, {x: cap(x), y: cap(y), zoom});
      display();
    }
    function zoomAt(ratio, x = .5, y = .5) {
      const zoom = Math.max(1, Math.min(5, ratio * camera.zoom));
      const shift = 1 / camera.zoom - 1 / zoom;
      center(camera.x + (x - .5) * shift, camera.y + (y - .5) * shift, zoom);
    }
    for (const b of root.querySelectorAll("[data-zoom]")) {
      b.onclick = () => zoomAt(({in:1.35, out:1/1.35, fit:0})[b.dataset.zoom]);
    }
    svg.addEventListener("wheel", e => {
      if (e.metaKey || !e.deltaY) return;
      e.preventDefault();
      const box = svg.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * .004), (e.clientX-box.left)/width, (e.clientY-box.top)/height);
    }, {passive:false});
    svg.onpointerdown = e => {
      if (camera.zoom <= 1 || e.button !== 0) return;
      drag = {x:e.clientX, y:e.clientY, cx:camera.x,cy:camera.y, moving:false};
    };
    svg.onpointermove = e => {
      if (drag && e.buttons) {
        const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
        if (!drag.moving && Math.hypot(dx,dy) < 4) return;
        svg.setPointerCapture(e.pointerId);
        drag.moving = true;
        center(drag.cx - dx / width / camera.zoom, drag.cy - dy / height / camera.zoom, camera.zoom);
      } else highlight(dotIndex(e.target));
    };
    svg.onpointercancel = svg.onpointerup = () => { drag = null; };
    svg.onpointerleave = svg.onfocusout = () => highlight(-1);
    svg.onfocusin = e => {
      const i = dotIndex(e.target);
      if (i >= 0) {
        const p = screen[i];
        if (p.x < 12 || p.x > width-12 || p.y < 12 || p.y > height-12)
          center(points[i].x / width, points[i].y / height, camera.zoom);
      }
      highlight(i);
    };
    svg.onclick = e => {
      const i = dotIndex(e.target);
      if (i >= 0) open(nodes[i].id);
    };
    svg.onkeydown = e => {
      const i = dotIndex(e.target);
      if (i < 0 || e.metaKey || e.altKey || e.ctrlKey) return;
      if (e.key === "Escape") return highlight(-1);
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        return open(nodes[i].id);
      }
      const dir = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
      if (!dir) return;
      e.preventDefault();
      let next = i, best = Infinity;
      for (let j = 0; j < nodes.length; j++) {
        const dx = screen[j].x-screen[i].x, dy = screen[j].y-screen[i].y;
        const forward = dx*dir[0] + dy*dir[1];
        const score = (dx*dx + dy*dy)/forward;
        if (forward > 0 && score < best) { next = j; best = score; }
      }
      if (next !== i) {
        dots[i].setAttribute("tabindex","-1");
        dots[next].setAttribute("tabindex","0");
        dots[next].focus({preventScroll:true});
      }
    };
    function resize() {
      if (!stage.isConnected || !stage.clientWidth || !stage.clientHeight) return;
      if (width === stage.clientWidth && height === stage.clientHeight) return;
      width = stage.clientWidth; height = stage.clientHeight;
      highlight(-1);
      points = layout(nodes, links, width, height);
      display();
    }
    let timer;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(resize, 80);
    });
    observer.observe(stage);
    resize();
    return {filter, disconnect: () => { clearTimeout(timer); observer.disconnect(); }};
  }
  return {layout, describe, previewLinks, mount};
})();
if (typeof module === "object") module.exports = CourseNetwork;
