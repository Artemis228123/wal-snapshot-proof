const element = id => document.getElementById(id);
const worker = new Worker('/workbench/worker.mjs', { type: 'module' });
element('file-entry').hidden = true;
element('intake').hidden = false;
const compactRows = 6;
const integer = new Intl.NumberFormat('en-US');
let nextId = 0;
let active;
let captureId;
let inspectId;
let rows = [];
let page = 0;
let selected;
let pageView = false;
let zoomed = false;
let pageRows = [];
const pageSize = () => pageView ? 9 : zoomed ? 4 : compactRows;

function send(type, payload) {
  const id = ++nextId;
  worker.postMessage({ version: 1, id, type, ...payload });
  return id;
}

function analyze(database, wal, name, demo = false) {
  if (active) send('cancel', { targetId: active.id });
  active = { id: send('analyze', { database, wal, demo }), name, walSize: wal.size, demo };
  element('feedback').textContent = 'Validating capture…';
  element('cancel').hidden = false;
}

function spanText({ offset, length }) {
  return '[' + integer.format(offset) + ', ' + integer.format(offset + length) + ')';
}

function svg(name, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  return node;
}

function select(row) {
  selected = row;
  const title = row.frameNumber ? 'Frame ' + row.frameNumber + ' / Page ' + row.pageNumber : 'Rejected WAL range';
  element('detail-title').textContent = title;
  element('detail').textContent = row.message ?? (row.databaseSize ?
    'Commit declares ' + row.databaseSize + ' database pages.' :
    (row.kind === 'pending' ? 'Write after the last commit.' : 'Write in the validated prefix.'));
  const preview = row.kind === 'rejected' ? row.preview : row.payloadSpan;
  const source = row.frameSpan ?? row.span;
  element('source-range').hidden = !source;
  if (source) element('source-range').textContent =
    (row.frameSpan ? 'WAL frame bytes ' : 'Rejected WAL bytes ') + spanText(source);
  element('byte-range').hidden = !preview;
  if (preview) {
    const sample = { offset: preview.offset, length: Math.min(preview.length, 64) };
    element('byte-range').textContent = (row.preview ? 'Captured tail preview ' : 'WAL payload preview ') + spanText(sample);
  }
  element('hex').hidden = true;
  inspectId = preview?.length ? send('inspect', {
    captureId, source: 'wal', offset: preview.offset, length: Math.min(preview.length, 64),
  }) : undefined;
}

function frameMatches() {
  const query = element('search').value.trim().toLowerCase();
  const filter = element('filter').value;
  const exact = /^(page|frame)\s+(\d+)$/.exec(query);
  return rows.filter(row => (filter === 'all' || filter === row.kind) &&
    (exact ? row[exact[1] + 'Number'] === Number(exact[2]) :
      (row.title + ' ' + row.kind + ' ' + (row.message ?? '')).toLowerCase().includes(query)));
}

function changeView(pages) {
  pageView = pages;
  page = pages ? 0 : Math.max(0, Math.floor(frameMatches().indexOf(selected) / pageSize()));
  render();
}

function renderPages(shown) {
  const map = element('page-map');
  map.replaceChildren();
  for (const { pageNumber, frames } of shown) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-tile';
    const title = document.createElement('strong');
    title.textContent = 'Page ' + pageNumber;
    const caption = document.createElement('span');
    const latest = frames.at(-1);
    caption.textContent = frames.length + (frames.length === 1 ? ' frame' : ' frames') + ' · latest #' + latest.frameNumber;
    button.append(title, caption);
    if (selected && frames.includes(selected)) button.dataset.selected = 'true';
    button.addEventListener('click', () => {
      element('search').value = 'page ' + pageNumber;
      select(latest);
      changeView(false);
      element('map').querySelector('[aria-pressed="true"]')?.focus();
    });
    map.append(button);
  }
}

