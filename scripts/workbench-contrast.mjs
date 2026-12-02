import { readFile } from 'node:fs/promises';

const css = await readFile(new URL('../src/node/workbench/styles.css', import.meta.url), 'utf8');
const palette = new Map([...css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/gi)]
  .map(([, name, color]) => [name, color]));

function luminance(color) {
  const channels = (palette.get(color) ?? color).slice(1).match(/../g).map(hex => {
    const s = Number.parseInt(hex, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

for (const [label, foreground, background, minimum] of [
  ['Muted copy on panel', 'muted', 'panel', 4.5],
  ['Muted copy on raised surface', 'muted', 'raised', 4.5],
  ['Light text on panel', 'text', 'panel', 4.5],
  ['Idle label', 'blue', '#1c2a43', 4.5],
  ['Commit label', 'mint', '#1b3434', 4.5],
  ['Pending label', 'amber', '#382c23', 4.5],
  ['Rejected label', 'red', '#39202b', 4.5],
  ['Analyze button text', '#10241f', 'mint', 4.5],
  ['Focus outline against raised surface', 'blue', 'raised', 3],
  ['Input border against input fill', 'control-line', 'input', 3],
  ['Input border against panel', 'control-line', 'panel', 3],
]) {
  const colors = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  const ratio = (colors[0] + 0.05) / (colors[1] + 0.05);
  console.log(label + ' | ' + ratio.toFixed(2) + ':1 | ' + (ratio >= minimum ? 'pass' : 'below target'));
}
