'use strict';
// Corelume main window: an overview, one page per component, and settings. Only the page
// on screen is rendered; every series keeps recording so any page opens with its history.
// Inside Tauri the data is live; in a plain browser it is a demo.

const tauri = window.__TAURI__;
const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
let info = null;
let last = null;
let cpuLimits = [85, 93, 98];
let page = 'overview';

// ---------- small DOM helpers ----------

function text(id, value) { $(id).textContent = value; }
function setAll(selector, value) { document.querySelectorAll(selector).forEach(e => { e.textContent = value; }); }

function notes(cls, message) {
  document.querySelectorAll('.' + cls).forEach(n => { n.textContent = message || ''; n.hidden = !message; });
}

function specs(id, rows) {
  $(id).replaceChildren(...rows.filter(([, v]) => v != null && v !== '').flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]));
}

// ---------- layout built once from the machine's Info ----------

function coreNames(cores) {
  const n = { P: 0, E: 0, C: 0 };
  return cores.map(c => c.kind + ++n[c.kind]);
}

function setup(i) {
  info = i;
  if (i.tjmax) cpuLimits = [i.tjmax - 15, i.tjmax - 7, i.tjmax - 2];
  const count = kind => i.cores.filter(c => c.kind === kind).length;
  const threads = i.cores.reduce((a, c) => a + c.threads.length, 0);
  const topo = count('P') ? `${count('P')} P-cores + ${count('E')} E-cores` : `${i.cores.length} cores`;
  setAll('.cpu-name', i.cpu_name);
  setAll('.cpu-topo', `${topo} · ${threads} threads`);
  setAll('.gpu-name', i.gpu_name || 'Graphics');
  notes('cpu-note', i.temp_error);
  notes('gpu-note', i.gpu_error);
  $('page-gpu').classList.toggle('no-gpu', !!i.gpu_error);
  text('gpu-head-sub', [i.vram_total && `${gib(i.vram_total, 0)} GB video memory`, i.gpu_rated?.driver && `driver ${i.gpu_rated.driver}`].filter(Boolean).join(' · '));
  buildCpuPage(i.cores);
  buildGpuPage();
  buildMemPage();
  buildDiskPage();
  buildNetPage();
  buildOverview();
  specs('about', [['Version', i.version], ['Sensor helper (administrator)', i.admin ? 'Running' : 'Not running'],
    ['CPU temperatures and power', i.temp_error || 'Available'], ['Graphics', i.gpu_error || 'NVIDIA, through the driver (NVML)']]);
}

// ---------- Processor page: built once from Info, filled by renderCpu ----------

// The page's controls: what colours the core map, which cores it shows and in what order,
// the core in the detail panel (null: the hottest), and the programs table's order and filter.
const cpuView = { metric: 'load', filter: 'all', sort: 'order', core: null, prog: { key: 'cpu', dir: 'desc' }, query: '' };
const PROGRAM_ROWS = 25;
let kpis = null;
let coreTiles = [];
let mapKey = null;
let mapSubs = [];
let lastPrograms = null;

const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const known = a => a.filter(v => v != null);
const isHybrid = () => info.cores.some(c => c.kind === 'E');
// Each core type has its own best turbo; null when the processor does not tell.
const maxMhzOf = c => (c.kind === 'E' ? info.cpu_e_max_mhz : info.cpu_max_mhz) || null;
const coreLoad = (s, c) => avg(c.threads.map(th => s.threads[th] ?? 0));
const ghz = mhz => (mhz / 1000).toFixed(2);
const tempDelta = d => Math.round(unitF ? d * 9 / 5 : d) + ' ' + tempUnit();
const programName = p => p.name.replace(/\.exe$/i, '');
// Sparkline scale fitted to its own data (temperatures).
const fitted = key => ({ min: () => Math.min(...known(line(key))) - 4, max: () => Math.max(...known(line(key))) + 4 });

// Series only this page charts: the main cores' average clock (P-cores on a hybrid CPU),
// whether the CPU was held back, and each core's load for its 2-minute peak.
function recordCpu(s) {
  const main = isHybrid() ? 'P' : 'C';
  const clocks = known(info.cores.map((c, i) => (c.kind === main ? s.core_clocks[i] : null)));
  add('cpu-main-clock', clocks.length ? avg(clocks) / 1000 : null);
  add('cpu-limit', s.cpu_limit);
  info.cores.forEach((c, i) => add('core-load:' + i, coreLoad(s, c)));
}

function recordAll(s) {
  record(s, info);
  recordCpu(s);
  recordGpu(s);
  recordMem(s);
  recordDisk(s);
  recordNet(s);
  recordOverview(s);
}

// A reading card, shared by the Processor and Graphics pages.
function kpiCard(root, label) {
  const sub = el('span', 'sub'), state = el('span', 'state');
  state.hidden = true;
  const head = el('div', 'kpi-head');
  head.append(el('h3', null, label), sub, state);
  const v = el('b', null, '–'), unit = el('i');
  const value = el('div', 'value');
  value.append(v, unit);
  const zone = el('span', 'zone'), fill = el('span', 'fill'), extra = el('span', 'extra'), tick = el('span', 'tick');
  const gauge = el('div', 'gauge');
  gauge.setAttribute('aria-hidden', 'true');
  gauge.append(zone, fill, extra, tick);
  const lo = el('span'), tickLabel = el('span', 'tick-label'), hi = el('span');
  const scale = el('div', 'gauge-scale');
  scale.append(lo, tickLabel, hi);
  const spark = el('canvas', 'spark');
  spark.setAttribute('aria-hidden', 'true');
  const note = el('p', 'kpi-note'), mm = el('p', 'mm');
  const card = el('section', 'card kpi');
  card.setAttribute('aria-label', label);
  card.append(head, value, gauge, scale, note, spark, mm);
  root.append(card);
  return { sub, state, v, unit, gauge, zone, fill, extra, tick, scale, lo, tickLabel, hi, note, mm, spark };
}

function buildCpuPage(cores) {
  if (!kpis) {
    const root = $('cpu-kpis');
    kpis = { load: kpiCard(root, 'Load'), temp: kpiCard(root, 'Temperature'), power: kpiCard(root, 'Power'), clock: kpiCard(root, 'Clock') };
    chart(kpis.load.spark, 'cpu', { bare: true });
    chart(kpis.temp.spark, 'cpu-temp', { bare: true, ...fitted('cpu-temp') });
    chart(kpis.power.spark, 'cpu-power', { bare: true, max: () => Math.max(10, last?.cpu_pl1 ?? 0, ...known(line('cpu-power'))) * 1.04 });
    kpis.clock.chart = chart(kpis.clock.spark, 'cpu-main-clock', { bare: true, max: () => (info.cpu_max_mhz ? info.cpu_max_mhz / 1000 : Math.max(1, ...known(line(kpis.clock.chart.key)))) });
  }
  const names = coreNames(cores);
  const clusters = Object.values(Object.groupBy(cores.map((c, i) => ({ c, i })).filter(x => x.c.kind === 'E'), x => x.c.cluster));
  coreTiles = cores.map((c, i) => {
    const btn = el('button', 'tile');
    btn.type = 'button';
    const n = el('span', 'n', names[i]), v = el('b', 'v', '–'), th = el('span', 'th');
    th.setAttribute('aria-hidden', 'true');
    const fills = c.threads.map(() => {
      const bar = el('i'), fill = el('i');
      bar.append(fill);
      th.append(bar);
      return fill;
    });
    btn.append(n, v, th);
    btn.addEventListener('click', () => {
      cpuView.core = cpuView.core === i ? null : i;
      if (last) render(last);
    });
    const cluster = clusters.findIndex(m => m.some(x => x.i === i));
    const mates = cluster >= 0 && clusters[cluster].length > 1 ? `${names[clusters[cluster][0].i]}–${names[clusters[cluster].at(-1).i]}` : null;
    const full = { P: 'P-core ', E: 'E-core ', C: 'Core ' }[c.kind] + names[i].slice(1);
    return { btn, n, v, fills, name: names[i], full, cluster: cluster + 1, mates };
  });
  $('core-filter').hidden = !isHybrid();
  $('cluster-hint').hidden = !clusters.some(m => m.length > 1);
  mapKey = null;
}

// The core map's groups for the current view: the chip's layout in core order, else one sorted group.
function coreGroups(cores) {
  const shown = cores.filter(c => cpuView.filter === 'all' || c.kind === cpuView.filter);
  if (cpuView.sort !== 'order') {
    const key = { load: c => c.load, clock: c => c.mhz ?? -1, temp: c => c.temp ?? -1000 }[cpuView.sort];
    const word = { load: 'load', clock: 'clock', temp: 'temperature' }[cpuView.sort];
    return [{ label: 'Sorted by ' + word, sub: 'highest first', wide: true, cols: Math.min(10, shown.length), narrow: 5,
      members: shown.slice().sort((a, b) => key(b) - key(a)) }];
  }
  const groups = [];
  const main = shown.filter(c => c.kind !== 'E');
  if (main.length) {
    const t = main[0].threads.length;
    const each = t > 1 && main.every(c => c.threads.length === t) ? ` · ${t} threads each` : '';
    const turbo = info.cpu_max_mhz ? ` · max turbo ${(info.cpu_max_mhz / 1000).toFixed(1)} GHz` : '';
    groups.push({ label: main[0].kind === 'P' ? 'P-cores' : 'Cores', sub: `${main[0].name}–${main.at(-1).name}${each}${turbo}`,
      wide: true, cols: Math.min(8, main.length), narrow: 4, members: main });
  }
  for (const m of Object.values(Object.groupBy(shown.filter(c => c.kind === 'E'), c => c.cluster))) {
    const shared = m[0].temp == null ? '' : ` · ${tempText(m[0].temp)} shared`;
    groups.push({ label: 'Cluster ' + coreTiles[m[0].i].cluster, sub: (m.length > 1 ? `${m[0].name}–${m.at(-1).name}` : m[0].name) + shared,
      cols: m.length, narrow: m.length, members: m });
  }
  return groups;
}

// Rebuilds the groups only when they or their order change, keeping a focused tile focused.
function layoutCoreMap(groups) {
  const key = groups.map(g => g.label + ':' + g.members.map(c => c.i).join()).join('|');
  if (key === mapKey) return;
  mapKey = key;
  const focused = document.activeElement;
  mapSubs = [];
  $('core-map').replaceChildren(...groups.map(g => {
    const head = el('p'), sub = el('span');
    head.append(el('b', null, g.label), sub);
    mapSubs.push(sub);
    const grid = el('div', 'tiles');
    grid.style.setProperty('--cols', g.cols);
    grid.style.setProperty('--cols-narrow', g.narrow);
    grid.append(...g.members.map(c => coreTiles[c.i].btn));
    const box = el('div', 'core-group' + (g.wide ? ' wide' : ''));
    box.append(head, grid);
    return box;
  }));
  if (focused?.classList.contains('tile')) focused.focus();
}

function setKpi(k, d) {
  k.sub.textContent = d.sub;
  k.v.textContent = d.value;
  k.unit.textContent = d.unit;
  k.state.hidden = !d.state;
  if (d.state) {
    k.state.className = 'state ' + d.state[0];
    k.state.textContent = d.state[1];
  }
  // tone colours the bar without a badge: 'warning', or 'light' for the second of a pair.
  k.fill.className = 'fill' + (d.state ? ' ' + d.state[0] : d.tone ? ' ' + d.tone : '');
  // noBar: a reading without a known maximum (disk rates) shows no bar.
  k.gauge.hidden = k.scale.hidden = !!d.noBar;
  k.fill.style.width = Math.max(0, Math.min(100, d.pct || 0)).toFixed(1) + '%';
  k.extra.hidden = !d.extra;
  if (d.extra) {
    k.extra.style.left = Math.max(0, Math.min(100, d.pct || 0)).toFixed(1) + '%';
    k.extra.style.width = Math.max(0, Math.min(100, d.extra)).toFixed(1) + '%';
  }
  k.zone.hidden = !d.zone;
  if (d.zone) {
    k.zone.style.left = d.zone[0].toFixed(1) + '%';
    k.zone.style.width = d.zone[1].toFixed(1) + '%';
  }
  k.tick.hidden = k.tickLabel.hidden = !d.tick;
  if (d.tick) {
    k.tick.style.left = k.tickLabel.style.left = d.tick[0].toFixed(1) + '%';
    k.tickLabel.textContent = d.tick[1];
  }
  k.lo.textContent = d.lo;
  k.hi.textContent = d.hi;
  // The tick's label drops to a second line only when it would run into the end labels.
  k.scale.classList.remove('stacked');
  if (d.tick) {
    const t = k.tickLabel.getBoundingClientRect();
    if (t.width && (t.right + 6 > k.hi.getBoundingClientRect().left || t.left - 6 < k.lo.getBoundingClientRect().right)) k.scale.classList.add('stacked');
  }
  k.note.textContent = d.note;
  k.mm.replaceChildren(...(d.mm.length ? ['2 min', ...d.mm] : []).map(t => el('span', null, t)));
}

function minAvgMax(key, f) {
  const a = known(line(key));
  return a.length ? ['min ' + f(Math.min(...a)), 'avg ' + f(avg(a)), 'max ' + f(Math.max(...a))] : [];
}

// The status line: what the processor is doing, for how long, and how often it was held back.
function cpuVerdict(s, lead) {
  if (info.temp_error) {
    return [s.cpu < 15 ? 'Mostly idle' : s.cpu > 40 ? 'Working hard' : 'Running normally', 'Temperature and power limits are unknown.', ''];
  }
  const lim = s.cpu_limit;
  const flags = line('cpu-limit');
  let held = 0;
  for (let i = flags.length - 1; i >= 0 && flags[i] === lim; i--) held++;
  const runs = [];
  flags.forEach((v, i) => {
    const r = runs.at(-1);
    if (v && r && r.kind === v && r.end === i - 1) r.end = i;
    else if (v) runs.push({ kind: v, start: i, end: i });
  });
  const total = runs.reduce((a, r) => a + r.end - r.start + 1, 0);
  const ended = runs.filter(r => r.end < flags.length - 1).at(-1);
  const past = !runs.length ? 'No limit reached in the last 2 minutes'
    : `Last 2 min: held back ${runs.length === 1 ? 'once' : runs.length + ' times'}, ${total} s in total`
      + (ended ? `, last ended ${flags.length - 1 - ended.end} s ago` : '');
  const uses = lead ? `${programName(lead)} uses ${lead.cpu.toFixed(1)} %.` : '';
  if (lim === 'heat') {
    return [`Held at the heat limit for ${held} s`, `At ${tempText(info.tjmax ?? 100)} (TjMax) the processor slows down to protect itself. Check the cooler.`, past];
  }
  if (lim === 'power') {
    // Name the limit it sits at: PL1 (sustained) or PL2 (burst), whichever is nearer.
    const near = [[s.cpu_pl1, 'sustained', 'PL1'], [s.cpu_pl2, 'burst', 'PL2']].filter(([w]) => w != null)
      .sort((a, b) => Math.abs(a[0] - (s.cpu_power ?? 0)) - Math.abs(b[0] - (s.cpu_power ?? 0)))[0];
    return [near ? `Held at the ${near[1]} power limit for ${held} s` : `Held at a power limit for ${held} s`,
      (near ? `${Math.round(near[0])} W (${near[2]}), set by the BIOS. ` : 'Set by the BIOS or the PC maker’s app. ')
        + 'Normal under a heavy load' + (uses ? ': ' + uses : '.'), past];
  }
  if (s.cpu > 40) return ['Working hard, within its limits', lead ? `${programName(lead)} uses the most: ${lead.cpu.toFixed(1)} %.` : '', past];
  const cool = s.cpu_temp != null && s.cpu_temp < cpuLimits[0];
  return [s.cpu >= 15 ? 'Running normally' : cool ? 'Running cool and mostly idle' : 'Mostly idle', 'Nothing is holding it back.', past];
}

