import { createRequests, exportGate, frameSelection, hex, pageMap, visibleFrames } from './model.mjs';
import { queue } from './queue-demo.mjs';

const $ = id => document.getElementById(id);
const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
const requests = createRequests(worker);
const files = {};
const windowBytes = 128;
const pageWindow = 12;
let report;
let captureId;
let demo;
let boundary;
let selection;
let byteStart = 0;
let frameStart = 0;
let pageStart = 1;
let busy = false;
let sourceSizes;

function status(message) {
  $('status').textContent = message;
}

function diagnosticText(diagnostic) {
  const { message, source, span } = diagnostic;
  return span ? message + ' ' + (source ?? 'Source') + ' at ' + hex(span.offset) + '.' : message;
}

function setBusy(channel = '') {
  busy = channel;
  $('cancel').hidden = !busy;
  $('analyze').disabled = !(files.database && files.wal);
  renderEvidence();
}

function option(value, label) {
  return new Option(label, value);
}

function load(database, wal, attested, isDemo = false) {
  for (const channel of ['inspect', 'export']) requests.cancel(channel);
  sourceSizes = { database: database.size, wal: wal.size };
  report = null;
  captureId = null;
  selection = null;
  demo = isDemo;
  boundary = null;
  frameStart = 0;
  pageStart = 1;
  $('search').value = '';
  $('capture-name').textContent = isDemo ? 'Queue demo · SQLite capture' : database.name + ' + ' + wal.name;
  status('Analyzing the SQLite header and WAL checksums…');
  setBusy('analyze');
  renderCapture();
  requests.send('analyze', 'analyze', {
    database, wal, attestation: attested ? { stableMatchedPair: true } : null,
  }, reply => {
    if (reply.type === 'error') {
      setBusy();
      status(diagnosticText(reply.diagnostic));
      return;
    }
    captureId = reply.id;
    report = reply.result;
    const { scan } = report;
    boundary = scan.commits.at(-1)?.frameNumber ?? null;
    const notes = [scan.frames.length + ' validated frames', scan.commits.length + ' commits'];
    if (scan.pendingFrameCount) notes.push(scan.pendingFrameCount + ' pending writes');
    status(notes.join(' · ') + (scan.diagnostic ? '. ' + diagnosticText(scan.diagnostic) : '.'));
    setBusy();
    renderCapture();
    const initial = scan.frames[(boundary ?? 1) - 1];
    if (initial) choose(frameSelection(initial), true);
    else {
      const first = pageMap(report, null, '').pages[0]?.selection;
      if (first) choose(first);
    }
  });
}

function renderCapture() {
  const commits = report?.scan.commits ?? [];
  $('filter').replaceChildren(option('all', 'All frames'), option('pending', 'Pending only'),
    ...commits.map((commit, index) => option(commit.frameNumber, 'Commit ' + (index + 1) + ' · F' + commit.frameNumber)));
  $('boundary').replaceChildren(...commits.map((commit, index) =>
    option(commit.frameNumber, 'Commit ' + (index + 1) + ' · F' + commit.frameNumber)));
  if (!commits.length) $('boundary').append(option('', 'Base database'));
  $('boundary').disabled = !commits.length;
  $('boundary').value = boundary ?? '';
  $('fault').hidden = !report?.scan.diagnostic?.span;
  if (!$('fault').hidden) $('fault').textContent = diagnosticText(report.scan.diagnostic);
  renderFrames();
  renderPages();
  renderInspector();
  renderEvidence();
}

const slots = () => [16, 8, 4][Number($('zoom').value) - 1];

function svgGlyph(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 26');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const rail = document.createElementNS(ns, 'path');
  rail.setAttribute('d', 'M0 13H100');
  const marker = document.createElementNS(ns, 'path');
  marker.setAttribute('d', kind === 'commit' ? 'M50 3 59 13 50 23 41 13Z' : 'M44 7H56V19H44Z');
  marker.setAttribute('class', 'glyph-marker');
  svg.append(rail, marker);
  return svg;
}

function addText(parent, className, value) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = value;
  parent.append(element);
}

