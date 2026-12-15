import { spawn, SpawnOptions } from 'node:child_process';
import crossSpawn from 'cross-spawn';
import fs from 'node:fs';
import path from 'node:path';

function isExecutable(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  if (process.platform !== 'win32') return name;

  const getEnv = (key: string) =>
    Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];
  const extensions = (getEnv('PATHEXT') || '.COM;.EXE;.BAT;.CMD')
    .split(';').map((ext) => ext.trim()).filter(Boolean);
  // npm also installs an extensionless POSIX shim. On Windows, try the
  // executable suffixes in PATHEXT order instead of that sibling file.
  const names = path.extname(name) ? [name] : extensions.map((ext) => name + ext);
  const dirs = /[\\/]/.test(name) || path.isAbsolute(name)
    ? [cwd]
    : (getEnv('PATH') ?? '').split(path.delimiter).filter(Boolean);

  for (const dir of dirs) {
    for (const candidate of names) {
      const file = path.resolve(cwd, dir.replace(/^"|"$/g, ''), candidate);
      if (isExecutable(file)) return file;
    }
  }

  throw new Error(`Không tìm thấy CLI "${name}" trong PATH/PATHEXT.`);
}

export function readNpmShimTarget(command: string): string | undefined {
  if (path.extname(command).toLowerCase() !== '.cmd') return;
  try {
    const shim = fs.readFileSync(command, 'utf8');
    // cmd-shim forwards %* to the Node entry point. Match its Node forms without
    // interpreting shell statements, variables in the target, or interpreter flags.
    const nodeShim = /SET "_prog=node"\r?$/im.test(shim);
    const nodeLine = /(?:"%_prog%"|"%~dp0[\\/]node\.exe"|"?node(?:\.exe)?"?)\s+"%(?:dp0%|~dp0)[\\/]([^"%\r\n]+\.[cm]?js)"\s+%\*\s*$/i;
    for (const line of shim.split(/\r?\n/)) {
      const modernLine = nodeShim && /(?:^| & )"%_prog%"\s/i.test(line);
      const legacyLine = /^\s*@?(?:"%~dp0[\\/]node\.exe"|"?node(?:\.exe)?"?)\s/i.test(line);
      if (!modernLine && !legacyLine) continue;
      const match = line.match(nodeLine);
      if (!match) continue;
      const target = path.resolve(path.dirname(command), match[1]);
      if (isExecutable(target)) return target;
    }
  } catch {
    // Fall back to cross-spawn when the shim cannot be interpreted.
  }
}

export function spawnExecutable(command: string, args: string[], options: SpawnOptions) {
  const executable = resolveExecutable(command, options.env, options.cwd?.toString());
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    const target = readNpmShimTarget(executable);
    if (target) return spawn(process.execPath, [target, ...args], options);
    return crossSpawn(executable, args, options);
  }
  return spawn(executable, args, options);
}