// Programs: every program the sampler sent, filtered by name, sorted on the chosen column.
function renderPrograms(progs) {
  const q = cpuView.query.trim().toLowerCase();
  const { key, dir } = cpuView.prog;
  const value = { count: p => p.count, cpu: p => p.cpu, mem: p => p.ram }[key];
  const cmp = key === 'name' ? (a, b) => programName(a).localeCompare(programName(b)) : (a, b) => value(a) - value(b);
  const list = progs.filter(p => programName(p).toLowerCase().includes(q)).sort((a, b) => (dir === 'asc' ? 1 : -1) * cmp(a, b));
  const shown = list.slice(0, PROGRAM_ROWS);
  const busiest = Math.max(0.1, ...progs.map(p => p.cpu));
  $('prog-rows').replaceChildren(...shown.map(p => {
    const name = el('td', 'name', programName(p));
    name.title = programName(p);
    const bar = el('span', 'mini'), fill = el('i');
    fill.style.width = (p.cpu / busiest * 100).toFixed(1) + '%';
    bar.append(fill);
    const cell = el('div', 'cpu-cell');
    cell.append(bar, el('span', null, p.cpu.toFixed(1)));
    const cpu = el('td');
    cpu.append(cell);
    const tr = el('tr');
    tr.append(name, el('td', 'num count', p.count), cpu, el('td', 'num', Math.round(p.ram / 2 ** 20).toLocaleString('en-US')));
    return tr;
  }));
  text('prog-hint', `${shown.length} of ${progs.length} running`);
  const empty = $('prog-empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.textContent = `No program matches “${cpuView.query.trim()}”.`;
}

// ---------- Graphics page: built once, filled by renderGpu ----------

// The page's controls: the programs table's engine filter, order and name filter, the reason
// picked out in the "Held back" strip, and the strip's hovered second (a cell index).
const gpuView = { engine: 'all', prog: { key: 'gpu', dir: 'desc' }, query: '', held: null, hover: null };
let gpuKpis = null;
let lastGpuPrograms = null;
const ENGINE_NAMES = { d3: '3D', compute: 'Compute', copy: 'Copy', encode: 'Video encode', decode: 'Video decode' };
// What held the card back, by kind. The power limit is normal (grey); heat and the hardware
// stepping in are not (orange).
const HELD = [
  { id: 'none', label: 'Not held back' },
  { id: 'power', label: 'At the power limit' },
  { id: 'heat', label: 'Too hot, slowing down' },
  { id: 'hw', label: 'Slowed down by the hardware' },
];
const heldKind = reasons => (!reasons ? null
  : reasons.some(r => r.startsWith('heat')) ? 'heat'
    : reasons.some(r => r === 'hardware slowdown' || r === 'power brake') ? 'hw'
      : reasons.includes('power limit') ? 'power' : 'none');
const topEngine = e => Object.keys(ENGINE_NAMES).reduce((a, k) => (e[k] > e[a] ? k : a), 'd3');
const gpuOf = p => p.engines[topEngine(p.engines)];

// Series only this page charts: the core clock, what held the card back each second, and the
// busiest program of each second while the page is open (for the strip's readout).
function recordGpu(s) {
  const g = s.gpu;
  add('gpu-clock', g?.clock_mhz != null ? g.clock_mhz / 1000 : null);
  add('gpu-held', heldKind(g?.held_by));
  const progs = s.detail?.gpu_programs;
  const lead = progs?.length ? progs.reduce((a, p) => (gpuOf(p) > gpuOf(a) ? p : a)) : null;
  add('gpu-lead', lead && gpuOf(lead) >= 0.5 ? `${programName(lead)} ${Math.round(gpuOf(lead))} % ${ENGINE_NAMES[topEngine(lead.engines)]}` : null);
}

function pair(k, v, note) {
  const d = el('div'), dd = el('dd', null, v);
  if (note) dd.append(el('small', null, note));
  d.append(el('dt', null, k), dd);
  return d;
}

function buildGpuPage() {
  if (gpuKpis) return;
  const root = $('gpu-kpis');
  gpuKpis = { load: kpiCard(root, 'Load'), temp: kpiCard(root, 'Temperature'), power: kpiCard(root, 'Power'), clock: kpiCard(root, 'Core clock') };
  chart(gpuKpis.load.spark, 'gpu', { bare: true });
  chart(gpuKpis.temp.spark, 'gpu-temp', { bare: true, ...fitted('gpu-temp') });
  chart(gpuKpis.power.spark, 'gpu-power', { bare: true, max: () => last?.gpu?.power_limit_w || Math.max(10, ...known(line('gpu-power'))) });
  chart(gpuKpis.clock.spark, 'gpu-clock', { bare: true, max: () => (info.gpu_rated?.max_clock_mhz ? info.gpu_rated.max_clock_mhz / 1000 : Math.max(1, ...known(line('gpu-clock')))) });
  chart($('vram-spark'), 'vram', { bare: true, max: () => info.vram_total || Math.max(1, ...known(line('vram'))) });
  const strip = $('held-strip');
  strip.replaceChildren(...Array.from({ length: HISTORY }, () => el('i')));
  strip.addEventListener('pointermove', e => {
    const r = strip.getBoundingClientRect();
    const i = Math.max(0, Math.min(HISTORY - 1, Math.floor((e.clientX - r.left) / r.width * HISTORY)));
    if (i !== gpuView.hover) { gpuView.hover = i; renderHeld(); }
  });
  strip.addEventListener('pointerleave', () => { gpuView.hover = null; renderHeld(); });
  $('held-legend').replaceChildren(...HELD.map(k => {
    const b = el('button');
    b.type = 'button';
    b.dataset.kind = k.id;
    const swatch = el('span', 'swatch ' + k.id);
    swatch.setAttribute('aria-hidden', 'true');
    b.append(swatch, el('span', null, k.label), el('b', null, '0 s'));
    b.addEventListener('click', () => { gpuView.held = gpuView.held === k.id ? null : k.id; renderHeld(); });
    return b;
  }));
}

// The strip: one mark per second, its legend with the seconds of each kind, and a readout of
// the hovered second (or of now).
function renderHeld() {
  const kinds = line('gpu-held'), off = HISTORY - kinds.length;
  const cells = $('held-strip').children;
  for (let c = 0; c < HISTORY; c++) {
    const k = c < off ? null : kinds[c - off];
    cells[c].className = (k ?? 'empty') + (gpuView.held && k !== gpuView.held ? ' dim' : '') + (gpuView.hover === c ? ' at' : '');
  }
  const count = id => kinds.filter(k => k === id).length;
  for (const b of $('held-legend').children) {
    b.setAttribute('aria-pressed', gpuView.held === b.dataset.kind);
    b.lastChild.textContent = count(b.dataset.kind) + ' s';
  }
  $('held-strip').setAttribute('aria-label', 'Held back in the last 2 minutes: ' + HELD.map(k => `${k.label.toLowerCase()} ${count(k.id)} s`).join(', '));
  const i = gpuView.hover == null ? kinds.length - 1 : gpuView.hover - off;
  const k = kinds[i];
  if (i < 0 || k == null) { $('held-at').replaceChildren(); return; }
  const ago = kinds.length - 1 - i;
  const w = line('gpu-power')[i], t = line('gpu-temp')[i];
  const what = [HELD.find(h => h.id === k).label.toLowerCase(), w != null && Math.round(w) + ' W', t != null && tempText(t), line('gpu-lead')[i]];
  $('held-at').replaceChildren(el('b', null, gpuView.hover == null || !ago ? 'Now' : ago + ' s ago'),
    ' ' + what.filter(Boolean).join(' · ') + (gpuView.hover == null ? ' · hover the strip to read any second' : ''));
}

// The status sentence: what held the card back, else what it is busy with. Worded for the work:
// the power limit is normal in a game, and costs time in a long export or compute job.
function gpuVerdict(g, engines, progs) {
  const kind = heldKind(g.held_by);
  const held = line('gpu-held');
  let secs = 0;
  for (let i = held.length - 1; i >= 0 && held[i] === kind; i--) secs++;
  const busy = k => engines?.[k] ?? 0;
  const work = engines ? (busy('d3') > 40 ? 'game' : busy('encode') > 25 ? 'export' : busy('compute') > 40 ? 'compute' : 'rest') : g.load > 40 ? 'busy' : 'rest';
  const leadOn = k => (progs.length ? progs.reduce((a, p) => (p.engines[k] > a.engines[k] ? p : a)) : null);
  const uses = (k, what) => {
    const p = leadOn(k);
    return p && p.engines[k] >= 0.5 ? `${programName(p)} uses ${Math.round(p.engines[k])} % of ${what}.` : '';
  };
  const PL = g.power_limit_w;
  if (kind === 'heat') {
    const hard = g.held_by.includes('heat (hardware)');
    return [`${hard ? 'Emergency heat slowdown' : 'Too hot, slowing down'} for ${secs} s`, 'At its limit the card lowers its clocks to protect itself. Check the airflow' + (hard ? ' and the fans.' : '.'), 'heat'];
  }
  if (kind === 'hw') {
    const brake = g.held_by.includes('power brake');
    return [`${brake ? 'Power supply protection' : 'Slowed down by the hardware'} for ${secs} s`,
      brake ? 'The power supply asked the card to slow down. Check its cables and the power supply.'
        : 'The card’s own protection stepped in. If it repeats, check the power cables and the power supply.', 'heat'];
  }
  if (kind === 'power') {
    const limit = PL ? `${Math.round(PL)} W, the card’s limit. ` : '';
    const game = uses('d3', 'the 3D engine');
    return [`At the power limit for ${secs} s`, limit + (work === 'export' ? 'In a long export this costs time: the card runs slower than it could.'
      : work === 'compute' ? 'In a long compute job this costs time: the card runs slower than it could.'
        : 'Normal in a game' + (work === 'game' && game ? ': ' + game : '.')), 'power'];
  }
  if (g.held_by?.includes('clock setting')) return ['Held at a fixed clock setting', 'A clock limit is set in the driver or a tuning app.', 'normal'];
  if (work === 'game') return ['Gaming, within its limits', [uses('d3', 'the 3D engine'), g.temp_margin != null && `${tempDelta(g.temp_margin)} below its limit.`].filter(Boolean).join(' '), 'normal'];
  if (work === 'export') return ['Encoding video', uses('encode', 'the video encoder'), 'normal'];
  if (work === 'compute') {
    const mem = g.vram_used != null && info.vram_total ? ` ${gib(g.vram_used)} of ${gib(info.vram_total, 0)} GB of video memory in use.` : '';
    return ['Running compute work', uses('compute', 'compute') + mem, 'normal'];
  }
  if (work === 'busy') return ['Working, within its limits', 'Nothing is holding it back.', 'normal'];
  const dec = leadOn('decode');
  return ['Resting', 'Nothing is holding it back.' + (busy('decode') > 5 && dec ? ` ${programName(dec)} is decoding video (${Math.round(dec.engines.decode)} %).` : ''), 'normal'];
}

// Programs: every program using the card, by engine and name, sorted on the chosen column.
function renderGpuPrograms(progs) {
  const q = gpuView.query.trim().toLowerCase();
  const { key, dir } = gpuView.prog;
  const fits = { all: () => true, d3: p => p.engines.d3 >= 0.5, video: p => p.engines.encode + p.engines.decode >= 0.5, compute: p => p.engines.compute >= 0.5 }[gpuView.engine];
  const value = { count: p => p.count, gpu: gpuOf, mem: p => p.mem }[key];
  const cmp = key === 'name' ? (a, b) => programName(a).localeCompare(programName(b)) : (a, b) => value(a) - value(b);
  const list = progs.filter(p => fits(p) && programName(p).toLowerCase().includes(q)).sort((a, b) => (dir === 'asc' ? 1 : -1) * cmp(a, b));
  const shown = list.slice(0, PROGRAM_ROWS);
  const busiest = Math.max(0.1, ...progs.map(gpuOf));
  $('gpu-prog-rows').replaceChildren(...shown.map(p => {
    const name = el('td', 'name', programName(p));
    name.title = programName(p);
    const g = gpuOf(p);
    const bar = el('span', 'mini'), fill = el('i');
    fill.style.width = (g / busiest * 100).toFixed(1) + '%';
    bar.append(fill);
    const cell = el('div', 'cpu-cell');
    cell.append(bar, el('span', null, g.toFixed(1)), el('span', 'engine-tag', g >= 0.5 ? ENGINE_NAMES[topEngine(p.engines)] : ''));
    const gpu = el('td');
    gpu.append(cell);
    const tr = el('tr');
    tr.append(name, el('td', 'num count', p.count), gpu, el('td', 'num', Math.round(p.mem / 2 ** 20).toLocaleString('en-US')));
    return tr;
  }));
  text('gpu-prog-hint', `${shown.length} of ${progs.length} using the card`);
  const empty = $('gpu-prog-empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.textContent = q ? `No program matches “${gpuView.query.trim()}”.` : 'No program uses this engine right now.';
}

// ---------- pages ----------

function renderCpu(s) {
  const TJ = info.tjmax ?? 100;
  const hybrid = isHybrid();
  const cores = info.cores.map((c, i) => ({ ...c, i, name: coreTiles[i].name, load: coreLoad(s, c), mhz: s.core_clocks[i] ?? null, temp: s.core_temps[i] ?? null }));
  const withTemp = cores.filter(c => c.temp != null);
  const hottest = withTemp.length ? withTemp.reduce((a, c) => (c.temp > a.temp ? c : a)) : null;
  const busiest = cores.reduce((a, c) => (c.load > a.load ? c : a));
  if (s.detail?.programs) lastPrograms = s.detail.programs;
  const lead = lastPrograms?.length ? lastPrograms.reduce((a, p) => (p.cpu > a.cpu ? p : a)) : null;

  const [verdict, why, past] = cpuVerdict(s, lead);
  text('cpu-verdict', verdict);
  text('cpu-why', why);
  text('cpu-past', past);
  $('cpu-status').className = 'status ' + (s.cpu_limit || 'normal');
  $('cpu-status-card').classList.toggle('heat', s.cpu_limit === 'heat');

  // The four readings, each against the processor's own limits.
  setKpi(kpis.load, { sub: `all ${s.threads.length} threads`, value: Math.round(s.cpu), unit: '%', pct: s.cpu, lo: '0 %', hi: '100 %',
    note: `Busiest core ${busiest.name} at ${Math.round(busiest.load)} %`, mm: minAvgMax('cpu', v => Math.round(v) + ' %') });
  const t = s.cpu_temp;
  const tState = t == null ? null : tempState(t, cpuLimits);
  const span = v => (v - 30) / (TJ - 30) * 100;
  setKpi(kpis.temp, { sub: 'package', value: temp(t), unit: tempUnit(), state: tState, pct: t == null ? 0 : span(t),
    zone: info.tjmax ? [span(cpuLimits[0]), 100 - span(cpuLimits[0])] : null, lo: tempText(30), hi: info.tjmax ? tempText(TJ) + ' limit' : '',
    note: t == null ? '' : `${tempDelta(Math.max(0, TJ - t))} below the limit` + (hottest ? ` · hottest core ${hottest.name} at ${tempText(hottest.temp)}` : ''),
    mm: minAvgMax('cpu-temp', tempText) });
  const pw = s.cpu_power, pl1 = s.cpu_pl1, pl2 = s.cpu_pl2;
  const top = pl2 ?? pl1 ?? Math.max(10, ...known(line('cpu-power')));
  setKpi(kpis.power, { sub: 'package', value: fixed(pw), unit: 'W', pct: pw == null ? 0 : pw / top * 100,
    tick: pl1 && pl2 ? [pl1 / pl2 * 100, 'PL1 ' + Math.round(pl1)] : null, lo: '0 W', hi: pl2 ? `PL2 ${Math.round(pl2)} W` : pl1 ? `PL1 ${Math.round(pl1)} W` : '',
    note: pw == null || pl1 == null ? '' : pw >= pl1 - 1 ? 'At the sustained power limit' : `${Math.round(pl1 - pw)} W below the sustained limit`,
    mm: minAvgMax('cpu-power', v => Math.round(v) + ' W') });
  // Clock: the P-cores' average against their max turbo, from the per-core readings; without
  // them, Windows' average of every core.
  const series = known(line('cpu-main-clock')).length ? 'cpu-main-clock' : 'cpu-clock';
  kpis.clock.chart.key = series;
  const now = series === 'cpu-main-clock' ? line(series).at(-1) : s.clock_ghz;
  const maxG = info.cpu_max_mhz && info.cpu_max_mhz / 1000, baseG = info.cpu_base_mhz && info.cpu_base_mhz / 1000;
  const eMax = info.cpu_e_max_mhz && info.cpu_e_max_mhz / 1000;
  const eNow = avg(known(cores.filter(c => c.kind === 'E').map(c => c.mhz)));
  setKpi(kpis.clock, { sub: series === 'cpu-main-clock' && hybrid ? 'P-cores, average' : 'average of all cores', value: now == null ? '–' : now.toFixed(2), unit: 'GHz',
    pct: now == null || !maxG ? 0 : now / maxG * 100, tick: baseG && maxG ? [baseG / maxG * 100, 'Base ' + baseG.toFixed(1)] : null,
    lo: '0', hi: maxG ? 'Max turbo ' + maxG.toFixed(1) : '',
    note: hybrid && eNow != null ? `E-cores ${ghz(eNow)} GHz` + (eMax ? `, of their ${eMax.toFixed(1)} GHz max turbo` : '') : '',
    mm: minAvgMax(series, v => v.toFixed(2)) });

  // Core map. Clock colours each core against its own type's max turbo.
  text('core-summary', hottest ? `Hottest ${hottest.name} ${tempText(hottest.temp)} · busiest ${busiest.name} ${Math.round(busiest.load)} %`
    : `Busiest ${busiest.name} ${Math.round(busiest.load)} %`);
  const groups = coreGroups(cores);
  layoutCoreMap(groups);
  groups.forEach((g, k) => { mapSubs[k].textContent = g.sub; });
  const norm = {
    load: c => c.load / 100,
    clock: c => (c.mhz == null ? 0 : c.mhz / (maxMhzOf(c) ?? info.cpu_max_mhz ?? 6000)),
    temp: c => (c.temp == null ? 0 : span(c.temp) / 100),
  }[cpuView.metric];
  const shown = { load: c => Math.round(c.load) + ' %', clock: c => (c.mhz == null ? '–' : ghz(c.mhz)), temp: c => (c.temp == null ? '–' : temp(c.temp) + '°') }[cpuView.metric];
  for (const c of cores) {
    const tile = coreTiles[c.i];
    const v = Math.max(0, Math.min(1, norm(c)));
    tile.btn.style.background = `color-mix(in srgb, var(--accent) ${(8 + 57 * v).toFixed(1)}%, var(--surface))`;
    tile.v.textContent = shown(c);
    const state = c.temp == null ? null : tempState(c.temp, cpuLimits);
    tile.n.classList.toggle('hot', !!state);
    tile.btn.setAttribute('aria-pressed', cpuView.core === c.i);
    tile.btn.title = `${tile.full} · load ${Math.round(c.load)} % · clock ${c.mhz == null ? '–' : ghz(c.mhz) + ' GHz'} · temperature `
      + (c.temp == null ? '–' : tempText(c.temp) + (state ? ` (${state[1].toLowerCase()})` : ''));
    c.threads.forEach((th, k) => { tile.fills[k].style.width = (s.threads[th] ?? 0).toFixed(1) + '%'; });
  }
  const legend = { load: ['0 %', '100 %'], clock: ['0', hybrid ? 'max turbo of its type' : maxG ? maxG.toFixed(1) + ' GHz' : 'max turbo'], temp: [tempText(30), tempText(TJ)] }[cpuView.metric];
  text('legend-lo', legend[0]);
  text('legend-hi', legend[1]);

  // Detail: the chosen core, else the hottest (or the busiest without temperatures).
  const picked = cores[cpuView.core] ?? hottest ?? busiest;
  const tile = coreTiles[picked.i];
  const max = maxMhzOf(picked);
  text('core-who', (cpuView.core != null ? '' : hottest ? 'Hottest core · ' : 'Busiest core · ') + tile.full);
  text('core-kind', { P: `Performance core · ${picked.threads.length} threads`, E: `Efficient core · cluster ${tile.cluster}`,
    C: picked.threads.length > 1 ? `${picked.threads.length} threads` : '1 thread' }[picked.kind]);
  const facts = [
    ['Load', Math.round(picked.load) + ' %'],
    ['Peak, 2 min', Math.round(Math.max(...known(line('core-load:' + picked.i)))) + ' %'],
    ['Clock', picked.mhz == null ? '–' : ghz(picked.mhz) + ' GHz'],
    [max ? `Of its ${(max / 1000).toFixed(1)} GHz max turbo` : 'Of its max turbo', picked.mhz == null || !max ? '–' : Math.round(picked.mhz / max * 100) + ' %'],
    [tile.mates ? 'Temperature, shared by ' + tile.mates : 'Temperature', picked.temp == null ? '–' : tempText(picked.temp)],
    [picked.threads.length > 1 ? 'Threads ' + picked.threads.map((_, k) => k + 1).join(' · ') : 'Thread', picked.threads.map(th => Math.round(s.threads[th] ?? 0) + ' %').join(' · ')],
  ];
  $('core-facts').replaceChildren(...facts.map(([k, v]) => {
    const d = el('div');
    d.append(el('dt', null, k), el('dd', null, v));
    return d;
  }));

  if (lastPrograms) renderPrograms(lastPrograms);

  const specRows = [
    ['Base clock', baseG && baseG.toFixed(1) + ' GHz' + (hybrid ? ' P-cores' : '')],
    ['Max turbo', maxG && maxG.toFixed(1) + ' GHz' + (hybrid ? ' P-cores' + (eMax ? ` · ${eMax.toFixed(1)} GHz E-cores` : '') : '')],
    ['Temperature limit (TjMax)', info.tjmax && tempText(info.tjmax)],
    ['Sustained power limit (PL1)', pl1 && Math.round(pl1) + ' W'],
    ['Burst power limit (PL2)', pl2 && Math.round(pl2) + ' W'],
    ['Voltage (VID)', s.cpu_vid != null && s.cpu_vid.toFixed(3) + ' V'],
  ].filter(([, v]) => v);
  $('cpu-specs').replaceChildren(...specRows.map(([k, v]) => {
    const d = el('div');
    d.append(el('dt', null, k), el('dd', null, v));
    return d;
  }));
  $('cpu-specs').parentElement.hidden = !specRows.length;
}

function renderGpu(s) {
  const g = s.gpu;
  if (!g) return;
  const r = info.gpu_rated || {};
  if (s.detail?.gpu_programs) lastGpuPrograms = s.detail.gpu_programs;
  const engines = s.detail?.gpu_engines;
  const PL = g.power_limit_w;

  const [verdict, why, tone] = gpuVerdict(g, engines, lastGpuPrograms || []);
  text('gpu-verdict', verdict);
  text('gpu-why', why);
  $('gpu-status').className = 'status ' + tone;
  $('gpu-status-card').classList.toggle('heat', tone === 'heat');

  // The four readings, each against the card's own limits.
  const busiest = engines && topEngine(engines);
  setKpi(gpuKpis.load, { sub: '3D and compute', value: fixed(g.load), unit: '%', pct: g.load, lo: '0 %', hi: '100 %',
    note: !engines ? '' : engines[busiest] >= 1 ? `Busiest engine: ${ENGINE_NAMES[busiest]} at ${Math.round(engines[busiest])} %` : 'Engines idle',
    mm: minAvgMax('gpu', v => Math.round(v) + ' %') });
  const limits = gpuLimits(g), top = limits[2] + 2;
  const span = v => (v - 30) / (top - 30) * 100;
  const t = g.temp;
  setKpi(gpuKpis.temp, { sub: 'GPU', value: temp(t), unit: tempUnit(), state: t == null ? null : tempState(t, limits), pct: t == null ? 0 : span(t),
    zone: [span(limits[0]), 100 - span(limits[0])], lo: tempText(30), hi: g.temp_margin != null ? 'Its limit' : '',
    note: t == null || g.temp_margin == null ? '' : g.temp_margin <= 0 ? 'At its limit' : `${tempDelta(g.temp_margin)} below its limit`,
    mm: minAvgMax('gpu-temp', tempText) });
  const pw = g.power_w;
  const range = r.power_limit_min_w != null && r.power_limit_max_w != null ? `${Math.round(r.power_limit_min_w)}–${Math.round(r.power_limit_max_w)} W` : '';
  setKpi(gpuKpis.power, { sub: 'board', value: fixed(pw), unit: 'W', pct: pw == null || !PL ? 0 : pw / PL * 100, lo: '0 W', hi: PL ? `Limit ${Math.round(PL)} W` : '',
    note: pw == null || !PL ? '' : pw >= PL - 2 ? 'At the power limit' : `${Math.round(PL - pw)} W below the limit` + (range ? ` · range ${range}` : ''),
    mm: minAvgMax('gpu-power', v => Math.round(v) + ' W') });
  const maxG = r.max_clock_mhz && r.max_clock_mhz / 1000, clock = g.clock_mhz != null ? g.clock_mhz / 1000 : null;
  setKpi(gpuKpis.clock, { sub: 'now', value: clock == null ? '–' : clock.toFixed(2), unit: 'GHz', pct: clock == null || !maxG ? 0 : clock / maxG * 100,
    lo: '0', hi: maxG ? `Max ${maxG.toFixed(2)} GHz` : '', note: clock == null || !maxG ? '' : `${Math.round(clock / maxG * 100)} % of its max`,
    mm: minAvgMax('gpu-clock', v => v.toFixed(2)) });

  const lowLink = g.pcie && r.pcie_max && g.pcie !== r.pcie_max;
  $('gpu-secondary').replaceChildren(...[
    ['Memory clock', g.mem_clock_mhz != null && (g.mem_clock_mhz / 1000).toFixed(1) + ' GHz'],
    ['Fan speed', g.fan != null && Math.round(g.fan) + ' %', g.fan != null && Math.round(g.fan) === 0 ? 'Fans stopped (normal at low load)' : ''],
    ['Performance state', g.pstate != null && 'P' + g.pstate, g.pstate === 0 ? 'full speed' : ''],
    // The link drops at low load to save power; that is only worth a word under load.
    ['PCIe link', g.pcie, lowLink ? (g.load < 20 ? 'saving power' : `below its ${r.pcie_max} maximum`) : ''],
  ].filter(([, v]) => v).map(([k, v, note]) => pair(k, v, note)));

  renderHeld();

  const used = g.vram_used, total = info.vram_total;
  text('vram-now', used == null ? '–' : gib(used));
  text('vram-of', total ? `of ${gib(total, 0)} GB` : 'GB');
  text('vram-free', used != null && total ? `${gib(total - used)} GB free` : '');
  $('vram-bar').style.width = used != null && total ? Math.min(100, used / total * 100).toFixed(1) + '%' : '0';
  const mm = minAvgMax('vram', v => gib(v) + ' GB');
  $('vram-mm').replaceChildren(...(mm.length ? ['2 min', ...mm] : []).map(x => el('span', null, x)));

  // Engines from the Windows counters; without them, the driver's load and video engines.
  const list = engines ? Object.entries(ENGINE_NAMES).map(([k, name]) => [name, engines[k]])
    : [['Load', g.load], ['Video encode', g.encoder], ['Video decode', g.decoder]];
  $('engines').replaceChildren(...list.filter(([, v]) => v != null && v >= 0.5).map(([name, v]) => {
    const meter = el('div', 'meter'), fill = el('i');
    fill.style.width = Math.min(100, v).toFixed(1) + '%';
    meter.append(fill);
    const row = el('div', 'engine');
    row.append(el('span', null, name), meter, el('span', null, Math.round(v) + ' %'));
    return row;
  }));
  const idle = list.filter(([, v]) => v == null || v < 0.5).map(([name]) => name);
  text('engines-idle', idle.length ? 'Idle: ' + idle.join(', ') : 'Every engine is busy');

  if (lastGpuPrograms) renderGpuPrograms(lastGpuPrograms);

  $('gpu-specs').replaceChildren(...[
    ['Driver', r.driver],
    ['Video memory', total && gib(total, 0) + ' GB'],
    ['Max core clock', maxG && maxG.toFixed(2) + ' GHz'],
    ['Max memory clock', r.max_mem_clock_mhz && (r.max_mem_clock_mhz / 1000).toFixed(1) + ' GHz'],
    ['Power limit', PL && Math.round(PL) + ' W' + (range ? ` (range ${range})` : '')],
    ['Default power limit', PL && r.default_power_limit_w && Math.round(r.default_power_limit_w) !== Math.round(PL) && Math.round(r.default_power_limit_w) + ' W'],
    ['Fastest PCIe link', r.pcie_max],
  ].filter(([, v]) => v).map(([k, v]) => pair(k, v)));
}

// ---------- Memory page: built once, filled by renderMemory ----------

// The page's controls: the part read in "Where it goes", the programs table's filter and order,
// and the paging strip's hovered second (a cell index).
const memView = { part: 'programs', show: 'all', prog: { key: 'mem', dir: 'desc' }, query: '', hover: null };
let memKpis = null;
let lastBreakdown = null;
let lastMemPrograms = null;
let lastModules = null;
const memSize = b => (b >= GIB / 10 ? gib(b) + ' GB' : Math.round(b / 2 ** 20) + ' MB');
// Every byte installed, in use then available then reserved. Parts with sub-parts list them.
const PARTS = [
  { id: 'programs', label: 'Programs', value: b => b.programs, text: 'Private memory of the running programs. They are all in the table below.' },
  { id: 'compressed', label: 'Compressed memory', value: b => b.compressed, text: 'Program memory Windows compressed instead of writing it to disk. Task Manager does not list it.' },
  { id: 'windows', label: 'Windows and drivers', value: b => b.nonpaged + b.paged + b.code + b.system_cache, text: 'The Windows kernel, its drivers and the system file cache.',
    subs: b => [['Never paged out', b.nonpaged], ['Can be paged out', b.paged], ['Driver code', b.code], ['System file cache', b.system_cache]] },
  { id: 'other', label: 'Other in use', value: b => b.other + b.modified,
    text: 'Files and DLLs shared by programs, counted once, page tables, memory locked by drivers, and changes waiting to be written to disk.',
    subs: b => [['Waiting to be written to disk', b.modified]] },
  { id: 'cache', label: 'File cache', value: b => b.standby,
    text: 'Recently used files kept in memory to open them faster. Windows gives it to programs as soon as they need it: it is available memory.' },
  { id: 'free', label: 'Free', value: b => b.free, text: 'Not used at all.' },
  { id: 'reserved', label: 'Reserved by hardware', value: b => b.reserved, text: 'Kept by the firmware and devices: Windows never gets it.' },
];
const IN_USE = ['programs', 'compressed', 'windows', 'other'];
// Growth: each program's private memory over the last 2 minutes, while the page is open.
const GROWTH_WINDOW = 120e3;
const growth = new Map();
let growthAt = 0;
let trackedSample = null;

// Series only this page charts: memory in use and available, and paging to disk.
function recordMem(s) {
  add('mem-used', s.ram_used);
  add('mem-avail', info.ram_total - s.ram_used);
  add('mem-paging', s.paging);
}

// Hard page reads also bring programs' files in, so they only count against memory when it is short.
const memShort = avail => avail != null && avail / info.ram_total < 0.1;
const pagingKind = (reads, avail) => (reads == null ? null : reads < 0.5 ? 'none' : memShort(avail) ? 'heat' : 'power');

function buildMemPage() {
  if (memKpis) return;
  const root = $('mem-kpis');
  memKpis = { used: kpiCard(root, 'In use'), avail: kpiCard(root, 'Available'), commit: kpiCard(root, 'Committed'), paging: kpiCard(root, 'Paging to disk') };
  chart(memKpis.used.spark, 'mem-used', { bare: true, max: () => info.ram_total });
  chart(memKpis.avail.spark, 'mem-avail', { bare: true, max: () => info.ram_total });
  chart(memKpis.commit.spark, 'commit', { bare: true, max: () => last?.ram_commit_limit || Math.max(1, ...known(line('commit'))) });
  chart(memKpis.paging.spark, 'mem-paging', { bare: true, max: () => Math.max(50, ...known(line('mem-paging'))) });
  const strip = $('paging-strip');
  strip.replaceChildren(...Array.from({ length: HISTORY }, () => el('i')));
  strip.addEventListener('pointermove', e => {
    const r = strip.getBoundingClientRect();
    const i = Math.max(0, Math.min(HISTORY - 1, Math.floor((e.clientX - r.left) / r.width * HISTORY)));
    if (i !== memView.hover) { memView.hover = i; renderPaging(); }
  });
  strip.addEventListener('pointerleave', () => { memView.hover = null; renderPaging(); });
  $('mem-parts').replaceChildren(...PARTS.map(p => {
    const b = el('button', 'part part-' + p.id);
    b.type = 'button';
    b.dataset.part = p.id;
    b.addEventListener('click', () => { memView.part = p.id; if (lastBreakdown) renderParts(lastBreakdown); });
    return b;
  }));
  $('mem-legend').replaceChildren(...PARTS.map(p => {
    const item = el('span', 'part-' + p.id);
    item.append(el('i'), el('span', null, p.label), el('b'));
    return item;
  }));
}

function renderPaging() {
  const reads = line('mem-paging'), avail = line('mem-avail'), off = HISTORY - reads.length;
  const cells = $('paging-strip').children;
  for (let c = 0; c < HISTORY; c++) {
    const k = c < off ? null : pagingKind(reads[c - off], avail[c - off]);
    cells[c].className = (k ?? 'empty') + (memView.hover === c ? ' at' : '');
  }
  const busy = reads.filter(v => v >= 0.5).length;
  $('paging-strip').setAttribute('aria-label', `Paging to disk in the last 2 minutes: ${busy} of ${reads.length} seconds`);
  const i = memView.hover == null ? reads.length - 1 : memView.hover - off;
  if (i < 0 || reads[i] == null) { $('paging-at').replaceChildren(); return; }
  const ago = reads.length - 1 - i;
  const commit = line('commit')[i], limit = last?.ram_commit_limit;
  const what = [Math.round(reads[i]) + ' reads/s', commit != null && limit && `committed ${Math.round(commit / limit * 100)} %`, avail[i] != null && `available ${gib(avail[i])} GB`];
  $('paging-at').replaceChildren(el('b', null, memView.hover == null || !ago ? 'Now' : ago + ' s ago'),
    ' ' + what.filter(Boolean).join(' · ') + (memView.hover == null ? ' · hover the strip to read any second' : ''));
}

function renderParts(b) {
  const installed = b.installed || info.ram_total;
  const used = IN_USE.reduce((a, id) => a + PARTS.find(p => p.id === id).value(b), 0);
  const avail = b.standby + b.free;
  const at = v => (v / installed * 100).toFixed(2) + '%';
  const [usedBracket, availBracket] = [$('bracket-used'), $('bracket-avail')];
  usedBracket.style.left = '0';
  // 6 px short of the parts they cover, so the two brackets read as two.
  usedBracket.style.width = `calc(${at(used)} - 6px)`;
  usedBracket.replaceChildren('In use ', el('b', null, memSize(used)));
  availBracket.style.left = at(used);
  availBracket.style.width = `calc(${at(avail)} - 6px)`;
  availBracket.replaceChildren('Available ', el('b', null, memSize(avail)));
  for (const button of $('mem-parts').children) {
    const p = PARTS.find(x => x.id === button.dataset.part);
    button.style.flexGrow = Math.max(0, p.value(b));
    button.setAttribute('aria-pressed', memView.part === p.id);
    button.setAttribute('aria-label', `${p.label}: ${memSize(p.value(b))}`);
    button.title = `${p.label}: ${memSize(p.value(b))}`;
  }
  [...$('mem-legend').children].forEach((item, i) => { item.lastChild.textContent = memSize(PARTS[i].value(b)); });
  const p = PARTS.find(x => x.id === memView.part);
  text('part-name', p.label);
  text('part-size', `${memSize(p.value(b))} · ${Math.round(p.value(b) / installed * 100)} % of installed`);
  text('part-text', p.text);
  $('part-subs').replaceChildren(...(p.subs ? p.subs(b) : []).map(([k, v]) => pair(k, memSize(v))));
  $('mem-programs-card').classList.toggle('linked', memView.part === 'programs');
}

// Adds this sample's programs to their 2-minute history. A gap means the page was closed, so
// older points no longer describe the last 2 minutes.
function trackGrowth(progs) {
  const now = Date.now();
  // The page brings them every second, the Overview and the widgets every 3 s.
  if (now - growthAt > 4500) growth.clear();
  growthAt = now;
  const seen = new Set(progs.map(p => p.name));
  for (const p of progs) {
    const points = growth.get(p.name) ?? growth.set(p.name, []).get(p.name);
    points.push([now, p.ram]);
    // Keep the newest point that is already 2 minutes old, and everything after it.
    while (points.length > 1 && now - points[1][0] >= GROWTH_WINDOW) points.shift();
  }
  for (const name of growth.keys()) if (!seen.has(name)) growth.delete(name);
}
const growthOf = p => {
  const points = growth.get(p.name);
  return points && growthAt - points[0][0] >= GROWTH_WINDOW - 2000 ? p.ram - points[0][1] : null;
};

// Programs: every program, by name, sorted on the chosen column; "Growing" keeps those up 50 MB or more.
function renderMemPrograms(progs) {
  const q = memView.query.trim().toLowerCase();
  const { key, dir } = memView.prog;
  const rows = progs.map(p => ({ p, g: growthOf(p) }));
  const value = { count: r => r.p.count, mem: r => r.p.ram, growth: r => r.g }[key];
  const cmp = key === 'name' ? (a, b) => programName(a.p).localeCompare(programName(b.p)) : (a, b) => value(a) - value(b);
  // Programs without 2 minutes of history stay at the end, whichever the order.
  const list = rows.filter(r => (memView.show === 'all' || r.g >= 50 * 2 ** 20) && programName(r.p).toLowerCase().includes(q))
    .sort((a, b) => (key === 'growth' && (a.g == null || b.g == null) ? (a.g == null) - (b.g == null) : (dir === 'asc' ? 1 : -1) * cmp(a, b)));
  const shown = list.slice(0, PROGRAM_ROWS);
  const largest = Math.max(1, ...progs.map(p => p.ram));
  const mb = b => Math.round(b / 2 ** 20).toLocaleString('en-US');
  $('mem-prog-rows').replaceChildren(...shown.map(({ p, g }) => {
    const name = el('td', 'name', programName(p));
    name.title = programName(p);
    const bar = el('span', 'mini'), fill = el('i');
    fill.style.width = (p.ram / largest * 100).toFixed(1) + '%';
    bar.append(fill);
    const cell = el('div', 'cpu-cell');
    cell.append(bar, el('span', null, mb(p.ram)));
    const mem = el('td');
    mem.append(cell);
    const grew = el('td', 'num growth' + (g != null && g >= 500 * 2 ** 20 ? ' big' : ''), g == null ? '–' : (g >= 0 ? '+' : '−') + mb(Math.abs(g)));
    const tr = el('tr');
    tr.append(name, el('td', 'num count', p.count), mem, grew);
    return tr;
  }));
  text('mem-prog-hint', `${shown.length} of ${progs.length} running`);
  const empty = $('mem-prog-empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.textContent = q ? `No program matches “${memView.query.trim()}”.` : 'No program grew by 50 MB or more in the last 2 minutes.';
}

// Plenty of memory free / Getting full / Under pressure: from the commit headroom, the memory
// available and paging to disk, never from "in use" alone, which the file cache inflates.
function memVerdict(s, b, progs) {
  const total = info.ram_total, limit = s.ram_commit_limit;
  const avail = total - s.ram_used, share = avail / total, pct = limit ? s.ram_commit / limit : 0;
  const reads = line('mem-paging').slice(-10);
  const sustained = test => reads.length === 10 && reads.every(v => v != null && test(v));
  const lead = progs?.length ? progs.reduce((a, p) => (p.ram > a.ram ? p : a)) : null;
  const uses = lead ? `${programName(lead)} uses the most: ${gib(lead.ram)} GB.` : '';
  if (pct > 0.95 || (sustained(v => v > 50) && share < 0.1)) {
    return ['heat', 'Under pressure', `Windows reads ${Math.round(s.paging ?? 0)} pages a second back from disk and only ${gib(avail)} GB is available. ` + uses];
  }
  if (pct >= 0.8 || share < 0.1 || (sustained(v => v >= 0.5) && share < 0.2)) {
    return ['full', 'Getting full', (limit ? `Committed ${gib(s.ram_commit)} of ${gib(limit)} GB (${Math.round(pct * 100)} %). ` : '') + uses];
  }
  const quiet = s.paging != null && reads.every(v => v == null || v < 0.5);
  return ['normal', 'Plenty of memory free', `${gib(avail)} GB available` + (b ? `, ${gib(b.standby)} GB of it file cache that Windows gives back when needed.` : '.')
    + (quiet ? ' Nothing is paging to disk.' : '')];
}

function renderMemory(s) {
  const d = s.detail || {};
  if (d.memory) lastBreakdown = d.memory;
  if (d.modules) lastModules = d.modules;
  if (d.memory_programs) {
    lastMemPrograms = d.memory_programs;
    if (s !== trackedSample) { trackedSample = s; trackGrowth(d.memory_programs); }
  }
  const b = lastBreakdown, total = info.ram_total, limit = s.ram_commit_limit;
  const avail = total - s.ram_used;
  const mods = (lastModules || []).toSorted((x, y) => x.slot.localeCompare(y.slot, undefined, { numeric: true }));
  const installed = b?.installed || mods.reduce((a, m) => a + m.size_mb * 2 ** 20, 0) || total;
  const kinds = [...new Set(mods.map(m => m.kind).filter(Boolean))].join(', ');
  text('mem-head-sub', [`${gib(installed, 0)} GB installed`, kinds, mods.length && `${mods.length} module${mods.length > 1 ? 's' : ''}`].filter(Boolean).join(' · '));

  const [tone, verdict, why] = memVerdict(s, b, lastMemPrograms);
  text('mem-verdict', verdict);
  text('mem-why', why);
  $('mem-status').className = 'status ' + tone;
  $('mem-status-card').classList.toggle('heat', tone === 'heat');
  $('mem-status-card').classList.toggle('full', tone === 'full');

  // The four readings.
  const biggest = b && IN_USE.map(id => PARTS.find(p => p.id === id)).reduce((x, y) => (y.value(b) > x.value(b) ? y : x));
  setKpi(memKpis.used, { sub: `of ${gib(total, 0)} GB`, value: gib(s.ram_used), unit: 'GB', pct: s.ram_used / total * 100, lo: '0', hi: `${gib(total, 0)} GB`,
    note: biggest ? `${biggest.label} ${memSize(biggest.value(b))}, the largest part` : '', mm: minAvgMax('mem-used', v => gib(v) + ' GB') });
  setKpi(memKpis.avail, { sub: 'free + file cache', value: gib(avail), unit: 'GB', pct: (b ? b.free : avail) / total * 100, extra: b ? b.standby / total * 100 : 0,
    lo: '0', hi: `${gib(total, 0)} GB`, note: b ? `${gib(b.standby)} GB file cache, given back when needed` : '', mm: minAvgMax('mem-avail', v => gib(v) + ' GB') });
  const pct = limit ? s.ram_commit / limit : 0;
  setKpi(memKpis.commit, { sub: limit ? `of ${gib(limit)} GB` : '', value: gib(s.ram_commit), unit: 'GB', pct: pct * 100,
    state: pct > 0.95 ? ['serious', 'Near the limit'] : pct >= 0.8 ? ['warning', 'Getting full'] : null, zone: [80, 20],
    tick: limit ? [total / limit * 100, `Memory ${gib(total, 0)}`] : null, lo: '0', hi: limit ? `${gib(limit)} GB` : '',
    note: 'Commit limit = memory + page file', mm: minAvgMax('commit', v => gib(v) + ' GB') });
  const reads = s.paging, short = memShort(avail);
  setKpi(memKpis.paging, { sub: 'hard page reads', value: reads == null ? '–' : Math.round(reads), unit: 'reads/s', pct: reads == null ? 0 : reads / 200 * 100,
    state: reads >= 0.5 && short ? ['serious', 'Memory is short'] : null, lo: '0', hi: '200/s',
    note: reads == null ? '' : reads < 0.5 ? 'None' : short ? 'Windows reads memory back from disk' : 'Normal while enough memory is available',
    mm: minAvgMax('mem-paging', v => Math.round(v) + '/s') });

  const fileSize = limit && limit > total ? limit - total : null;
  const rated = mods.find(m => m.speed && m.configured && m.configured < m.speed);
  const speed = mods.find(m => m.configured || m.speed);
  $('mem-secondary').replaceChildren(...[
    ['Compressed memory', b && memSize(b.compressed)],
    ['Page file', fileSize && s.page_file_pct != null && `${gib(fileSize * s.page_file_pct / 100)} of ${gib(fileSize, 0)} GB`,
      fileSize && s.page_file_peak_pct != null ? `peak ${gib(fileSize * s.page_file_peak_pct / 100)}` : ''],
    ['Reserved by hardware', b && memSize(b.reserved)],
    ['Speed', speed && `${speed.configured || speed.speed} MT/s`, rated ? `rated ${rated.speed}` : ''],
  ].filter(([, v]) => v).map(([k, v, note]) => pair(k, v, note)));

  renderPaging();
  if (b) renderParts(b);
  else text('part-name', 'Reading where the memory goes…');
  if (lastMemPrograms) renderMemPrograms(lastMemPrograms);

  $('modules').replaceChildren(...mods.map(m => {
    const row = el('div', 'module');
    const sp = el('span', null, (m.configured || m.speed) ? `${m.configured || m.speed} MT/s ` : '–');
    if (m.speed && m.configured && m.configured !== m.speed) sp.append(el('small', null, `rated ${m.speed}`));
    row.append(el('b', null, [m.slot, m.bank].filter(Boolean).join(' · ')), el('span', null, m.size_mb >= 1024 ? m.size_mb / 1024 + ' GB' : m.size_mb + ' MB'),
      el('span', null, m.kind || '–'), sp, el('span', null, [m.maker, m.part].filter(Boolean).join(' ')));
    return row;
  }));
  const note = $('modules-note');
  note.hidden = !rated;
  if (rated) note.textContent = `Running at ${rated.configured} of its rated ${rated.speed} MT/s. The motherboard sets this speed; it is not a fault.`;

  const sizes = [...new Set(mods.map(m => m.size_mb))];
  $('mem-specs').replaceChildren(...[
    ['Installed', `${gib(installed, 0)} GB`],
    ['Usable', `${gib(total)} GB`],
    ['Type', kinds],
    ['Modules', mods.length && (sizes.length === 1 ? `${mods.length} × ${sizes[0] >= 1024 ? sizes[0] / 1024 + ' GB' : sizes[0] + ' MB'}` : String(mods.length))],
    ['Speed', speed && `${speed.configured || speed.speed} MT/s` + (rated ? ` (rated ${rated.speed})` : '')],
    ['Commit limit', limit && `${gib(limit)} GB`],
    ['Page file', fileSize && `${gib(fileSize, 0)} GB`],
  ].filter(([, v]) => v).map(([k, v]) => pair(k, v)));
}

// ---------- shared by the Disks and Network pages ----------

// A row of radio buttons in a segmented control, rebuilt only when its choices change.
function segments(root, name, items, current, onPick) {
  const key = items.map(([v, label]) => v + '=' + label).join('|');
  if (root.dataset.key !== key) {
    root.dataset.key = key;
    root.replaceChildren(...items.map(([value, label]) => {
      const l = el('label'), input = el('input');
      input.type = 'radio';
      input.name = name;
      input.value = value;
      input.addEventListener('change', () => onPick(value));
      l.append(input, el('span', null, label));
      return l;
    }));
  }
  for (const input of root.querySelectorAll('input')) input.checked = input.value === String(current);
}

// A 2-minute strip of one mark per second, read by hovering: `kind(i)` names a cell's class.
function stripCells(strip, view, redraw) {
  strip.replaceChildren(...Array.from({ length: HISTORY }, () => el('i')));
  strip.addEventListener('pointermove', e => {
    const r = strip.getBoundingClientRect();
    const i = Math.max(0, Math.min(HISTORY - 1, Math.floor((e.clientX - r.left) / r.width * HISTORY)));
    if (i !== view.hover) { view.hover = i; redraw(); }
  });
  strip.addEventListener('pointerleave', () => { view.hover = null; redraw(); });
}

function paintStrip(strip, view, length, kind) {
  const off = HISTORY - length;
  const cells = strip.children;
  for (let c = 0; c < HISTORY; c++) cells[c].className = (c < off ? 'empty' : kind(c - off)) + (view.hover === c ? ' at' : '');
  return view.hover == null ? length - 1 : view.hover - off;
}

// The time a strip's readout describes: "Now" or "12 s ago".
const agoText = (view, i, length) => (view.hover == null || i === length - 1 ? 'Now' : (length - 1 - i) + ' s ago');

// ---------- Disks page: built once, filled by renderDisks ----------

// The page's controls: the drive the readings follow ('all' or a disk number), the Drives
// table's chip and order, the programs' order, and the Busy strip's hovered second.
const diskView = { drive: 'all', chip: 'all', sort: { key: 'name', dir: 'asc' }, prog: { key: 'total', dir: 'desc' }, hover: null, busiest: null };
let diskKpis = null;
let lastDriveInfo = null;
let lastDiskPrograms = null;
let lastDriveRows = [];
const DISK_PROGRAM_ROWS = 6;
const mbs = b => (b / 1e6).toFixed(1);
const gbWhole = b => Math.round(b / GIB).toLocaleString('en-US');
const tb = b => (b >= 1024 * GIB ? (b / 1024 / GIB).toFixed(1) + ' TB' : Math.round(b / GIB) + ' GB');
const usedOf = v => (v.total ? 1 - v.free / v.total : 0);
// Response times count as slow above 20 ms on an SSD, 50 ms on a hard drive.
const slowWords = r => (r.slowMs === 50 ? 'a hard drive' : 'an SSD');

// Series only this page charts: each drive's activity, and the reads and writes of all drives.
function recordDisk(s) {
  for (const d of s.drives) {
    add('drive-active:' + d.disk, d.active);
    add('drive-resp:' + d.disk, d.response_ms);
    add('drive-read:' + d.disk, d.read);
    add('drive-write:' + d.disk, d.write);
  }
  add('drives-read', s.drives.length ? s.drives.reduce((a, d) => a + d.read, 0) : null);
  add('drives-write', s.drives.length ? s.drives.reduce((a, d) => a + d.write, 0) : null);
}

// One row per physical drive: its live sample, what it is, and its volumes.
function driveRows(s) {
  const infoOf = new Map((lastDriveInfo || []).map(d => [d.disk, d]));
  return s.drives.map(d => {
    const i = infoOf.get(d.disk);
    const vols = s.disks.filter(v => d.mounts.includes(v.mount));
    const free = vols.reduce((a, v) => a + v.free, 0);
    const volTotal = vols.reduce((a, v) => a + v.total, 0);
    return {
      ...d, vols, free, volTotal,
      name: i?.model || 'Disk ' + d.disk,
      bus: i?.bus || '',
      health: i?.health || '',
      size: i?.size || volTotal,
      fullest: Math.max(0, ...vols.map(usedOf)),
      slowMs: vols.some(v => v.kind === 'HDD') ? 50 : 20,
      label: d.mounts.join(' ') || 'Disk ' + d.disk,
    };
  });
}

function buildDiskPage() {
  if (diskKpis) return;
  const root = $('disk-kpis');
  diskKpis = { active: kpiCard(root, 'Active time'), resp: kpiCard(root, 'Response time'), read: kpiCard(root, 'Read'), write: kpiCard(root, 'Write'), respMax: 25, rwMax: 1 };
  diskKpis.active.chart = chart(diskKpis.active.spark, '', { bare: true });
  diskKpis.resp.chart = chart(diskKpis.resp.spark, '', { bare: true, max: () => diskKpis.respMax });
  diskKpis.read.chart = chart(diskKpis.read.spark, 'drives-read', { bare: true, max: () => diskKpis.rwMax });
  diskKpis.write.chart = chart(diskKpis.write.spark, 'drives-write', { bare: true, tone: 'light', max: () => diskKpis.rwMax });
  stripCells($('busy-strip'), diskView, renderBusy);
  // A click anywhere on a drive's row follows that drive; a second click goes back to all.
  $('drive-rows').addEventListener('click', e => {
    const row = e.target.closest('tr');
    if (row) pickDrive(diskView.drive === Number(row.dataset.disk) ? 'all' : Number(row.dataset.disk));
  });
}

// The busiest drive now; the one shown keeps its place until another is 5 points busier, so the
// readings and the strip do not jump between idle drives.
function busiestRow(rows) {
  const top = rows.reduce((a, r) => (!a || r.active > a.active ? r : a), null);
  const kept = rows.find(r => r.disk === diskView.busiest);
  const pick = kept && top.active <= kept.active + 5 ? kept : top;
  diskView.busiest = pick?.disk;
  return pick;
}

function pickDrive(disk) {
  diskView.drive = disk;
  diskView.hover = null;
  rerender();
}

// Health first, then space, then a slow or busy drive.
function diskVerdict(rows) {
  if (!rows.length) return ['normal', 'No drive activity to show', 'Windows did not give its drive counters.'];
  const bad = rows.find(r => r.health === 'Unhealthy') || rows.find(r => r.health === 'Warning');
  const vols = rows.flatMap(r => r.vols);
  const full = vols.length ? vols.reduce((a, v) => (usedOf(v) > usedOf(a) ? v : a)) : null;
  const lasting = (key, test) => { const a = line(key).slice(-5); return a.length === 5 && a.every(v => v != null && test(v)); };
  const slow = rows.find(r => lasting('drive-resp:' + r.disk, v => v > r.slowMs));
  const busy = rows.find(r => lasting('drive-active:' + r.disk, v => v > 90));
  const busiest = rows.reduce((a, r) => (r.active > a.active ? r : a));
  if (bad) {
    return [bad.health === 'Unhealthy' ? 'heat' : 'full', `${bad.name}: ${bad.health}`,
      `Windows reports ${bad.health === 'Unhealthy' ? 'a fault' : 'a warning'} for this drive. Back up what matters on ${bad.label} and check it with the maker’s tool.`];
  }
  if (full && usedOf(full) >= 0.97) return ['heat', `${full.mount} is almost full`, `${tb(full.free)} free of ${tb(full.total)}. Programs may fail to save on it.`];
  if (full && usedOf(full) >= 0.9) return ['full', `${full.mount} is getting full`, `${tb(full.free)} free of ${tb(full.total)}.`];
  if (slow) return ['full', `${slow.label} is slow to answer`, `Response time over ${slow.slowMs} ms for 5 s, slow for ${slowWords(slow)}.`];
  if (busy) {
    return ['power', `${busy.name} is busy`, (busy.read > busy.write ? 'Reading ' + mbs(busy.read) : 'Writing ' + mbs(busy.write))
      + ` MB/s, ${Math.round(busy.active)} % active. That is normal during a copy: the drive is the limit right now.`];
  }
  const n = rows.length === 1 ? '1 drive' : rows.length + ' drives';
  const healthy = rows.every(r => r.health === 'Healthy') ? (rows.length === 1 ? ', healthy' : ', all healthy') : '';
  return ['normal', n + healthy, `${tb(vols.reduce((a, v) => a + v.free, 0))} free across them. Most active: ${busiest.label} at ${Math.round(busiest.active)} %.`];
}

function renderBusy() {
  const r = lastDriveRows.find(x => x.disk === diskView.drive) || lastDriveRows.find(x => x.disk === diskView.busiest);
  if (!r) return;
  text('busy-title', `Busy · ${r.label} ${r.name}`);
  const active = line('drive-active:' + r.disk), resp = line('drive-resp:' + r.disk);
  const i = paintStrip($('busy-strip'), diskView, active.length, k => (active[k] == null ? 'empty' : resp[k] > r.slowMs ? 'hw' : active[k] > 90 ? 'busy' : ''));
  const busy = active.filter(v => v > 90).length;
  $('busy-strip').setAttribute('aria-label', `Busy seconds of ${r.label} in the last 2 minutes: ${busy} of ${active.length}`);
  if (i < 0 || active[i] == null) { $('busy-at').replaceChildren(); return; }
  const rd = line('drive-read:' + r.disk)[i], wr = line('drive-write:' + r.disk)[i];
  $('busy-at').replaceChildren(el('b', null, agoText(diskView, i, active.length)),
    ` ${Math.round(active[i])} % active · ${(resp[i] ?? 0).toFixed(1)} ms · read ${mbs(rd ?? 0)} · write ${mbs(wr ?? 0)} MB/s` + (diskView.hover == null ? ' · hover to read any second' : ''));
}

function renderDriveTable(rows) {
  const types = [...new Set(rows.map(r => r.bus).filter(Boolean))];
  if (diskView.chip !== 'all' && !types.includes(diskView.chip)) diskView.chip = 'all';
  segments($('drive-chips'), 'drive-chip', [['all', 'All'], ...types.map(t => [t, t])], diskView.chip, v => { diskView.chip = v; rerender(); });
  const { key, dir } = diskView.sort;
  const value = { name: r => r.name.toLowerCase(), type: r => r.bus, health: r => r.health, used: r => r.fullest, size: r => r.size, free: r => r.free, active: r => r.active, read: r => r.read, write: r => r.write }[key];
  const list = rows.filter(r => diskView.chip === 'all' || r.bus === diskView.chip)
    .sort((a, b) => { const x = value(a), y = value(b); return (x < y ? -1 : x > y ? 1 : 0) * (dir === 'asc' ? 1 : -1); });
  const largest = Math.max(1, ...rows.map(r => r.size));
  $('drive-rows').replaceChildren(...list.map(r => {
    const tr = el('tr', diskView.drive === r.disk ? 'on' : null);
    tr.dataset.disk = r.disk;
    const pick = el('button', 'row-pick', r.name);
    pick.type = 'button';
    pick.title = r.name;
    pick.setAttribute('aria-pressed', diskView.drive === r.disk);
    const name = el('td', 'name');
    name.append(pick, el('small', null, r.vols.map(v => `${v.mount} ${v.label} · ${Math.round(usedOf(v) * 100)} % used`).join(' · ') || 'No volume'));
    const health = el('td', 'health ' + (r.health === 'Unhealthy' ? 'serious' : r.health === 'Warning' ? 'warning' : r.health ? 'ok' : 'unknown'), r.health || 'Not reported');
    // The bar's length is the drive's size against the largest; inside, its volumes' used and free space.
    const cap = el('span', 'cap'), used = el('i', r.fullest >= 0.97 ? 'serious' : r.fullest >= 0.9 ? 'warning' : null), free = el('i', 'free');
    cap.style.width = (r.size / largest * 100).toFixed(1) + '%';
    used.style.flexGrow = r.volTotal - r.free;
    free.style.flexGrow = r.free;
    cap.append(used, free);
    cap.title = `${tb(r.free)} free of ${tb(r.size)}`;
    const space = el('td', 'space');
    space.append(cap);
    const freeCell = el('td', 'num free-cell' + (r.fullest >= 0.97 ? ' serious' : r.fullest >= 0.9 ? ' warning' : ''), gbWhole(r.free));
    if (r.fullest >= 0.9) freeCell.title = 'Almost full';
    tr.append(name, el('td', 'opt', r.bus || '–'), health, space, el('td', 'num opt', gbWhole(r.size)), freeCell,
      el('td', 'num opt', Math.round(r.active)), el('td', 'num opt', mbs(r.read)), el('td', 'num opt', mbs(r.write)));
    return tr;
  }));
}

function renderDiskPrograms() {
  const empty = $('disk-prog-empty');
  const progs = lastDiskPrograms;
  // Without the counters there is nothing to sort: the table steps aside for the explanation.
  $('disk-prog-table').hidden = !progs;
  if (!progs) {
    $('disk-prog-rows').replaceChildren();
    empty.hidden = false;
    empty.textContent = info.admin ? 'Measuring…'
      : 'Windows keeps these counters for administrators only, and Corelume reads them through its sensor helper, which is not running. Reinstalling Corelume sets it up.';
    return;
  }
  const { key, dir } = diskView.prog;
  const value = { read: p => p.read, write: p => p.write, total: p => p.read + p.write }[key];
  const cmp = key === 'name' ? (a, b) => programName(a).localeCompare(programName(b)) : (a, b) => value(a) - value(b);
  const shown = progs.toSorted((a, b) => (dir === 'asc' ? 1 : -1) * cmp(a, b)).slice(0, DISK_PROGRAM_ROWS);
  const top = Math.max(1, ...progs.map(p => p.read + p.write));
  $('disk-prog-rows').replaceChildren(...shown.map(p => {
    const name = el('td', 'name', programName(p));
    name.title = programName(p);
    const bar = el('span', 'rw-bar'), r = el('i'), w = el('i', 'light');
    r.style.width = (p.read / top * 100).toFixed(1) + '%';
    w.style.width = (p.write / top * 100).toFixed(1) + '%';
    bar.append(r, w);
    const both = el('td');
    both.append(bar);
    const tr = el('tr');
    tr.append(name, el('td', 'num', mbs(p.read)), el('td', 'num', mbs(p.write)), both);
    return tr;
  }));
  empty.hidden = progs.length > 0;
  if (!progs.length) empty.textContent = 'No program is reading or writing the drives right now.';
}

function renderDisks(s) {
  if (s.detail?.drives) lastDriveInfo = s.detail.drives;
  if (s.detail && 'drives' in s.detail) lastDiskPrograms = s.detail.disk_programs ?? null;
  const rows = driveRows(s);
  lastDriveRows = rows;
  if (diskView.drive !== 'all' && !rows.some(r => r.disk === diskView.drive)) diskView.drive = 'all';
  const sel = rows.find(r => r.disk === diskView.drive);
  const vols = rows.flatMap(r => r.vols);
  const total = rows.reduce((a, r) => a + r.size, 0);
  text('disk-head-sub', [rows.length && (rows.length === 1 ? '1 drive' : rows.length + ' drives'), total && tb(total), vols.length && (vols.length === 1 ? '1 volume' : vols.length + ' volumes')].filter(Boolean).join(' · '));

  const [tone, verdict, why] = diskVerdict(rows);
  text('disk-verdict', verdict);
  text('disk-why', why);
  $('disk-status').className = 'status ' + tone;
  $('disk-status-card').classList.toggle('heat', tone === 'heat');
  $('disk-status-card').classList.toggle('full', tone === 'full');

  segments($('disk-picks'), 'disk-pick', [['all', 'All drives'], ...rows.map(r => [String(r.disk), r.label])], diskView.drive, v => pickDrive(v === 'all' ? 'all' : Number(v)));
  if (!rows.length) return;

  // The four readings: activity of the chosen drive (or the busiest now), rates of the chosen drive or all.
  const focus = sel || busiestRow(rows);
  const k = diskKpis;
  k.active.chart.key = 'drive-active:' + focus.disk;
  k.resp.chart.key = 'drive-resp:' + focus.disk;
  const [rKey, wKey] = sel ? ['drive-read:' + sel.disk, 'drive-write:' + sel.disk] : ['drives-read', 'drives-write'];
  k.read.chart.key = rKey;
  k.write.chart.key = wKey;
  k.respMax = focus.slowMs * 1.25;
  k.rwMax = Math.max(1, ...known(line(rKey)), ...known(line(wKey)));
  setKpi(k.active, { sub: sel ? sel.label : 'busiest drive · ' + focus.label, value: Math.round(focus.active), unit: '%', pct: focus.active, lo: '0 %', hi: '100 %',
    note: focus.active > 90 ? 'Busy: the drive is the limit right now' : 'Share of the second the drive was working',
    mm: minAvgMax('drive-active:' + focus.disk, v => Math.round(v) + ' %') });
  const slow = focus.response_ms > focus.slowMs;
  setKpi(k.resp, { sub: focus.label, value: focus.response_ms.toFixed(1), unit: 'ms', pct: focus.response_ms / k.respMax * 100, tone: slow ? 'warning' : '', zone: [80, 20],
    lo: '0', hi: k.respMax + ' ms', note: slow ? `Slow for ${slowWords(focus)}` : `Fast: ${slowWords(focus)} answers in under ${focus.slowMs} ms`,
    mm: minAvgMax('drive-resp:' + focus.disk, v => v.toFixed(1) + ' ms') });
  const src = sel || { read: rows.reduce((a, r) => a + r.read, 0), write: rows.reduce((a, r) => a + r.write, 0) };
  setKpi(k.read, { sub: sel ? sel.label : 'all drives', value: mbs(src.read), unit: 'MB/s', noBar: true, note: 'Speed limits are not known for every drive, so no bar', mm: minAvgMax(rKey, mbs) });
  setKpi(k.write, { sub: sel ? sel.label : 'all drives', value: mbs(src.write), unit: 'MB/s', noBar: true, note: 'Write is drawn in the lighter blue', mm: minAvgMax(wKey, mbs) });

  const buses = Object.entries(rows.reduce((a, r) => ({ ...a, [r.bus || 'Other']: (a[r.bus || 'Other'] || 0) + 1 }), {})).map(([b, n]) => `${n} ${b}`);
  const fs = [...new Set(vols.map(v => v.fs).filter(Boolean))];
  $('disk-secondary').replaceChildren(...[
    ['Queue length', String(Math.round(focus.queue)), focus.label],
    ['Free space', tb(vols.reduce((a, v) => a + v.free, 0)), 'of ' + tb(vols.reduce((a, v) => a + v.total, 0))],
    ['Drives', String(rows.length), buses.join(' · ')],
    ['File system', fs.join(', '), fs.length === 1 ? (vols.length > 1 ? 'all volumes' : '') : ''],
  ].filter(([, v]) => v).map(([key, v, note]) => pair(key, v, note)));
  text('slow-limit', `Slow (response over ${focus.slowMs} ms)`);

  renderBusy();
  renderDriveTable(rows);
  renderDiskPrograms();
  $('disk-specs').replaceChildren(...[
    ['Drives', rows.map(r => r.name + (r.bus ? ` (${r.bus})` : '')).join(' · ')],
    ['Total', total && tb(total)],
    ['Free', tb(vols.reduce((a, v) => a + v.free, 0))],
  ].filter(([, v]) => v).map(([key, v]) => pair(key, v)));
}

// ---------- Network page: built once, filled by renderNetwork ----------

// The adapter the page follows (null: the one carrying the traffic), the programs' filter and
// order, and the error strip's hovered second.
const netView = { adapter: null, prog: { key: 'conns', dir: 'desc' }, query: '', hover: null };
let netKpis = null;
let lastNetDetails = null;
let lastNetPrograms = null;
let copiedTimer = 0;
const mbit = b => { const v = b * 8 / 1e6; return v >= 100 ? String(Math.round(v)) : v >= 10 ? v.toFixed(0) : v.toFixed(1); };
const linkText = bps => (bps >= 1e9 ? +(bps / 1e9).toFixed(1) + ' Gbit/s' : Math.round(bps / 1e6) + ' Mbit/s');

// Series only this page charts: each adapter's errors and drops per second.
function recordNet(s) {
  for (const a of s.adapters) add('errors:' + a.name, a.errors);
}

function buildNetPage() {
  if (netKpis) return;
  const root = $('net-kpis');
  netKpis = { down: kpiCard(root, 'Download'), up: kpiCard(root, 'Upload'), link: kpiCard(root, 'Link speed'), errors: kpiCard(root, 'Errors'), peak: 1 };
  netKpis.down.chart = chart(netKpis.down.spark, '', { bare: true, max: () => netKpis.peak });
  netKpis.up.chart = chart(netKpis.up.spark, '', { bare: true, tone: 'light', max: () => netKpis.peak });
  netKpis.link.spark.hidden = true;
  netKpis.errors.chart = chart(netKpis.errors.spark, '', { bare: true, tone: 'warning', max: () => Math.max(5, ...known(line(netKpis.errors.chart.key))) });
  stripCells($('errors-strip'), netView, renderErrors);
}

// With two connections, Windows sends the traffic through the one with a gateway and the
// lowest interface metric.
// shortcut: route metrics are left out; read the default route (GetBestRoute2) if a PC with
// two gateways shows the wrong one as in use.
function inUseAdapter(adapters, details) {
  const routed = adapters.map(a => [a, details.get(a.name)]).filter(([, d]) => d?.gateways.length);
  if (!routed.length) return adapters.toSorted((x, y) => y.down + y.up - (x.down + x.up))[0] || null;
  return routed.reduce((a, b) => (b[1].metric < a[1].metric ? b : a))[0];
}

function netVerdict(a, d, inUse) {
  if (!a) return ['heat', 'No network', 'No network adapter is connected.'];
  if (inUse && a.name !== inUse.name) return ['normal', `${a.name} connected, not carrying traffic`, `Windows sends the traffic through ${inUse.name}.`];
  if (d && !d.gateways.length) return ['full', 'Limited: no gateway', `${a.name} is connected but has no router address, so only this local network is reachable.`];
  const errs = line('errors:' + a.name);
  const errSum = errs.reduce((x, y) => x + (y || 0), 0);
  if (a.usual_bps && a.link_bps < a.usual_bps) {
    return ['full', `Link running at ${linkText(a.link_bps)} (usually ${linkText(a.usual_bps)})`, 'Often a worn cable or a port that renegotiated: try another cable or port.'];
  }
  if (errs.slice(-10).filter(v => v > 0).length >= 3) return ['full', `Errors and drops on ${a.name}`, `${errSum} in the last 2 minutes. Check the cable, or the router if it keeps on.`];
  const type = a.kind || 'its adapter';
  if (a.link_bps && a.down * 8 > a.link_bps * 0.6) {
    return ['normal', `Connected by ${type}, downloading fast`, `${mbit(a.down)} Mbit/s, ${Math.round(a.down * 8 / a.link_bps * 100)} % of the ${linkText(a.link_bps)} link. A full link is normal during a download.`];
  }
  return ['normal', `Connected by ${type}` + (a.link_bps ? ` at ${linkText(a.link_bps)}` : ''),
    `Light traffic: ${mbit(a.down)} Mbit/s down, ${mbit(a.up)} up.` + (d?.gateways.length ? ` Gateway ${d.gateways[0]}.` : '')];
}

function renderErrors() {
  const a = netView.current;
  if (!a) return;
  const errs = line('errors:' + a.name), down = line('down:' + a.name), up = line('up:' + a.name);
  const i = paintStrip($('errors-strip'), netView, errs.length, k => (errs[k] == null ? 'empty' : errs[k] > 0 ? 'heat' : ''));
  $('errors-strip').setAttribute('aria-label', `Seconds with errors or drops in the last 2 minutes: ${errs.filter(v => v > 0).length}`);
  if (i < 0 || errs[i] == null) { $('errors-at').replaceChildren(); return; }
  $('errors-at').replaceChildren(el('b', null, agoText(netView, i, errs.length)),
    ` ${errs[i] ? errs[i] + ' errors or drops' : 'none'} · ${mbit(down.at(i - errs.length) ?? 0)} down · ${mbit(up.at(i - errs.length) ?? 0)} up Mbit/s`);
}

// This PC → adapter → gateway → DNS, each address a button that copies it.
function renderPath(a, d) {
  const copy = value => {
    const b = el('button', 'addr', value);
    b.type = 'button';
    b.title = 'Copy ' + value;
    b.addEventListener('click', () => {
      const done = msg => {
        text('path-copied', msg);
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => text('path-copied', ''), 2500);
      };
      navigator.clipboard.writeText(value).then(() => done('Copied ' + value), () => done('Could not copy ' + value));
    });
    return b;
  };
  const errs = line('errors:' + a.name).reduce((x, y) => x + (y || 0), 0);
  const slow = a.usual_bps && a.link_bps < a.usual_bps;
  const steps = [
    { kind: 'This PC', title: 'This PC', addrs: d?.ips.filter(ip => !ip.includes(':')) || [], note: 'IPv4 address',
      link: a.link_bps ? linkText(a.link_bps) + (slow ? ` (usually ${linkText(a.usual_bps)})` : '') : '', warn: slow },
    { kind: (a.kind || 'Network') + ' adapter', title: d?.description || a.name, addrs: d?.mac ? [d.mac] : [], note: errs ? `${errs} errors or drops in 2 min` : 'No errors in 2 min', link: '', warn: errs > 0 },
    { kind: 'Gateway (router)', title: d?.gateways.length ? 'Router' : 'No gateway', addrs: d?.gateways || [], note: 'Where traffic leaves this network', link: '' },
    { kind: 'DNS servers', title: 'Name lookups', addrs: d?.dns || [], note: 'Turn names into addresses', link: null },
  ];
  $('net-path').replaceChildren(...steps.flatMap((step, n) => {
    const box = el('div', 'step' + (step.warn && n === 1 ? ' warn' : ''));
    const addrs = el('div', 'addrs');
    addrs.append(...(step.addrs.length ? step.addrs.map(copy) : [el('span', 'none', '–')]));
    box.append(el('span', 'kind', step.kind), el('b', null, step.title), addrs, el('span', 'note', step.note));
    box.querySelector('b').title = step.title;
    if (step.link === null) return [box];
    const link = el('div', 'link' + (step.warn && n === 0 ? ' warn' : ''));
    link.setAttribute('aria-hidden', 'true');
    link.append(el('span', null, step.link), el('i'));
    return [box, link];
  }));
}

function renderNetPrograms() {
  const progs = lastNetPrograms;
  const empty = $('net-prog-empty');
  if (!progs) { $('net-prog-rows').replaceChildren(); empty.hidden = false; empty.textContent = 'Reading the open connections…'; return; }
  const q = netView.query.trim().toLowerCase();
  const { key, dir } = netView.prog;
  const value = { count: p => p.count, conns: p => p.connections }[key];
  const cmp = key === 'name' ? (a, b) => programName(a).localeCompare(programName(b)) : (a, b) => value(a) - value(b);
  const list = progs.filter(p => programName(p).toLowerCase().includes(q)).sort((a, b) => (dir === 'asc' ? 1 : -1) * cmp(a, b));
  const shown = list.slice(0, PROGRAM_ROWS);
  const most = Math.max(1, ...progs.map(p => p.connections));
  $('net-prog-rows').replaceChildren(...shown.map(p => {
    const name = el('td', 'name', programName(p));
    name.title = programName(p);
    const bar = el('span', 'mini'), fill = el('i');
    fill.style.width = (p.connections / most * 100).toFixed(1) + '%';
    bar.append(fill);
    const cell = el('div', 'cpu-cell');
    cell.append(bar, el('span', null, p.connections));
    const conns = el('td');
    conns.append(cell);
    const tr = el('tr');
    tr.append(name, el('td', 'num count', p.count), conns);
    return tr;
  }));
  const total = progs.reduce((a, p) => a + p.connections, 0);
  text('net-prog-hint', `${total} open connections · ${list.length} programs`);
  empty.hidden = list.length > 0;
  if (!list.length) empty.textContent = q ? `No program matches “${netView.query.trim()}”.` : 'No program holds a connection to another machine.';
}

function renderNetwork(s) {
  if (s.detail?.adapters) lastNetDetails = new Map(s.detail.adapters.map(d => [d.name, d]));
  if (s.detail?.net_programs) lastNetPrograms = s.detail.net_programs;
  const details = lastNetDetails || new Map();
  const inUse = inUseAdapter(s.adapters, details);
  const a = s.adapters.find(x => x.name === netView.adapter) || inUse;
  netView.current = a;
  const d = a && details.get(a.name);
  segments($('net-picks'), 'net-pick', s.adapters.map(x => [x.name, x.name]), a?.name, v => { netView.adapter = v; netView.hover = null; rerender(); });
  $('net-picks').hidden = s.adapters.length < 2;
  text('net-head-sub', [d?.description, d?.ips.find(ip => !ip.includes(':'))].filter(Boolean).join(' · '));

  const [tone, verdict, why] = netVerdict(a, d, inUse);
  text('net-verdict', verdict);
  text('net-why', why);
  $('net-status').className = 'status ' + tone;
  $('net-status-card').classList.toggle('heat', tone === 'heat');
  $('net-status-card').classList.toggle('full', tone === 'full');
  if (!a) return;

  // The four readings for the chosen adapter. Rates are bytes in the history, Mbit/s on screen.
  const k = netKpis;
  const [dKey, uKey, eKey] = ['down:', 'up:', 'errors:'].map(p => p + a.name);
  k.down.chart.key = dKey;
  k.up.chart.key = uKey;
  k.errors.chart.key = eKey;
  k.peak = Math.max(1, ...known(line(dKey)), ...known(line(uKey)));
  const link = a.link_bps, mmRate = key => minAvgMax(key, mbit);
  setKpi(k.down, { sub: link ? 'of ' + linkText(link) : '', value: mbit(a.down), unit: 'Mbit/s', pct: link ? a.down * 8 / link * 100 : 0, lo: '0', hi: link ? linkText(link) : '',
    note: link ? Math.round(a.down * 8 / link * 100) + ' % of the link' : '', mm: mmRate(dKey) });
  setKpi(k.up, { sub: link ? 'of ' + linkText(link) : '', value: mbit(a.up), unit: 'Mbit/s', pct: link ? a.up * 8 / link * 100 : 0, tone: 'light', lo: '0', hi: link ? linkText(link) : '',
    note: 'Upload is drawn in the lighter blue', mm: mmRate(uKey) });
  const slow = a.usual_bps && link < a.usual_bps;
  const [lv, lu] = link >= 1e9 ? [+(link / 1e9).toFixed(1), 'Gbit/s'] : [Math.round(link / 1e6), 'Mbit/s'];
  setKpi(k.link, { sub: a.kind, value: link ? lv : '–', unit: link ? lu : '', pct: a.usual_bps ? link / a.usual_bps * 100 : 0, noBar: !a.usual_bps, tone: slow ? 'warning' : '',
    lo: '0', hi: a.usual_bps ? 'usual ' + linkText(a.usual_bps) : '',
    note: slow ? 'Below its usual speed' : a.kind === 'Wi-Fi' ? 'Wi-Fi speed moves with the signal' : 'The speed the adapter agreed with the router', mm: [] });
  const errs = line(eKey).reduce((x, y) => x + (y || 0), 0);
  setKpi(k.errors, { sub: 'last 2 minutes', value: errs, unit: errs === 1 ? 'packet' : 'packets', pct: Math.min(100, errs), tone: errs ? 'warning' : '', lo: '0', hi: '',
    note: errs ? 'Errors and dropped packets' : 'None', mm: minAvgMax(eKey, v => Math.round(v)) });

  renderPath(a, d);
  renderErrors();
  renderNetPrograms();
  const others = s.adapters.filter(x => x.name !== a.name).map(x => `${x.name} (${inUse && x.name === inUse.name ? 'in use' : 'connected, no traffic'})`);
  $('net-specs').replaceChildren(...[
    ['Adapter', d?.description],
    ['Type', a.kind],
    ['Address', d?.ips.join(', ')],
    ['MAC address', d?.mac],
    ['Received since it connected', bytes(a.rx)],
    ['Sent since it connected', bytes(a.tx)],
    ['Also available', others.join(', ')],
  ].filter(([, v]) => v).map(([key, v]) => pair(key, v)));
}

// ---------- Overview: one row per component, then programs beside the readings you choose ----------

// The page's controls: the strips' hovered second, the programs' order, the tile editor.
const ovView = { hover: null, prog: { key: 'cpu', dir: 'desc' }, editing: false, adding: false, addComp: 'cpu' };
let ovRows = null;
let lastGpuEngines = null;
const OV_PROGRAM_ROWS = 6;
const COMPONENTS = [['cpu', 'Processor'], ['gpu', 'Graphics'], ['memory', 'Memory'], ['disks', 'Disks'], ['network', 'Network']];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sumOf = a => a.reduce((x, y) => x + (y || 0), 0);

// Series only this page charts: the fullest volume's free space and its letter.
function recordOverview(s) {
  const full = s.disks.reduce((a, v) => (!a || usedOf(v) > usedOf(a) ? v : a), null);
  add('disk-free', full?.free);
}

// A reading: a figure, its bar (pct, an optional warm zone, the bar's colour) and a note.
const reading = (label, value, unit, pct, note, more = {}) => ({ label, value, unit, pct, note, zone: null, tone: '', ...more });
const noReading = (label, note) => reading(label, '–', '', 0, note);

// Each component as its page judges it: tone, verdict and reason from the page's own function,
// its two lead figures, and the strip it draws (lead series, scale, colour of each second).
function overviewRows(s) {
  const rows = [];
  const lead = lastPrograms?.length ? lastPrograms.reduce((a, p) => (p.cpu > a.cpu ? p : a)) : null;
  const [cv, cw] = cpuVerdict(s, lead);
  const tj = info.tjmax ?? 100;
  const heldKinds = line('cpu-limit');
  rows.push({ id: 'cpu', name: 'Processor', spec: info.cpu_name.replace(/^(Intel Core|AMD) /, ''), tone: info.temp_error ? 'normal' : s.cpu_limit || 'normal', verdict: cv, why: cw,
    figs: [reading('Load', Math.round(s.cpu), '%', s.cpu, s.cpu_power != null ? `${Math.round(s.cpu_power)} W` : ''),
      s.cpu_temp == null ? noReading('Temperature', 'needs administrator')
        : reading('Temperature', temp(s.cpu_temp), tempUnit(), s.cpu_temp / tj * 100, `limit ${tempText(tj)}`,
          { zone: [(tj - 15) / tj * 100, 15 / tj * 100], tone: tempState(s.cpu_temp, cpuLimits)?.[0] ?? '' })],
    strip: { key: 'cpu', max: 100, kind: i => heldKinds.at(i - line('cpu').length) || '', read: v => Math.round(v) + ' %' } });

  const g = s.gpu;
  if (g && !info.gpu_error) {
    const [gv, gw, gt] = gpuVerdict(g, lastGpuEngines, lastGpuPrograms || []);
    const limit = g.temp != null && g.temp_margin != null ? g.temp + g.temp_margin : GPU_LIMITS[2];
    const held = line('gpu-held');
    rows.push({ id: 'gpu', name: 'Graphics', spec: (info.gpu_name || '').replace(/^NVIDIA (GeForce )?/, ''), tone: gt, verdict: gv, why: gw,
      figs: [reading('Load', Math.round(g.load ?? 0), '%', g.load ?? 0, g.power_w != null ? `${Math.round(g.power_w)} of ${Math.round(g.power_limit_w ?? 0)} W` : ''),
        g.temp == null ? noReading('Temperature', '')
          : reading('Temperature', temp(g.temp), tempUnit(), g.temp / limit * 100, g.temp_margin != null ? `${tempDelta(g.temp_margin)} below its limit` : '',
            { zone: [(limit - 15) / limit * 100, 15 / limit * 100], tone: tempState(g.temp, gpuLimits(g))?.[0] ?? '' })],
      strip: { key: 'gpu', max: 100, kind: i => ({ power: 'power', heat: 'heat', hw: 'heat' })[held.at(i - line('gpu').length)] || '', read: v => Math.round(v) + ' %' } });
  } else {
    rows.push({ id: 'gpu', name: 'Graphics', spec: '', tone: 'normal', verdict: 'No graphics card readings', why: info.gpu_error || '',
      figs: [noReading('Load', ''), noReading('Temperature', '')], strip: { key: 'gpu', max: 100, kind: () => '', read: () => '–' } });
  }

  const total = info.ram_total, limit = s.ram_commit_limit;
  const [mt, mv, mw] = memVerdict(s, lastBreakdown, lastMemPrograms);
  const reads = line('mem-paging'), avail = line('mem-avail');
  rows.push({ id: 'memory', name: 'Memory', spec: `${gib(lastBreakdown?.installed || total, 0)} GB`, tone: mt, verdict: mv, why: mw,
    figs: [reading('In use', gib(s.ram_used), 'GB', s.ram_used / total * 100, `of ${gib(total, 0)} GB`, { tone: memShort(total - s.ram_used) ? 'serious' : '' }),
      limit ? reading('Committed', gib(s.ram_commit), 'GB', s.ram_commit / limit * 100, `of ${gib(limit)} GB`, { zone: [80, 20], tone: s.ram_commit / limit >= 0.8 ? 'warning' : '' })
        : noReading('Committed', '')],
    strip: { key: 'mem-used', max: total, kind: i => ({ power: 'power', heat: 'heat' })[pagingKind(reads.at(i - line('mem-used').length), avail.at(i - line('mem-used').length))] || '',
      read: v => gib(v) + ' GB' } });

  const drives = driveRows(s);
  const [dt, dv, dw] = diskVerdict(drives);
  const busiest = drives.length ? busiestRow(drives) : null;
  const full = s.disks.reduce((a, v) => (!a || usedOf(v) > usedOf(a) ? v : a), null);
  const size = drives.reduce((a, r) => a + r.size, 0);
  const resp = busiest ? line('drive-resp:' + busiest.disk) : [];
  rows.push({ id: 'disks', name: 'Disks', spec: [drives.length && (drives.length === 1 ? '1 drive' : drives.length + ' drives'), size && tb(size)].filter(Boolean).join(' · '),
    tone: dt, verdict: dv, why: dw,
    figs: [busiest ? reading('Active time', Math.round(busiest.active), '%', busiest.active, `busiest · ${busiest.label}`) : noReading('Active time', ''),
      full ? reading(`${full.mount} free`, gbWhole(full.free), 'GB', usedOf(full) * 100, `of ${gbWhole(full.total)} GB`,
        { zone: [90, 10], tone: usedOf(full) >= 0.97 ? 'serious' : usedOf(full) >= 0.9 ? 'warning' : '' }) : noReading('Free', '')],
    strip: { key: busiest ? 'drive-active:' + busiest.disk : 'drives-none', max: 100,
      kind: i => (busiest && resp.at(i - line('drive-active:' + busiest.disk).length) > busiest.slowMs ? 'hw' : ''), read: v => Math.round(v) + ' % active' } });

  const details = lastNetDetails || new Map();
  const a = inUseAdapter(s.adapters, details);
  const [nt, nv, nw] = netVerdict(a, a && details.get(a.name), a);
  const link = a?.link_bps;
  const errs = a ? line('errors:' + a.name) : [];
  rows.push({ id: 'network', name: 'Network', spec: a?.kind || '', tone: nt, verdict: nv, why: nw,
    figs: a ? [reading('Download', mbit(a.down), 'Mbit/s', link ? a.down * 8 / link * 100 : 0, link ? `of ${linkText(link)}` : ''),
      reading('Upload', mbit(a.up), 'Mbit/s', link ? a.up * 8 / link * 100 : 0, 'lighter blue', { tone: 'light' })]
      : [noReading('Download', ''), noReading('Upload', '')],
    strip: { key: a ? 'down:' + a.name : 'down-none', max: link ? link / 8 : Math.max(1, ...known(line(a ? 'down:' + a.name : 'down'))),
      kind: i => (errs.at(i - line('down:' + a?.name).length) > 0 ? 'heat' : ''), read: v => mbit(v) + ' Mbit/s' } });
  return rows;
}

// "All normal", or the most serious warm verdict with its component; grey never headlines.
function overviewSummary(rows) {
  const warm = rows.filter(r => r.tone === 'heat').concat(rows.filter(r => r.tone === 'full'));
  if (!warm.length) return ['normal', 'All normal', 'Nothing needs a look.'];
  const lead = warm[0];
  // Drive letters keep their capital: "Disks: D: is almost full".
  const verdict = /^[A-Z][a-z]/.test(lead.verdict) ? lead.verdict[0].toLowerCase() + lead.verdict.slice(1) : lead.verdict;
  return [lead.tone, `${lead.name}: ${verdict}` + (warm.length > 1 ? ` · ${warm.length - 1} more` : ''),
    lead.why + (warm[1] ? ` Also ${warm[1].name}: ${warm[1].verdict}.` : '')];
}

// The tiles you can choose: every reading of the pages, grouped by component in the picker.
// The ids are kept in the settings; main.rs knows the same list.
function overviewReadings(s, rows) {
  const R = Object.fromEntries(rows.map(r => [r.id, r]));
  const g = s.gpu || {};
  const a = inUseAdapter(s.adapters, lastNetDetails || new Map());
  const errs = a ? sumOf(line('errors:' + a.name)) : 0;
  const pl = s.cpu_pl2 || s.cpu_pl1;
  const rate = key => Math.max(1, ...known(line(key)));
  const full = s.disks.reduce((x, v) => (!x || usedOf(v) > usedOf(x) ? v : x), null);
  // The main cores' clock (P-cores on a hybrid CPU), else Windows' average of all.
  const main = known(line('cpu-main-clock')).length > 0, clkKey = main ? 'cpu-main-clock' : 'cpu-clock';
  const clk = main ? line('cpu-main-clock').at(-1) : s.clock_ghz, maxG = info.cpu_max_mhz && info.cpu_max_mhz / 1000, gMax = info.gpu_rated?.max_clock_mhz;
  const topThread = Math.max(0, ...s.threads);
  const driveList = driveRows(s), busy = driveList.length ? busiestRow(driveList) : null;
  return [
    ['cpu-load', 'cpu', R.cpu.figs[0], R.cpu.strip],
    ['cpu-temp', 'cpu', R.cpu.figs[1], { key: 'cpu-temp', max: info.tjmax ?? 100 }],
    ['cpu-power', 'cpu', s.cpu_power == null ? noReading('Power', 'needs administrator')
      : reading('Power', Math.round(s.cpu_power), 'W', pl ? s.cpu_power / pl * 100 : 0, [s.cpu_pl1 && `PL1 ${Math.round(s.cpu_pl1)} W`, s.cpu_pl2 && `PL2 ${Math.round(s.cpu_pl2)} W`].filter(Boolean).join(' · ')),
    { key: 'cpu-power', max: pl || rate('cpu-power') }],
    ['cpu-clock', 'cpu', clk == null ? noReading('Clock', '')
      : reading('Clock', clk.toFixed(2), 'GHz', maxG ? clk / maxG * 100 : 0, maxG ? `of ${maxG.toFixed(1)} GHz` + (main && isHybrid() ? ' · P-cores' : '') : 'average of all cores'),
    { key: clkKey, max: maxG || rate(clkKey) }],
    ['cpu-thread', 'cpu', reading('Busiest thread', Math.round(topThread), '%', topThread, `processor at ${Math.round(s.cpu)} %`), { key: 'cpu-thread', max: 100 }],
    ['gpu-load', 'gpu', R.gpu.figs[0], R.gpu.strip],
    ['gpu-temp', 'gpu', R.gpu.figs[1], { key: 'gpu-temp', max: g.temp != null && g.temp_margin != null ? g.temp + g.temp_margin : 100 }],
    ['gpu-power', 'gpu', g.power_w == null ? noReading('Power', '')
      : reading('Power', Math.round(g.power_w), 'W', g.power_limit_w ? g.power_w / g.power_limit_w * 100 : 0, g.power_limit_w ? `limit ${Math.round(g.power_limit_w)} W` : ''),
    { key: 'gpu-power', max: g.power_limit_w || rate('gpu-power') }],
    ['gpu-vram', 'gpu', g.vram_used == null || !info.vram_total ? noReading('Video memory', '')
      : reading('Video memory', gib(g.vram_used), 'GB', g.vram_used / info.vram_total * 100, `of ${gib(info.vram_total, 0)} GB`),
    { key: 'vram', max: info.vram_total || rate('vram') }],
    ['gpu-clock', 'gpu', g.clock_mhz == null ? noReading('Clock', '')
      : reading('Clock', Math.round(g.clock_mhz), 'MHz', gMax ? g.clock_mhz / gMax * 100 : 0, gMax ? `of ${gMax} MHz` : ''), { key: 'gpu-clock', max: gMax ? gMax / 1000 : rate('gpu-clock') }],
    ['gpu-fan', 'gpu', g.fan == null ? noReading('Fan', '') : reading('Fan', Math.round(g.fan), '%', g.fan, g.fan === 0 ? 'stopped, normal at low load' : 'of full speed'),
      { key: 'gpu-fan', max: 100 }],
    ['gpu-encoder', 'gpu', g.encoder == null ? noReading('Video encoder', '') : reading('Video encoder', g.encoder, '%', g.encoder, g.encoder ? 'recording or streaming' : 'idle'),
      { key: 'gpu-enc', max: 100 }],
    ['mem-used', 'memory', R.memory.figs[0], R.memory.strip],
    ['mem-commit', 'memory', R.memory.figs[1], { key: 'commit', max: s.ram_commit_limit || rate('commit') }],
    ['mem-paging', 'memory', s.paging == null ? noReading('Paging to disk', '')
      : reading('Paging to disk', Math.round(s.paging), 'reads/s', s.paging / 200 * 100, s.paging < 0.5 ? 'None' : 'reading from disk'),
    { key: 'mem-paging', max: 200, kind: R.memory.strip.kind }],
    ['mem-pagefile', 'memory', s.page_file_pct == null ? noReading('Page file', '')
      : reading('Page file', Math.round(s.page_file_pct), '%', s.page_file_pct, s.page_file_peak_pct != null ? `peak ${Math.round(s.page_file_peak_pct)} %` : '', { tick: s.page_file_peak_pct }),
    { key: 'pagefile', max: 100 }],
    ['disk-active', 'disks', R.disks.figs[0], R.disks.strip],
    ['disk-free', 'disks', R.disks.figs[1], { key: 'disk-free', max: full?.total || 1 }],
    ['disk-read', 'disks', reading('Read', mbs(sumOf(s.drives.map(d => d.read))), 'MB/s', 0, 'all drives', { noBar: true }), { key: 'drives-read', max: rate('drives-read') }],
    ['disk-write', 'disks', reading('Write', mbs(sumOf(s.drives.map(d => d.write))), 'MB/s', 0, 'all drives', { noBar: true }), { key: 'drives-write', max: rate('drives-write') }],
    ['disk-response', 'disks', !busy ? noReading('Response time', '') : reading('Response time', busy.response_ms.toFixed(1), 'ms', busy.response_ms / (busy.slowMs * 1.25) * 100,
      `${busy.label} · ${busy.response_ms > busy.slowMs ? 'slow for ' + slowWords(busy) : 'fast'}`, { zone: [80, 20], tone: busy.response_ms > busy.slowMs ? 'warning' : '' }),
    { key: busy ? 'drive-resp:' + busy.disk : 'resp-none', max: busy ? busy.slowMs * 1.25 : 25, kind: i => (busy && line('drive-resp:' + busy.disk)[i] > busy.slowMs ? 'hw' : '') }],
    ['net-down', 'network', R.network.figs[0], R.network.strip],
    ['net-up', 'network', R.network.figs[1], { key: a ? 'up:' + a.name : 'up-none', max: a?.link_bps ? a.link_bps / 8 : rate('up') }],
    ['net-errors', 'network', reading('Errors', errs, errs === 1 ? 'packet' : 'packets', Math.min(100, errs), 'last 2 minutes', { tone: errs ? 'warning' : '' }),
      { key: a ? 'errors:' + a.name : 'errors-none', max: Math.max(5, ...known(line(a ? 'errors:' + a.name : 'x'))), kind: i => (line('errors:' + a?.name)[i] > 0 ? 'heat' : '') }],
    ['net-total', 'network', reading('Downloaded', ...scaled(s.net_rx, ['B', 'KB', 'MB', 'GB', 'TB'], 1000), 0, `↑ ${bytes(s.net_tx)} · ${sinceText(info.started)}`, { noBar: true }),
      { key: 'down', max: rate('down') }],
  ].map(([id, comp, fig, strip]) => ({ id, comp, fig, strip: { kind: () => '', ...strip } }));
}

// A figure with its bar, the shape of the pages' reading cards.
function figure(cls) {
  const box = el('div', cls), label = el('span', 'label'), v = el('b'), unit = el('i'), value = el('div', 'value');
  value.append(v, unit);
  const zone = el('span', 'zone'), fill = el('span', 'fill'), tick = el('span', 'tick'), gauge = el('div', 'gauge');
  gauge.setAttribute('aria-hidden', 'true');
  gauge.append(zone, fill, tick);
  const note = el('span', 'ov-note');
  box.append(label, value, gauge, note);
  return { box, label, v, unit, zone, fill, tick, gauge, note };
}

function setFigure(f, r) {
  f.label.textContent = r.label;
  f.v.textContent = r.value;
  f.unit.textContent = r.unit;
  f.gauge.hidden = !!r.noBar;
  f.fill.className = 'fill' + (r.tone ? ' ' + r.tone : '');
  f.fill.style.width = clamp(r.pct || 0, 0, 100).toFixed(1) + '%';
  f.zone.hidden = !r.zone;
  if (r.zone) { f.zone.style.left = r.zone[0].toFixed(1) + '%'; f.zone.style.width = r.zone[1].toFixed(1) + '%'; }
  // A mark on the bar: a base clock, a peak.
  f.tick.hidden = r.tick == null;
  if (r.tick != null) f.tick.style.left = clamp(r.tick, 0, 99).toFixed(1) + '%';
  f.note.textContent = r.note;
}

// 120 marks: height is the reading on the strip's fixed scale (never below 4 %, so an idle
// second still shows on the baseline), colour is the page's state for that second.
function vstrip() {
  const strip = el('div', 'vstrip');
  strip.setAttribute('role', 'img');
  strip.replaceChildren(...Array.from({ length: HISTORY }, () => el('i')));
  strip.addEventListener('pointermove', e => {
    const r = strip.getBoundingClientRect();
    const i = clamp(Math.floor((e.clientX - r.left) / r.width * HISTORY), 0, HISTORY - 1);
    if (i !== ovView.hover) { ovView.hover = i; paintOverviewStrips(); }
  });
  strip.addEventListener('pointerleave', () => { ovView.hover = null; paintOverviewStrips(); });
  return strip;
}

function paintStripValues(strip, s) {
  const values = line(s.key), off = HISTORY - values.length;
  const cells = strip.children;
  for (let c = 0; c < HISTORY; c++) {
    const v = c < off ? null : values[c - off];
    cells[c].className = (v == null ? 'empty' : s.kind(c - off) || '') + (ovView.hover === c ? ' at' : '');
    cells[c].style.height = v == null ? '0' : clamp(v / s.max * 100, 4, 100).toFixed(1) + '%';
  }
}

let ovStrips = [];
function paintOverviewStrips() {
  for (const [strip, s] of ovStrips) paintStripValues(strip, s);
  const rows = ovRows?.model;
  if (!rows) return;
  if (ovView.hover == null) {
    $('ov-at').replaceChildren(el('b', null, '2 min'), ' Hover any strip to read every component at that second.');
    return;
  }
  const ago = HISTORY - 1 - ovView.hover;
  const at = key => line(key).at(-1 - ago);
  $('ov-at').replaceChildren(el('b', null, ago ? ago + ' s ago' : 'Now'),
    ' ' + rows.map(r => r.name + ' ' + (at(r.strip.key) == null ? '–' : r.strip.read(at(r.strip.key)))).join(' · '));
}

function buildOverview() {
  if (ovRows) return;
  ovRows = { list: COMPONENTS.map(([id]) => {
    const row = el('a', 'card ov-row');
    row.href = '#' + id;
    const who = el('div', 'ov-who'), icon = el('span', 'status-icon'), text = el('div');
    icon.setAttribute('aria-hidden', 'true');
    const head = el('div', 'ov-name'), name = el('b'), spec = el('span', 'sub'), verdict = el('div', 'ov-verdict'), why = el('div', 'ov-why');
    head.append(name, spec, el('span', 'chev', '›'));
    text.append(head, verdict, why);
    who.append(icon, text);
    const figs = [figure('ov-fig'), figure('ov-fig')];
    const strip = vstrip();
    row.append(who, figs[0].box, figs[1].box, strip);
    $('ov-rows').append(row);
    return { id, row, name, spec, verdict, why, figs, strip };
  }) };
  $('ov-edit').addEventListener('click', () => { ovView.editing = !ovView.editing; ovView.adding = false; rerender(); });
  $('ov-picker-close').addEventListener('click', () => { ovView.adding = false; rerender(); });
  $('ov-picker').addEventListener('keydown', e => { if (e.key === 'Escape') { ovView.adding = false; rerender(); $('ov-edit').focus(); } });
}

// The readings you chose, in your order. Rebuilt only when the choice, the order or edit mode changes.
function renderTiles(s, readings) {
  const grid = $('ov-tiles');
  const key = (ovView.editing ? 'edit:' : '') + settings.readings.join();
  if (grid.dataset.key !== key) {
    grid.dataset.key = key;
    grid.classList.toggle('editing', ovView.editing);
    grid.replaceChildren(...settings.readings.map(id => readings.find(r => r.id === id)).filter(Boolean).map(r => tile(r)));
    if (ovView.editing) {
      const add = el('button', 'ov-add', '+ Add a reading');
      add.type = 'button';
      add.setAttribute('aria-expanded', ovView.adding);
      add.addEventListener('click', () => { ovView.adding = !ovView.adding; rerender(); });
      grid.append(add);
    }
  }
  const tones = Object.fromEntries(ovRows.model.map(r => [r.id, r.tone]));
  for (const t of grid.querySelectorAll('.ov-tile')) {
    const r = readings.find(x => x.id === t.dataset.id);
    setFigure(t.fig, r.fig);
    t.classList.toggle('full', tones[r.comp] === 'full');
    t.classList.toggle('heat', tones[r.comp] === 'heat');
    ovStrips.push([t.strip, r.strip]);
  }
  text('ov-readings-hint', ovView.editing ? 'Drag a tile by its handle · × removes it' : 'Your choice, kept between sessions');
  $('ov-edit').textContent = ovView.editing ? 'Done' : 'Edit';
  $('ov-edit').setAttribute('aria-pressed', ovView.editing);
  renderPicker(readings);
}

function tile(r) {
  const comp = COMPONENTS.find(([id]) => id === r.comp)[1];
  const t = el('section', 'card ov-tile');
  t.dataset.id = r.id;
  t.setAttribute('aria-label', `${comp} ${r.fig.label}`);
  const head = el('div', 'ov-tile-head');
  if (ovView.editing) {
    const grip = el('button', 'ov-grip');
    grip.type = 'button';
    grip.title = 'Drag to move';
    grip.setAttribute('aria-label', `Move ${comp} ${r.fig.label}: drag it, or use the arrow keys`);
    grip.append(gripDots());
    grip.addEventListener('pointerdown', e => startDrag(e, t));
    grip.addEventListener('keydown', e => {
      const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -2, ArrowDown: 2 }[e.key];
      if (by == null) return;
      e.preventDefault();
      const tiles = [...$('ov-tiles').querySelectorAll('.ov-tile')];
      const to = clamp(tiles.indexOf(t) + by, 0, tiles.length - 1);
      const ref = tiles[to];
      if (ref === t) return;
      ref.parentNode.insertBefore(t, by > 0 ? ref.nextSibling : ref);
      keepOrder();
      grip.focus();
    });
    head.append(grip);
  }
  head.append(el('span', 'sub', comp), el('b', null, r.fig.label));
  if (ovView.editing) {
    const remove = el('button', 'ov-remove', '×');
    remove.type = 'button';
    remove.title = 'Remove';
    remove.setAttribute('aria-label', `Remove ${comp} ${r.fig.label}`);
    remove.addEventListener('click', () => { settings.readings = settings.readings.filter(id => id !== r.id); save(); rerender(); });
    head.append(remove);
  }
  const fig = figure('ov-tile-fig');
  fig.label.hidden = true;
  const strip = vstrip();
  strip.setAttribute('aria-label', `${comp} ${r.fig.label}, last 2 minutes`);
  t.append(head, fig.box, strip);
  t.fig = fig;
  t.strip = strip;
  return t;
}

// Six dots, the usual sign for "drag me".
function gripDots() {
  const NS = 'http://www.w3.org/2000/svg', dots = document.createElementNS(NS, 'svg');
  dots.setAttribute('viewBox', '0 0 10 14');
  dots.setAttribute('aria-hidden', 'true');
  for (const [cx, cy] of [[2.5, 2.5], [7.5, 2.5], [2.5, 7], [7.5, 7], [2.5, 11.5], [7.5, 11.5]]) {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', cx);
    c.setAttribute('cy', cy);
    c.setAttribute('r', 1.3);
    dots.append(c);
  }
  return dots;
}

// The tiles' order on screen becomes the saved order, without rebuilding them.
function keepOrder() {
  const grid = $('ov-tiles');
  settings.readings = [...grid.querySelectorAll('.ov-tile')].map(t => t.dataset.id);
  grid.dataset.key = 'edit:' + settings.readings.join();
  save();
}

// Drag: the tile follows the pointer but stays inside the zone; a dashed slot shows where it
// lands and moves to the cell under the tile's centre, the other tiles closing up around it.
function startDrag(e, t) {
  if (e.button !== 0) return;
  e.preventDefault();
  const grid = $('ov-tiles'), box = t.getBoundingClientRect();
  const slot = el('div', 'ov-slot');
  slot.style.height = box.height + 'px';
  grid.insertBefore(slot, t);
  t.classList.add('dragging');
  t.style.width = box.width + 'px';
  const grab = [e.clientX - box.left, e.clientY - box.top];
  const gap = parseFloat(getComputedStyle(grid).rowGap) || 12;
  const move = ev => {
    const g = grid.getBoundingClientRect();
    const x = clamp(ev.clientX - g.left - grab[0], 0, g.width - box.width), y = clamp(ev.clientY - g.top - grab[1], 0, g.height - box.height);
    t.style.left = x + 'px';
    t.style.top = y + 'px';
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
    const col = clamp(Math.floor((x + box.width / 2) / (g.width / cols)), 0, cols - 1), row = Math.floor((y + box.height / 2) / (box.height + gap));
    const others = [...grid.querySelectorAll('.ov-tile:not(.dragging)')];
    grid.insertBefore(slot, others[clamp(row * cols + col, 0, others.length)] || grid.querySelector('.ov-add'));
  };
  const drop = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', drop);
    window.removeEventListener('pointercancel', drop);
    grid.insertBefore(t, slot);
    slot.remove();
    t.classList.remove('dragging');
    t.style.left = t.style.top = t.style.width = '';
    keepOrder();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', drop);
  window.addEventListener('pointercancel', drop);
  move(e);
}

// Add a reading: the component first, then its readings, over the zone instead of below it.
function renderPicker(readings) {
  const picker = $('ov-picker');
  picker.hidden = !(ovView.editing && ovView.adding);
  if (picker.hidden) return;
  const shown = settings.readings;
  text('ov-picker-count', `${readings.filter(r => !shown.includes(r.id)).length} not shown`);
  $('ov-picker-tabs').replaceChildren(...COMPONENTS.map(([id, name]) => {
    const b = el('button', null, name);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', ovView.addComp === id);
    b.addEventListener('click', () => { ovView.addComp = id; rerender(); });
    return b;
  }));
  $('ov-picker-list').replaceChildren(...readings.filter(r => r.comp === ovView.addComp).map(r => {
    const added = shown.includes(r.id);
    const row = el('div', 'ov-pick');
    const b = el('button', added ? 'added' : null, added ? 'Added ✓' : 'Add');
    b.type = 'button';
    b.setAttribute('aria-disabled', added);
    b.setAttribute('aria-label', (added ? 'Already shown: ' : 'Add ') + r.fig.label);
    b.addEventListener('click', () => { if (!added) { settings.readings = [...shown, r.id]; save(); rerender(); } });
    row.append(el('span', null, r.fig.label), el('span', 'now', [r.fig.value, r.fig.unit].filter(Boolean).join(' ')), b);
    return row;
  }));
}

function renderOverviewPrograms() {
  // The pages' tables by program name: CPU from the Processor page, private memory from the
  // Memory page, the busiest engine from the Graphics page.
  const key = p => programName(p).toLowerCase();
  const byName = new Map((lastPrograms || []).map(p => [key(p), { name: programName(p), count: p.count, cpu: p.cpu, mem: null, gpu: null }]));
  for (const p of lastMemPrograms || []) { const r = byName.get(key(p)); if (r) r.mem = p.ram; }
  for (const p of lastGpuPrograms || []) { const r = byName.get(key(p)); if (r) r.gpu = gpuOf(p); }
  const list = [...byName.values()];
  const empty = $('ov-prog-empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.textContent = 'Reading the programs…';
  const { key: k, dir } = ovView.prog;
  const cmp = k === 'name' ? (a, b) => a.name.localeCompare(b.name) : (a, b) => (a[k] ?? -1) - (b[k] ?? -1);
  const shown = list.sort((a, b) => (dir === 'asc' ? 1 : -1) * cmp(a, b)).slice(0, OV_PROGRAM_ROWS);
  const top = Math.max(1, ...list.map(p => p.cpu));
  $('ov-prog-rows').replaceChildren(...shown.map(p => {
    const name = el('td', 'name', p.name);
    name.title = p.name;
    const bar = el('span', 'mini'), fill = el('i');
    fill.style.width = (p.cpu / top * 100).toFixed(1) + '%';
    bar.append(fill);
    const cell = el('div', 'cpu-cell');
    cell.append(bar, el('span', null, p.cpu.toFixed(1)));
    const cpu = el('td');
    cpu.append(cell);
    const tr = el('tr');
    tr.append(name, el('td', 'num count opt', p.count), cpu, el('td', 'num', p.mem == null ? '–' : Math.round(p.mem / 2 ** 20).toLocaleString('en-US')),
      el('td', 'num opt', p.gpu == null || p.gpu < 0.5 ? '–' : Math.round(p.gpu)));
    return tr;
  }));
}

// The lists a sample brings for the Overview and the widgets, every 3 s: the last ones are kept in between.
let lastWifi = null;
function keepDetail(s) {
  const d = s.detail || {};
  if (d.programs) lastPrograms = d.programs;
  if (d.memory_programs) {
    lastMemPrograms = d.memory_programs;
    if (s !== trackedSample) { trackedSample = s; trackGrowth(d.memory_programs); }
  }
  if (d.memory) lastBreakdown = d.memory;
  if (d.modules) lastModules = d.modules;
  if (d.gpu_programs) lastGpuPrograms = d.gpu_programs;
  if (d.gpu_engines) lastGpuEngines = d.gpu_engines;
  if (d.drives) lastDriveInfo = d.drives;
  if (d.disk_programs) lastDiskPrograms = d.disk_programs;
  if (d.net_programs) lastNetPrograms = d.net_programs;
  if (d.adapters) lastNetDetails = new Map(d.adapters.map(x => [x.name, x]));
  if (d.wifi) lastWifi = d.wifi;
}

function renderOverview(s) {
  keepDetail(s);
  const rows = overviewRows(s);
  ovRows.model = rows;
  const [tone, verdict, why] = overviewSummary(rows);
  text('ov-verdict', verdict);
  text('ov-why', why);
  $('ov-status').className = 'status ' + tone;
  $('ov-status-card').classList.toggle('heat', tone === 'heat');
  $('ov-status-card').classList.toggle('full', tone === 'full');
  const a = inUseAdapter(s.adapters, lastNetDetails || new Map());
  text('ov-head-sub', [info.cpu_name, info.gpu_name?.replace(/^NVIDIA (GeForce )?/, ''), `${gib(lastBreakdown?.installed || info.ram_total, 0)} GB`,
    s.drives.length && (s.drives.length === 1 ? '1 drive' : s.drives.length + ' drives'), a?.kind].filter(Boolean).join(' · '));

  ovStrips = [];
  for (const [i, r] of rows.entries()) {
    const v = ovRows.list[i];
    v.row.className = 'card ov-row ' + r.tone;
    v.row.setAttribute('aria-label', `${r.name}: ${r.verdict}`);
    v.name.textContent = r.name;
    v.spec.textContent = r.spec;
    v.verdict.textContent = r.verdict;
    v.why.textContent = r.why;
    r.figs.forEach((f, k) => setFigure(v.figs[k], f));
    v.strip.setAttribute('aria-label', `${r.name}: the last 2 minutes, one mark per second`);
    ovStrips.push([v.strip, r.strip]);
  }
  renderTiles(s, overviewReadings(s, rows));
  paintOverviewStrips();
  renderOverviewPrograms();
}

const RENDER = { overview: renderOverview, cpu: renderCpu, gpu: renderGpu, memory: renderMemory, disks: renderDisks, network: renderNetwork,
  widgets: renderWidgets, desktop: renderDesktop };

function render(s) {
  RENDER[page]?.(s);
  drawAll();
}

function onSample(s) {
  recordAll(s);
  last = s;
  // Minimised: keep history, skip drawing. The widgets sit under every window, so Chromium
  // often counts them as hidden; they draw anyway, to be current the moment they show.
  if (DESKTOP || !document.hidden) render(s);
}

// ---------- navigation ----------

const PAGES = ['overview', 'cpu', 'gpu', 'memory', 'disks', 'network', 'widgets', 'settings'];

function go(name) {
  page = PAGES.includes(name) ? name : 'overview';
  for (const p of PAGES) $('page-' + p).hidden = p !== page;
  window.scrollTo(0, 0); // a page opens at its top, not at the last page's scroll
  document.querySelectorAll('.tabs a').forEach(a => a.setAttribute('aria-current', a.hash === '#' + page ? 'page' : 'false'));
  // The sampler adds the page's extra data (processes, modules, adapter details) only while it is open.
  ovView.adding = false;
  closeWidgetOverlays();
  // On the Widgets page, the detail of every kind of widget, for the editor and the Add dialog.
  if (tauri) invoke('set_page', { page: ['overview', 'cpu', 'gpu', 'memory', 'disks', 'network', 'widgets'].includes(page) ? page : '' });
  if (page === 'widgets') listScreens().catch(e => console.error(e));
  if (last) render(last);
}

window.addEventListener('hashchange', () => go(location.hash.slice(1)));

// ---------- Processor and Graphics page controls ----------

const rerender = () => { if (last) render(last); };
for (const [name, field] of [['core-metric', 'metric'], ['core-filter', 'filter']]) {
  document.querySelectorAll(`input[name="${name}"]`).forEach(r => r.addEventListener('change', () => { cpuView[field] = r.value; rerender(); }));
}
$('core-sort').addEventListener('change', e => { cpuView.sort = e.target.value; rerender(); });
const cpuPrograms = () => { if (lastPrograms) renderPrograms(lastPrograms); };
const gpuPrograms = () => { if (lastGpuPrograms) renderGpuPrograms(lastGpuPrograms); };
$('prog-filter').addEventListener('input', e => { cpuView.query = e.target.value; cpuPrograms(); });
$('gpu-prog-filter').addEventListener('input', e => { gpuView.query = e.target.value; gpuPrograms(); });
document.querySelectorAll('input[name="gpu-engine"]').forEach(r => r.addEventListener('change', () => { gpuView.engine = r.value; gpuPrograms(); }));

// A header click sorts on its column; a second click on the same column reverses the order.
function sortable(table, sort, redraw) {
  const buttons = [...table.querySelectorAll('th button')];
  buttons.forEach(b => b.addEventListener('click', () => {
    sort.dir = sort.key === b.dataset.key ? (sort.dir === 'asc' ? 'desc' : 'asc') : b.dataset.first;
    sort.key = b.dataset.key;
    for (const button of buttons) {
      const on = button.dataset.key === sort.key;
      button.parentElement.setAttribute('aria-sort', on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      button.lastChild.textContent = on ? (sort.dir === 'asc' ? '↑' : '↓') : '';
    }
    redraw();
  }));
}
sortable($('prog-table'), cpuView.prog, cpuPrograms);
sortable($('gpu-prog-table'), gpuView.prog, gpuPrograms);
const memPrograms = () => { if (lastMemPrograms) renderMemPrograms(lastMemPrograms); };
$('mem-prog-filter').addEventListener('input', e => { memView.query = e.target.value; memPrograms(); });
document.querySelectorAll('input[name="mem-show"]').forEach(r => r.addEventListener('change', () => { memView.show = r.value; memPrograms(); }));
sortable($('mem-prog-table'), memView.prog, memPrograms);
sortable($('drive-table'), diskView.sort, rerender);
sortable($('disk-prog-table'), diskView.prog, () => renderDiskPrograms());
sortable($('net-prog-table'), netView.prog, () => renderNetPrograms());
$('net-prog-filter').addEventListener('input', e => { netView.query = e.target.value; renderNetPrograms(); });
sortable($('ov-prog-table'), ovView.prog, () => renderOverviewPrograms());

// ---------- settings ----------

let settings = { unit: 'C', theme: 'system', widgets: [], show_widgets: true, opacity: 92, screen: '', row: 0, col: 4, free_spot: null,
  layout: 'columns', count: 1, align: 'left',
  readings: ['cpu-power', 'gpu-vram', 'mem-paging', 'disk-read'] };

// The 5 x 5 position picker, one radio per cell, named like a compass.
const ROWS = ['Top', 'Upper', 'Middle', 'Lower', 'Bottom'];
const COLS = ['left', 'left of centre', 'centre', 'right of centre', 'right'];
for (let r = 0; r < 5; r++) {
  for (let c = 0; c < 5; c++) {
    const label = el('label');
    const input = Object.assign(el('input'), { type: 'radio', name: 'pos', value: `${r},${c}` });
    input.setAttribute('aria-label', `${ROWS[r]} ${COLS[c]}`);
    // A spot of the grid also ends a free placement.
    input.addEventListener('change', () => { Object.assign(settings, { row: r, col: c, free_spot: null }); save(); });
    label.title = `${ROWS[r]} ${COLS[c]}`;
    label.append(input, el('span'));
    $('pos-grid').append(label);
  }
}

function applySettings(s) {
  settings = s;
  unitF = s.unit === 'F';
  applyTheme(s.theme);
  document.querySelectorAll('.tu').forEach(e => { e.textContent = tempUnit(); });
  for (const name of ['unit', 'theme', 'layout', 'align']) {
    document.querySelectorAll(`input[name="${name}"]`).forEach(r => { r.checked = r.value === s[name]; });
  }
  // Columns or rows, said in words that follow the choice.
  const rows = s.layout === 'rows';
  $('wp-count').value = s.count;
  $('wp-count').setAttribute('aria-label', rows ? 'How many rows' : 'How many columns');
  text('wp-arrange-hint', rows ? 'That many medium widgets high; the block grows sideways.' : 'That many medium widgets wide; the block grows down.');
  // The short-row choice only means something with two rows or columns or more.
  $('align-row').hidden = s.count < 2;
  text('wp-align-name', rows ? 'Short last column' : 'Short last row');
  text('wp-align-hint', rows ? 'Next to the top or the bottom rows.' : 'Under the left or the right columns.');
  text('wp-align-start', rows ? 'Top' : 'Left');
  text('wp-align-end', rows ? 'Bottom' : 'Right');
  $('set-screen').value = s.screen;
  document.querySelectorAll('input[name="pos"]').forEach(r => { r.checked = !s.free_spot && r.value === `${s.row},${s.col}`; });
  showPlacing();
  $('wp-show').checked = s.show_widgets;
  $('wp-opacity').value = s.opacity;
  showOpacity(s.opacity);
  if (DESKTOP) layDesktop();
  if (last) render(last);
}

function save() {
  if (tauri) invoke('set_settings', { settings }).catch(e => console.error(e));
  else applySettings(settings);
}

for (const name of ['unit', 'theme', 'layout', 'align']) {
  document.querySelectorAll(`input[name="${name}"]`).forEach(r => r.addEventListener('change', () => { settings[name] = r.value; save(); }));
}
$('set-screen').addEventListener('change', e => { settings.screen = e.target.value; save(); });

// Screens are listed each time Settings opens, so a screen plugged in meanwhile shows up.
// An empty value means "the main screen", which is also where an unplugged choice falls back.
async function listScreens() {
  const screens = tauri ? await invoke('list_screens') : [{ name: 'demo', label: 'Screen 1 · 1920 × 1080 (main)', width: 1920, height: 1032 }];
  wpView.screens = screens;
  const box = $('set-screen');
  box.replaceChildren(el('option', null, 'Main screen'), ...screens.map(sc => Object.assign(el('option', null, sc.label), { value: sc.name })));
  box.firstChild.value = '';
  // A saved screen that is unplugged stays selected, so the choice is not lost.
  if (settings.screen && !screens.some(sc => sc.name === settings.screen)) {
    box.append(Object.assign(el('option', null, 'Screen not connected (using the main one)'), { value: settings.screen }));
  }
  box.value = settings.screen;
  rerender();
}

// ---------- Widgets: the desktop block (index.html?desktop) and the Widgets page ----------

// The desktop window loads this page too, shows only the block and reuses the Overview's
// readings and verdicts. It never reports a page to the sampler, so it never adds detail.
const DESKTOP = new URLSearchParams(location.search).has('desktop');
const UNIT = 128, GAP = 8;
// Kinds and their sizes, as main.rs WIDGET_KINDS. A size is units wide by units high.
// `page` is the page a click opens, for the kinds whose choice does not say.
const WIDGET_KINDS = {
  card: { name: 'card', sizes: ['m', 'l'], hint: 'What the component is doing, its two lead figures and, large, its last 2 minutes.' },
  reading: { name: 'reading', sizes: ['s', 'm'], hint: 'Any reading of the Overview and, medium, its last 2 minutes.' },
  health: { name: 'PC health', sizes: ['w'], page: 'overview', hint: 'Every component on one line, and the one that needs a look.' },
  cores: { name: 'Cores', sizes: ['l'], page: 'cpu', hint: 'Each core, blue by load or warm by temperature, with a mark when it is hot.' },
  drives: { name: 'Drives', sizes: ['m', 'l', 'a'], page: 'disks', hint: 'Free space on 2, up to 5 or all of your drives, to scale, in the order you choose.' },
  gaming: { name: 'Gaming', sizes: ['w'], page: 'gpu', hint: 'Whether the graphics card or one processor thread is at its limit.' },
  programs: { name: 'Top programs', sizes: ['m', 'l'], hint: 'The programs using a component the most, grouped by name as on its page. Read every 3 s.' },
  'program-table': { name: 'Every program', sizes: ['w', 'l'], hint: 'Each program’s processor, memory, disk and connections in one table, sorted on the column you choose.' },
  boost: { name: 'Boost', sizes: ['m'], page: 'cpu', hint: 'The clock against the best boost, and what holds it back: heat, the power limit, or nothing.' },
  threads: { name: 'Threads', sizes: ['w'], page: 'cpu', hint: 'A bar per thread: one at its limit shows even when the total is low.' },
  'cpu-power': { name: 'Power and voltage', sizes: ['m'], page: 'cpu', hint: 'Package watts against the power limit, and the voltage the cores ask for.' },
  engines: { name: 'Engines', sizes: ['m'], page: 'gpu', hint: '3D, compute, copy, video encode and decode.' },
  'gpu-clocks': { name: 'Clocks and fan', sizes: ['m'], page: 'gpu', hint: 'Core and memory clocks, fan speed and performance state.' },
  'gpu-power': { name: 'Power limit', sizes: ['m'], page: 'gpu', hint: 'Watts against the card’s limit, and what holds its clock.' },
  composition: { name: 'Composition', sizes: ['m', 'l'], page: 'memory', hint: 'Where the memory goes: programs, Windows, file cache and free.' },
  commit: { name: 'Commit and page file', sizes: ['m'], page: 'memory', hint: 'How close Windows is to its memory limit, and the page file’s use.' },
  modules: { name: 'Modules', sizes: ['m'], page: 'memory', hint: 'Each memory stick, its size and speed.' },
  activity: { name: 'Drive activity', sizes: ['m', 'l', 'a'], page: 'disks', hint: 'How busy each drive is and how fast it answers, a slow one in amber.' },
  rw: { name: 'Read and write', sizes: ['m'], page: 'disks', hint: 'Reads above the line, writes below, for all drives or the one you choose.' },
  'drive-health': { name: 'Drive health', sizes: ['m'], page: 'disks', hint: 'Each drive and the health Windows reports for it.' },
  traffic: { name: 'Traffic', sizes: ['m', 'l'], page: 'network', hint: 'Download above the line, upload below, on the connection in use.' },
  adapters: { name: 'Adapters', sizes: ['m', 'l'], page: 'network', hint: 'Each network adapter, its link speed and its traffic.' },
  connection: { name: 'Connection', sizes: ['m'], page: 'network', hint: 'The local address, the gateway and the DNS servers.' },
  'data-used': { name: 'Data used', sizes: ['s'], page: 'network', hint: 'Downloaded and uploaded since Corelume started.' },
  wifi: { name: 'Wi-Fi', sizes: ['s'], page: 'network', hint: 'Signal strength, band and link speed.' },
  streaming: { name: 'Streaming', sizes: ['w'], page: 'gpu', hint: 'The video encoder, the upload and the card: what would drop frames first.' },
  temperatures: { name: 'Temperatures', sizes: ['w'], page: 'overview', hint: 'The processor, its hottest core and the graphics card, each against its limit.' },
  alerts: { name: 'Recent alerts', sizes: ['m', 'l'], page: 'overview', hint: 'What needed a look while the widgets were on, and for how long.' },
  power: { name: 'Power', sizes: ['m'], page: 'overview', hint: 'What the processor and the graphics card draw, and the energy since Corelume started.' },
  battery: { name: 'Battery', sizes: ['s', 'm'], page: 'overview', hint: 'Charge, plugged in or not, and the time left.' },
  uptime: { name: 'Uptime', sizes: ['s'], page: 'overview', hint: 'Time since Windows started.' },
};
const SPANS = { s: [1, 1], m: [2, 1], l: [2, 2], w: [4, 1] };
// The volumes the drives widget lists: all, the internal or the removable ones. Removable: what
// Windows calls removable, or a volume of a drive plugged in by USB or as a memory card.
function volumesOf(w, s = last) {
  const bus = v => lastDriveInfo?.find(i => i.disk === s.drives.find(d => d.mounts.includes(v.mount))?.disk)?.bus;
  return (s?.disks || []).filter(v => !w.which || (w.which === 'removable') === (v.removable || ['USB', 'SD'].includes(bus(v))));
}
// The All size: medium wide, a unit higher for each few rows. 51 px is its padding, border and
// head (and a gap), 33 px a row (a volume of the drives widget, a drive of the activity widget).
const rowsOf = w => (w.kind === 'activity' ? last?.drives.length ?? 0 : volumesOf(w).length);
const spanOf = w => (w.size === 'a' ? [2, Math.max(1, Math.ceil((51 + 33 * rowsOf(w)) / (UNIT + GAP)))] : SPANS[w.size] || SPANS.m);
// What decides the All sizes, for the layouts' keys.
const allRows = list => list.map(w => (w.size === 'a' ? rowsOf(w) : 0)).join();
const SIZE_NAMES = { s: 'Small', m: 'Medium', l: 'Large', w: 'Wide', a: 'All' };
const BLURBS = { 'card-m': 'two figures', 'card-l': 'verdict and history', 'reading-s': 'one reading', 'reading-m': 'one reading and history',
  'health-w': 'every component', 'cores-l': 'every core', 'drives-m': 'the 2 fullest', 'drives-l': 'up to 5', 'drives-a': 'every drive, grows to fit',
  'gaming-w': 'card or processor', 'programs-m': 'the top 3', 'programs-l': 'the top 6', 'program-table-w': '3 programs, every column',
  'program-table-l': '8 programs, every column', 'boost-m': 'clock and what holds it', 'threads-w': 'every thread', 'cpu-power-m': 'watts and voltage',
  'engines-m': 'each engine', 'gpu-clocks-m': 'clocks, fan, state', 'gpu-power-m': 'watts against the limit', 'composition-m': 'where it goes',
  'composition-l': 'where it goes, in detail', 'commit-m': 'commit and page file', 'modules-m': 'each stick', 'activity-m': '2 drives',
  'activity-l': 'up to 4, with history', 'activity-a': 'every drive, grows to fit', 'rw-m': 'both rates, 2 minutes', 'drive-health-m': 'each drive',
  'traffic-m': 'both directions', 'traffic-l': 'both directions, peaks', 'adapters-m': '2 adapters', 'adapters-l': 'up to 5',
  'connection-m': 'addresses', 'data-used-s': 'since start', 'wifi-s': 'signal', 'streaming-w': 'encoder, upload, card', 'temperatures-w': 'every temperature',
  'alerts-m': 'the last 3', 'alerts-l': 'the last 5, in detail', 'power-m': 'processor and card', 'battery-s': 'charge', 'battery-m': 'charge and time',
  'uptime-s': 'since Windows started' };
// The drives widget's orders, as main.rs DRIVE_ORDERS: its `of`, the menu's words, the sort.
const DRIVE_ORDERS = [['', 'Fullest first', (a, b) => usedOf(b) - usedOf(a)], ['emptiest', 'Emptiest first', (a, b) => usedOf(a) - usedOf(b)],
  ['name', 'By letter', (a, b) => a.mount.localeCompare(b.mount, undefined, { numeric: true })]];
// What the Add gallery offers under each tab, and the presets: [kind, of, size].
const GALLERY = {
  cpu: [['card', 'cpu', 'm'], ['card', 'cpu', 'l'], ['reading', 'cpu-temp', 's'], ['reading', 'cpu-thread', 's'], ['reading', 'cpu-power', 'm'], ['cores', '', 'l'],
    ['cores', 'temp', 'l'], ['programs', 'cpu', 'm'], ['programs', 'cpu', 'l'], ['boost', '', 'm'], ['cpu-power', '', 'm'], ['threads', '', 'w']],
  gpu: [['card', 'gpu', 'm'], ['card', 'gpu', 'l'], ['reading', 'gpu-temp', 's'], ['reading', 'gpu-fan', 's'], ['reading', 'gpu-vram', 'm'], ['gaming', '', 'w'],
    ['programs', 'gpu', 'm'], ['programs', 'gpu', 'l'], ['engines', '', 'm'], ['gpu-clocks', '', 'm'], ['gpu-power', '', 'm']],
  memory: [['card', 'memory', 'm'], ['card', 'memory', 'l'], ['reading', 'mem-used', 's'], ['reading', 'mem-pagefile', 's'], ['reading', 'mem-paging', 'm'],
    ['composition', '', 'm'], ['composition', '', 'l'], ['programs', 'memory', 'm'], ['programs', 'memory', 'l'], ['commit', '', 'm'], ['modules', '', 'm']],
  disks: [['card', 'disks', 'm'], ['card', 'disks', 'l'], ['drives', '', 'm'], ['drives', '', 'l'], ['drives', '', 'a'], ['reading', 'disk-free', 's'],
    ['reading', 'disk-response', 's'], ['reading', 'disk-read', 'm'], ['activity', '', 'm'], ['activity', '', 'l'], ['activity', '', 'a'], ['rw', '', 'm'],
    ['programs', 'disks', 'm'], ['programs', 'disks', 'l'], ['drive-health', '', 'm']],
  network: [['card', 'network', 'm'], ['card', 'network', 'l'], ['reading', 'net-down', 's'], ['reading', 'net-total', 's'], ['reading', 'net-up', 'm'],
    ['traffic', '', 'm'], ['traffic', '', 'l'], ['adapters', '', 'm'], ['adapters', '', 'l'], ['connection', '', 'm'], ['programs', 'network', 'm'],
    ['programs', 'network', 'l'], ['data-used', '', 's'], ['wifi', '', 's']],
  several: [['health', '', 'w'], ['gaming', '', 'w'], ['temperatures', '', 'w'], ['streaming', '', 'w'], ['program-table', '', 'w'], ['program-table', '', 'l'],
    ['alerts', '', 'm'], ['alerts', '', 'l'], ['power', '', 'm'], ['battery', '', 's'], ['battery', '', 'm'], ['uptime', '', 's']],
};
// Presets: ready-made sets, each with the arrangement it is drawn for.
const PRESETS = [
  { name: 'At a glance', layout: 'columns', count: 2, widgets: [['health', '', 'w']],
    about: 'One line for the whole PC: each component’s lead figure and its last minute, and which one needs a look.' },
  { name: 'Every component', layout: 'columns', count: 2,
    widgets: [['health', '', 'w'], ['card', 'cpu', 'm'], ['card', 'gpu', 'm'], ['card', 'memory', 'm'], ['card', 'disks', 'm'], ['card', 'network', 'm']],
    about: 'A card with the two lead figures of each component, under the PC’s health line.' },
  { name: 'Every kind of widget', layout: 'columns', count: 3,
    widgets: [['health', '', 'w'], ['card', 'cpu', 'l'], ['card', 'gpu', 'l'], ['card', 'memory', 'l'], ['card', 'disks', 'l'], ['card', 'network', 'l'],
      ['cores', '', 'l'], ['drives', '', 'l'], ['gaming', '', 'w']],
    about: 'One of each kind in its largest size: the PC’s health, a large card per component with its verdict and history, the cores, the drives and gaming.' },
  { name: 'Gaming', layout: 'columns', count: 2,
    widgets: [['gaming', '', 'w'], ['card', 'gpu', 'l'], ['card', 'cpu', 'l'], ['reading', 'gpu-vram', 's'], ['reading', 'gpu-power', 's'],
      ['reading', 'mem-used', 's'], ['reading', 'net-down', 's']],
    about: 'What limits the frame rate, the graphics card and the processor in detail, and the readings that count in a game: video memory, card power, memory and download.' },
  { name: 'Temperatures and power', layout: 'columns', count: 2,
    widgets: [['reading', 'cpu-temp', 'm'], ['reading', 'gpu-temp', 'm'], ['reading', 'cpu-power', 'm'], ['reading', 'gpu-power', 'm'], ['cores', '', 'l']],
    about: 'How hot and how power-hungry the processor and the graphics card run, and which cores work hardest.' },
  { name: 'Network and drives', layout: 'columns', count: 2,
    widgets: [['card', 'network', 'l'], ['drives', '', 'l'], ['reading', 'disk-read', 'm'], ['reading', 'disk-write', 'm']],
    about: 'Downloads and uploads, how fast the drives read and write, and how much room is left on them.' },
  { name: 'Sidebar', layout: 'columns', count: 1,
    widgets: [['card', 'cpu', 'm'], ['card', 'gpu', 'm'], ['card', 'memory', 'm'], ['card', 'network', 'm'], ['drives', '', 'm']],
    about: 'A narrow column of cards, for the side of a wide screen.' },
  { name: 'Strip', layout: 'rows', count: 1,
    widgets: [['reading', 'cpu-load', 's'], ['reading', 'cpu-temp', 's'], ['reading', 'gpu-load', 's'], ['reading', 'gpu-temp', 's'],
      ['reading', 'mem-used', 's'], ['reading', 'net-down', 's'], ['reading', 'disk-active', 's']],
    about: 'One low row of small readings, to run along the top or the bottom of the screen.' },
];
const widgetOf = ([kind, of, size]) => ({ kind, of, size });
const sameWidget = (a, b) => a.kind === b.kind && a.of === b.of && a.size === b.size && (a.which || '') === (b.which || '');
const units = n => n * UNIT + Math.max(0, n - 1) * GAP;
const compName = id => COMPONENTS.find(([c]) => c === id)?.[1] ?? '';
// The page a click opens: the component of a card, a reading or a list, else the kind's page.
const pageOf = w => (w.kind === 'card' || w.kind === 'programs' ? w.of
  : w.kind === 'reading' ? { cpu: 'cpu', gpu: 'gpu', mem: 'memory', disk: 'disks', net: 'network' }[w.of.split('-')[0]]
    : w.kind === 'program-table' ? { memory: 'memory', disks: 'disks', network: 'network' }[w.of] || 'cpu' : WIDGET_KINDS[w.kind].page);

function widgetName(w, readings) {
  if (w.kind === 'card') return `${compName(w.of)} card`;
  // "Processor power", but "Disks C: free": a drive letter keeps its capital.
  const label = readings.find(r => r.id === w.of)?.fig.label.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase());
  if (w.kind === 'reading') return `${compName(pageOf(w))} ${label ?? 'reading'}`;
  if (w.kind === 'programs') return `${compName(w.of)} ${w.of === 'network' ? 'programs' : 'top programs'}`;
  return WIDGET_KINDS[w.kind].name;
}

// The block: widgets in their order, each at the first free spot (top to bottom, then left to
// right) of a grid `count` medium widgets (2 units) wide, as CSS grid's dense packing does. With
// align 'right', a short last row moves under the right columns. Rows are the same, turned on
// their side: `count` units high, filled down then right, a short last column at the bottom.
// Boxes and sizes are in units.
function packWidgets(list, layout, count, align) {
  const rowsFirst = layout === 'rows';
  const spans = list.map(w => {
    const [wide, high] = spanOf(w);
    return rowsFirst ? [high, wide] : [wide, high];
  });
  const cols = Math.max(...spans.map(([w]) => w), rowsFirst ? count : 2 * count);
  const taken = [];
  const free = (x, y, w, h) => {
    for (let r = y; r < y + h; r++) for (let c = x; c < x + w; c++) if (taken[r]?.[c]) return false;
    return true;
  };
  const boxes = spans.map(([w, h]) => {
    for (let y = 0; ; y++) {
      for (let x = 0; x + w <= cols; x++) {
        if (!free(x, y, w, h)) continue;
        for (let r = y; r < y + h; r++) for (let c = x; c < x + w; c++) (taken[r] ??= [])[c] = true;
        return { x, y, w, h };
      }
    }
  });
  const rows = Math.max(0, ...boxes.map(b => b.y + b.h));
  // The last row: the widgets that start lowest, whatever their height.
  const last = Math.max(0, ...boxes.map(b => b.y));
  const above = boxes.filter(b => b.y < last);
  if (align === 'right' && above.length) {
    // They slide right, but not past a taller widget from above reaching down beside them.
    const width = Math.max(...above.map(b => b.x + b.w));
    const wall = Math.max(-1, ...above.filter(b => b.y + b.h > last).map(b => b.x + b.w - 1));
    const end = Math.max(0, ...boxes.filter(b => b.y + b.h > last).map(b => b.x + b.w));
    for (const b of boxes) if (b.y === last && b.x > wall) b.x += Math.max(0, width - end);
  }
  const width = Math.max(0, ...boxes.map(b => b.x + b.w));
  return rowsFirst ? { boxes: boxes.map(b => ({ x: b.y, y: b.x, w: b.h, h: b.w })), width: rows, height: width } : { boxes, width, height: rows };
}

// Same maths as block_spot in main.rs: the block lines up with its cell of a 5 x 5 grid.
function blockStart(index, total, size) {
  const cell = total / 5;
  return clamp(cell * index + 16 + (cell - 32 - size) * index / 4, 16, Math.max(16, total - size - 16));
}

// n marks over the 2 minutes, each the highest second of its slice, coloured by the most
// serious state in that slice.
const MARK_RANK = { power: 1, hw: 2, heat: 3 };
function paintMarks(strip, st) {
  const values = line(st.key), n = strip.children.length, per = HISTORY / n, off = HISTORY - values.length;
  for (let m = 0; m < n; m++) {
    let v = null, kind = '';
    for (let c = Math.floor(m * per); c < Math.floor((m + 1) * per); c++) {
      const i = c - off;
      if (i < 0 || values[i] == null) continue;
      if (v == null || values[i] > v) v = values[i];
      const k = st.kind(i) || '';
      if ((MARK_RANK[k] || 0) > (MARK_RANK[kind] || 0)) kind = k;
    }
    const cell = strip.children[m];
    cell.className = v == null ? 'empty' : kind;
    cell.style.height = v == null ? '0' : clamp(v / st.max * 100, 4, 100).toFixed(1) + '%';
  }
}

// What every widget reads in one second: the Overview's rows, readings and summary.
function widgetContext(s) {
  keepDetail(s);
  const rows = overviewRows(s);
  return { s, rows, byId: Object.fromEntries(rows.map(r => [r.id, r])), readings: overviewReadings(s, rows), summary: overviewSummary(rows) };
}

// One widget, built for its kind and size; update(ctx) fills it each second.
function makeWidget(w) {
  const root = el('div', 'wd ' + w.size);
  const head = el('div', 'wd-head');
  const icon = el('span', 'status-icon');
  icon.setAttribute('aria-hidden', 'true');
  const marks = n => {
    const strip = el('div', 'vstrip');
    strip.setAttribute('aria-hidden', 'true');
    strip.append(...Array.from({ length: n }, () => el('i')));
    return strip;
  };
  let toneNow = '';
  const tone = t => {
    const next = ['power', 'heat', 'full'].includes(t) ? t : '';
    if (next === toneNow) return;
    if (toneNow) root.classList.remove(toneNow);
    if (next) root.classList.add(next);
    toneNow = next;
  };
  let update = () => {};

  if (w.kind === 'card') {
    const name = el('b'), spec = el('span'), figs = [figure('wd-fig'), figure('wd-fig')], grid = el('div', 'wd-figs');
    head.append(icon, name, spec);
    grid.append(figs[0].box, figs[1].box);
    const verdict = el('div', 'wd-verdict'), why = el('div', 'wd-why'), words = el('div'), strip = marks(60);
    words.append(verdict, why);
    root.append(...(w.size === 'l' ? [head, words, grid, strip] : [head, grid]));
    update = ({ byId }) => {
      const r = byId[w.of];
      tone(r.tone);
      name.textContent = r.name;
      spec.textContent = r.spec;
      verdict.textContent = r.verdict;
      why.textContent = r.why;
      r.figs.forEach((f, k) => setFigure(figs[k], f));
      if (w.size === 'l') paintMarks(strip, r.strip);
      root.title = `${r.name}: ${r.verdict}`;
    };
  } else if (w.kind === 'reading') {
    const comp = el('span', w.size === 's' ? 'wd-comp' : null), name = el('b'), f = figure('wd-fig'), strip = marks(48);
    if (w.size === 's') {
      head.append(comp, icon);
      root.append(head, f.box);
    } else {
      f.label.hidden = true;
      head.append(comp, name, icon);
      const split = el('div', 'wd-split');
      split.append(f.box, strip);
      root.append(head, split);
    }
    update = ({ readings }) => {
      const r = readings.find(x => x.id === w.of);
      if (!r) return;
      const state = { serious: 'heat', critical: 'heat', warning: 'full' }[r.fig.tone] || '';
      tone(state);
      icon.hidden = !state;
      comp.textContent = compName(r.comp);
      name.textContent = r.fig.label;
      // A temperature says how hot in words, not only in colour.
      const word = w.of.endsWith('-temp') && STATES.find(x => x?.[0] === r.fig.tone)?.[1];
      setFigure(f, word ? { ...r.fig, note: `${word} · ${r.fig.note}` } : r.fig);
      if (w.size === 'm') paintMarks(strip, r.strip);
      root.title = `${compName(r.comp)} ${r.fig.label}: ${r.fig.value} ${r.fig.unit}`;
    };
  } else if (w.kind === 'health') {
    const verdict = el('b', 'big'), why = el('span'), grid = el('div', 'wd-health');
    head.append(icon, verdict, why);
    const cols = COMPONENTS.map(([id]) => {
      const col = el('div'), label = el('span', 'label'), value = el('div', 'value'), b = el('b'), unit = el('i'), strip = marks(30);
      col.dataset.page = id;
      strip.classList.add('wd-mini');
      value.append(b, unit);
      col.append(label, value, strip);
      grid.append(col);
      return { id, col, label, b, unit, strip };
    });
    root.append(head, grid);
    update = ({ byId, summary }) => {
      tone(summary[0]);
      verdict.textContent = summary[1];
      why.textContent = summary[2];
      for (const c of cols) {
        const r = byId[c.id], f = r.figs[0];
        c.col.classList.toggle('hot', r.tone === 'heat' || r.tone === 'full');
        c.col.title = `${r.name}: ${r.verdict}`;
        c.label.textContent = r.name;
        c.b.textContent = f.value;
        c.unit.textContent = f.unit;
        paintMarks(c.strip, r.strip);
      }
    };
  } else if (w.kind === 'cores') {
    // By load: blue, a warm mark on a hot core. By temperature: warmer the hotter, on a 40 °C to TjMax scale.
    const byTemp = w.of === 'temp', TJ = info.tjmax ?? 100;
    const end = el('span', 'end'), box = el('div', 'wd-cores'), note = el('span', 'ov-note'), strip = marks(60), scale = el('div', 'wd-scale');
    scale.append(el('span', null, tempText(40)), el('span', null, `limit ${tempText(TJ)}`));
    head.append(icon, el('span', null, 'Processor'), el('b', null, 'Cores'), end);
    const names = coreNames(info.cores), cells = info.cores.map(() => el('i'));
    const section = (label, sets) => {
      const row = el('div', 'wd-cells');
      for (const set of sets) {
        const g = el('div');
        g.append(...set.map(i => cells[i]));
        row.append(g);
      }
      box.append(el('span', 'label', label), row);
    };
    if (isHybrid()) {
      section('P-cores', [info.cores.flatMap((c, i) => (c.kind === 'P' ? [i] : []))]);
      const clusters = new Map();
      info.cores.forEach((c, i) => { if (c.kind === 'E') clusters.set(c.cluster, [...(clusters.get(c.cluster) || []), i]); });
      section('E-cores, by cluster', [...clusters.values()]);
    } else section('Cores', [info.cores.map((_, i) => i)]);
    if (byTemp) box.querySelectorAll('.wd-cells').forEach(r => r.classList.add('temp'));
    root.append(...(byTemp ? [head, box, scale, note, strip] : [head, box, note, strip]));
    update = ({ s, byId }) => {
      const loads = info.cores.map(c => coreLoad(s, c));
      let busiest = 0, hottest = null, warmest = null;
      info.cores.forEach((c, i) => {
        const t = s.core_temps[i], hot = t != null && t >= cpuLimits[1];
        cells[i].style.setProperty('--v', Math.round(12 + loads[i] * 0.88) + '%');
        cells[i].style.setProperty('--h', (t == null ? 0 : 15 + clamp((t - 40) / (TJ - 40), 0, 1) * 85).toFixed(0) + '%');
        cells[i].classList.toggle('hot', hot);
        cells[i].title = `${names[i]} · ${Math.round(loads[i])} %` + (t != null ? ` · ${tempText(t)}` : '');
        if (loads[i] > loads[busiest]) busiest = i;
        if (hot && (hottest == null || t > s.core_temps[hottest])) hottest = i;
        if (t != null && (warmest == null || t > s.core_temps[warmest])) warmest = i;
      });
      tone(hottest != null ? 'heat' : '');
      if (byTemp) {
        end.textContent = s.cpu_temp != null ? tempText(s.cpu_temp) : '';
        note.textContent = warmest == null ? 'Core temperatures need the sensor helper' : `Hottest: ${names[warmest]} at ${tempText(s.core_temps[warmest])}`;
        paintMarks(strip, { key: 'cpu-temp', max: TJ, kind: () => '' });
        return;
      }
      end.textContent = Math.round(s.cpu) + ' %';
      const mhz = s.core_clocks[busiest];
      note.textContent = hottest != null ? `Hot: ${names[hottest]} at ${tempText(s.core_temps[hottest])}`
        : `Busiest: ${names[busiest]} at ${Math.round(loads[busiest])} %` + (mhz ? `, ${ghz(mhz)} GHz` : '');
      paintMarks(strip, byId.cpu.strip);
    };
  } else if (w.kind === 'drives') {
    const spec = el('span'), list = el('div', 'wd-drives'), note = el('span', 'ov-note end'), strip = marks(60);
    head.append(icon, el('b', null, 'Disks'), spec);
    // Large adds how busy the busiest drive is, and its last 2 minutes. All grows with the
    // volumes; the block is laid out again when their number changes.
    root.append(...(w.size === 'l' ? [head, list, note, strip] : [head, list]));
    if (w.size === 'a') root.style.height = units(spanOf(w)[1]) + 'px';
    const order = (DRIVE_ORDERS.find(([id]) => id === w.of) || DRIVE_ORDERS[0])[2];
    update = ({ s, byId }) => {
      const vols = volumesOf(w, s).sort(order);
      const shown = w.size === 'a' ? vols : vols.slice(0, w.size === 'l' ? 5 : 2);
      // The fullest of all, shown or not: an order must not hide a drive running out of room.
      const worst = Math.max(0, ...vols.map(usedOf));
      tone(worst >= 0.97 ? 'heat' : worst >= 0.9 ? 'full' : '');
      if (!vols.length) list.replaceChildren(el('span', 'ov-note', w.which ? `No ${w.which} drive plugged in` : 'No drive'));
      else list.replaceChildren(...shown.map(v => {
        const used = usedOf(v), row = el('div', 'wd-drive'), lineEl = el('div', 'wd-drive-line'), f = figure('x');
        lineEl.append(el('b', null, v.mount), el('span', null, `${tb(v.free)} free` + (used >= 0.9 ? ' · almost full' : '')), el('span', 'of', `of ${tb(v.total)}`));
        setFigure(f, reading('', '', '', used * 100, '', { zone: [90, 10], tone: used >= 0.97 ? 'serious' : used >= 0.9 ? 'warning' : '' }));
        row.append(lineEl, f.gauge);
        return row;
      }));
      spec.textContent = [w.which ? capital(w.which) : byId.disks.spec, vols.length > shown.length && `${vols.length - shown.length} more`].filter(Boolean).join(' · ');
      const a = byId.disks.figs[0];
      note.textContent = a.value === '–' ? '' : `${a.label} ${a.value} ${a.unit} · ${a.note}`;
      if (w.size === 'l') paintMarks(strip, byId.disks.strip);
    };
  } else if (w.kind === 'gaming') {
    const left = el('div'), verdict = el('div', 'wd-verdict'), why = el('div', 'wd-why'), figs = [figure('wd-fig'), figure('wd-fig')];
    const grid = el('div', 'wd-figs'), game = el('div', 'wd-game');
    head.append(icon, el('span', null, 'Gaming'));
    left.append(head, verdict, why);
    grid.append(figs[0].box, figs[1].box);
    game.append(left, grid);
    root.append(game);
    update = ({ s, byId }) => {
      const g = info.gpu_error ? null : s.gpu, load = g?.load ?? null, top = Math.max(0, ...s.threads);
      setFigure(figs[0], load == null ? noReading('Graphics card', 'no readings')
        : reading('Graphics card', Math.round(load), '%', load, g.power_w != null ? `${Math.round(g.power_w)} of ${Math.round(g.power_limit_w ?? 0)} W` : ''));
      setFigure(figs[1], reading('Busiest thread', Math.round(top), '%', top, `processor at ${Math.round(s.cpu)} %`));
      const heat = byId.gpu.tone === 'heat';
      const [v, y] = heat ? [byId.gpu.verdict, byId.gpu.why]
        : load == null ? ['No graphics card readings', info.gpu_error || '']
          : load >= 90 ? ['Graphics card at its limit', `The card is at ${Math.round(load)} %, the processor has room.`]
            : top >= 90 ? ['One processor thread at its limit', `A thread is at ${Math.round(top)} %, the card at ${Math.round(load)} %.`]
              : load < 30 && s.cpu < 30 ? ['Mostly idle', 'Neither part is busy.'] : ['Room on both', 'Neither part is at its limit.'];
      tone(heat ? 'heat' : '');
      verdict.textContent = v;
      why.textContent = y;
    };
  } else if (BUILD[w.kind]) {
    update = BUILD[w.kind](w, { root, head, icon, tone, marks });
  }
  root.widget = w;
  root.update = update;
  return root;
}

// ----- the other kinds: one builder each, given the widget and its parts, returning its update -----

// Rates and times in short words.
const mbShort = b => { const v = b / 1e6; return v >= 10 ? String(Math.round(v)) : v.toFixed(1); };
const clockText = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const sameDay = ms => new Date(ms).toDateString() === new Date().toDateString();
// "since 08:12", or "since Mon 08:12" when that was another day.
const sinceText = ms => 'since ' + (sameDay(ms) ? '' : new Date(ms).toLocaleDateString('en-US', { weekday: 'short' }) + ' ') + clockText(ms);
const durationText = secs => {
  const m = Math.round(secs / 60);
  return secs < 60 ? Math.round(secs) + ' s' : m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ` ${m % 60} min` : '');
};

// The head most kinds share: the component, the title, then an optional part, and a figure at the end.
function titled(k, comp, title, sub) {
  const end = el('span', 'end');
  k.head.append(k.icon, ...(comp ? [el('span', null, comp)] : []), el('b', null, title), ...(sub ? [sub] : []), end);
  return end;
}

const say = (box, words) => box.replaceChildren(el('span', 'ov-note', words));

// Rows of a list: a name with a small note, a figure on the right, a bar under them.
function barRows(box, rows) {
  box.replaceChildren(...rows.map(r => {
    const row = el('div', 'wl-row'), name = el('b', null, r.name), gauge = el('div', 'gauge'), fill = el('span', 'fill' + (r.tone ? ' ' + r.tone : ''));
    if (r.small) name.append(' ', el('small', null, r.small));
    gauge.setAttribute('aria-hidden', 'true');
    fill.style.width = clamp(r.pct || 0, 0, 100).toFixed(1) + '%';
    gauge.append(fill);
    row.append(name, el('span', null, r.value), gauge);
    row.title = r.title || '';
    return row;
  }));
}

// Pairs of a definition list: [name, value, class of the value].
function pairRows(box, pairs) {
  box.replaceChildren(...pairs.flatMap(([k, v, cls]) => [el('dt', null, k), el('dd', cls || null, v)]));
}

function figures(n, cls = 'wd-figs') {
  const grid = el('div', cls), list = Array.from({ length: n }, () => figure('wd-fig'));
  grid.append(...list.map(f => f.box));
  return [grid, list];
}

// The programs lists, by component: the list, each row's figure and bar value, the head's total,
// the large size's note, and what to say when there is no list or nobody in it.
const PROGRAM_LISTS = {
  cpu: s => ({ list: lastPrograms?.toSorted((a, b) => b.cpu - a.cpu), value: p => p.cpu.toFixed(1) + ' %', v: p => p.cpu, total: Math.round(s.cpu) + ' %',
    note: n => `${n} programs · grouped by name, as on the page` }),
  gpu: s => ({ list: lastGpuPrograms?.toSorted((a, b) => gpuOf(b) - gpuOf(a)), value: p => `${Math.round(gpuOf(p))} % · ${memSize(p.mem)}`, v: gpuOf,
    small: p => (gpuOf(p) >= 0.5 ? ENGINE_NAMES[topEngine(p.engines)] : ''), total: s.gpu?.load != null ? Math.round(s.gpu.load) + ' %' : '',
    note: () => (s.gpu?.vram_used != null && info.vram_total ? `Video memory ${gib(s.gpu.vram_used)} of ${gib(info.vram_total, 0)} GB` : ''),
    none: 'No program uses the card', missing: info.gpu_error }),
  memory: s => ({ list: lastMemPrograms?.toSorted((a, b) => b.ram - a.ram), value: p => memSize(p.ram), v: p => p.ram, total: `${gib(s.ram_used)} GB in use`,
    note: n => {
      const [p, g] = (lastMemPrograms || []).map(x => [x, growthOf(x)]).filter(([, g]) => g >= 50 * 2 ** 20).sort((a, b) => b[1] - a[1])[0] || [];
      return p ? `${programName(p)} has grown ${memSize(g)} in 2 minutes` : `${n} programs · private memory`;
    } }),
  disks: () => ({ list: lastDiskPrograms?.filter(p => p.read + p.write > 0).toSorted((a, b) => b.read + b.write - a.read - a.write),
    value: p => `${mbShort(p.read)} read · ${mbShort(p.write)} write`, v: p => p.read + p.write,
    total: lastDiskPrograms ? mbShort(sumOf(lastDiskPrograms.map(p => p.read + p.write))) + ' MB/s' : '',
    note: () => 'In MB/s, all drives together', none: 'No program is reading or writing',
    missing: info.admin ? 'Measuring…' : 'Needs the sensor helper' }),
  network: () => ({ list: lastNetPrograms?.toSorted((a, b) => b.connections - a.connections), value: p => `${p.connections} connection${p.connections === 1 ? '' : 's'}`,
    v: p => p.connections, total: lastNetPrograms ? sumOf(lastNetPrograms.map(p => p.connections)) + ' connections' : '',
    note: n => `${n} programs · connections, not bytes`, none: 'No program holds a connection' }),
};

// What colours the cores, the order of the drive activity and of the table of every program, as
// main.rs CORE_COLOURS, ACTIVITY_ORDERS and TABLE_ORDERS; the volumes of the drives widget (DRIVE_WHICH).
const CORE_COLOURS = [['', 'Load'], ['temp', 'Temperature']];
const ACTIVITY_ORDERS = [['', 'Busiest first', (a, b) => b.active - a.active], ['fullest', 'Fullest first', (a, b) => b.fullest - a.fullest],
  ['emptiest', 'Emptiest first', (a, b) => a.fullest - b.fullest], ['name', 'By letter', (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })]];
