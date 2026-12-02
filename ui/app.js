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

// ---------- charts declared in the HTML: data-series, data-fmt, data-max ----------

const FMT = {
  pct,
  rate: v => rate(v).join(' '),
  temp: v => tempText(v),
  watts: v => Math.round(v) + ' W',
  gib: v => gib(v, v >= 10 * GIB ? 0 : 1) + ' GB',
};
const autoMax = key => () => niceMax(Math.max(1, ...line(key)));
const MAX = {
  'gpu-power': () => last?.gpu?.power_limit_w || autoMax('gpu-power')(),
  vram: () => info?.vram_total || autoMax('vram')(),
  commit: () => last?.ram_commit_limit || autoMax('commit')(),
};

function bindCharts(root) {
  for (const canvas of root.querySelectorAll('canvas[data-series]')) {
    if (canvas.bound) continue;
    canvas.bound = true;
    const m = canvas.dataset.max;
    const key = canvas.dataset.series;
    // Auto scales start at a readable size, so an idle line never gets ticks like "1 B/s, 1 B/s".
    const floor = { rate: 1000, watts: 10 }[canvas.dataset.fmt] ?? 1;
    const max = m == null ? 100 : m === 'auto' ? () => niceMax(Math.max(floor, ...line(key))) : MAX[m] ?? Number(m);
    chart(canvas, key, { max, fmt: FMT[canvas.dataset.fmt] ?? pct });
  }
}

// ---------- small DOM helpers ----------

function text(id, value) { $(id).textContent = value; }
function setAll(selector, value) { document.querySelectorAll(selector).forEach(e => { e.textContent = value; }); }

function notes(cls, message) {
  document.querySelectorAll('.' + cls).forEach(n => { n.textContent = message || ''; n.hidden = !message; });
}

function specs(id, rows) {
  $(id).replaceChildren(...rows.filter(([, v]) => v != null && v !== '').flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]));
}

// Table rows; a cell is text or a node. numLast right-aligns the last column (a value).
function rows(id, items, cells, numLast = false) {
  $(id).replaceChildren(...items.map(item => {
    const tr = el('tr');
    const list = cells(item);
    list.forEach((c, i) => {
      const td = el('td', numLast && i === list.length - 1 ? 'num' : null);
      td.append(c);
      tr.append(td);
    });
    return tr;
  }));
}

function procCell(p) {
  const span = el('span', null, p.name.replace(/\.exe$/i, ''));
  if (p.count > 1) span.append(el('small', null, ' ×' + p.count));
  return span;
}

function setTemp(id, value, limits) {
  $(id).textContent = temp(value);
  const badge = $(id + '-state');
  const state = value == null ? null : tempState(value, limits);
  badge.hidden = !state;
  if (state) { badge.className = 'state ' + state[0]; badge.textContent = state[1]; }
}

// The CPU's own flags: a power limit is normal operation; heat means it reached TjMax.
function setLimit(id, s) {
  const badge = $(id);
  badge.hidden = !s.cpu_limit;
  if (s.cpu_limit === 'heat') {
    badge.className = 'state critical';
    badge.textContent = 'Heat limit';
    badge.title = 'The processor reached its maximum temperature and is slowing down to cool off';
  } else if (s.cpu_limit) {
    // Name the limit it sits at: PL1 (long) or PL2 (short), whichever is nearer.
    const near = [s.cpu_pl1, s.cpu_pl2].filter(v => v != null)
      .sort((a, b) => Math.abs(a - s.cpu_power) - Math.abs(b - s.cpu_power))[0];
    badge.className = 'state limit';
    badge.textContent = near ? `Limit ${Math.round(near)} W` : 'Power limit';
    badge.title = 'The processor is held at the power limit set by the BIOS or the PC maker\'s app';
  }
}

// ---------- layout built once from the machine's Info ----------

let tiles = [];

function coreNames(cores) {
  const n = { P: 0, E: 0, C: 0 };
  return cores.map(c => c.kind + ++n[c.kind]);
}