function render() {
  const matching = frameMatches();
  const rowsPerPage = pageSize();
  const visible = new Set(pageView ? matching : []);
  const filtered = pageView ? pageRows.flatMap(({ pageNumber, frames }) => {
    const matches = frames.filter(row => visible.has(row));
    return matches.length ? [{ pageNumber, frames: matches }] : [];
  }) : matching;
  const offset = page * rowsPerPage;
  const shown = filtered.slice(offset, offset + rowsPerPage);
  const map = element('map');
  map.replaceChildren();
  map.toggleAttribute('hidden', pageView || !shown.length);
  element('page-map').hidden = !pageView || !shown.length;
  element('frames-view').setAttribute('aria-pressed', !pageView);
  element('pages-view').setAttribute('aria-pressed', pageView);
  for (const id of ['search', 'filter', 'frames-view', 'pages-view']) element(id).disabled = !rows.length;
  element('zoom').disabled = pageView || !rows.length;
  element('zoom').setAttribute('aria-pressed', zoomed);
  element('zoom').textContent = zoomed ? 'Zoom out' : 'Zoom in';
  element('empty').hidden = !!shown.length;
  element('inspect-link').hidden = !selected;
  if (captureId) element('empty').textContent = rows.length ?
    (pageView ? 'No WAL pages match these filters.' : 'No frames match these filters.') : 'This capture has no WAL frames.';
  element('range').textContent = (shown.length ? (offset + 1) + '–' + (offset + shown.length) + ' / ' +
    integer.format(filtered.length) : '0') + (pageView ? ' pages' : ' frames');
  element('previous').disabled = page === 0;
  element('next').disabled = offset + rowsPerPage >= filtered.length;
  if (!shown.length) return;
  if (pageView) {
    renderPages(shown);
    return;
  }
  const width = map.clientWidth;
  const right = width - 16;
  const narrow = width < 420;
  const rowHeight = 52 + (zoomed ? 25 : 0) + (narrow ? 15 : 0);
  map.classList.toggle('zoomed', zoomed);
  map.setAttribute('viewBox', '0 0 ' + width + ' ' + (shown.length * rowHeight + 29));
  map.append(svg('text', { x: 16, y: 17, class: 'axis' }, 'FRAME / PAGE'),
    svg('text', { x: right, y: 17, class: 'axis', 'text-anchor': 'end' }, 'WAL BYTE OFFSET'));

  shown.forEach((row, index) => {
    const group = svg('g', { class: 'row ' + row.kind, role: 'button', tabindex: 0,
      'aria-label': row.title + ', ' + row.kind, 'aria-pressed': row === selected,
      transform: 'translate(0 ' + (27 + index * rowHeight) + ')' });
    group.append(svg('rect', { x: 2, y: 0, width: width - 4, height: rowHeight - 6, rx: 7, class: 'row-bg' }),
      svg('rect', { x: 3, y: 7, width: 3, height: 34, rx: 1, class: 'bar' }),
      svg('text', { x: 16, y: 20, class: 'row-title' }, row.title),
      svg('text', { x: 16, y: 37, class: 'row-kind' }, row.kind.toUpperCase()),
      svg('text', { x: right, y: narrow ? 53 : 28, class: 'offset', 'text-anchor': 'end' },
        (row.frameSpan ?? row.span) ? spanText(row.frameSpan ?? row.span) : 'Unavailable'));
    if (zoomed) group.append(svg('text', { x: 16, y: rowHeight - 16, class: 'offset' }, row.payloadSpan ?
      'Payload ' + spanText(row.payloadSpan) : row.code));
    function activate() {
      map.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      group.setAttribute('aria-pressed', 'true');
      select(row);
    }
    group.addEventListener('click', activate);
    group.addEventListener('keydown', event => {
      if (['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        activate();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const adjacent = event.key === 'ArrowDown' ? group.nextElementSibling : group.previousElementSibling;
        if (adjacent?.matches('.row')) {
          event.preventDefault();
          adjacent.focus();
          adjacent.dispatchEvent(new Event('click'));
        }
      }
    });
    map.append(group);
  });
}

function display({ databaseHeader, scan, oracle }, name, walSize) {
  const commit = scan.commits.at(-1);
  const boundary = commit?.frameNumber ?? 0;
  rows = scan.frames.map(frame => ({
    ...frame, kind: frame.databaseSize ? 'commit' : frame.frameNumber > boundary ? 'pending' : 'validated',
    title: 'Frame ' + frame.frameNumber + ' / Page ' + frame.pageNumber,
  }));
  const byPage = new Map();
  for (const row of rows) {
    if (!byPage.has(row.pageNumber)) byPage.set(row.pageNumber, []);
    byPage.get(row.pageNumber).push(row);
  }
  pageRows = [...byPage].sort(([left], [right]) => left - right)
    .map(([pageNumber, frames]) => ({ pageNumber, frames }));
  if (scan.diagnostic) {
    const length = walSize - scan.validEnd;
    const preview = length > 0 ? { offset: scan.validEnd, length } : undefined;
    const { span, message } = scan.diagnostic;
    rows.push({ ...scan.diagnostic, preview, kind: 'rejected', title: 'Rejected range',
      message: span ? message + ' Failure at byte ' + integer.format(span.offset) + '.' : message });
  }
  element('capture').textContent = name;
  element('geometry').textContent = integer.format(databaseHeader.pageSize) + ' B/page · ' + integer.format(databaseHeader.pageCount) + ' base pages';
  element('state').textContent = {
    corrupt: 'Rejected tail', commit: 'Valid commit', pending: 'Pending writes', 'no-commit': 'No commit',
  }[scan.status];
  element('state').dataset.status = scan.status;
  element('commit').textContent = commit ? 'Frame ' + boundary + ' · ' + commit.databaseSize + ' pages' : 'No validated commit';
  element('prefix').textContent = integer.format(scan.validEnd) + ' B';
  element('evidence').textContent = oracle ? 'Manifest verified' : 'Structural';
  element('rejection').textContent = scan.diagnostic?.span ? spanText(scan.diagnostic.span) : scan.diagnostic?.code ?? 'None';
  element('intake').hidden = true;
  element('workspace').hidden = false;
  element('oracle').hidden = false;
  element('verified-job').hidden = !oracle;
  element('outcome-commit').textContent = commit ? 'Frame ' + boundary + ' · ' + commit.databaseSize + ' pages' : 'No validated commit';
  element('tail-summary').classList.toggle('has-tail', !!scan.diagnostic);
  element('tail-label').textContent = scan.diagnostic ? 'FIRST REJECTED BYTE' : 'WAL BOUNDARY';
  element('tail-byte').textContent = scan.diagnostic?.span ? integer.format(scan.diagnostic.span.offset) + ' B' :
    scan.diagnostic ? 'Offset unavailable' : 'No rejected bytes';
  element('provenance').hidden = !oracle;
  if (oracle) {
    const { id, name, state, attempts } = oracle.job;
    element('job').textContent = 'Job ' + id + ' ' + state + ' on attempt ' + attempts;
    element('job-name').textContent = name;
    element('digest').textContent = 'WAL SHA-256 ' + oracle.manifest.walSha256;
  }
  element('search').value = '';
  element('filter').value = 'all';
  pageView = false;
  zoomed = false;
  page = Math.max(0, Math.floor((boundary - 1) / pageSize()));
  selected = undefined;
  const initial = rows.find(row => row.frameNumber === boundary) ?? rows[0];
  if (initial) select(initial);
  else {
    inspectId = undefined;
    element('hex').hidden = true;
    element('byte-range').hidden = true;
    element('source-range').hidden = true;
    element('detail-title').textContent = 'No frames';
    element('detail').textContent = 'Base database geometry is available above.';
  }
  render();
}

worker.addEventListener('message', ({ data }) => {
  if (data.id === active?.id) {
    const { name, walSize, demo } = active;
    active = null;
    element('cancel').hidden = true;
    element('feedback').textContent = data.type === 'error' ? data.diagnostic.message : 'Capture analyzed';
    if (demo) element('demo-feedback').textContent = data.type === 'error' ? data.diagnostic.message : '';
    if (data.type === 'result') {
      captureId = data.id;
      display(data.result, name, walSize);
      if (!demo) element('timeline-title').focus();
    }
  } else if (data.id === inspectId && data.type === 'result' && data.result.captureId === captureId) {
    const { bytes } = data.result;
    const pairs = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0'));
    element('hex').textContent = pairs.join(' ').match(/.{1,48}(?: |$)/g)?.join('\n') ?? '';
    element('hex').hidden = false;
  }
});
worker.addEventListener('error', () => {
  if (active?.demo) element('demo-feedback').textContent = 'Analysis worker unavailable.';
  active = null;
  element('cancel').hidden = true;
  element('feedback').textContent = 'Analysis worker unavailable.';
});
for (const id of ['search', 'filter']) element(id).addEventListener('input', () => {
  page = 0;
  render();
});
element('frames-view').addEventListener('click', () => changeView(false));
element('pages-view').addEventListener('click', () => changeView(true));
element('zoom').addEventListener('click', () => {
  const firstVisible = page * pageSize();
  const selectionIndex = frameMatches().indexOf(selected);
  const anchor = selectionIndex >= firstVisible && selectionIndex < firstVisible + pageSize() ?
    selectionIndex : firstVisible;
  zoomed = !zoomed;
  page = Math.floor(anchor / pageSize());
  render();
});
element('previous').addEventListener('click', () => { page--; render(); });
element('next').addEventListener('click', () => { page++; render(); });
let chartWidth;
new ResizeObserver(([entry]) => {
  if (entry.contentRect.width === chartWidth) return;
  chartWidth = entry.contentRect.width;
  render();
}).observe(element('map').parentElement);
element('cancel').addEventListener('click', () => {
  if (active) send('cancel', { targetId: active.id });
});

function input(kind) {
  const pasted = element(kind + '-hex').value.replace(/\s/g, '');
  if (!pasted) return element(kind).files[0];
  if (!/^(?:[a-f\d]{2})+$/i.test(pasted)) throw new Error('Paste complete hexadecimal byte pairs.');
  const bytes = new Uint8Array(pasted.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(pasted.slice(i * 2, i * 2 + 2), 16);
  return new Blob([bytes]);
}

element('input').addEventListener('submit', event => {
  event.preventDefault();
  element('demo-feedback').textContent = '';
  try {
    const database = input('database');
    const wal = input('wal');
    if (!database || !wal) throw new Error('Provide both a database and a WAL.');
    analyze(database, wal, database.name ?? 'Pasted capture');
  } catch (error) {
    element('feedback').textContent = error.message;
  }
});
render();

async function loadBundledDemo(quietOnMissing = false) {
  const demoId = nextId;
  if (!quietOnMissing) element('demo-feedback').textContent = 'Loading the queue capture…';
  try {
    const probe = await fetch('/capture/queue.json', { method: 'HEAD' });
    if (!probe.ok) {
      if (!quietOnMissing && demoId === nextId) element('demo-feedback').textContent = 'The queue capture is unavailable.';
      return;
    }
    element('demo-feedback').textContent = 'Loading the queue capture…';
    const [database, wal] = await Promise.all(['queue.sqlite', 'queue.sqlite-wal'].map(async filename => {
      const response = await fetch('/capture/' + filename);
      if (!response.ok) throw new Error();
      return response.blob();
    }));
    if (demoId === nextId) analyze(database, wal, 'Queue worker / torn tail', true);
  } catch {
    if (!quietOnMissing && demoId === nextId) element('demo-feedback').textContent = 'The queue capture is unavailable.';
  }
}

await loadBundledDemo(location.hash !== '#demo');