const TABLE_ORDERS = [['', 'Processor'], ['memory', 'Memory'], ['disks', 'Disk'], ['network', 'Connections']];
const DRIVE_WHICH = [['', 'All drives'], ['internal', 'Internal only'], ['removable', 'Removable only']];

// Recent alerts: each warm or grey verdict of the Overview's rows while the widgets run, kept in
// the page storage both windows share, so the Widgets page shows what the desktop saw. The
// desktop window writes it; a verdict that comes back within a minute continues its alert.
const ALERTS_KEY = 'corelume-alerts';
let alertLog = null;
function readAlerts() {
  try { return JSON.parse(localStorage.getItem(ALERTS_KEY)); } catch { return null; }
}

function trackAlerts(rows) {
  const now = Date.now();
  if (!alertLog) {
    alertLog = readAlerts() || { since: now, list: [] };
    // Alerts open when Corelume last stopped: their end is not known.
    for (const a of alertLog.list) a.until ??= a.at;
  }
  let changed = false;
  for (const r of rows) {
    const open = alertLog.list.find(a => a.comp === r.id && a.until == null);
    const warm = ['heat', 'full', 'power'].includes(r.tone);
    // "Held at the heat limit for 12 s" counts up each second: the alert keeps its words. The
    // Disks verdicts start with a drive's name, which keeps its capital.
    const verdict = r.verdict.replace(/ for \d+ s$/, '');
    const what = `${r.name}: ` + (r.id !== 'disks' && /^[A-Z][a-z]/.test(verdict) ? verdict[0].toLowerCase() + verdict.slice(1) : verdict);
    if (open && (!warm || open.what !== what)) {
      open.until = now;
      changed = true;
    }
    if (!warm || (open && open.what === what)) continue;
    const back = alertLog.list.find(a => a.comp === r.id && a.what === what && now - a.until < 60e3);
    if (back) back.until = null;
    else alertLog.list.unshift({ comp: r.id, tone: r.tone, what, why: r.why, at: now, until: null });
    changed = true;
  }
  if (!changed) return;
  // The last 20, of the last 24 hours.
  alertLog.list = alertLog.list.filter(a => a.until == null || now - a.until < 864e5).slice(0, 20);
  try { localStorage.setItem(ALERTS_KEY, JSON.stringify(alertLog)); } catch { /* full or blocked: the log lives in memory */ }
}