function setup(i) {
  info = i;
  if (i.tjmax) cpuLimits = [i.tjmax - 15, i.tjmax - 7, i.tjmax - 2];
  const ram = Math.round(i.ram_total / GIB) + ' GB';
  const count = kind => i.cores.filter(c => c.kind === kind).length;
  const threads = i.cores.reduce((a, c) => a + c.threads.length, 0);
  const topo = count('P') ? `${count('P')} P-cores + ${count('E')} E-cores` : `${i.cores.length} cores`;
  text('cpu-sub', topo);
  setAll('.cpu-name', i.cpu_name);
  setAll('.cpu-topo', `${topo} · ${threads} threads`);
  text('gpu-sub', (i.gpu_name || '').replace(/^NVIDIA (GeForce )?/, ''));
  setAll('.gpu-name', i.gpu_name || 'Graphics');
  text('mem-sub', ram);
  text('p-mem-sub', ram + ' installed');
  text('vram-total', i.vram_total ? Math.round(i.vram_total / GIB) : '–');
  $('vram-meter').setAttribute('aria-valuemax', i.vram_total ? (i.vram_total / GIB).toFixed(1) : 0);
  notes('cpu-note', i.temp_error);
  notes('gpu-note', i.gpu_error);
  document.querySelectorAll('.gpu-card').forEach(c => c.classList.toggle('unavailable', !!i.gpu_error));
  buildCores(i.cores);
  buildCpuPage(i.cores);
  const r = i.gpu_rated || {};
  specs('gpu-specs', [
    ['Name', i.gpu_name], ['Driver', r.driver], ['Video memory', i.vram_total && Math.round(i.vram_total / GIB) + ' GB'],
    ['Max core clock', r.max_clock_mhz && r.max_clock_mhz + ' MHz'], ['Max memory clock', r.max_mem_clock_mhz && r.max_mem_clock_mhz + ' MHz'],
    ['Default power limit', r.default_power_limit_w && Math.round(r.default_power_limit_w) + ' W'], ['Fastest PCIe link', r.pcie_max],
  ]);
  specs('about', [['Version', i.version], ['Running as administrator', i.elevated ? 'Yes' : 'No'],
    ['CPU temperatures and power', i.temp_error || 'Available'], ['Graphics', i.gpu_error || 'NVIDIA, through the driver (NVML)']]);
}

// One tile per core; E-cores get one tile per L2 cluster because the cluster shares a
// single temperature sensor. Every load bar spans one grid column, so bars line up across rows.
function buildCores(cores) {
  const root = $('cores');
  root.replaceChildren();
  tiles = [];
  let cols = 1;
  for (const [kind, title] of [['P', 'Performance cores'], ['E', 'Efficient cores'], ['C', 'Cores']]) {
    const members = cores.map((c, index) => ({ ...c, index })).filter(c => c.kind === kind);
    if (!members.length) continue;
    const units = kind === 'E' ? Object.values(Object.groupBy(members, c => c.cluster)) : members.map(c => [c]);
    root.append(el('div', 'group-label', title));
    let n = 0;
    for (const unit of units) {
      const first = n + 1;
      n += unit.length;
      const name = unit.length > 1 ? `${kind}${first}–${kind}${n}` : `${kind}${first}`;
      const tile = el('div', 'core');
      const bars = el('div', 'bars');
      const fills = unit.flatMap(c => c.threads).map(th => {
        const bar = el('div', 'bar');
        const fill = el('i');
        bar.append(fill);
        bars.append(bar);
        return [fill, th];
      });
      tile.style.gridColumn = `span ${Math.min(fills.length, 16)}`;
      const t = el('span', 't', '–');
      tile.append(t, bars, el('span', 'n', name));
      root.append(tile);
      tiles.push({ tile, fills, temp: t, name, cores: unit.map(c => c.index) });
    }
    cols = Math.max(cols, members.reduce((sum, c) => sum + c.threads.length, 0));
  }
  root.style.setProperty('--cols', Math.min(cols, 16));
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
}

function kpiCard(label) {
  const sub = el('span', 'sub'), state = el('span', 'state');
  state.hidden = true;
  const head = el('div', 'kpi-head');
  head.append(el('h3', null, label), sub, state);
  const v = el('b', null, '–'), unit = el('i');
  const value = el('div', 'value');
  value.append(v, unit);
  const zone = el('span', 'zone'), fill = el('span', 'fill'), tick = el('span', 'tick');
  const gauge = el('div', 'gauge');
  gauge.setAttribute('aria-hidden', 'true');
  gauge.append(zone, fill, tick);
  const lo = el('span'), tickLabel = el('span', 'tick-label'), hi = el('span');
  const scale = el('div', 'gauge-scale');
  scale.append(lo, tickLabel, hi);
  const spark = el('canvas', 'spark');
  spark.setAttribute('aria-hidden', 'true');
  const note = el('p', 'kpi-note'), mm = el('p', 'mm');
  const card = el('section', 'card kpi');
  card.setAttribute('aria-label', label);
  card.append(head, value, gauge, scale, note, spark, mm);
  $('cpu-kpis').append(card);
  return { sub, state, v, unit, zone, fill, tick, scale, lo, tickLabel, hi, note, mm, spark };
}

