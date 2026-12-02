import { byteSpan, checkedMultiply, isPageSize, readExact } from '../core/bytes.mjs';
import { CONTRACT_VERSION, DiagnosticError, checkCancelled } from '../core/contracts.mjs';

export async function emitSnapshot(plan, { database, wal }, sink, { signal } = {}) {
  checkCancelled(signal);
  if (plan?.status === 'blocked') {
    const { code, source, span } = plan.diagnostic;
    throw new DiagnosticError(code, source, span);
  }
  if (plan?.version !== CONTRACT_VERSION || plan.status !== 'ready' ||
      !isPageSize(plan.pageSize) || !Array.isArray(plan.pages) || plan.pages.length === 0 ||
      plan.pages.length !== plan.commit?.databaseSize ||
      checkedMultiply(plan.pages.length, plan.pageSize, 'output') !== plan.outputBytes) {
    throw new DiagnosticError('UNSAFE_RANGE', 'output');
  }

  let bytesWritten = 0;
  let pagesWritten = 0;
  for (const page of plan.pages) {
    if (signal && pagesWritten > 0 && pagesWritten % 1024 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    checkCancelled(signal);
    const span = byteSpan(bytesWritten, plan.pageSize, 'output');
    if (page?.pageNumber !== pagesWritten + 1 || page.length !== plan.pageSize ||
        (page.source !== 'database' && page.source !== 'wal')) {
      throw new DiagnosticError('MISSING_PAGE', 'output', span);
    }
    const input = page.source === 'database' ? database : wal;
    const bytes = await readExact(input, page.offset, page.length, { kind: page.source, signal });
    checkCancelled(signal);
    try {
      await sink.write(bytes, { signal });
    } catch {
      checkCancelled(signal);
      throw new DiagnosticError('WRITE_FAILED', 'output', span);
    }
    checkCancelled(signal);
    bytesWritten += span.length;
    pagesWritten++;
  }
  return { version: CONTRACT_VERSION, bytesWritten, pagesWritten };
}