const BUILD = {
  programs(w, k) {
    const end = titled(k, compName(w.of), w.of === 'network' ? 'Programs' : 'Top programs');
    const list = el('div', 'wl' + (w.size === 'l' ? '' : ' tight')), note = el('span', 'ov-note end'), n = w.size === 'l' ? 6 : 3;
    k.root.append(...(w.size === 'l' ? [k.head, list, note] : [k.head, list]));
    return ({ s }) => {
      const p = PROGRAM_LISTS[w.of](s);
      end.textContent = p.total;
      note.textContent = p.list ? p.note(p.list.length) : '';
      if (!p.list) return say(list, p.missing || 'Reading the programs…');
      const shown = p.list.slice(0, n), top = Math.max(1e-9, ...shown.map(p.v));
      if (!shown.length) return say(list, p.none || 'Nothing to show');
      barRows(list, shown.map(x => ({ name: programName(x), small: p.small ? (w.size === 'l' ? p.small(x) : '') : x.count > 1 ? '×' + x.count : '',
        value: p.value(x), pct: p.v(x) / top * 100 })));
    };
  },

  'program-table'(w, k) {
    const sub = el('span');
    titled(k, '', 'Top programs', sub);
    const table = el('div', 'ptab'), n = w.size === 'l' ? 8 : 3;
    const heads = w.size === 'l' ? ['Program', 'CPU', 'Memory', 'Disk', 'Conn.'] : ['Program', 'Processor', 'Memory', 'Disk', 'Connections'];
    k.root.append(k.head, table);
    return () => {
      const at = Math.max(0, TABLE_ORDERS.findIndex(([id]) => id === w.of));
      sub.textContent = 'by ' + TABLE_ORDERS[at][1].toLowerCase();
      const lists = [lastPrograms, lastMemPrograms, lastDiskPrograms, lastNetPrograms];
      const key = p => programName(p).toLowerCase(), maps = lists.map(l => new Map((l || []).map(p => [key(p), p])));
      const value = [p => p.cpu, p => p.ram, p => p.read + p.write, p => p.connections][at];
      if (!lists[at]) return say(table, at === 2 && !info.admin ? 'Disk use needs the sensor helper' : 'Reading the programs…');
      const rows = lists[at].toSorted((a, b) => value(b) - value(a)).slice(0, n).map(p => {
        const [c, m, d, t] = maps.map(x => x.get(key(p)));
        return [programName(p), c ? c.cpu.toFixed(1) + ' %' : '–', m ? memSize(m.ram) : '–', d && d.read + d.write > 0 ? mbShort(d.read + d.write) + ' MB/s' : '–', t ? String(t.connections) : '–'];
      });
      table.replaceChildren(...heads.map((h, i) => el('span', i ? 'th' : 'th name', h)), ...rows.flatMap(r => r.map((v, i) => el(i ? 'span' : 'b', null, v))));
    };
  },

  boost(w, k) {
    titled(k, 'Processor', 'Boost');
    const f = figure('wd-fig');
    k.root.append(k.head, f.box);
    return ({ s }) => {
      const main = line('cpu-main-clock').at(-1), now = main ?? s.clock_ghz;
      const maxG = info.cpu_max_mhz && info.cpu_max_mhz / 1000, baseG = info.cpu_base_mhz && info.cpu_base_mhz / 1000;
      const lim = info.temp_error ? null : s.cpu_limit;
      k.tone(lim === 'heat' ? 'heat' : lim === 'power' ? 'power' : '');
      const why = info.temp_error ? 'its limits need the sensor helper' : lim === 'heat' ? 'held back by heat' : lim === 'power' ? 'held back by its power limit' : 'boosting freely';
      setFigure(f, now == null ? noReading('Clock', 'no clock reading')
        : reading(main != null && isHybrid() ? 'P-cores, average' : 'Average clock', now.toFixed(2), 'GHz', maxG ? now / maxG * 100 : 0, (maxG ? `of ${maxG.toFixed(1)} GHz · ` : '') + why,
          { tone: lim === 'power' ? 'muted' : lim === 'heat' ? 'serious' : '', tick: baseG && maxG ? baseG / maxG * 100 : null, noBar: !maxG }));
    };
  },

  threads(w, k) {
    const end = titled(k, 'Processor', 'Threads');
    const bars = el('div', 'wd-threads'), note = el('span', 'ov-note');
    bars.setAttribute('aria-hidden', 'true');
    const names = coreNames(info.cores), cores = info.cores.map((c, i) => [c, i]);
    // The main cores' threads, then the E-cores', each named after its core.
    const order = [...cores.filter(([c]) => c.kind !== 'E'), ...cores.filter(([c]) => c.kind === 'E')]
      .flatMap(([c, i]) => c.threads.map((th, t) => ({ th, e: c.kind === 'E', name: names[i] + (c.threads.length > 1 ? ' thread ' + (t + 1) : '') })));
    const cells = order.map((t, n) => el('i', [t.e && 'e', t.e && n && !order[n - 1].e && 'first'].filter(Boolean).join(' ') || null));
    bars.append(...cells);
    k.root.append(k.head, bars, note);
    return ({ s }) => {
      let top = order[0];
      order.forEach((t, n) => {
        const v = s.threads[t.th] ?? 0;
        cells[n].style.height = clamp(v, 4, 100).toFixed(1) + '%';
        cells[n].classList.toggle('hw', v >= 90);
        if (v > (s.threads[top.th] ?? 0)) top = t;
      });
      const v = Math.round(s.threads[top.th] ?? 0);
      end.textContent = `${s.threads.length} threads · processor at ${Math.round(s.cpu)} %`;
      note.textContent = v >= 90 && s.cpu < 50 ? `${top.name} at ${v} %: a game or app limited by one thread`
        : `Busiest: ${top.name} at ${v} %` + (isHybrid() ? ' · E-cores lighter' : '');
    };
  },

  'cpu-power'(w, k) {
    const end = titled(k, 'Processor', 'Power');
    const [grid, f] = figures(2);
    k.root.append(k.head, grid);
    return ({ s }) => {
      const pw = s.cpu_power, pl1 = s.cpu_pl1, top = s.cpu_pl2 ?? pl1, at = pw != null && pl1 != null && pw >= pl1 - 1;
      end.textContent = pl1 ? `PL1 ${Math.round(pl1)} W` : '';
      k.tone(at ? 'power' : '');
      setFigure(f[0], pw == null ? noReading('Package', 'needs the sensor helper')
        : reading('Package', Math.round(pw), 'W', top ? pw / top * 100 : 0, pl1 == null ? '' : at ? 'at its sustained limit' : 'below its limit',
          { tick: pl1 && s.cpu_pl2 ? pl1 / s.cpu_pl2 * 100 : null, tone: at ? 'muted' : '', noBar: !top }));
      setFigure(f[1], s.cpu_vid == null ? noReading('Core voltage', '') : reading('Core voltage', s.cpu_vid.toFixed(2), 'V', s.cpu_vid / 1.5 * 100, 'asked for (VID)'));
    };
  },

  engines(w, k) {
    titled(k, 'Graphics', 'Engines');
    const keys = Object.keys(ENGINE_NAMES), short = { d3: '3D', compute: 'Compute', copy: 'Copy', encode: 'Encode', decode: 'Decode' };
    const [grid, f] = figures(keys.length, 'wd-engines'), note = el('span', 'ov-note end');
    keys.forEach((key, i) => { f[i].box.title = ENGINE_NAMES[key]; });
    k.root.append(k.head, grid, note);
    return ({ s }) => {
      const g = info.gpu_error ? null : s.gpu, e = lastGpuEngines || { encode: g?.encoder, decode: g?.decoder };
      keys.forEach((key, i) => setFigure(f[i], e[key] == null ? noReading(short[key], '') : reading(short[key], Math.round(e[key]), '%', e[key], '')));
      const v = key => e[key] ?? 0;
      note.textContent = !g && !lastGpuEngines ? info.gpu_error || 'No graphics card readings'
        : v('d3') > 40 && v('encode') > 5 ? 'Encoding video while a game runs' : v('d3') > 40 ? 'A game or 3D app is running'
          : v('encode') > 5 ? 'Encoding video' : v('decode') > 5 ? 'Decoding video' : v('compute') > 40 ? 'Running compute work'
            : lastGpuEngines ? 'Engines idle' : 'Reading the other engines…';
    };
  },

  'gpu-clocks'(w, k) {
    const end = titled(k, 'Graphics', 'Clocks and fan');
    const [grid, f] = figures(2);
    k.root.append(k.head, grid);
    return ({ s }) => {
      const g = info.gpu_error ? null : s.gpu, r = info.gpu_rated || {};
      end.textContent = g?.pstate != null ? 'P' + g.pstate : '';
      end.title = g?.pstate != null ? `Performance state P${g.pstate}: P0 is full speed` : '';
      setFigure(f[0], g?.clock_mhz == null ? noReading('Core clock', info.gpu_error ? 'no readings' : '')
        : reading('Core clock', Math.round(g.clock_mhz), 'MHz', r.max_clock_mhz ? g.clock_mhz / r.max_clock_mhz * 100 : 0,
          [r.max_clock_mhz && `of ${r.max_clock_mhz}`, g.mem_clock_mhz != null && `memory ${g.mem_clock_mhz}`].filter(Boolean).join(' · '), { noBar: !r.max_clock_mhz }));
      setFigure(f[1], g?.fan == null ? noReading('Fan', '') : reading('Fan', Math.round(g.fan), '%', g.fan, g.fan === 0 ? 'stopped, normal at low load' : 'of full speed'));
    };
  },

  'gpu-power'(w, k) {
    titled(k, 'Graphics', 'Power limit');
    const f = figure('wd-fig');
    k.root.append(k.head, f.box);
    return ({ s }) => {
      const g = info.gpu_error ? null : s.gpu, PL = g?.power_limit_w, kind = heldKind(g?.held_by);
      const why = kind === 'heat' ? 'the clock is held by heat' : kind === 'hw' ? 'slowed down by the hardware' : kind === 'power' ? 'the clock is held by the power limit'
        : g?.held_by?.includes('clock setting') ? 'held by a clock setting' : g?.power_w != null && PL && g.power_w < PL * 0.9 ? 'room to spare' : 'near its limit';
      k.tone(kind === 'heat' || kind === 'hw' ? 'heat' : kind === 'power' ? 'power' : '');
      setFigure(f, g?.power_w == null ? noReading('Board power', info.gpu_error ? 'no readings' : '')
        : reading('Board power', Math.round(g.power_w), 'W', PL ? g.power_w / PL * 100 : 0, (PL ? `of ${Math.round(PL)} W · ` : '') + why,
          { tone: kind === 'power' ? 'muted' : kind === 'heat' || kind === 'hw' ? 'serious' : '', noBar: !PL }));
    };
  },

  composition(w, k) {
    const end = titled(k, 'Memory', 'Composition'), L = w.size === 'l';
    const verdict = el('div', 'wd-verdict'), bar = el('div', 'wd-stack'), legend = el('div', 'wd-legend' + (L ? ' one' : '')), note = el('span', 'ov-note end');
    bar.setAttribute('aria-hidden', 'true');
    // Medium: the four parts that tell the story, in short words.
    const SHORT = { programs: 'Programs', cache: 'File cache', windows: 'Windows', free: 'Free' };
    const parts = L ? PARTS : Object.keys(SHORT).map(id => PARTS.find(p => p.id === id));
    const cells = PARTS.map(p => el('i', 'part-' + p.id));
    bar.append(...cells);
    const values = parts.map(p => {
      const item = el('div', 'part-' + p.id), name = el('span'), v = el('em', null, '–');
      name.append(el('i'), L ? p.label : SHORT[p.id]);
      item.append(name, v);
      legend.append(item);
      return v;
    });
    k.root.append(...(L ? [k.head, verdict, bar, legend, note] : [k.head, bar, legend]));
    return ({ s }) => {
      const b = lastBreakdown;
      end.textContent = `${gib(b?.installed || info.ram_total, 0)} GB`;
      if (!b) { verdict.textContent = 'Reading where the memory goes…'; return; }
      PARTS.forEach((p, i) => { cells[i].style.flexGrow = Math.max(0, p.value(b)); });
      parts.forEach((p, i) => { values[i].textContent = L ? memSize(p.value(b)) : gib(p.value(b)); });
      const [tone, words] = memVerdict(s, b, lastMemPrograms);
      k.tone(tone);
      verdict.textContent = words;
      note.textContent = `${gib(b.standby + b.free)} GB available, file cache included`;
      k.root.title = parts.map(p => `${p.label} ${memSize(p.value(b))}`).join(' · ');
    };
  },

  commit(w, k) {
    titled(k, 'Memory', 'Commit and page file');
    const [grid, f] = figures(2);
    k.root.append(k.head, grid);
    return ({ s }) => {
      const limit = s.ram_commit_limit, pct = limit ? s.ram_commit / limit : 0, pf = s.page_file_pct, peak = s.page_file_peak_pct;
      k.tone(pct > 0.95 ? 'heat' : pct >= 0.8 ? 'full' : '');
      setFigure(f[0], !limit ? noReading('Committed', '') : reading('Committed', gib(s.ram_commit), 'GB', pct * 100, `of ${gib(limit)} GB limit`,
        { zone: [80, 20], tone: pct > 0.95 ? 'serious' : pct >= 0.8 ? 'warning' : '' }));
      setFigure(f[1], pf == null ? noReading('Page file', 'none, or not read') : reading('Page file', Math.round(pf), '%', pf, peak != null ? `peak ${Math.round(peak)} %` : '', { tick: peak }));
    };
  },

  modules(w, k) {
    const end = titled(k, 'Memory', 'Modules');
    const list = el('dl', 'kv'), chip = el('span', 'wd-chip');
    k.root.append(k.head, list, chip);
    return () => {
      chip.hidden = true;
      if (!lastModules) return say(list, 'Reading the modules…');
      const mods = lastModules.toSorted((x, y) => x.slot.localeCompare(y.slot, undefined, { numeric: true }));
      if (!mods.length) return say(list, 'Windows did not list the memory modules');
      const size = m => (m.size_mb >= 1024 ? m.size_mb / 1024 + ' GB' : m.size_mb + ' MB');
      const kinds = [...new Set(mods.map(m => m.kind).filter(Boolean))].join(' ');
      end.textContent = `${Math.round(mods.reduce((a, m) => a + m.size_mb, 0) / 1024)} GB ${kinds}`.trim();
      // Sticks alike share a line: "2 × 16 GB".
      const groups = Object.values(Object.groupBy(mods, m => [m.size_mb, m.kind, m.speed, m.configured].join()));
      pairRows(list, groups.slice(0, 3).map(g => [g.length > 1 ? `${g.length} × ${size(g[0])}` : `${g[0].slot} · ${size(g[0])}`,
        g[0].configured || g[0].speed ? `${g[0].configured || g[0].speed} MT/s` : '–']));
      k.root.title = mods.map(m => `${[m.slot, m.bank].filter(Boolean).join(' · ')}: ${size(m)} ${m.kind}, ${[m.maker, m.part].filter(Boolean).join(' ')}`).join('\n');
      const slow = mods.find(m => m.speed && m.configured && m.configured < m.speed);
      chip.hidden = !slow;
      if (slow) chip.textContent = `Below its rated ${slow.speed} MT/s`;
      if (slow) chip.title = `The sticks run at ${slow.configured} of their rated ${slow.speed} MT/s. The motherboard's firmware sets this speed, with XMP or EXPO on sticks that have them. It is not a fault.`;
    };
  },

  activity(w, k) {
    const sub = el('span');
    titled(k, '', 'Drive activity', sub);
    const list = el('div', 'wl'), note = el('span', 'ov-note end', 'Bars: share of each second the drive was working'), strip = k.marks(60);
    k.root.append(...(w.size === 'l' ? [k.head, list, note, strip] : [k.head, list]));
    // All grows with the drives, as the drives widget with the volumes.
    if (w.size === 'a') k.root.style.height = units(spanOf(w)[1]) + 'px';
    const [, words, order] = ACTIVITY_ORDERS.find(([id]) => id === w.of) || ACTIVITY_ORDERS[0];
    sub.textContent = words.toLowerCase();
    return ({ s, byId }) => {
      const rows = driveRows(s).sort(order), shown = w.size === 'a' ? rows : rows.slice(0, w.size === 'l' ? 4 : 2);
      k.tone(rows.some(r => r.response_ms > r.slowMs) ? 'full' : '');
      if (w.size === 'l') paintMarks(strip, byId.disks.strip);
      if (!rows.length) return say(list, 'Windows did not give its drive counters');
      barRows(list, shown.map(r => {
        const slow = r.response_ms > r.slowMs;
        return { name: r.label, small: r.name, value: `${Math.round(r.active)} % · ${r.response_ms.toFixed(1)} ms`, pct: r.active, tone: slow ? 'warning' : '',
          title: `${r.label} ${r.name}: ${Math.round(r.active)} % active, ${r.response_ms.toFixed(1)} ms to answer` + (slow ? `, slow for ${slowWords(r)}` : '') };
      }));
    };
  },

  rw(w, k) {
    const end = titled(k, 'Disks', 'Read and write');
    const box = el('div', 'wd-pair'), figs = el('div'), strips = el('div', 'wd-mirror'), f = [figure('wd-fig sm'), figure('wd-fig sm')], reads = k.marks(48), writes = k.marks(48);
    writes.classList.add('down');
    figs.append(f[0].box, f[1].box);
    strips.append(reads, writes);
    box.append(figs, strips);
    k.root.append(k.head, box);
    return ({ s }) => {
      const vol = w.of && s.disks.find(v => v.mount === w.of);
      const [rKey, wKey] = w.of ? ['read:' + w.of, 'write:' + w.of] : ['drives-read', 'drives-write'];
      const rate = (label, v) => (v == null ? { ...noReading(label, ''), noBar: true } : reading(label, mbs(v), 'MB/s', 0, '', { noBar: true }));
      end.textContent = !w.of ? 'all drives' : vol ? w.of : `${w.of} not plugged in`;
      setFigure(f[0], rate('Read', w.of ? vol?.read : sumOf(s.drives.map(d => d.read))));
      setFigure(f[1], rate('Write', w.of ? vol?.write : sumOf(s.drives.map(d => d.write))));
      const max = Math.max(1, ...known(line(rKey)), ...known(line(wKey)));
      paintMarks(reads, { key: rKey, max, kind: () => '' });
      paintMarks(writes, { key: wKey, max, kind: () => '' });
      k.root.title = 'Reads above the line, writes below, on the last 2 minutes';
    };
  },

  'drive-health'(w, k) {
    const end = titled(k, 'Disks', 'Health');
    const list = el('dl', 'kv names');
    k.root.append(k.head, list);
    return () => {
      const drives = lastDriveInfo;
      end.textContent = drives ? (drives.length === 1 ? '1 drive' : drives.length + ' drives') : '';
      if (!drives) return say(list, 'Reading the drives…');
      const rank = d => ({ Unhealthy: 0, Warning: 1 })[d.health] ?? 2;
      const sorted = drives.toSorted((a, b) => rank(a) - rank(b) || a.disk - b.disk), shown = sorted.length > 4 ? sorted.slice(0, 3) : sorted;
      const bad = drives.find(d => d.health === 'Unhealthy') || drives.find(d => d.health === 'Warning');
      k.tone(bad?.health === 'Unhealthy' ? 'heat' : bad ? 'full' : '');
      pairRows(list, [...shown.map(d => [d.model || 'Disk ' + d.disk, d.health || 'Not reported',
        'health ' + (d.health === 'Unhealthy' ? 'serious' : d.health === 'Warning' ? 'warning' : d.health ? 'ok' : 'unknown')]),
      ...(sorted.length > shown.length ? [[`and ${sorted.length - shown.length} more`, '']] : [])]);
      k.root.title = bad ? `${bad.model}: ${bad.health}. Back up what matters on it and check it with the maker’s tool.` : 'As Windows reports each drive’s health';
    };
  },

  traffic(w, k) {
    const end = titled(k, 'Network', 'Traffic'), L = w.size === 'l';
    const f = [figure('wd-fig' + (L ? '' : ' sm')), figure('wd-fig' + (L ? '' : ' sm'))], down = k.marks(L ? 60 : 48), up = k.marks(L ? 60 : 48), strips = el('div', 'wd-mirror');
    up.classList.add('down');
    strips.append(down, up);
    if (L) {
      const grid = el('div', 'wd-figs');
      grid.append(f[0].box, f[1].box);
      k.root.append(k.head, grid, strips);
    } else {
      const box = el('div', 'wd-pair'), figs = el('div');
      figs.append(f[0].box, f[1].box);
      box.append(figs, strips);
      k.root.append(k.head, box);
    }
    return ({ s }) => {
      const a = inUseAdapter(s.adapters, lastNetDetails || new Map());
      end.textContent = L && a ? [a.kind || a.name, a.link_bps && linkText(a.link_bps)].filter(Boolean).join(' · ') : '';
      if (!a) {
        setFigure(f[0], { ...noReading('Download', 'no network'), noBar: true });
        setFigure(f[1], { ...noReading('Upload', ''), noBar: true });
        return;
      }
      const [dKey, uKey] = ['down:' + a.name, 'up:' + a.name], peak = key => `peak ${mbit(Math.max(0, ...known(line(key))))} in 2 min`;
      setFigure(f[0], reading('Download', mbit(a.down), 'Mbit/s', 0, L ? peak(dKey) : '', { noBar: true }));
      setFigure(f[1], reading('Upload', mbit(a.up), 'Mbit/s', 0, L ? peak(uKey) : '', { noBar: true }));
      const max = Math.max(1, ...known(line(dKey)), ...known(line(uKey)));
      paintMarks(down, { key: dKey, max, kind: () => '' });
      paintMarks(up, { key: uKey, max, kind: () => '' });
      k.root.title = `${a.name}: download above the line, upload below, on the last 2 minutes`;
    };
  },

  adapters(w, k) {
    const end = titled(k, 'Network', 'Adapters');
    const list = el('div', 'wl'), note = el('span', 'ov-note end', 'Bars: rate against each adapter’s link speed');
    k.root.append(...(w.size === 'l' ? [k.head, list, note] : [k.head, list]));
    return ({ s }) => {
      const inUse = inUseAdapter(s.adapters, lastNetDetails || new Map());
      const all = s.adapters.toSorted((a, b) => (b === inUse) - (a === inUse));
      end.textContent = `${all.length} up`;
      if (!all.length) return say(list, 'No network adapter is connected');
      barRows(list, all.slice(0, w.size === 'l' ? 5 : 2).map(a => ({
        name: a.name, small: [a.kind !== a.name && a.kind, a.link_bps && linkText(a.link_bps)].filter(Boolean).join(' · '),
        value: a.down + a.up < 1000 ? 'idle' : `↓ ${mbit(a.down)} · ↑ ${mbit(a.up)} Mbit/s`, pct: a.link_bps ? (a.down + a.up) * 8 / a.link_bps * 100 : 0,
        title: a === inUse ? `${a.name} carries the traffic` : '' })));
    };
  },

  connection(w, k) {
    const end = titled(k, 'Network', 'Connection');
    const list = el('dl', 'kv');
    k.root.append(k.head, list);
    return ({ s }) => {
      const a = inUseAdapter(s.adapters, lastNetDetails || new Map()), d = a && lastNetDetails?.get(a.name);
      end.textContent = a ? a.kind || a.name : '';
      if (!a) return say(list, 'No network');
      if (!d) return say(list, 'Reading the addresses…');
      const first = all => all.find(ip => !ip.includes(':')) || all[0] || '–';
      pairRows(list, [['Address', first(d.ips)], ['Gateway', first(d.gateways)], ['DNS', d.dns.slice(0, 2).join(' · ') || '–']]);
      k.root.title = [d.description, ...d.ips, ...d.dns].filter(Boolean).join('\n');
    };
  },

  'data-used'(w, k) {
    k.head.append(el('span', 'wd-comp', 'Network'));
    const f = figure('wd-fig');
    k.root.append(k.head, f.box);
    return ({ s }) => {
      const [v, unit] = scaled(s.net_rx + s.net_tx, ['B', 'KB', 'MB', 'GB', 'TB'], 1000);
      const from = sameDay(info.started) ? clockText(info.started) : new Date(info.started).toLocaleDateString('en-US', { weekday: 'short' });
      setFigure(f, reading('Used since ' + from, v, unit, 0, `↓ ${bytes(s.net_rx)} ↑ ${bytes(s.net_tx)}`, { noBar: true }));
      k.root.title = `Downloaded ${bytes(s.net_rx)} and uploaded ${bytes(s.net_tx)} ${sinceText(info.started)}, all adapters`;
    };
  },

  wifi(w, k) {
    k.head.append(el('span', 'wd-comp', 'Network'), k.icon);
    const f = figure('wd-fig');
    k.root.append(k.head, f.box);
    return () => {
      const st = lastWifi, link = st?.link, weak = link && link.signal < 30;
      k.tone(weak ? 'full' : '');
      k.icon.hidden = !weak;
      setFigure(f, !st ? noReading('Wi-Fi signal', 'reading…') : !link ? noReading('Wi-Fi signal', st.error ? 'hidden: location is off' : 'not connected')
        : reading('Wi-Fi signal', link.signal, '%', link.signal, [link.band, `${link.rx_mbps} Mbit/s`].filter(Boolean).join(' · '), { tone: weak ? 'warning' : '' }));
      k.root.title = link ? `${link.ssid} · signal ${link.signal} % · ${link.rx_mbps} Mbit/s down, ${link.tx_mbps} up` : st?.error || '';
    };
  },

  streaming(w, k) {
    const left = el('div'), verdict = el('div', 'wd-verdict'), why = el('div', 'wd-why'), game = el('div', 'wd-game'), [grid, f] = figures(3, 'wd-figs3');
    k.head.append(k.icon, el('span', null, 'Streaming'));
    left.append(k.head, verdict, why);
    game.append(left, grid);
    k.root.append(game);
    return ({ s }) => {
      const g = info.gpu_error ? null : s.gpu, a = inUseAdapter(s.adapters, lastNetDetails || new Map()), top = Math.max(0, ...s.threads);
      const enc = g?.encoder, load = g?.load, link = a?.link_bps;
      setFigure(f[0], enc == null ? noReading('Encoder', 'no readings') : reading('Encoder', Math.round(enc), '%', enc, 'video encoder', { tone: enc >= 90 ? 'serious' : '' }));
      setFigure(f[1], !a ? noReading('Upload', 'no network')
        : reading('Upload', mbit(a.up), 'Mbit/s', link ? a.up * 8 / link * 100 : 0, `peak ${mbit(Math.max(0, ...known(line('up:' + a.name))))} in 2 min`));
      setFigure(f[2], load == null ? noReading('Graphics card', '') : reading('Graphics card', Math.round(load), '%', load, `top thread ${Math.round(top)} %`));
      // What would drop frames first.
      const [tone, v, y] = !g ? ['', 'No encoder readings', info.gpu_error || 'The encoder reading comes from an NVIDIA card.']
        : enc >= 90 ? ['heat', 'The encoder is at its limit', 'Frames may drop: lower the stream’s resolution or frame rate.']
          : load >= 97 ? ['full', 'The graphics card is at its limit', `At ${Math.round(load)} %, the game and the stream compete for it.`]
            : top >= 95 ? ['full', 'A processor thread is at its limit', `A thread is at ${Math.round(top)} %: the game or the stream may stutter.`]
              : link && a.up * 8 > link * 0.8 ? ['full', 'Upload near the link speed', `${mbit(a.up)} Mbit/s of a ${linkText(link)} link.`]
                : enc >= 1 ? ['', 'The stream keeps up', `Encoder at ${enc} %, upload ${mbit(a?.up ?? 0)} Mbit/s.`]
                  : ['', 'Not streaming or recording', 'The video encoder is idle.'];
      k.tone(tone);
      verdict.textContent = v;
      why.textContent = y;
    };
  },

  temperatures(w, k) {
    const sub = el('span');
    titled(k, '', 'Temperatures', sub);
    const [grid, f] = figures(3, 'wd-figs3');
    k.root.append(k.head, grid);
    const names = coreNames(info.cores);
    return ({ s }) => {
      const TJ = info.tjmax ?? 100, g = info.gpu_error ? null : s.gpu;
      let hot = -1;
      s.core_temps.forEach((t, i) => { if (t != null && (hot < 0 || t > s.core_temps[hot])) hot = i; });
      const fig = (label, t, limit, limits, missing) => (t == null ? noReading(label, missing)
        : reading(label, temp(t), tempUnit(), t / limit * 100, `${tempDelta(Math.max(0, limit - t))} below its limit`,
          { zone: [(limit - 15) / limit * 100, 15 / limit * 100], tone: tempState(t, limits)?.[0] ?? '' }));
      const gLimit = g?.temp != null && g.temp_margin != null ? g.temp + g.temp_margin : GPU_LIMITS[2];
      const figs = [fig('Processor', s.cpu_temp, TJ, cpuLimits, 'needs the sensor helper'),
        fig(hot >= 0 ? 'Hottest core · ' + names[hot] : 'Hottest core', hot >= 0 ? s.core_temps[hot] : null, TJ, cpuLimits, ''),
        fig('Graphics card', g?.temp, gLimit, gpuLimits(g), info.gpu_error ? 'no readings' : '')];
      figs.forEach((r, i) => setFigure(f[i], r));
      const worst = Math.max(...figs.map(r => ['', 'warning', 'serious', 'critical'].indexOf(r.tone)));
      k.tone(worst >= 2 ? 'heat' : worst === 1 ? 'full' : '');
      sub.textContent = worst >= 2 ? 'close to a limit' : worst === 1 ? 'warm' : 'all within their limits';
    };
  },

  alerts(w, k) {
    const end = titled(k, '', 'Recent alerts'), L = w.size === 'l';
    const list = el('div', 'wd-alerts');
    k.root.append(k.head, list);
    return () => {
      const log = DESKTOP ? alertLog : readAlerts(), all = log?.list || [];
      end.textContent = all.length ? `${all.length} in 24 h` : '';
      k.tone(all.some(a => a.until == null && a.tone === 'heat') ? 'heat' : all.some(a => a.until == null && a.tone === 'full') ? 'full' : '');
      if (!all.length) return say(list, log ? `Nothing to report ${sinceText(log.since)}` : 'Nothing to report yet');
      list.replaceChildren(...all.slice(0, L ? 5 : 3).map(a => {
        const row = el('div', 'alert-row'), words = el('div'), time = el('time', null, sameDay(a.at) ? clockText(a.at) : new Date(a.at).toLocaleDateString('en-US', { weekday: 'short' }));
        const lasted = a.until == null ? 'still on' : a.until > a.at ? 'for ' + durationText((a.until - a.at) / 1000) : '';
        words.append(el('b', a.tone, a.what));
        if (L) words.append(el('small', null, [lasted, a.why].filter(Boolean).join(' · ')));
        row.append(time, words);
        row.title = `${new Date(a.at).toLocaleString()} · ${a.what}${lasted ? ', ' + lasted : ''}. ${a.why}`;
        return row;
      }));
    };
  },

  power(w, k) {
    const energy = titled(k, '', 'Power');
    const f = figure('wd-fig'), stack = el('div', 'wd-stack thin'), cpu = el('i'), card = el('i', 'light');
    f.label.hidden = true;
    stack.setAttribute('aria-hidden', 'true');
    stack.append(cpu, card);
    f.box.replaceChild(stack, f.gauge);
    k.root.append(k.head, f.box);
    return ({ s }) => {
      const c = s.cpu_power, g = info.gpu_error ? null : s.gpu?.power_w;
      setFigure(f, c == null && g == null ? noReading('', 'no power readings')
        : reading('', Math.round((c ?? 0) + (g ?? 0)), 'W', 0, [c != null ? `processor ${Math.round(c)} W` : 'processor needs the sensor helper', g != null && `card ${Math.round(g)} W`].filter(Boolean).join(' · ')));
      cpu.style.flexGrow = c ?? 0;
      card.style.flexGrow = g ?? 0;
      const wh = s.energy_wh ?? 0;
      energy.textContent = `${wh >= 1000 ? (wh / 1000).toFixed(2) + ' kWh' : Math.round(wh) + ' Wh'} ${sinceText(info.started)}`;
      k.root.title = 'What the processor and the graphics card draw, and their energy since Corelume started: not the whole PC, which needs a meter at the wall.';
    };
  },

  battery(w, k) {
    const S = w.size === 's', end = S ? null : titled(k, 'PC', 'Battery'), f = figure('wd-fig');
    if (S) k.head.append(el('span', 'wd-comp', 'PC'), k.icon);
    else f.label.hidden = true;
    k.root.append(k.head, f.box);
    return ({ s }) => {
      const b = s.battery;
      if (!b) {
        k.tone('');
        if (S) k.icon.hidden = true;
        else end.textContent = '';
        return setFigure(f, noReading('Battery', 'no battery'));
      }
      const state = b.plugged ? (b.charging ? 'charging' : 'plugged in') : 'on battery', time = b.secs != null ? durationText(b.secs) : null;
      const note = b.plugged ? (b.charging && time ? `full in ${time}` : state) : time ? `${time} left` + (!S && b.watts ? ` at ${Math.round(b.watts)} W` : '') : state;
      const low = b.plugged ? '' : b.percent <= 10 ? 'heat' : b.percent <= 20 ? 'full' : '';
      k.tone(low);
      if (S) k.icon.hidden = !low;
      else end.textContent = state;
      setFigure(f, reading('Battery', b.percent, '%', b.percent, note, { tone: low === 'heat' ? 'serious' : low ? 'warning' : '' }));
    };
  },

  uptime(w, k) {
    k.head.append(el('span', 'wd-comp', 'PC'));
    const box = el('div', 'wd-fig'), value = el('div', 'value'), note = el('span', 'ov-note');
    box.append(el('span', 'label', 'Uptime'), value, note);
    k.root.append(k.head, box);
    return () => {
      if (!info.booted) return value.replaceChildren(el('b', null, '–'));
      const m = Math.floor((Date.now() - info.booted) / 60000), d = Math.floor(m / 1440), h = Math.floor(m / 60) % 24;
      const parts = d ? [[d, 'd'], [h, 'h']] : h >= 10 ? [[h, 'h']] : h ? [[h, 'h'], [m % 60, 'min']] : [[m, 'min']];
      value.replaceChildren(...parts.flatMap(([n, u]) => [el('b', null, String(n)), el('i', null, u)]));
      note.textContent = sinceText(info.booted);
      k.root.title = `Windows started ${new Date(info.booted).toLocaleString()}, counting time asleep, as Task Manager does`;
    };
  },
};