function buildCpuPage(cores) {
  if (!kpis) {
    const fitted = key => ({ min: () => Math.min(...known(line(key))) - 4, max: () => Math.max(...known(line(key))) + 4 });
    kpis = { load: kpiCard('Load'), temp: kpiCard('Temperature'), power: kpiCard('Power'), clock: kpiCard('Clock') };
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
  k.fill.className = 'fill' + (d.state ? ' ' + d.state[0] : '');
  k.fill.style.width = Math.max(0, Math.min(100, d.pct || 0)).toFixed(1) + '%';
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

// ---------- pages ----------

function renderOverview(s) {
  text('cpu-load', Math.round(s.cpu));
  setTemp('cpu-temp', s.cpu_temp, cpuLimits);
  text('cpu-power', fixed(s.cpu_power));
  setLimit('cpu-limit', s);
  text('cpu-clock', fixed(s.clock_ghz, 2));
  let hottest = null;
  for (const t of tiles) {
    const known = t.cores.map(i => s.core_temps[i]).filter(v => v != null);
    const hot = known.length ? Math.max(...known) : null;
    const state = hot == null ? null : tempState(hot, cpuLimits);
    t.temp.textContent = hot == null ? '–' : temp(hot) + '°';
    t.temp.className = 't' + (state ? ' ' + state[0] : '');
    const loads = t.fills.map(([fill, th]) => {
      const v = s.threads[th] ?? 0;
      fill.style.height = v.toFixed(1) + '%';
      return Math.round(v) + ' %';
    });
    const heat = hot == null ? '' : `, ${tempText(hot)}${state ? ' (' + state[1].toLowerCase() + ')' : ''}`;
    t.tile.title = `${t.name}: ${loads.join(', ')}${heat}`;
    if (hot != null && (!hottest || hot > hottest.temp)) hottest = { name: t.name, temp: hot };
  }
  text('cpu-hot', hottest ? `${hottest.name} · ${temp(hottest.temp)}` : '–');

  const g = s.gpu || {};
  text('gpu-load', fixed(g.load));
  setTemp('gpu-temp', g.temp, GPU_LIMITS);
  text('vram-used', gib(g.vram_used));
  $('vram-fill').style.width = g.vram_used == null || !info.vram_total ? '0' : (g.vram_used / info.vram_total * 100).toFixed(1) + '%';
  $('vram-meter').setAttribute('aria-valuenow', gib(g.vram_used));
  text('gpu-power', fixed(g.power_w));
  text('gpu-clock', g.clock_mhz == null ? '–' : (g.clock_mhz / 1000).toFixed(2));
  text('gpu-fan', fixed(g.fan));

  const ramPct = s.ram_used / info.ram_total * 100;
  text('ram-used', gib(s.ram_used));
  text('ram-free', gib(info.ram_total - s.ram_used));
  text('ram-pct', Math.round(ramPct));
  $('ram-fill').style.width = ramPct.toFixed(1) + '%';
  $('ram-meter').setAttribute('aria-valuenow', Math.round(ramPct));

  const [rd, rdUnit] = rate(s.disks.reduce((a, d) => a + d.read, 0));
  const [wr, wrUnit] = rate(s.disks.reduce((a, d) => a + d.write, 0));
  text('disk-read', rd); text('disk-read-unit', rdUnit);
  text('disk-write', wr); text('disk-write-unit', wrUnit);
  text('disk-sub', s.disks.length === 1 ? '1 drive' : s.disks.length + ' drives');
  renderDriveList(s.disks);

  const [down, downUnit] = rate(s.net_down);
  const [up, upUnit] = rate(s.net_up);
  text('net-down', down); text('net-down-unit', downUnit);
  text('net-up', up); text('net-up-unit', upUnit);
  text('net-rx', bytes(s.net_rx));
  text('net-tx', bytes(s.net_tx));
}

let driveKey = '';
function renderDriveList(disks) {
  const key = disks.map(d => d.mount).join();
  if (key !== driveKey) {
    driveKey = key;
    $('drive-list').replaceChildren(...disks.map(d => {
      const row = el('div', 'meter-row');
      row.dataset.mount = d.mount;
      const label = el('div', 'meter-label');
      label.append(el('span', null, d.mount + (d.label ? ' ' + d.label : '')), el('span'));
      const meter = el('div', 'meter');
      meter.setAttribute('role', 'meter');
      meter.setAttribute('aria-label', d.mount + ' space used');
      meter.append(el('i'));
      row.append(label, meter);
      return row;
    }));
  }
  for (const d of disks) {
    const row = $('drive-list').querySelector(`[data-mount="${d.mount}"]`);
    const used = d.total ? (1 - d.free / d.total) * 100 : 0;
    const free = row.querySelector('.meter-label span:last-child');
    free.innerHTML = `<b>${bytes(d.free)}</b> free`;
    row.title = `${d.mount} ${d.label}: ${bytes(d.free)} free of ${bytes(d.total)}`;
    row.querySelector('.meter i').style.width = used.toFixed(1) + '%';
    row.querySelector('.meter').setAttribute('aria-valuenow', Math.round(used));
  }
}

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
  const g = s.gpu || {};
  text('p-gpu-load', fixed(g.load));
  setTemp('p-gpu-temp', g.temp, GPU_LIMITS);
  text('p-gpu-power', fixed(g.power_w));
  text('p-gpu-power-limit', g.power_limit_w ? `of ${Math.round(g.power_limit_w)} W` : 'W');
  text('p-gpu-clock', fixed(g.clock_mhz));
  text('p-gpu-mem-clock', fixed(g.mem_clock_mhz));
  text('p-gpu-fan', fixed(g.fan));
  specs('gpu-now', [
    ['Video memory', g.vram_used != null && `${gib(g.vram_used)} of ${gib(info.vram_total, 0)} GB`],
    ['Video encoder', g.encoder != null && g.encoder + ' %'],
    ['Video decoder', g.decoder != null && g.decoder + ' %'],
    ['PCIe link', g.pcie],
    ['Held back by', g.held_by ? (g.held_by.length ? g.held_by.join(', ') : 'Nothing') : null],
  ]);
}

// The breakdown's rows: [key, label, explanation], with group headers in between.
// Explanations given as functions see the breakdown, for numbers inside the text.
const memSize = b => (b >= GIB / 10 ? gib(b) + ' GB' : Math.round(b / 2 ** 20) + ' MB');
const USAGE = [
  { group: 'In use', keys: ['programs', 'compressed', 'kernel', 'other', 'modified'] },
  { key: 'programs', label: 'Programs', text: 'Private memory of the running programs, listed next to this.' },
  { key: 'compressed', label: 'Compressed memory',
    text: 'Program memory Windows compressed instead of writing it to disk. Held by the Memory Compression process, which Task Manager does not list.' },
  { key: 'kernel', label: 'Windows kernel and drivers',
    text: b => `Kernel pools (${memSize(b.nonpaged)} that never leaves RAM, ${memSize(b.paged)} that can), kernel and driver code, system file cache.` },
  { key: 'other', label: 'Shared files and other system memory',
    text: 'Files and DLLs shared by programs, counted once, plus page tables and memory locked by drivers.' },
  { key: 'modified', label: 'Waiting to be written to disk', text: 'Changed data Windows saves to disk before reusing that memory.' },
  { group: 'Available', keys: ['standby', 'free'] },
  { key: 'standby', label: 'File cache', text: 'Recently used files kept in memory to open them faster, handed to programs as soon as they need it.', idle: true },
  { key: 'free', label: 'Free', text: 'Not used at all.', idle: true },
  { group: 'Not usable', keys: ['reserved'] },
  { key: 'reserved', label: 'Reserved by the hardware', text: 'Kept by the firmware and devices: Windows never gets it.', idle: true },
];
const usageOf = (b, key) => (key === 'kernel' ? b.nonpaged + b.paged + b.code + b.system_cache : b[key]);
let usageRows = null;

function renderUsage(b) {
  if (!usageRows) {
    usageRows = USAGE.map(u => {
      if (u.group) {
        const head = el('div', 'group');
        head.append(el('span', null, u.group), el('span', 'size'));
        $('mem-usage').append(head);
        return { ...u, size: head.lastChild };
      }
      const what = el('div', 'what');
      const small = el('small');
      what.append(el('b', null, u.label), small);
      const size = el('div', 'size');
      const meter = el('div', 'meter' + (u.idle ? ' idle' : ''));
      meter.setAttribute('aria-hidden', 'true');
      meter.append(el('i'));
      $('mem-usage').append(what, size, meter);
      return { ...u, small, size, fill: meter.firstChild };
    });
  }
  for (const r of usageRows) {
    const v = r.group ? r.keys.reduce((a, k) => a + usageOf(b, k), 0) : usageOf(b, r.key);
    const share = b.installed ? v / b.installed * 100 : 0;
    r.size.innerHTML = `<b>${memSize(v)}</b> <small>${share < 1 && v > 0 ? '<1' : Math.round(share)} %</small>`;
    if (r.group) continue;
    r.small.textContent = typeof r.text === 'function' ? r.text(b) : r.text;
    r.fill.style.width = share.toFixed(2) + '%';
  }
}

function renderMemory(s) {
  text('p-ram-used', gib(s.ram_used));
  text('p-ram-free', gib(info.ram_total - s.ram_used));
  text('p-ram-commit', gib(s.ram_commit));
  text('p-ram-commit-of', s.ram_commit_limit ? `of ${gib(s.ram_commit_limit, 0)} GB` : 'GB');
  const d = s.detail || {};
  // Same figure as the breakdown's "File cache" line once the breakdown is there.
  text('p-ram-cached', gib(d.memory ? d.memory.standby : s.ram_cached));
  if (d.modules) {
    rows('modules', d.modules, m => [m.slot, m.size_mb >= 1024 ? m.size_mb / 1024 + ' GB' : m.size_mb + ' MB', m.kind || '–',
      m.configured ? `${m.configured} MT/s` + (m.speed && m.speed !== m.configured ? ` (rated ${m.speed})` : '') : (m.speed ? m.speed + ' MT/s' : '–'),
      m.maker || '–', m.part || '–']);
  }
  if (d.memory) renderUsage(d.memory);
  if (d.top_ram) rows('top-ram', d.top_ram, p => [procCell(p), memSize(p.ram)], true);
}

// Disks and Network pages: one card per drive or adapter, rebuilt when the set changes.
function cardList(root, items, keyOf, build) {
  const key = items.map(keyOf).join('|');
  if (root.dataset.key !== key) {
    root.dataset.key = key;
    root.replaceChildren(...items.map(build));
    if (!items.length) root.append(el('p', 'hint', 'Nothing to show.'));
    bindCharts(root);
  }
  return new Map([...root.children].map(c => [c.dataset.key, c]));
}

function ioColumn(label, series, cls) {
  const col = el('div');
  col.innerHTML = `<div class="fig"><span class="label">${label}</span><span class="value"><b class="${cls}">–</b><i class="${cls}-unit">B/s</i></span></div>`;
  const canvas = el('canvas', 'chart');
  canvas.dataset.series = series;
  canvas.dataset.fmt = 'rate';
  canvas.dataset.max = 'auto';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label + ' over the last 2 minutes');
  col.append(canvas);
  return col;
}