function renderFrames(reveal = false) {
  const track = $('track');
  const focused = track.contains(document.activeElement) ? document.activeElement.dataset.frame : null;
  track.replaceChildren();
  const scan = report?.scan;
  const frames = scan ? visibleFrames(scan, $('filter').value) : [];
  const capacity = slots();
  track.style.setProperty('--frame-min', [82, 94, 154][Number($('zoom').value) - 1] + 'px');
  frameStart = Math.min(frameStart, Math.max(0, Math.floor((frames.length - 1) / capacity) * capacity));
  if (reveal && selection?.frameNumber) {
    const index = selection.frameNumber - (frames[0]?.frameNumber ?? 0);
    if (index >= 0 && index < frames.length) frameStart = Math.floor(index / capacity) * capacity;
  }
  const group = frames.slice(frameStart, frameStart + capacity);
  const latest = scan?.commits.at(-1)?.frameNumber ?? 0;
  const firstCommit = scan?.commits.findIndex(commit => commit.frameNumber >= group[0]?.frameNumber) ?? -1;
  let commitIndex = Math.max(firstCommit, 0);
  for (const frame of group) {
    const kind = frame.databaseSize ? 'commit' : frame.frameNumber > latest ? 'pending' : 'frame';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'frame-card ' + kind;
    button.dataset.frame = frame.frameNumber;
    button.setAttribute('aria-pressed', String(selection?.frameNumber === frame.frameNumber));
    addText(button, 'frame-caption', frame.databaseSize ? 'Commit ' + (++commitIndex) : kind === 'pending' ? 'Pending' : 'Write');
    button.append(svgGlyph(kind));
    addText(button, 'frame-id', 'Frame ' + frame.frameNumber);
    addText(button, 'frame-meta', 'Page ' + frame.pageNumber);
    addText(button, 'frame-offset', hex(frame.frameSpan.offset));
    button.addEventListener('click', () => {
      if (frame.databaseSize) setBoundary(frame.frameNumber);
      choose(frameSelection(frame));
    });
    track.append(button);
  }
  if (!group.length) addText(track, 'empty', scan ? 'No frames in this view.' : 'Load a capture to see its write order.');
  $('frame-range').textContent = group.length
    ? 'Frames ' + group[0].frameNumber + '–' + group.at(-1).frameNumber + ' · WAL offsets' : '';
  $('frames-back').disabled = frameStart === 0;
  $('frames-next').disabled = frameStart + capacity >= frames.length;
  if (focused) track.querySelector('[data-frame="' + focused + '"]')?.focus({ preventScroll: true });
  const active = reveal && track.querySelector('[aria-pressed="true"]');
  if (active) {
    const stage = $('stage');
    const viewport = stage.getBoundingClientRect();
    const card = active.getBoundingClientRect();
    if (card.left < viewport.left) stage.scrollLeft += card.left - viewport.left - 8;
    if (card.right > viewport.right) stage.scrollLeft += card.right - viewport.right + 8;
  }
}

function renderPages() {
  const grid = $('page-grid');
  const focused = grid.contains(document.activeElement) ? document.activeElement.dataset.page : null;
  grid.replaceChildren();
  const query = $('search').value;
  const { total, pages } = report ? pageMap(report, boundary, query, pageStart, pageWindow) : { total: 0, pages: [] };
  $('page-count').textContent = total + (total === 1 ? ' page' : ' pages');
  $('pages-back').disabled = !!query || pageStart === 1;
  $('pages-next').disabled = !!query || pageStart + pageWindow > total;
  $('page-range').textContent = pages.length ? 'Pages ' + pages[0].pageNumber + '–' + pages.at(-1).pageNumber : '';
  for (const { pageNumber, selection: target } of pages) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-card';
    button.dataset.page = pageNumber;
    button.disabled = !target;
    button.classList.toggle('related', selection?.pageNumber === pageNumber);
    button.setAttribute('aria-pressed', String(!!target && selection?.source === target.source &&
      selection.pageNumber === pageNumber && selection.frameNumber === target.frameNumber));
    addText(button, 'page-id', 'Page ' + pageNumber);
    addText(button, 'page-source', target?.frameNumber ? 'WAL · F' + target.frameNumber : target ? 'Base database' : 'Missing source');
    if (target) {
      addText(button, 'frame-offset', hex(target.offset));
      button.addEventListener('click', () => choose(target, true, true));
    }
    grid.append(button);
  }
  if (!pages.length) addText(grid, 'empty', report ? 'No page matches that number.' : 'Page sources appear after analysis.');
  if (focused) grid.querySelector('[data-page="' + focused + '"]')?.focus({ preventScroll: true });
}

function setBoundary(value) {
  if (busy === 'export') {
    requests.cancel('export');
    setBusy();
    status('Export cancelled because the snapshot boundary changed.');
  }
  boundary = value;
  $('boundary').value = boundary ?? '';
  pageStart = 1;
  renderEvidence();
}