// Lays the widgets out in `block` and returns them, the block's size and each widget's box, in px.
function layBlock(block, list, arrange = settings) {
  const pack = packWidgets(list, arrange.layout, arrange.count, settings.align);
  const step = UNIT + GAP;
  const items = list.map((w, i) => {
    const node = makeWidget(w), b = pack.boxes[i];
    node.style.left = b.x * step + 'px';
    node.style.top = b.y * step + 'px';
    return node;
  });
  const size = [units(pack.width), units(pack.height)];
  block.style.width = size[0] + 'px';
  block.style.height = size[1] + 'px';
  block.replaceChildren(...items);
  return { items, size, boxes: pack.boxes.map(b => [b.x * step, b.y * step, units(b.w), units(b.h)]) };
}

// ----- the desktop window -----

const desk = { key: null, items: [], size: [0, 0], boxes: [] };

// Rebuilds the block when the widgets or their arrangement change, then asks Corelume to put
// the window on its screen and spot, which may have changed on their own.
const deskKey = () => JSON.stringify([settings.widgets, settings.layout, settings.count, settings.align, allRows(settings.widgets)]);

function layDesktop() {
  const key = deskKey();
  if (key !== desk.key) {
    desk.key = key;
    Object.assign(desk, layBlock($('desktop-block'), settings.widgets));
    for (const node of desk.items) {
      node.setAttribute('role', 'button');
      node.addEventListener('click', e => {
        const target = e.target.closest('[data-page]')?.dataset.page || pageOf(node.widget);
        if (tauri) invoke('open_page', { page: target }).catch(err => console.error(err));
      });
    }
    if (last) renderDesktop(last);
  }
  if (tauri && desk.items.length) invoke('place_widgets', { width: desk.size[0], height: desk.size[1], boxes: desk.boxes }).catch(e => console.error(e));
}

