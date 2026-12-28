// 互動展示：讀 examples/ 的流程與虛構資料，在瀏覽器裡計算每個節點的結果。這不是平台的原始碼。
const $ = (id) => document.getElementById(id);
const NODE_W = 210;
const NODE_H = 70;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

const load = async (path) => {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}：HTTP ${res.status}`);
  return res.text();
};
const parseCsv = (text) => {
  const [head, ...rows] = text.trim().split(/\r?\n/).map((l) => l.split(','));
  return { columns: head, rows: rows.map((r) => Object.fromEntries(head.map((c, i) => [c, /^-?\d+(\.\d+)?$/.test(r[i]) ? Number(r[i]) : r[i]]))) };
};
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

let original, flow, selected = 'agg', view = 'data', scale = 1, running = 0;
const files = {};
const buttons = new Map();
const nodeOf = (id) => flow.nodes.find((n) => n.id === id);
const inputsOf = (id) => flow.edges.filter((e) => e.target === id);
const inputOf = (id, port) => inputsOf(id).find((e) => e.targetPort === port).source;

// ---- 計算 ----
const FUNCS = {
  count: (v) => v.length,
  sum: (v) => v.reduce((a, b) => a + b, 0),
};
const factors = (expression) => expression.split('*').map((s) => s.trim());

function evaluate(id) {
  const { type, config } = nodeOf(id);
  const input = (port = 'in') => evaluate(inputOf(id, port));
  switch (type) {
    case 'input.csv': return files[config.file];
    case 'output.csv': return input();
    case 'transform.filter': {
      const { columns, rows } = input();
      return { columns, rows: rows.filter((r) => config.conditions.every((c) => String(r[c.column]) === c.value)) };
    }
    case 'transform.join': {
      const left = input('left');
      const right = input('right');
      const keys = config.on.map((o) => o.right);
      const extra = right.columns.filter((c) => !keys.includes(c));
      return {
        columns: [...left.columns, ...extra],
        rows: left.rows.map((l) => {
          const match = right.rows.find((r) => config.on.every((o) => l[o.left] === r[o.right]));
          return { ...l, ...Object.fromEntries(extra.map((c) => [c, match?.[c] ?? null])) };
        }),
      };
    }
    case 'transform.derive': {
      const { columns, rows } = input();
      return {
        columns: [...columns, ...config.columns.map((c) => c.name)],
        rows: rows.map((r) => ({ ...r, ...Object.fromEntries(config.columns.map((c) => [c.name, factors(c.expression).reduce((a, f) => a * r[f], 1)])) })),
      };
    }
    case 'transform.aggregate': {
      const keys = config.groupBy.map((g) => g.column);
      const groups = new Map();
      for (const r of input().rows) {
        const k = JSON.stringify(keys.map((c) => r[c]));
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      if (keys.length === 0 && groups.size === 0) groups.set('[]', []);
      return {
        columns: [...keys, ...config.measures.map((m) => m.alias)],
        rows: [...groups.values()].map((g) => Object.fromEntries([
          ...keys.map((c) => [c, g[0][c]]),
          ...config.measures.map((m) => [m.alias, m.func === 'sum' && g.length === 0 ? null : FUNCS[m.func](g.map((r) => r[m.column]))]),
        ])),
      };
    }
    default: throw new Error(`不支援的節點：${type}`);
  }
}

// ---- SQL（示意）----
const q = (s) => `"${s.replaceAll('"', '""')}"`;
const lit = (s) => `'${s.replaceAll("'", "''")}'`;

function select(id) {
  const { type, config } = nodeOf(id);
  const from = (port = 'in') => q(inputOf(id, port));
  switch (type) {
    case 'input.csv': return `SELECT * FROM read_csv(${lit(config.file)})`;
    case 'output.csv': return `SELECT * FROM ${from()}`;
    case 'transform.filter': return `SELECT * FROM ${from()}\n  WHERE ${config.conditions.map((c) => `${q(c.column)} = ${lit(c.value)}`).join(' AND ')}`;
    case 'transform.join': {
      const right = evaluate(inputOf(id, 'right')).columns.filter((c) => !config.on.some((o) => o.right === c));
      return `SELECT l.*, ${right.map((c) => `r.${q(c)}`).join(', ')}\n  FROM ${from('left')} l\n  LEFT JOIN ${from('right')} r ON ${config.on.map((o) => `l.${q(o.left)} = r.${q(o.right)}`).join(' AND ')}`;
    }
    case 'transform.derive': return `SELECT *, ${config.columns.map((c) => `${factors(c.expression).map(q).join(' * ')} AS ${q(c.name)}`).join(', ')}\n  FROM ${from()}`;
    case 'transform.aggregate': {
      const keys = config.groupBy.map((g) => q(g.column));
      const measures = config.measures.map((m) => `${m.func.toUpperCase()}(${m.column ? q(m.column) : '*'}) AS ${q(m.alias)}`);
      return `SELECT ${[...keys, ...measures].join(', ')}\n  FROM ${from()}${keys.length ? `\n  GROUP BY ${keys.join(', ')}` : ''}`;
    }
    default: throw new Error(`不支援的節點：${type}`);
  }
}
/** 目標節點與它的上游，上游在前 */
function upstream(id, seen = new Set()) {
  if (!seen.has(id)) {
    inputsOf(id).forEach((e) => upstream(e.source, seen));
    seen.add(id);
  }
  return [...seen];
}
const compile = (id) => `WITH\n${upstream(id).map((n) => `${q(n)} AS (\n  ${select(n)}\n)`).join(',\n')}\nSELECT * FROM ${q(id)}`;

