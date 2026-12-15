import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const daemonDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(daemonDir, '../..');
const distDir = path.join(daemonDir, 'dist');
const binariesDir = path.join(repoRoot, 'packages', 'desktop', 'src-tauri', 'binaries');
const require = createRequire(import.meta.url);

function detectTargetTriple() {
  const explicit = process.env.AGENTHUB_TARGET_TRIPLE?.trim();
  if (explicit) return explicit;

  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const match = out.match(/^host:\s+(\S+)/m);
    if (match?.[1]) return match[1];
  } catch {
    // rustc not installed; fall back to Node platform/arch mapping
  }

  const key = `${process.platform}-${process.arch}`;
  const fallbacks = {
    'win32-x64': 'x86_64-pc-windows-msvc',
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin',
  };
  if (key in fallbacks) return fallbacks[key];
  throw new Error(`Không xác định được target triple cho ${key}. Đặt AGENTHUB_TARGET_TRIPLE thủ công.`);
}

async function main() {
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(binariesDir, { recursive: true });

  const bundlePath = path.join(distDir, 'daemon.cjs');
  await esbuild.build({
    entryPoints: [path.join(daemonDir, 'src', 'index.ts')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: false,
    logLevel: 'info',
  });

  const sqlWasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
  const blobPath = path.join(distDir, 'sea-prep.blob');
  const seaConfigPath = path.join(distDir, 'sea-config.json');

  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
        assets: {
          'sql-wasm.wasm': sqlWasmPath,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    stdio: 'inherit',
  });

  const triple = detectTargetTriple();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const outputBinary = path.join(binariesDir, `agenthub-daemon-${triple}${ext}`);
  fs.copyFileSync(process.execPath, outputBinary);

  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', outputBinary], { stdio: 'inherit' });
  }

  const postjectPkg = path.dirname(require.resolve('postject/package.json'));
  const postjectCli = path.join(postjectPkg, 'dist', 'cli.js');
  const postjectArgs = [
    postjectCli,
    outputBinary,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    '--overwrite',
  ];
  if (process.platform === 'darwin') {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }
  execFileSync(process.execPath, postjectArgs, { stdio: 'inherit' });

  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', outputBinary], { stdio: 'inherit' });
  } else if (process.platform !== 'win32') {
    fs.chmodSync(outputBinary, 0o755);
  }

  console.log(`[build-sidecar] Built ${outputBinary}`);
}

main().catch((err) => {
  console.error('[build-sidecar] Failed:', err);
  process.exit(1);
});
