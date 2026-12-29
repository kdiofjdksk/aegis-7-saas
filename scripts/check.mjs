import { readdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { extname, join, relative } from 'node:path';
import vm from 'node:vm';

const excludedDirectories = new Set(['.git', 'node_modules', 'data']);
const files = [];

async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!excludedDirectories.has(entry.name)) await collect(join(directory, entry.name));
    } else if (['.mjs', '.html'].includes(extname(entry.name))) {
      files.push(join(directory, entry.name));
    }
  }
}

await collect('.');
for (const file of files) {
  if (extname(file) === '.mjs') {
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (result.status !== 0) process.exitCode = result.status || 1;
    continue;
  }

  const html = await readFile(file, 'utf8');
  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
  let scriptIndex = 0;
  for (const [, attributes, source] of scripts) {
    if (/\bsrc\s*=/.test(attributes) || !source.trim()) continue;
    scriptIndex += 1;
    if (/\btype\s*=\s*["']module["']/i.test(attributes)) {
      const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
        input: source,
        stdio: ['pipe', 'inherit', 'inherit'],
        encoding: 'utf8'
      });
      if (result.status !== 0) process.exitCode = result.status || 1;
    } else {
      try {
        new vm.Script(source, { filename: `${relative('.', file)}#script-${scriptIndex}` });
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      }
    }
  }
}