function renderDesktop(s) {
  // A volume came or went: lay out again, which renders.
  if (deskKey() !== desk.key) return layDesktop();
  const ctx = widgetContext(s);
  trackAlerts(ctx.rows);
  for (const node of desk.items) node.update(ctx);
}

// ----- the Widgets page -----

// The page's state: the list a preset replaced, the screens, the editor's widgets and boxes and
// scale, the widget to focus after a rebuild, the widget whose menu is open, the Add dialog's
// tab and last addition, and every widget drawn on the page, all filled each second.
const wpView = { undo: null, screens: [], key: null, editor: [], boxes: [], blockSize: [0, 0], scale: 1, focus: null, menu: null, dragging: false, unlocked: false,
  comp: 'cpu', added: '', galleryKey: null, items: [], gallery: [], readings: [], presetAt: 0, presetKey: null, preset: [] };
const capital = t => t.replace(/^./, c => c.toUpperCase());

function renderWidgets(s) {
  const ctx = widgetContext(s);
  wpView.readings = ctx.readings;
  buildWidgetsPage(ctx);
  buildGallery(ctx);
  buildPresets();
  for (const node of [...wpView.items, ...wpView.gallery, ...wpView.preset]) node.update(ctx);
  placePreview();
}

const currentScreen = () => wpView.screens.find(x => x.name === settings.screen) || wpView.screens.find(x => x.label.endsWith('(main)'))
  || { label: 'Screen', width: 1920, height: 1032 };