function setRate(card, cls, value) {
  const [v, unit] = rate(value);
  card.querySelector('.' + cls).textContent = v;
  card.querySelector('.' + cls + '-unit').textContent = unit;
}

function renderDisks(s) {
  const cards = cardList($('page-disks'), s.disks, d => d.mount, d => {
    const card = el('section', 'card span-all');
    card.dataset.key = d.mount;
    card.innerHTML = `<div class="card-head"><h2></h2><span class="sub"></span></div>
      <div class="meter-row"><div class="meter-label"><span>Space used</span><span class="free"></span></div>
      <div class="meter" role="meter" aria-label="Space used"><i></i></div></div>`;
    card.querySelector('h2').textContent = d.mount + (d.label ? ' ' + d.label : '');
    card.querySelector('.sub').textContent = [d.kind, d.fs, d.removable ? 'Removable' : ''].filter(Boolean).join(' · ');
    const cols = el('div', 'net-cols');
    cols.append(ioColumn('Read', 'read:' + d.mount, 'rd'), ioColumn('Write', 'write:' + d.mount, 'wr'));
    card.append(cols);
    return card;
  });
  for (const d of s.disks) {
    const card = cards.get(d.mount);
    const used = d.total ? (1 - d.free / d.total) * 100 : 0;
    card.querySelector('.free').innerHTML = `<b>${bytes(d.free)}</b> free of ${bytes(d.total)}`;
    card.querySelector('.meter i').style.width = used.toFixed(1) + '%';
    card.querySelector('.meter').setAttribute('aria-valuenow', Math.round(used));
    setRate(card, 'rd', d.read);
    setRate(card, 'wr', d.write);
  }
}

