import { parseArgs } from 'node:util';
import { DiagnosticError, checkCancelled } from '../src/core/contracts.mjs';
import { bindModules } from '../src/node/bind.mjs';
import { digest, publish, withSources } from '../src/node/files.mjs';
import { startServer } from '../src/node/server.mjs';
import { readDemoRecord } from '../src/node/demo.mjs';

const usage = `WAL Snapshot Proof
  node cli.mjs demo [--port N] [--no-open]
  node cli.mjs serve [--port N] [--open | --no-open]
  node cli.mjs inspect --database PATH --wal PATH [--commit FRAME] [--attest] [--json]
  node cli.mjs export --database PATH --wal PATH --output PATH [--commit FRAME] --attest [--json]
`;

const pair = {
  database: { type: 'string', short: 'd' }, wal: { type: 'string', short: 'w' },
  commit: { type: 'string' }, attest: { type: 'boolean' }, json: { type: 'boolean' },
};
const options = {
  inspect: pair,
  export: { ...pair, output: { type: 'string', short: 'o' } },
  demo: { port: { type: 'string' }, 'no-open': { type: 'boolean' } },
  serve: { port: { type: 'string' }, open: { type: 'boolean' }, 'no-open': { type: 'boolean' } },
};

function integer(value, min, max) {
  if (value === undefined) return;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error();
  return number;
}

function formatDiagnostic({ code, message, source, span }) {
  const location = span ? ' [' + span.offset + ', ' + (span.offset + span.length) + ')' : '';
  return code + ' — ' + message + (source ? ' ' + source.toUpperCase() + location : '');
}

async function verifiedManifest(records, sources, signal) {
  if (!records.length) return null;
  const [database, wal] = await Promise.all(['database', 'wal'].map(kind => digest(sources[kind], kind, signal)));
  return records.find(record => record.version === 1 && record.baselineCaptureMethod &&
    record.databaseSha256 === database && record.walSha256 === wal) ?? null;
}

export async function runCli(args, {
  stdout = process.stdout, stderr = process.stderr, signal, modules, trustedCaptures, serve = startServer,
} = {}) {
  const [command, ...flags] = args;
  if (!command || command === '--help' || command === '-h') {
    stdout.write(usage);
    return 0;
  }

  let values, commitFrameNumber, port;
  try {
    if (!Object.hasOwn(options, command)) throw new Error();
    ({ values } = parseArgs({ args: flags, options: { ...options[command], help: { type: 'boolean', short: 'h' } } }));
    if (values.help) {
      stdout.write(usage);
      return 0;
    }
    commitFrameNumber = integer(values.commit, 1, Number.MAX_SAFE_INTEGER);
    port = integer(values.port, 0, 65535);
    if (values.open && values['no-open']) throw new Error();
    if (['inspect', 'export'].includes(command) && (!values.database || !values.wal)) throw new Error();
    if (command === 'export' && !values.output) throw new Error();
  } catch {
    stderr.write('Invalid command or arguments.\n' + usage);
    return 2;
  }

  try {
    checkCancelled(signal);
    if (command === 'demo' || command === 'serve') {
      const browser = command === 'demo' ? !values['no-open'] : Boolean(values.open);
      const { opened } = await serve({
        port, demo: command === 'demo', browser, signal,
        onListening: url => stdout.write('Workbench  ' + url + '\n'),
      });
      if (browser && !opened) stderr.write('Browser launch unavailable. Open the workbench URL above.\n');
      return 0;
    }

    const { readDatabaseHeader, scanWal, planExport, emitSnapshot } = modules ?? await bindModules();
    return await withSources(values, signal, async sources => {
      const databaseHeader = await readDatabaseHeader(sources.database, { signal });
      const scan = await scanWal(sources.wal, { pageSize: databaseHeader.pageSize, signal });
      const attestation = values.attest ? { stableMatchedPair: true } : null;
      const decisionRequested = command === 'export' || commitFrameNumber !== undefined || attestation;
      const historical = scan.commits.some(commit => commit.frameNumber === commitFrameNumber) &&
        scan.commits.at(-1).frameNumber !== commitFrameNumber;
      const records = attestation && historical ? trustedCaptures ?? [(await readDemoRecord()).manifest] : [];
      const manifest = await verifiedManifest(records, sources, signal);
      const plan = decisionRequested ? await planExport(databaseHeader, scan, { commitFrameNumber, attestation, manifest, signal }) : null;
      checkCancelled(signal);
      if (command === 'export') {
        if (plan.status !== 'ready') {
          stderr.write(formatDiagnostic(plan.diagnostic) + '\n');
          return 1;
        }
        const result = await publish(values.output, plan, sources, emitSnapshot, signal);
        stdout.write(values.json ? JSON.stringify(result) + '\n' :
          'Exported ' + result.pagesWritten + ' pages · ' + result.bytesWritten + ' bytes\nSHA-256  ' + result.sha256 + '\n');
        return 0;
      }
      const selected = plan ? plan.commit : scan.commits.at(-1) ?? null;
      const evidence = plan?.evidence ?? { level: 'structural', attestation: null, manifest: null };
      if (values.json) {
        stdout.write(JSON.stringify({ version: 1, databaseHeader, scan, plan, selectedCommit: selected,
          evidence, firstRejectedRange: scan.diagnostic?.span ?? null }) + '\n');
      } else {
        stdout.write([
          'WAL status  ' + scan.status,
          'Selected commit  ' + (selected ? 'frame ' + selected.frameNumber + ' · ' + selected.databaseSize + ' pages' : 'none'),
          'Evidence  ' + evidence.level + (evidence.attestation ? ' · operator attests stable, matched pair' : ''),
          'First rejected byte range  ' + (scan.diagnostic ? formatDiagnostic(scan.diagnostic) : 'none'),
          ...(!selected ? ['Base inspection  ' + databaseHeader.pageCount + ' pages · ' + databaseHeader.pageSize + ' bytes/page'] : []),
          ...(plan?.diagnostic ? ['Export decision  ' + formatDiagnostic(plan.diagnostic)] : []),
        ].join('\n') + '\n');
      }
      return 0;
    });
  } catch (error) {
    if (signal?.aborted) error = new DiagnosticError('CANCELLED', null);
    const message = error instanceof DiagnosticError ? formatDiagnostic(error) :
      error?.code === 'EEXIST' ? 'Output destination already exists.' : 'Operation failed.';
    stderr.write(message + '\n');
    return 1;
  }
}

export async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
}

if (import.meta.main) await main();