function buildWidgetsPage(ctx) {
  const list = settings.widgets;
  const key = JSON.stringify([list, settings.layout, settings.count, settings.align, settings.show_widgets, settings.screen, settings.row, settings.col, settings.free_spot,
    !!wpView.undo, wpView.screens.length, allRows(list)]);
  // Not under a drag: it would take the widget from under the pointer. The drop rebuilds.
  if (key === wpView.key || wpView.dragging) return;
  wpView.key = key;

  // The editor: the block as the desktop shows it, each widget with its tools.
  const laid = layBlock($('wp-editor-block'), list);
  Object.assign(wpView, { editor: laid.items, boxes: laid.boxes, blockSize: laid.size });
  laid.items.forEach((node, i) => editable(node, i, ctx));
  fitEditor(laid.size);
  $('wp-empty').hidden = list.length > 0;
  $('wp-editor').hidden = !list.length;
  // After a preset: what it replaced can come back, until the next change.
  $('wp-undo-note').hidden = !wpView.undo;
  text('wp-undo-text', wpView.undo ? `${wpView.undo.name} preset applied.` : '');

  // The preview of the screen, dimmed while the widgets are hidden.
  const preview = layBlock($('wp-block'), list);
  $('wp-screen').classList.toggle('off', !settings.show_widgets);
  wpView.items = [...laid.items, ...preview.items];

  // The status line: how many and where, why none shows, or that the block is too big.
  const n = list.length, screen = currentScreen(), name = screen.label.split(' · ')[0];
  const [w, h] = laid.size;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const where = `${settings.free_spot ? 'Placed freely' : ROWS[settings.row] + ' ' + COLS[settings.col]}, `
    + plural(settings.count, settings.layout === 'rows' ? 'row' : 'column');
  const [tone, verdict, why] = !n ? ['normal', 'No widgets yet', 'Choose a preset, or add one.']
    : !settings.show_widgets ? ['power', 'Hidden from the desktop', `Your ${n === 1 ? 'widget is' : n + ' widgets are'} kept. Switch them back on to show them.`]
      : w > screen.width - 32 || h > screen.height - 32 ? ['full', `Too big for ${name}`,
        `The block is ${w} × ${h} px and the screen ${Math.round(screen.width)} × ${Math.round(screen.height)}: part of it is off the screen. Try another width, or remove some.`]
        : ['normal', `${n === 1 ? '1 widget' : n + ' widgets'} on ${name}`, `${where}. They stay under your windows.`];
  $('wp-status').className = 'status ' + tone;
  text('wp-verdict', verdict);
  text('wp-why', why);

  // A rebuild replaces the widgets: give the focus and the open menu back to theirs.
  if (wpView.focus != null) {
    laid.items[wpView.focus]?.focus();
    wpView.focus = null;
  }
  if (wpView.menu != null) openWidgetMenu(wpView.menu);
}

// The editor at real size, or smaller when the block is wider than the card.
function fitEditor(size = wpView.blockSize) {
  const box = $('wp-editor'), k = Math.min(1, box.clientWidth / Math.max(1, size[0])) || 1;
  wpView.scale = k;
  $('wp-editor-block').style.transform = k < 1 ? `scale(${k})` : '';
  box.style.height = Math.ceil(size[1] * k) + 'px';
}

function setWidgets(list, undo = null) {
  settings.widgets = list;
  wpView.undo = undo;
  save();
}

function moveWidget(from, to) {
  const list = [...settings.widgets];
  list.splice(to, 0, ...list.splice(from, 1));
  wpView.focus = to;
  setWidgets(list);
}

function removeWidget(i) {
  const n = settings.widgets.length;
  wpView.focus = n > 1 ? Math.min(i, n - 2) : null;
  // Cleared first: the menu's toggle event comes later, after the page is rebuilt.
  wpView.menu = null;
  if ($('wp-menu').matches(':popover-open')) $('wp-menu').hidePopover();
  setWidgets(settings.widgets.filter((_, k) => k !== i));
}

// One widget of the editor: focusable, moved by dragging it or by the arrow keys, changed from
// its own buttons or with Enter, removed with × or Delete.
function editable(node, i, ctx) {
  const w = node.widget, name = widgetName(w, ctx.readings);
  node.tabIndex = 0;
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', `${capital(name)}, ${SIZE_NAMES[w.size].toLowerCase()}, ${i + 1} of ${settings.widgets.length}. `
    + 'Arrow keys move it, Enter changes it, Delete removes it.');
  const tools = el('div', 'wd-tools'), change = el('button'), remove = el('button', null, '×');
  change.type = remove.type = 'button';
  change.title = 'Change';
  change.setAttribute('aria-label', `Change the ${name}`);
  // The same sliders as the Settings tab.
  change.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M19 7h1M4 17h3M13 17h7"/><circle cx="16" cy="7" r="2.5"/><circle cx="10" cy="17" r="2.5"/></svg>';
  remove.title = 'Remove';
  remove.setAttribute('aria-label', `Remove the ${name}`);
  change.addEventListener('click', () => openWidgetMenu(i));
  remove.addEventListener('click', () => removeWidget(i));
  tools.append(change, remove);
  node.append(tools);
  node.addEventListener('pointerdown', e => dragWidget(e, node, i));
  node.addEventListener('keydown', e => {
    if (e.target !== node) return; // the buttons keep their own keys
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (by) {
      e.preventDefault();
      const to = clamp(i + by, 0, settings.widgets.length - 1);
      if (to !== i) moveWidget(i, to);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeWidget(i);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openWidgetMenu(i);
    }
  });
}