const linkSpeed = bps => (bps >= 1e9 ? bps / 1e9 + ' Gbit/s' : bps >= 1e6 ? Math.round(bps / 1e6) + ' Mbit/s' : '');

function renderNetwork(s) {
  const cards = cardList($('page-network'), s.adapters, a => a.name, a => {
    const card = el('section', 'card span-all');
    card.dataset.key = a.name;
    card.innerHTML = '<div class="card-head"><h2></h2><span class="sub"></span></div>';
    card.querySelector('h2').textContent = a.name;
    const cols = el('div', 'net-cols');
    cols.append(ioColumn('Download', 'down:' + a.name, 'dn'), ioColumn('Upload', 'up:' + a.name, 'upl'));
    card.append(cols, el('dl', 'specs'));
    return card;
  });
  const details = new Map((s.detail?.adapters || []).map(d => [d.name, d]));
  for (const a of s.adapters) {
    const card = cards.get(a.name);
    setRate(card, 'dn', a.down);
    setRate(card, 'upl', a.up);
    const d = details.get(a.name);
    if (d) card.querySelector('.sub').textContent = d.description;
    const dl = card.querySelector('dl');
    dl.replaceChildren(...[['Link speed', d && linkSpeed(d.link_bps)], ['Addresses', d?.ips.join(', ')], ['MAC address', d?.mac],
      ['Received since start', bytes(a.rx)], ['Sent since start', bytes(a.tx)]]
      .filter(([, v]) => v).flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]));
  }
}