function choose(target, revealFrame = false, fromPage = false) {
  requests.cancel('inspect');
  selection = target;
  byteStart = 0;
  if (revealFrame && target.frameNumber && !visibleFrames(report.scan, $('filter').value)
    .some(frame => frame.frameNumber === target.frameNumber)) $('filter').value = 'all';
  if (!fromPage && target.pageNumber && target.pageNumber <=
      (report.scan.commits.find(commit => commit.frameNumber === boundary)?.databaseSize ?? report.databaseHeader.pageCount)) {
    const existingQuery = $('search').value.trim().match(/^(?:page\s+)?(\d+)$/i);
    if (Number(existingQuery?.[1]) !== target.pageNumber) $('search').value = '';
    pageStart = Math.floor((target.pageNumber - 1) / pageWindow) * pageWindow + 1;
  }
  renderFrames(revealFrame);
  renderPages();
  renderInspector();
}

function renderInspector() {
  const { source, offset, length, frameNumber, pageNumber, part } = selection ?? {};
  $('payload').disabled = $('header').disabled = !frameNumber;
  $('payload').setAttribute('aria-pressed', String(!!frameNumber && part === 'payload'));
  $('header').setAttribute('aria-pressed', String(part === 'header'));
  $('byte-range').textContent = '';
  $('bytes-back').disabled = !selection || byteStart === 0;
  $('bytes-next').disabled = !selection || byteStart + windowBytes >= length;
  if (!selection) {
    $('selection-label').textContent = 'Select a frame or page.';
    $('bytes').textContent = 'Waiting for a selection.';
    return;
  }
  const labels = [source === 'wal' ? 'WAL' : 'Base database'];
  if (frameNumber) labels.push('Frame ' + frameNumber);
  if (pageNumber) labels.push('Page ' + pageNumber);
  labels.push(hex(offset));
  $('selection-label').textContent = labels.join(' / ');
  const start = offset + byteStart;
  const count = Math.min(windowBytes, length - byteStart);
  $('byte-range').textContent = count ? hex(start) + '–' + hex(start + count - 1) : 'No bytes available';
  $('bytes').textContent = count ? 'Reading local bytes…' : 'This source ends at the selected offset.';
  if (!count) return;
  requests.send('inspect', 'inspect', { captureId, source, offset: start, length: count }, reply => {
    if (reply.type === 'error') {
      $('bytes').textContent = diagnosticText(reply.diagnostic);
      return;
    }
    if (reply.result.captureId !== captureId) return;
    const bytes = new Uint8Array(reply.result.bytes);
    const rows = [];
    for (let index = 0; index < bytes.length; index += 8) {
      const row = Array.from(bytes.subarray(index, index + 8));
      const octets = row.map(byte => byte.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      const ascii = row.map(byte => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '·').join('');
      rows.push(hex(start + index) + '   ' + octets.padEnd(23) + '   ' + ascii);
    }
    $('bytes').textContent = rows.join('\n');
  });
}

function renderEvidence() {
  const gate = exportGate(report, boundary);
  const evidence = report?.plan.evidence;
  $('download').disabled = !gate.allowed || !!busy;
  $('export-reason').textContent = gate.reason;
  $('evidence-level').textContent = evidence?.manifest ? 'Trusted baseline · both SHA-256 digests verified'
    : evidence?.attestation ? 'Operator-attested stable, matched pair' : 'Structural inspection';
  const outcome = $('outcome');
  outcome.replaceChildren();
  const recorded = demo && evidence?.manifest && queue.evidence.find(item => item.frameNumber === boundary);
  outcome.hidden = !recorded;
  if (recorded) {
    addText(outcome, 'outcome-label', 'Queue outcome at frame ' + boundary);
    for (const job of recorded.jobs) {
      const row = document.createElement('div');
      row.className = 'job';
      addText(row, '', job.name);
      addText(row, 'job-state', job.state);
      outcome.append(row);
    }
    const digest = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Verified capture digests';
    digest.append(summary);
    addText(digest, 'digest', 'Database ' + evidence.manifest.databaseSha256);
    addText(digest, 'digest', 'WAL ' + evidence.manifest.walSha256);
    outcome.append(digest);
  }
}

function runDemo() {
  const blob = value => new Blob([Uint8Array.from(atob(value), character => character.charCodeAt(0))]);
  load(blob(queue.database), blob(queue.wal), true, true);
}

function updateFiles() {
  $('attest').checked = false;
  $('analyze').disabled = !(files.database && files.wal);
  status(['database', 'wal'].map(kind => files[kind]?.name ?? (kind === 'wal' ? 'Choose a WAL file' : 'Choose a database file')).join(' · '));
}

function acceptPair(incoming) {
  if (!incoming.length) return;
  const wal = incoming.filter(file => /-wal$|\.wal$/i.test(file.name));
  if (incoming.length !== 2 || wal.length !== 1) {
    status('Drop both files together with a -wal or .wal suffix on the WAL, or use the file pickers.');
    return;
  }
  files.wal = wal[0];
  files.database = incoming.find(file => file !== wal[0]);
  for (const kind of ['database', 'wal']) $(kind).value = '';
  updateFiles();
  load(files.database, files.wal, false);
}

for (const kind of ['database', 'wal']) {
  $(kind).addEventListener('change', () => {
    files[kind] = $(kind).files[0];
    updateFiles();
  });
}

$('demo').addEventListener('click', runDemo);
$('analyze').addEventListener('click', () => load(files.database, files.wal, $('attest').checked));
$('cancel').addEventListener('click', () => {
  requests.cancel(busy);
  setBusy();
  status('Operation cancelled.');
});
$('drop').addEventListener('dragover', event => {
  event.preventDefault();
  $('drop').classList.add('dragover');
});
$('drop').addEventListener('dragleave', event => {
  if (!$('drop').contains(event.relatedTarget)) $('drop').classList.remove('dragover');
});
$('drop').addEventListener('drop', event => {
  event.preventDefault();
  $('drop').classList.remove('dragover');
  acceptPair(Array.from(event.dataTransfer.files));
});
document.addEventListener('paste', event => {
  const incoming = Array.from(event.clipboardData.files);
  if (incoming.length) {
    event.preventDefault();
    acceptPair(incoming);
  }
});

$('theme').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme !== 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme').setAttribute('aria-pressed', String(dark));
});
$('filter').addEventListener('change', () => {
  frameStart = 0;
  const value = $('filter').value;
  if (report && value !== 'all' && value !== 'pending') {
    setBoundary(Number(value));
    choose(frameSelection(report.scan.frames[boundary - 1]));
  } else if (report && value === 'pending' && report.scan.pendingFrameCount &&
      (selection?.frameNumber ?? 0) <= (report.scan.commits.at(-1)?.frameNumber ?? 0)) {
    choose(frameSelection(visibleFrames(report.scan, 'pending')[0]));
  } else renderFrames();
});
$('boundary').addEventListener('change', () => {
  setBoundary(Number($('boundary').value));
  if ($('filter').value !== 'all') $('filter').value = String(boundary);
  choose(frameSelection(report.scan.frames[boundary - 1]), true);
});
$('zoom').addEventListener('input', () => renderFrames(true));
$('search').addEventListener('input', () => renderPages());

