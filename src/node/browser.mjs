import { spawn } from 'node:child_process';

export function openBrowser(url) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => {
      child.unref();
      resolve(false);
    }, 2000);
    function done(result) {
      clearTimeout(timer);
      resolve(result);
    }
    child.once('error', () => done(false));
    child.once('exit', code => done(code === 0));
  });
}