const RENDER = { overview: renderOverview, cpu: renderCpu, gpu: renderGpu, memory: renderMemory, disks: renderDisks, network: renderNetwork };

function render(s) {
  RENDER[page]?.(s);
  drawAll();
}

function onSample(s) {
  recordAll(s);
  last = s;
  if (!document.hidden) render(s); // minimised: keep history, skip drawing
}

// ---------- navigation ----------

const PAGES = ['overview', 'cpu', 'gpu', 'memory', 'disks', 'network', 'settings'];

function go(name) {
  page = PAGES.includes(name) ? name : 'overview';
  for (const p of PAGES) $('page-' + p).hidden = p !== page;
  window.scrollTo(0, 0); // a page opens at its top, not at the last page's scroll
  document.querySelectorAll('.tabs a').forEach(a => a.setAttribute('aria-current', a.hash === '#' + page ? 'page' : 'false'));
  // The sampler adds the page's extra data (processes, modules, adapter details) only while it is open.
  if (tauri) invoke('set_page', { page: ['cpu', 'memory', 'network'].includes(page) ? page : '' });
  if (page === 'settings') listScreens().catch(e => console.error(e));
  if (last) render(last);
}

window.addEventListener('hashchange', () => go(location.hash.slice(1)));

// ---------- Processor page controls ----------