for (const [suffix, delta] of [['back', -1], ['next', 1]]) {
  $('frames-' + suffix).addEventListener('click', () => { frameStart += delta * slots(); renderFrames(); });
  $('pages-' + suffix).addEventListener('click', () => { pageStart += delta * pageWindow; renderPages(); });
  $('bytes-' + suffix).addEventListener('click', () => { byteStart += delta * windowBytes; renderInspector(); });
}

for (const group of [$('track'), $('page-grid')]) {
  group.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const controls = [...group.querySelectorAll('button:enabled')];
    const index = controls.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : index + step;
    controls[next]?.focus();
  });
}

for (const part of ['payload', 'header']) {
  $(part).addEventListener('click', () => choose(frameSelection(report.scan.frames[selection.frameNumber - 1], part)));
}

$('fault').addEventListener('click', () => {
  const { source, span } = report.scan.diagnostic;
  choose({ source, offset: span.offset, length: Math.max(0, Math.min(span.length, sourceSizes[source] - span.offset)) });
});

$('download').addEventListener('click', () => {
  const requestedCapture = captureId;
  const commitFrameNumber = boundary;
  setBusy('export');
  status('Preparing a local SQLite download…');
  requests.send('export', 'export', { captureId, commitFrameNumber }, reply => {
    setBusy();
    if (reply.type === 'error') {
      status(diagnosticText(reply.diagnostic));
      return;
    }
    if (reply.result.captureId !== requestedCapture || captureId !== requestedCapture || boundary !== commitFrameNumber) return;
    const url = URL.createObjectURL(reply.result.snapshot);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'snapshot-frame-' + commitFrameNumber + '.sqlite';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status('Snapshot ready · ' + reply.result.pagesWritten + ' pages · ' + reply.result.bytesWritten + ' bytes.');
  });
});

runDemo();