// ---- 畫面 ----
function summary({ type, config }) {
  switch (type) {
    case 'transform.filter': return config.conditions.map((c) => `${c.column} = ${c.value}`).join('、');
    case 'transform.join': return `left join：${config.on.map((o) => o.left).join('、')}`;
    case 'transform.derive': return config.columns.map((c) => `${c.name} = ${c.expression}`).join('、');
    case 'transform.aggregate': return config.groupBy.length ? `依 ${config.groupBy.map((g) => g.column).join('、')}` : '整張表';
    default: return config.file;
  }
}

function place() {
  for (const n of flow.nodes) {
    const b = buttons.get(n.id);
    b.style.left = `${n.position.x}px`;
    b.style.top = `${n.position.y}px`;
  }
  $('edges').replaceChildren(...flow.edges.map((e) => {
    const s = nodeOf(e.source).position;
    const t = nodeOf(e.target).position;
    const offset = { left: -14, right: 14 }[e.targetPort] ?? 0;
    const [x1, y1, x2, y2] = [s.x + NODE_W, s.y + NODE_H / 2, t.x, t.y + NODE_H / 2 + offset];
    const bend = Math.max(40, Math.abs(x2 - x1) / 2);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`);
    return p;
  }));
}

const STAGE = { w: 1790, h: 350 };
function fit() {
  scale = Math.min(1, Math.max(0.6, $('canvas').clientWidth / STAGE.w));
  Object.assign($('stage').style, { width: `${STAGE.w}px`, height: `${STAGE.h}px`, transform: `scale(${scale})` });
  Object.assign($('sizer').style, { width: `${STAGE.w * scale}px`, height: `${STAGE.h * scale}px` });
}

function moveNode(node, x, y) {
  node.position = { x: Math.max(0, Math.min(x, STAGE.w - NODE_W)), y: Math.max(0, Math.min(y, STAGE.h - NODE_H)) };
  place();
}

function buildNodes() {
  buttons.forEach((b) => b.remove());
  buttons.clear();
  for (const n of flow.nodes) {
    const b = el('button', { type: 'button', className: 'node' }, el('b', { textContent: n.label }), el('span'));
    b.style.setProperty('--kind', `var(--${n.type.split('.')[0]})`);
    b.dataset.id = n.id;
    let grab = null;
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      grab = { x: e.clientX, y: e.clientY, from: { ...n.position }, moved: false };
      b.setPointerCapture(e.pointerId);
    });
    b.addEventListener('pointermove', (e) => {
      if (!grab || !b.hasPointerCapture(e.pointerId)) return;
      const dx = e.clientX - grab.x;
      const dy = e.clientY - grab.y;
      if (!grab.moved && Math.hypot(dx, dy) < 4) return;
      grab.moved = true;
      b.classList.add('dragging');
      moveNode(n, grab.from.x + dx / scale, grab.from.y + dy / scale);
    });
    b.addEventListener('lostpointercapture', () => { grab = null; b.classList.remove('dragging'); });
    b.addEventListener('click', () => { selected = n.id; render(); });
    b.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-15, 0, '左'], ArrowRight: [15, 0, '右'], ArrowUp: [0, -15, '上'], ArrowDown: [0, 15, '下'] }[e.key];
      if (!d) return;
      e.preventDefault();
      moveNode(n, n.position.x + d[0], n.position.y + d[1]);
      $('live').textContent = `${n.label}已往${d[2]}移`;
    });
    buttons.set(n.id, b);
    $('stage').append(b);
  }
}

function table({ columns, rows }) {
  const numeric = new Set(columns.filter((c) => rows.some((r) => typeof r[c] === 'number')));
  const cls = (c) => (numeric.has(c) ? 'num' : '');
  const fmt = (c, v) => (v === null ? 'NULL' : typeof v === 'number' && !c.endsWith('_id') ? v.toLocaleString('en-US') : String(v));
  return el('table', {},
    el('thead', {}, el('tr', {}, ...columns.map((c) => el('th', { scope: 'col', className: cls(c), textContent: c })))),
    el('tbody', {}, ...rows.map((r) => el('tr', {}, ...columns.map((c) => el('td', { className: cls(c), textContent: fmt(c, r[c]) }))))));
}

/** 可以調整的只有條件過濾與彙總，其他節點顯示設定 */
function configForm(node) {
  const changed = () => { clearRun(); render(false); };
  if (node.type === 'transform.filter') {
    const cond = node.config.conditions[0];
    const values = [...new Set(evaluate(inputOf(node.id, 'in')).rows.map((r) => r[cond.column]))];
    const input = el('select', {}, ...values.map((v) => new Option(v, v, false, v === cond.value)));
    input.addEventListener('change', () => { cond.value = input.value; changed(); });
    return [el('label', {}, `${cond.column} 等於`, input)];
  }
  if (node.type === 'transform.aggregate') {
    const options = ['region', 'category', 'product_name'];
    return [el('fieldset', {}, el('legend', { textContent: '分組欄位' }), ...options.map((c) => {
      const box = el('input', { type: 'checkbox', checked: node.config.groupBy.some((g) => g.column === c) });
      box.addEventListener('change', () => {
        const chosen = new Set(node.config.groupBy.map((g) => g.column));
        if (box.checked) chosen.add(c); else chosen.delete(c);
        node.config.groupBy = options.filter((o) => chosen.has(o)).map((column) => ({ column }));
        changed();
      });
      return el('label', {}, box, ` ${c}`);
    })), el('p', { className: 'muted', textContent: '全部取消時，整張表彙總成一列。' })];
  }
  return [el('dl', {}, el('dt', { textContent: '節點類型' }), el('dd', { textContent: node.type }), el('dt', { textContent: '設定' }), el('dd', { textContent: summary(node) })),
    el('p', { className: 'muted', textContent: '想改設定試試看？請點「只留已完成訂單」或「依地區與類別彙總」。' })];
}

function render(withForm = true) {
  const node = nodeOf(selected);
  for (const n of flow.nodes) {
    const b = buttons.get(n.id);
    b.setAttribute('aria-pressed', String(n.id === selected));
    b.lastChild.textContent = summary(n);
  }
  const result = evaluate(selected);
  $('preview-title').textContent = `預覽：${node.label}`;
  $('count').textContent = view === 'data' ? `${result.rows.length} 列・${result.columns.length} 欄` : '編譯結果（示意）';
  $('output').replaceChildren(view === 'data' ? table(result) : el('pre', { textContent: compile(selected) }));
  $('view-data').setAttribute('aria-pressed', String(view === 'data'));
  $('view-sql').setAttribute('aria-pressed', String(view === 'sql'));
  if (withForm) $('config').replaceChildren(...configForm(node));
}

function clearRun() {
  running++;
  $('run').disabled = false;
  $('run-state').textContent = '';
  buttons.forEach((b) => b.classList.remove('done'));
}

async function run() {
  clearRun();
  const mine = running;
  $('run').disabled = true;
  $('run-state').textContent = '執行中…';
  for (const id of upstream('out')) {
    if (!reduceMotion.matches) await new Promise((r) => { setTimeout(r, 220); });
    if (mine !== running) return;
    buttons.get(id).classList.add('done');
  }
  selected = 'out';
  view = 'data';
  render();
  $('run-state').textContent = `執行成功：輸出 ${evaluate('out').rows.length} 列`;
  $('run').disabled = false;
}

function reset() {
  flow = structuredClone(original);
  selected = 'agg';
  view = 'data';
  buildNodes();
  clearRun();
  place();
  render();
}

$('run').addEventListener('click', run);
$('reset').addEventListener('click', reset);
$('view-data').addEventListener('click', () => { view = 'data'; render(false); });
$('view-sql').addEventListener('click', () => { view = 'sql'; render(false); });

try {
  original = JSON.parse(await load('examples/sales-summary.flow.json'));
  await Promise.all(original.nodes.filter((n) => n.type === 'input.csv').map(async ({ config }) => {
    files[config.file] = parseCsv(await load(`examples/${config.file}`));
  }));
  $('flow-name').textContent = original.name;
  new ResizeObserver(fit).observe($('canvas'));
  reset();
} catch (e) {
  $('flow-name').textContent = '載入失敗，請重新整理';
  console.error(e);
}