const rerender = () => { if (last) render(last); };
for (const [name, field] of [['core-metric', 'metric'], ['core-filter', 'filter']]) {
  document.querySelectorAll(`input[name="${name}"]`).forEach(r => r.addEventListener('change', () => { cpuView[field] = r.value; rerender(); }));
}
$('core-sort').addEventListener('change', e => { cpuView.sort = e.target.value; rerender(); });
$('prog-filter').addEventListener('input', e => {
  cpuView.query = e.target.value;
  if (lastPrograms) renderPrograms(lastPrograms);
});
// A header click sorts on its column; a second click on the same column reverses the order.
document.querySelectorAll('.prog-table th button').forEach(b => b.addEventListener('click', () => {
  const same = cpuView.prog.key === b.dataset.key;
  cpuView.prog = { key: b.dataset.key, dir: same ? (cpuView.prog.dir === 'asc' ? 'desc' : 'asc') : b.dataset.first };
  document.querySelectorAll('.prog-table th').forEach(th => {
    const button = th.querySelector('button'), on = button.dataset.key === cpuView.prog.key;
    th.setAttribute('aria-sort', on ? (cpuView.prog.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    button.lastChild.textContent = on ? (cpuView.prog.dir === 'asc' ? '↑' : '↓') : '';
  });
  if (lastPrograms) renderPrograms(lastPrograms);
}));

// ---------- settings ----------

let settings = { unit: 'C', theme: 'system', widgets: {}, screen: '', row: 0, col: 4, layout: 'column', align: 'left' };

// The 5 x 5 position picker, one radio per cell, named like a compass.
const ROWS = ['Top', 'Upper', 'Middle', 'Lower', 'Bottom'];
const COLS = ['left', 'left of centre', 'centre', 'right of centre', 'right'];
for (let r = 0; r < 5; r++) {
  for (let c = 0; c < 5; c++) {
    const label = el('label');
    const input = Object.assign(el('input'), { type: 'radio', name: 'pos', value: `${r},${c}` });
    input.setAttribute('aria-label', `${ROWS[r]} ${COLS[c]}`);
    input.addEventListener('change', () => { settings.row = r; settings.col = c; save(); });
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
  // The last-row choice only means something when rows hold two or three widgets.
  $('align-row').hidden = !['grid2', 'grid3'].includes(s.layout);
  $('set-screen').value = s.screen;
  document.querySelectorAll('input[name="pos"]').forEach(r => { r.checked = r.value === `${s.row},${s.col}`; });
  document.querySelectorAll('input[data-widget]').forEach(c => { c.checked = !!s.widgets[c.dataset.widget]; });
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
  const screens = tauri ? await invoke('list_screens') : [{ name: 'demo', label: 'Screen 1 · 1920 × 1080 (main)' }];
  const box = $('set-screen');
  box.replaceChildren(el('option', null, 'Main screen'), ...screens.map(sc => Object.assign(el('option', null, sc.label), { value: sc.name })));
  box.firstChild.value = '';
  // A saved screen that is unplugged stays selected, so the choice is not lost.
  if (settings.screen && !screens.some(sc => sc.name === settings.screen)) {
    box.append(Object.assign(el('option', null, 'Screen not connected (using the main one)'), { value: settings.screen }));
  }
  box.value = settings.screen;
}
document.querySelectorAll('input[data-widget]').forEach(c => c.addEventListener('change', () => {
  settings.widgets = { ...settings.widgets, [c.dataset.widget]: c.checked };
  save();
}));

async function setupAutostart() {
  const box = $('set-autostart');
  const sync = state => {
    box.checked = state.enabled;
    box.disabled = !state.allowed;
    if (!state.allowed) text('autostart-note', 'Needs Corelume to run as administrator, as it does after installation.');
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
    version: 'demo', elevated: false, cpu_name: 'Demo processor', cores, tjmax: 100, cpu_base_mhz: 3000, cpu_max_mhz: 5000, cpu_e_max_mhz: 3800,
    temp_error: null, gpu_name: 'Demo graphics', vram_total: 12 * GIB, gpu_error: null, ram_total: 16 * GIB,
    gpu_rated: { driver: '000.00', max_clock_mhz: 2800, max_mem_clock_mhz: 10000, default_power_limit_w: 250, pcie_max: 'Gen 4 ×16' },
  };
  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const toward = (v, target, k, noise, lo, hi) => clamp(v + (target - v) * k + rand(-noise, noise), lo, hi);
  const d = {
    t: 0, threads: Array(threads).fill(8), temps: Array(P + E).fill(45), pkg: 45, power: 24, clock: 1.2, ram: 8.8 * GIB, rx: 0, tx: 0,
    gpu: { load: 5, temp: 36, power: 30, clock: 210, fan: 0, vram: 1.8 * GIB }, read: 0, write: 0,
  };
  const procs = [['browser.exe', 24, 0.9, 2.4], ['editor.exe', 12, 2, 1.8], ['chat.exe', 5, 0.3, 0.7], ['explorer.exe', 1, 0.1, 0.26],
    ['game.exe', 1, 0.2, 0.64], ['svchost.exe', 96, 0.1, 1.5], ['music.exe', 3, 0.2, 0.2], ['mail.exe', 1, 0.05, 0.3],
    ['antivirus.exe', 2, 0.4, 0.35], ['dwm.exe', 1, 0.4, 0.15], ['notes.exe', 1, 0.02, 0.09], ['backup.exe', 1, 0.01, 0.12],
    ['cloudsync.exe', 2, 0.1, 0.18], ['updater.exe', 1, 0.01, 0.03], ['Corelume.exe', 1, 0.05, 0.04]]
    .map(([name, count, cpu, ram]) => ({ name, count, base: cpu, cpu, ram: ram * GIB }));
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
    for (const p of procs) p.cpu = p.base * (cpuBurst && p.name === 'editor.exe' ? 30 : 1) * rand(0.6, 1.4);
    return {
      cpu, threads: d.threads, clock_ghz: d.clock, cpu_temp: d.pkg, core_temps: d.temps, ram_used: d.ram,
      core_clocks: d.threads.filter((_, i) => i < 2 * P ? i % 2 === 0 : true)
        .map((v, i) => (i < P ? (v > 20 ? 4800 : 3000) : (v > 20 ? 3500 : 2200)) + rand(-80, 80)),
      cpu_vid: 1.2 + cpu / 600, cpu_power: d.power, cpu_pl1: 125, cpu_pl2: 180, cpu_limit: d.power > 120 ? 'power' : null,
      ram_commit: d.ram * 1.5, ram_commit_limit: 24 * GIB, ram_cached: 3.8 * GIB,
      net_down: down, net_up: up, net_rx: d.rx, net_tx: d.tx,
      adapters: [{ name: 'Ethernet', down, up, rx: d.rx, tx: d.tx }],
      disks: [
        { mount: 'C:', label: 'System', kind: 'SSD', fs: 'NTFS', removable: false, total: 1000e9, free: 412e9, read, write },
        { mount: 'D:', label: 'Data', kind: 'HDD', fs: 'NTFS', removable: false, total: 2000e9, free: 930e9, read: read / 4, write: 0 },
      ],
      gpu: { load: g.load, temp: g.temp, vram_used: g.vram, power_w: g.power, power_limit_w: 250, clock_mhz: g.clock, mem_clock_mhz: g.load > 15 ? 10000 : 405,
        fan: g.fan, encoder: 0, decoder: 0, pcie: g.load > 15 ? 'Gen 4 ×16' : 'Gen 1 ×16', held_by: g.load > 90 ? ['power limit'] : [] },
      detail: {
        programs: procs.map(p => ({ ...p })), top_ram: procs.toSorted((a, b) => b.ram - a.ram), memory,
        modules: [1, 2].map(n => ({ slot: 'DIMM ' + n, size_mb: 8192, kind: 'DDR5', speed: 5600, configured: 5600, maker: 'Example', part: 'EX-DDR5-8G' })),
        adapters: [{ name: 'Ethernet', description: 'Demo network adapter', mac: '00-00-00-00-00-00', link_bps: 1e9, ips: ['192.0.2.20'] }],
      },
    };
  }
  return { info, next };
}

// ---------- start ----------

async function boot() {
  bindCharts(document);
  go(location.hash.slice(1));
  if (tauri) {
    text('source', 'Live');
    setup(await invoke('get_info'));
    applySettings(await invoke('get_settings'));
    await tauri.event.listen('settings', e => applySettings(e.payload));
    await tauri.event.listen('navigate', e => { location.hash = e.payload; });
    setupAutostart();
    setupUpdates();
    const history = await invoke('get_history');
    history.forEach(recordAll);
    if (history.length) { last = history.at(-1); render(last); }
    await tauri.event.listen('sample', e => onSample(e.payload));
    const wanted = await invoke('take_page');
    if (wanted) location.hash = wanted;
  } else {
    text('source', 'Demo data');
    const demo = demoSource();
    setup(demo.info);
    applySettings(settings);
    for (let i = 0; i < HISTORY; i++) { last = demo.next(); recordAll(last); }
    render(last);
    setInterval(() => onSample(demo.next()), 1000);
  }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && last) render(last); });
new ResizeObserver(() => drawAll()).observe(document.body);
boot().catch(e => { text('source', 'Not connected: ' + e); });
