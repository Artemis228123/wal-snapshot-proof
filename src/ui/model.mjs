export const hex = (value, width = 6) => '0x' + value.toString(16).toUpperCase().padStart(width, '0');

export function frameSelection(frame, part = 'payload') {
  const span = part === 'header'
    ? { offset: frame.frameSpan.offset, length: frame.payloadSpan.offset - frame.frameSpan.offset }
    : frame.payloadSpan;
  return { ...span, source: 'wal', frameNumber: frame.frameNumber, pageNumber: frame.pageNumber, part };
}

export function visibleFrames(scan, filter) {
  const latest = scan.commits.at(-1)?.frameNumber ?? 0;
  if (filter === 'all') return scan.frames;
  if (filter === 'pending') return scan.frames.slice(latest);
  const index = scan.commits.findIndex(commit => commit.frameNumber === Number(filter));
  if (index < 0) return [];
  return scan.frames.slice(scan.commits[index - 1]?.frameNumber ?? 0, scan.commits[index].frameNumber);
}

export function pageMap(report, boundary, query, start = 1, limit = 12) {
  const { databaseHeader, scan } = report;
  const commit = scan.commits.find(item => item.frameNumber === boundary);
  const total = commit?.databaseSize ?? databaseHeader.pageCount;
  const pageSize = databaseHeader.pageSize;
  const requested = query.trim().match(/^(?:page\s+)?(\d+)$/i);
  const first = requested ? Number(requested[1]) : start;
  if ((query.trim() && !requested) || first < 1 || first > total) return { total, pages: [] };
  const end = requested ? first : Math.min(total, first + limit - 1);
  const found = new Map();
  let ceiling = total;
  for (let i = (commit?.frameNumber ?? 0) - 1; i >= 0; i--) {
    const frame = scan.frames[i];
    if (frame.databaseSize) ceiling = Math.min(ceiling, frame.databaseSize);
    const page = frame.pageNumber;
    if (page >= first && page <= Math.min(end, ceiling) && !found.has(page)) {
      found.set(page, frameSelection(frame));
      if (found.size === end - first + 1) break;
    }
  }
  const pages = [];
  for (let pageNumber = first; pageNumber <= end; pageNumber++) {
    const selection = found.get(pageNumber) ?? (pageNumber <= Math.min(ceiling, databaseHeader.pageCount)
      ? { source: 'database', offset: (pageNumber - 1) * pageSize, length: pageSize, pageNumber }
      : null);
    pages.push({ pageNumber, selection });
  }
  return { total, pages };
}

export function exportGate(report, boundary) {
  if (!report || boundary == null) return { allowed: false, reason: 'Select a validated commit.' };
  const { scan, plan } = report;
  if (!plan.evidence.attestation) return { allowed: false, reason: 'Confirm the pair is stable and matched to enable export.' };
  if (boundary !== scan.commits.at(-1)?.frameNumber && !plan.evidence.manifest) {
    return { allowed: false, reason: 'Earlier commits require a trusted baseline manifest.' };
  }
  if (plan.status === 'blocked' && (plan.commit?.frameNumber === boundary || plan.diagnostic.code === 'BUDGET_EXCEEDED')) {
    return { allowed: false, reason: plan.diagnostic.message };
  }
  return { allowed: true, reason: 'Export the selected commit as a SQLite database.' };
}

export function createRequests(worker) {
  let nextId = 0;
  const current = new Map();
  worker.addEventListener('message', ({ data }) => {
    if (data?.version !== 1) return;
    for (const [channel, request] of current) {
      if (data.id !== request.id) continue;
      current.delete(channel);
      request.receive(data);
      break;
    }
  });
  worker.addEventListener('error', () => {
    const pending = [...current.values()];
    current.clear();
    for (const { id, receive } of pending) {
      receive({ version: 1, id, type: 'error', diagnostic: { message: 'The local worker could not load.' } });
    }
  });
  const cancel = channel => {
    const request = current.get(channel);
    if (!request) return;
    current.delete(channel);
    worker.postMessage({ version: 1, id: nextId++, type: 'cancel', targetId: request.id });
  };
  return {
    cancel,
    send(channel, type, fields, receive) {
      cancel(channel);
      const id = nextId++;
      current.set(channel, { id, receive });
      worker.postMessage({ version: 1, id, type, ...fields });
    },
  };
}