// Drag: the widget follows the pointer and takes the place in the order that lands it nearest
// to where it is held, whatever its size and wherever it was grabbed; the others are laid out
// again around a dashed slot, as the desktop will show them. Saved on release. A press that does
// not move is a click: it only focuses the widget.
function dragWidget(e, node, i) {
  if (e.button !== 0 || e.target.closest('.wd-tools')) return;
  e.preventDefault();
  const block = $('wp-editor-block'), list = settings.widgets, k = wpView.scale, step = UNIT + GAP;
  const [x0, y0] = wpView.boxes[i], start = [e.clientX, e.clientY];
  let order = list.map((_, n) => n), boxes = wpView.boxes, slot = null, done = false;
  node.setPointerCapture(e.pointerId);
  wpView.dragging = true;
  const lay = () => {
    const pack = packWidgets(order.map(n => list[n]), settings.layout, settings.count, settings.align);
    boxes = [];
    order.forEach((n, p) => { const b = pack.boxes[p]; boxes[n] = [b.x * step, b.y * step, units(b.w), units(b.h)]; });
    order.forEach(n => {
      if (n === i) return;
      wpView.editor[n].style.left = boxes[n][0] + 'px';
      wpView.editor[n].style.top = boxes[n][1] + 'px';
    });
    Object.assign(slot.style, { left: boxes[i][0] + 'px', top: boxes[i][1] + 'px', width: boxes[i][2] + 'px', height: boxes[i][3] + 'px' });
    const size = [units(pack.width), units(pack.height)];
    block.style.width = size[0] + 'px';
    block.style.height = size[1] + 'px';
    wpView.blockSize = size;
    fitEditor(size);
  };
  const move = ev => {
    const dx = (ev.clientX - start[0]) / k, dy = (ev.clientY - start[1]) / k;
    if (!slot) {
      if (Math.hypot(dx, dy) < 5) return;
      slot = el('div', 'wp-drop');
      block.append(slot);
      node.classList.add('dragging');
      lay();
    }
    const [x, y] = [x0 + dx, y0 + dy];
    node.style.left = x + 'px';
    node.style.top = y + 'px';
    // Every place in the order, packed as the desktop would: the one whose spot is nearest wins.
    // It must beat the current spot by a quarter unit, so two near-equal places do not flicker.
    const rest = order.filter(n => n !== i);
    let best = order, nearest = Math.hypot(boxes[i][0] - x, boxes[i][1] - y) - step / 4;
    for (let p = 0; p <= rest.length; p++) {
      const trial = [...rest.slice(0, p), i, ...rest.slice(p)];
      const b = packWidgets(trial.map(n => list[n]), settings.layout, settings.count, settings.align).boxes[p];
      const d = Math.hypot(b.x * step - x, b.y * step - y);
      if (d < nearest) [best, nearest] = [trial, d];
    }
    if (best !== order) {
      order = best;
      lay();
    }
  };
  // Release, cancel, or a lost capture: whichever comes first ends the drag, once.
  const end = () => {
    if (done) return;
    done = true;
    wpView.dragging = false;
    node.removeEventListener('pointermove', move);
    if (!slot) return node.focus();
    slot.remove();
    node.classList.remove('dragging');
    node.style.left = boxes[i][0] + 'px';
    node.style.top = boxes[i][1] + 'px';
    const to = order.indexOf(i);
    if (to !== i) {
      wpView.focus = to;
      setWidgets(order.map(n => list[n]));
    } else {
      wpView.key = null; // back to where it was
      rerender();
    }
  };
  node.addEventListener('pointermove', move);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) node.addEventListener(type, end, { once: true });
}

// The second choice of a widget's menu, by kind: its name, its words for screen readers, and its
// [value, words] pairs. The reading widget's choices come in groups, below.
const OF_MENUS = {
  card: ['Shows', 'What it shows', () => COMPONENTS],
  programs: ['Shows', 'Which component', () => COMPONENTS],
  drives: ['Order', 'Order of the drives', () => DRIVE_ORDERS],
  activity: ['Order', 'Order of the drives', () => ACTIVITY_ORDERS],
  cores: ['Colour', 'What colours the cores', () => CORE_COLOURS],
  'program-table': ['Sorted by', 'The column the programs are sorted on', () => TABLE_ORDERS],
  // The volumes plugged in, and the chosen one even when it is not.
  rw: ['Drive', 'Which drive', w => [['', 'All drives'], ...[...new Set([...(last?.disks || []).map(v => v.mount), w.of].filter(Boolean))].sort().map(m => [m, m])]],
};

// The menu of widget i, under its buttons (above them near the bottom of the window): its
// size, its choices (what it shows, an order, which drives), and Remove.
function openWidgetMenu(i) {
  const menu = $('wp-menu'), w = settings.widgets[i], node = wpView.editor[i];
  if (!w || !node) {
    wpView.menu = null;
    if (menu.matches(':popover-open')) menu.hidePopover();
    return;
  }
  wpView.menu = i;
  wpView.editor.forEach((x, k) => x.classList.toggle('editing', k === i));
  const kind = WIDGET_KINDS[w.kind];
  text('wp-menu-title', capital(widgetName(w, wpView.readings)));
  text('wp-menu-hint', kind.hint);
  $('wp-size-row').hidden = kind.sizes.length < 2;
  // Each widget once: a size or a choice that would copy another widget is shown, greyed out.
  const taken = (of, size, which = w.which || '') => settings.widgets.some((x, k) => k !== i && sameWidget(x, { kind: w.kind, of, size, which }));
  $('wp-size').replaceChildren(...kind.sizes.map(size => {
    const label = el('label'), input = Object.assign(el('input'), { type: 'radio', name: 'wp-size', value: size, checked: size === w.size, disabled: taken(w.of, size) });
    if (input.disabled) label.title = 'Already in your widgets';
    input.addEventListener('change', () => setWidgets(settings.widgets.map((x, k) => (k === i ? { ...x, size } : x))));
    label.append(input, el('span', null, SIZE_NAMES[size]));
    return label;
  }));
  const box = $('wp-of'), of = OF_MENUS[w.kind];
  const option = (id, name, used) => Object.assign(el('option', null, name + (used ? ' (added)' : '')), { value: id, disabled: used });
  $('wp-of-row').hidden = !of && w.kind !== 'reading';
  text('wp-of-name', of?.[0] ?? 'Shows');
  box.setAttribute('aria-label', of?.[1] ?? 'What it shows');
  if (of) {
    box.replaceChildren(...of[2](w).map(([id, name]) => option(id, name, taken(id, w.size))));
  } else if (w.kind === 'reading') {
    box.replaceChildren(...COMPONENTS.map(([id, name]) => {
      const group = Object.assign(el('optgroup'), { label: name });
      group.append(...wpView.readings.filter(r => r.comp === id)
        .map(r => Object.assign(el('option', null, r.fig.label + (taken(r.id, w.size) ? ' (added)' : '')), { value: r.id, disabled: taken(r.id, w.size) })));
      return group;
    }));
  }
  box.value = w.of;
  $('wp-which-row').hidden = w.kind !== 'drives';
  if (w.kind === 'drives') {
    $('wp-which').replaceChildren(...DRIVE_WHICH.map(([id, name]) => option(id, name, taken(w.of, w.size, id))));
    $('wp-which').value = w.which || '';
  }
  if (!menu.matches(':popover-open')) menu.showPopover();
  const at = node.querySelector('.wd-tools').getBoundingClientRect(), m = menu.getBoundingClientRect();
  const below = at.bottom + 6;
  menu.style.left = clamp(at.right - m.width, 8, innerWidth - m.width - 8) + 'px';
  menu.style.top = (below + m.height > innerHeight - 8 ? Math.max(8, at.top - m.height - 6) : below) + 'px';
}

// The Add dialog: the chosen component's widgets, live at real size. It stays open, so several
// can be added in a row.
function buildGallery(ctx) {
  if (!$('wp-add-dialog').open) {
    wpView.gallery = [];
    wpView.galleryKey = null;
    return;
  }
  const n = settings.widgets.length, key = JSON.stringify([wpView.comp, wpView.added, settings.widgets, last?.disks.length, last?.drives.length]);
  if (key === wpView.galleryKey) return;
  wpView.galleryKey = key;
  $('wp-tabs').replaceChildren(...[...COMPONENTS, ['several', 'Several']].map(([id, name]) => {
    const b = el('button', null, name);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', wpView.comp === id);
    b.addEventListener('click', () => { wpView.comp = id; rerender(); });
    return b;
  }));
  text('wp-gallery-sub', wpView.added ? `Added at the end: ${wpView.added}. You have ${n === 1 ? '1 widget' : n + ' widgets'}.`
    : 'At their real size, with live readings. Each one can be added once.');
  const nodes = [];
  // The battery widget only on a PC with a battery.
  $('wp-gallery').replaceChildren(...GALLERY[wpView.comp].map(widgetOf).filter(w => w.kind !== 'battery' || info.battery).map(w => {
    const added = settings.widgets.some(x => sameWidget(x, w));
    const item = el('div', 'wp-item'), node = makeWidget(w), cap = el('div', 'wp-item-cap'), add = el('button', 'action', added ? 'Added' : 'Add');
    const name = `${SIZE_NAMES[w.size].toLowerCase()} ${widgetName(w, ctx.readings)}`;
    add.type = 'button';
    add.disabled = added;
    add.setAttribute('aria-label', added ? `The ${name} is already in your widgets` : `Add the ${name}`);
    add.addEventListener('click', () => {
      wpView.added = `the ${name}`;
      setWidgets([...settings.widgets, w]);
    });
    cap.append(el('span', 'wp-size', w.size.toUpperCase()), el('b', null, capital(WIDGET_KINDS[w.kind].name)), el('span', 'sub', BLURBS[`${w.kind}-${w.size}`]), add);
    item.append(node, cap);
    nodes.push(node);
    return item;
  }));
  wpView.gallery = nodes;
}

// The presets dialog: the list, and the chosen preset drawn live as it would be laid out, scaled
// to fit. Apply replaces the widgets and their arrangement, and keeps the old ones for Undo.
function buildPresets() {
  if (!$('wp-preset-dialog').open) {
    wpView.preset = [];
    wpView.presetKey = null;
    return;
  }
  const chosen = PRESETS[wpView.presetAt], widgets = chosen.widgets.map(widgetOf);
  const key = JSON.stringify([wpView.presetAt, settings.widgets, settings.layout, settings.count, settings.align]);
  if (key === wpView.presetKey) return;
  wpView.presetKey = key;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const meta = p => `${plural(p.widgets.length, 'widget')} · ${plural(p.count, p.layout === 'rows' ? 'row' : 'column')}`;
  $('wp-preset-list').replaceChildren(...PRESETS.map((p, i) => {
    const b = el('button', 'wp-preset');
    b.type = 'button';
    b.setAttribute('aria-pressed', i === wpView.presetAt);
    b.append(el('b', null, p.name), el('span', null, p.about), el('small', null, meta(p)));
    b.addEventListener('click', () => { wpView.presetAt = i; rerender(); });
    return b;
  }));
  text('wp-preset-name', chosen.name);
  text('wp-preset-meta', meta(chosen));
  text('wp-preset-about', chosen.about);
  const current = settings.layout === chosen.layout && settings.count === chosen.count && widgets.length === settings.widgets.length
    && widgets.every((w, i) => sameWidget(w, settings.widgets[i]));
  $('wp-preset-apply').disabled = current;
  $('wp-preset-apply').textContent = current ? 'Your current widgets' : settings.widgets.length ? `Apply, replacing your ${plural(settings.widgets.length, 'widget')}` : 'Apply';
  const stage = $('wp-preset-stage'), block = $('wp-preset-block');
  const laid = layBlock(block, widgets, chosen);
  const [w, h] = laid.size, k = Math.min(1, stage.clientWidth / Math.max(1, w), stage.clientHeight / Math.max(1, h)) || 1;
  block.style.transform = k < 1 ? `scale(${k})` : '';
  wpView.preset = laid.items;
}

function applyPreset() {
  const p = PRESETS[wpView.presetAt];
  const undo = { name: p.name, widgets: settings.widgets, layout: settings.layout, count: settings.count };
  Object.assign(settings, { show_widgets: true, layout: p.layout, count: p.count });
  $('wp-preset-dialog').close();
  setWidgets(p.widgets.map(widgetOf), undo);
}

// Leaving the page closes the dialogs and the menu.
function closeWidgetOverlays() {
  if ($('wp-add-dialog').open) $('wp-add-dialog').close();
  if ($('wp-preset-dialog').open) $('wp-preset-dialog').close();
  if ($('wp-menu').matches(':popover-open')) $('wp-menu').hidePopover();
}

// The preview: the chosen screen's work area at the column's width, the block at its spot.
function placePreview() {
  const screen = currentScreen(), frame = $('wp-screen'), k = frame.clientWidth / screen.width;
  if (!k) return;
  frame.style.height = Math.round(screen.height * k) + 'px';
  const [w, h] = wpView.blockSize;
  // As widgets_spot in main.rs: a free spot kept whole on the screen, or the grid cell.
  const [fx, fy] = settings.free_spot || [];
  const x = settings.free_spot ? clamp(fx, 0, Math.max(0, screen.width - w)) : blockStart(settings.col, screen.width, w);
  const y = settings.free_spot ? clamp(fy, 0, Math.max(0, screen.height - h)) : blockStart(settings.row, screen.height, h);
  $('wp-block').style.transform = `translate(${x * k}px, ${y * k}px) scale(${k})`;
  text('wp-preview-sub', `${screen.label.split(' (')[0]}, to scale, without the taskbar.`);
}

// Moving on the desktop: the Position hint and button say where the block is and what to do.
function showPlacing() {
  const can = tauri && settings.show_widgets && settings.widgets.length > 0;
  $('wp-move').textContent = wpView.unlocked ? 'Done' : 'Move on the desktop';
  $('wp-move').disabled = !can && !wpView.unlocked;
  $('wp-move').title = !tauri ? 'Only in the app' : can || wpView.unlocked ? '' : 'Show some widgets on the desktop first';
  text('wp-pos-hint', wpView.unlocked ? 'Drag the block where you want it on the desktop, onto another screen too, then click Done.'
    : settings.free_spot ? 'Placed freely on the desktop. Click a spot of the grid to go back to it.'
      : 'The block lines up with the edges of this spot and grows toward the middle.');
}

function setUnlocked(on) {
  wpView.unlocked = on;
  document.documentElement.classList.toggle('unlocked', on);
  showPlacing();
}

function showOpacity(v) {
  document.documentElement.style.setProperty('--wd-opacity', v + '%');
  $('wp-opacity-out').textContent = v + ' %';
}

$('wp-show').addEventListener('change', e => { settings.show_widgets = e.target.checked; save(); });
$('wp-count').addEventListener('change', e => { settings.count = Number(e.target.value); save(); });
$('wp-move').addEventListener('click', () => invoke(wpView.unlocked ? 'lock_widgets' : 'unlock_widgets').catch(e => console.error(e)));
// On the desktop, unlocked: the frame drags the whole window; Done keeps where it was left.
$('desk-move').addEventListener('mousedown', e => {
  if (e.button === 0 && !e.target.closest('button')) tauri.window.getCurrentWindow().startDragging().catch(err => console.error(err));
});
$('desk-done').addEventListener('click', () => invoke('lock_widgets').catch(e => console.error(e)));
// The page follows the slider at once; the desktop when it is let go.
$('wp-opacity').addEventListener('input', e => showOpacity(e.target.value));
$('wp-opacity').addEventListener('change', e => { settings.opacity = Number(e.target.value); save(); });
$('wp-presets').addEventListener('click', () => {
  $('wp-preset-dialog').showModal();
  rerender();
});
$('wp-preset-close').addEventListener('click', () => $('wp-preset-dialog').close());
$('wp-preset-dialog').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('wp-preset-apply').addEventListener('click', applyPreset);
$('wp-undo').addEventListener('click', () => {
  const { widgets, layout, count } = wpView.undo;
  Object.assign(settings, { layout, count });
  setWidgets(widgets);
});
$('wp-add').addEventListener('click', () => {
  wpView.added = '';
  $('wp-add-dialog').showModal();
  rerender();
});
$('wp-gallery-close').addEventListener('click', () => $('wp-add-dialog').close());
// A click on the dimmed page around the dialog closes it too.
$('wp-add-dialog').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.close(); });
$('wp-menu').addEventListener('toggle', e => {
  if (e.newState !== 'closed') return;
  const i = wpView.menu;
  wpView.menu = null;
  wpView.editor.forEach(x => x.classList.remove('editing'));
  if (document.activeElement === document.body) wpView.editor[i]?.focus();
});
$('wp-of').addEventListener('change', e => setWidgets(settings.widgets.map((x, k) => (k === wpView.menu ? { ...x, of: e.target.value } : x))));
$('wp-which').addEventListener('change', e => setWidgets(settings.widgets.map((x, k) => (k === wpView.menu ? { ...x, which: e.target.value } : x))));
$('wp-remove').addEventListener('click', () => removeWidget(wpView.menu));
// A narrower window scales the editor and the preview again; only width changes count, as the
// editor sets its own height.
let widgetsPageWidth = 0;
new ResizeObserver(([entry]) => {
  if (page !== 'widgets' || entry.contentRect.width === widgetsPageWidth) return;
  widgetsPageWidth = entry.contentRect.width;
  placePreview();
  fitEditor();
}).observe($('page-widgets'));

async function setupAutostart() {
  const box = $('set-autostart');
  const sync = state => {
    box.checked = state.enabled;
    box.disabled = !state.allowed;
    if (!state.allowed) text('autostart-note', 'Only the installed Corelume can start with Windows.');
  };
  sync(await invoke('get_autostart'));
  box.addEventListener('change', async () => sync(await invoke('set_autostart', { enabled: box.checked })));
}

// One button: check first, then download and install what the check found.
function setupUpdates() {
  const button = $('update-button');
  let found = null;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (found) {
        text('update-note', `Downloading version ${found}…`);
        await invoke('install_update'); // Corelume quits once the installer starts.
      } else {
        text('update-note', 'Asking GitHub…');
        found = await invoke('check_update');
        text('update-note', found ? `Version ${found} is out. Corelume closes while its installer runs.` : 'You have the latest version.');
        if (found) button.textContent = 'Download and install';
      }
    } catch (e) {
      text('update-note', (found ? 'Update failed: ' : 'Update check failed: ') + e);
      found = null;
      button.textContent = 'Check for updates';
    }
    button.disabled = false;
  });
}

// ---------- demo source, same shapes as the Rust Info and Sample ----------

function demoSource() {
  // A made-up PC: none of these values describe a real machine.
  const P = 6, E = 8;
  const cores = [
    ...Array.from({ length: P }, (_, i) => ({ kind: 'P', threads: [2 * i, 2 * i + 1], cluster: i })),
    ...Array.from({ length: E }, (_, i) => ({ kind: 'E', threads: [2 * P + i], cluster: P + (i >> 2) })),
  ];
  const threads = 2 * P + E;
  const info = {
    version: 'demo', admin: false, cpu_name: 'Demo processor', cores, tjmax: 100, cpu_base_mhz: 3000, cpu_max_mhz: 5000, cpu_e_max_mhz: 3800,
    temp_error: null, gpu_name: 'Demo graphics', vram_total: 12 * GIB, gpu_error: null, ram_total: 16 * GIB,
    started: Date.now() - 3.2 * 3600e3, booted: Date.now() - (3 * 24 + 4) * 3600e3, battery: true,
    gpu_rated: { driver: '000.00', max_clock_mhz: 2800, max_mem_clock_mhz: 10000, default_power_limit_w: 250, power_limit_min_w: 125, power_limit_max_w: 250, pcie_max: 'Gen 4 ×16' },
  };
  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const toward = (v, target, k, noise, lo, hi) => clamp(v + (target - v) * k + rand(-noise, noise), lo, hi);
  const d = {
    t: 0, threads: Array(threads).fill(8), temps: Array(P + E).fill(45), pkg: 45, power: 24, clock: 1.2, ram: 8.8 * GIB, rx: 0, tx: 0,
    gpu: { load: 5, temp: 36, power: 30, clock: 210, fan: 0, vram: 1.8 * GIB }, read: 0, write: 0, energy: 380, battery: 64,
  };
  const procs = [['browser.exe', 24, 0.9, 2.4], ['editor.exe', 12, 2, 1.8], ['chat.exe', 5, 0.3, 0.7], ['explorer.exe', 1, 0.1, 0.26],
    ['game.exe', 1, 0.2, 0.64], ['svchost.exe', 96, 0.1, 1.5], ['music.exe', 3, 0.2, 0.2], ['mail.exe', 1, 0.05, 0.3],
    ['antivirus.exe', 2, 0.4, 0.35], ['dwm.exe', 1, 0.4, 0.15], ['notes.exe', 1, 0.02, 0.09], ['backup.exe', 1, 0.01, 0.12],
    ['cloudsync.exe', 2, 0.1, 0.18], ['updater.exe', 1, 0.01, 0.03], ['Corelume.exe', 1, 0.05, 0.04]]
    .map(([name, count, cpu, ram]) => ({ name, count, base: cpu, cpu, ram: ram * GIB }));
  // Programs on the graphics card: name, instances, engine loads, video memory (GB); the game only plays in bursts.
  const gpuProcs = [['game.exe', 1, { d3: 93, copy: 3 }, 7.1, true], ['recorder.exe', 1, { encode: 38, d3: 2 }, 0.4, true], ['browser.exe', 24, { d3: 4, decode: 12 }, 0.6], ['dwm.exe', 1, { d3: 5 }, 1.2],
    ['chat.exe', 5, { d3: 1, decode: 2 }, 0.2], ['editor.exe', 12, { d3: 1 }, 0.15], ['Corelume.exe', 1, { d3: 0.3 }, 0.05]];
  const noEngines = { d3: 0, compute: 0, copy: 0, encode: 0, decode: 0 };
  const memory = { installed: 16 * GIB, programs: 4.2 * GIB, compressed: 1.1 * GIB, nonpaged: 0.6 * GIB, paged: 0.5 * GIB,
    code: 0.05 * GIB, system_cache: 0.2 * GIB, modified: 0.2 * GIB, other: 1.9 * GIB, standby: 3.8 * GIB, free: 3.3 * GIB, reserved: 0.15 * GIB };
  function next() {
    const t = ++d.t;
    const cpuBurst = t % 45 > 33, gpuBurst = t % 60 > 38, netBurst = t % 70 > 56, diskBurst = t % 50 > 42;
    d.threads = d.threads.map((v, i) => toward(v, cpuBurst ? (i < 2 * P ? 90 : 75) : (i % 2 ? 4 : 12), 0.35, 8, 0, 100));
    const cpu = d.threads.reduce((a, b) => a + b, 0) / d.threads.length;
    d.clock = toward(d.clock, 0.9 + cpu / 100 * 4.6, 0.5, 0.12, 0.8, 5.6);
    d.pkg = toward(d.pkg, 48 + cpu * 0.5, 0.4, 0.8, 30, 100);
    d.power = toward(d.power, cpuBurst ? 125 : 24, 0.5, 3, 10, 125);
    d.temps = d.temps.map((v, i) => i < P
      ? toward(v, d.pkg - 3 + (i % 3) * 2, 0.4, 1.2, 30, 100)
      : toward(v, d.pkg - 14 - ((i - P) >> 2) * 2, 0.4, 0.3, 30, 100));
    // E-cores in one cluster report the same sensor.
    for (let i = P; i < P + E; i++) d.temps[i] = d.temps[P + ((i - P) & ~3)];
    const g = d.gpu;
    g.load = toward(g.load, gpuBurst ? 94 : 6, 0.3, 4, 0, 100);
    g.temp = toward(g.temp, 33 + g.load * 0.38, 0.12, 0.4, 25, 95);
    g.power = toward(g.power, 22 + g.load * 2.2, 0.4, 6, 15, 250);
    g.clock = toward(g.clock, g.load > 15 ? 2600 : 210, 0.6, 20, 210, 2800);
    g.fan = g.temp > 55 ? toward(g.fan, 30 + (g.temp - 55) * 2, 0.3, 1, 0, 100) : Math.max(0, g.fan - 4);
    g.vram = toward(g.vram, (gpuBurst ? 7.2 : 1.8) * GIB, 0.2, 0.05 * GIB, GIB, 12 * GIB);
    d.ram = toward(d.ram, (cpuBurst ? 10.4 : 8.8) * GIB, 0.15, 0.05 * GIB, 2 * GIB, 15.5 * GIB);
    const down = netBurst ? rand(38e6, 52e6) : rand(15e3, 220e3);
    const up = netBurst ? rand(0.6e6, 1.1e6) : rand(4e3, 60e3);
    d.rx += down;
    d.tx += up;
    const read = diskBurst ? rand(300e6, 900e6) : rand(0, 2e6), write = diskBurst ? rand(50e6, 200e6) : rand(0, 1e6);
    const errors = t % 97 === 0 ? 2 : 0;
    d.energy += (d.power + g.power) / 3600;
    d.battery = clamp(d.battery + (t % 600 < 300 ? -0.01 : 0.02), 5, 100);
    const plugged = t % 600 >= 300;
    for (const p of procs) p.cpu = p.base * (cpuBurst && p.name === 'editor.exe' ? 30 : 1) * rand(0.6, 1.4);
    const gpuPrograms = gpuProcs.filter(p => !p[4] || gpuBurst).map(([name, count, e, mem]) => ({ name, count, mem: mem * GIB,
      engines: { ...noEngines, ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v * rand(0.85, 1.15)])) } }));
    const gpuEngines = { ...noEngines };
    for (const p of gpuPrograms) for (const k in gpuEngines) gpuEngines[k] = Math.min(100, gpuEngines[k] + p.engines[k]);
    return {
      cpu, threads: d.threads, clock_ghz: d.clock, cpu_temp: d.pkg, core_temps: d.temps, ram_used: d.ram,
      core_clocks: d.threads.filter((_, i) => i < 2 * P ? i % 2 === 0 : true)
        .map((v, i) => (i < P ? (v > 20 ? 4800 : 3000) : (v > 20 ? 3500 : 2200)) + rand(-80, 80)),
      cpu_vid: 1.2 + cpu / 600, cpu_power: d.power, cpu_pl1: 125, cpu_pl2: 180, cpu_limit: d.power > 120 ? 'power' : null,
      ram_commit: d.ram * 1.5, ram_commit_limit: 24 * GIB, ram_cached: 3.8 * GIB,
      paging: t % 37 < 3 ? rand(2, 9) : 0, page_file_pct: 4.2, page_file_peak_pct: 6.8,
      net_down: down, net_up: up, net_rx: d.rx, net_tx: d.tx,
      adapters: [
        { name: 'Ethernet', kind: 'Ethernet', down, up, rx: 6e9 + d.rx, tx: 4e8 + d.tx, errors, link_bps: 1e9, usual_bps: 1e9 },
        { name: 'Wi-Fi', kind: 'Wi-Fi', down: rand(0, 300), up: rand(0, 200), rx: 2e6, tx: 1e6, errors: 0, link_bps: 866e6, usual_bps: null },
      ],
      disks: [
        { mount: 'C:', label: 'System', kind: 'SSD', fs: 'NTFS', removable: false, total: 1000e9, free: 412e9, read, write },
        { mount: 'D:', label: 'Data', kind: 'HDD', fs: 'NTFS', removable: false, total: 2000e9, free: 930e9, read: read / 4, write: 0 },
      ],
      drives: [
        { disk: 0, mounts: ['C:'], active: diskBurst ? rand(88, 99) : rand(0, 4), response_ms: diskBurst ? rand(0.4, 1.2) : rand(0.1, 0.5), read, write, queue: diskBurst ? 3 : 0 },
        { disk: 1, mounts: ['D:'], active: diskBurst ? rand(30, 45) : rand(0, 1), response_ms: diskBurst ? rand(6, 14) : rand(0, 3), read: read / 4, write: 0, queue: 0 },
      ],
      gpu: { load: g.load, temp: g.temp, temp_margin: Math.round(83 - g.temp), vram_used: g.vram, power_w: g.power, power_limit_w: 250, clock_mhz: g.clock,
        mem_clock_mhz: g.load > 15 ? 10000 : 405, fan: g.fan, pstate: g.load > 15 ? 0 : 8, encoder: Math.round(gpuEngines.encode), decoder: Math.round(gpuEngines.decode),
        pcie: g.load > 15 ? 'Gen 4 ×16' : 'Gen 1 ×16', held_by: g.load > 90 ? ['power limit'] : [] },
      energy_wh: d.energy,
      battery: { percent: Math.round(d.battery), plugged, charging: plugged && d.battery < 100, watts: plugged ? 24 : 11, secs: plugged ? 2880 : 7800 },
      detail: {
        programs: procs.map(p => ({ ...p })), memory_programs: procs.map(p => ({ ...p, ram: p.ram + (p.name === 'editor.exe' ? t * 3 * 2 ** 20 : 0) })), memory,
        gpu_programs: gpuPrograms, gpu_engines: gpuEngines,
        modules: [1, 2].map(n => ({ slot: 'DIMM ' + n, bank: 'BANK ' + (n - 1), size_mb: 8192, kind: 'DDR5', speed: 5600, configured: 5200, maker: 'Example', part: 'EX-DDR5-8G' })),
        adapters: [
          { name: 'Ethernet', description: 'Demo network adapter', mac: '00-00-00-00-00-00', link_bps: 1e9, ips: ['192.0.2.20'], gateways: ['192.0.2.1'], dns: ['192.0.2.1', '192.0.2.2'], metric: 25 },
          { name: 'Wi-Fi', description: 'Demo wireless adapter', mac: '00-00-00-00-00-01', link_bps: 866e6, ips: ['192.0.2.21'], gateways: ['192.0.2.1'], dns: ['192.0.2.1'], metric: 45 },
        ],
        net_programs: [['browser.exe', 24, 34], ['svchost.exe', 96, 8], ['chat.exe', 5, 6], ['editor.exe', 12, 5], ['cloudsync.exe', 2, 3], ['mail.exe', 1, 2]]
          .map(([name, count, connections]) => ({ name, count, connections: connections + (netBurst && name === 'browser.exe' ? 12 : 0) })),
        wifi: { link: { ssid: 'Demo network', signal: 78, band: '5 GHz', rx_mbps: 866, tx_mbps: 780 }, error: null },
        drives: [
          { disk: 0, model: 'Demo NVMe SSD 1 TB', bus: 'NVMe', size: 1000e9, health: 'Healthy' },
          { disk: 1, model: 'Demo hard drive 2 TB', bus: 'SATA', size: 2000e9, health: 'Healthy' },
        ],
        disk_programs: [['backup.exe', diskBurst ? read * 0.8 : 0, diskBurst ? write * 0.9 : 0], ['antivirus.exe', rand(0, 2e6), 0], ['browser.exe', rand(0, 3e5), rand(0, 6e5)],
          ['editor.exe', 0, rand(0, 2e5)], ['System', rand(0, 1e5), rand(0, 4e5)]].map(([name, r, w]) => ({ name, read: r, write: w })).filter(p => p.read + p.write > 0),
      },
    };
  }
  return { info, next };
}

// ---------- start ----------

async function boot() {
  // The desktop widgets window: only the block, and no page reported to the sampler.
  if (DESKTOP) {
    document.documentElement.classList.add('desktop');
    page = 'desktop';
  } else go(location.hash.slice(1));
  if (tauri) {
    text('source', 'Live');
    setup(await invoke('get_info'));
    applySettings(await invoke('get_settings'));
    await tauri.event.listen('settings', e => applySettings(e.payload));
    await tauri.event.listen('widgets-unlocked', e => setUnlocked(e.payload));
    setUnlocked(await invoke('widgets_unlocked'));
    if (!DESKTOP) {
      await tauri.event.listen('navigate', e => { location.hash = e.payload; });
      setupAutostart();
      setupUpdates();
      $('discord-button').addEventListener('click', () => invoke('open_discord').catch(e => console.error(e)));
    }
    const history = await invoke('get_history');
    history.forEach(recordAll);
    if (history.length) { last = history.at(-1); render(last); }
    await tauri.event.listen('sample', e => onSample(e.payload));
    const wanted = DESKTOP ? null : await invoke('take_page');
    if (wanted) location.hash = wanted;
  } else {
    text('source', 'Demo data');
    const demo = demoSource();
    setup(demo.info);
    settings.widgets = PRESETS[1].widgets.map(widgetOf);
    applySettings(settings);
    for (let i = 0; i < HISTORY; i++) { last = demo.next(); recordAll(last); }
    render(last);
    setInterval(() => onSample(demo.next()), 1000);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && last) render(last); });
new ResizeObserver(() => drawAll()).observe(document.body);
boot().catch(e => { text('source', 'Not connected: ' + e); });
