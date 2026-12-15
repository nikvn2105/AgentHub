const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

async function main() {
  const args = process.argv.slice(2);
  const fileIndex = args.indexOf('--file');
  let input = Buffer.alloc(0);
  if (fileIndex !== -1) {
    input = readFileSync(args[fileIndex + 1]);
  } else {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = Buffer.concat(chunks);
  }

  const result = {
    type: 'result',
    text: 'Tiếng Việt',
    sha256: createHash('sha256').update(input).digest('hex'),
    key: process.env.OPENAI_API_KEY ?? null,
    shim: process.env.AGENTHUB_FAKE_SHIM ?? null,
    args,
  };
  const stdout = Buffer.from('\x1b[32m' + JSON.stringify(result) + '\x1b[0m\r\n');
  const stderr = Buffer.from('\x1b[31mTiếng Việt\x1b[0m');
  const split = Buffer.from('ế')[0];
  const outOffset = stdout.indexOf(split) + 1;
  const errOffset = stderr.indexOf(split) + 1;
  process.stdout.write(stdout.subarray(0, outOffset));
  process.stderr.write(stderr.subarray(0, errOffset));
  await delay(70);
  process.stdout.write(stdout.subarray(outOffset));
  process.stderr.write(stderr.subarray(errOffset));

  if (args.includes('--hold')) {
    process.on('SIGTERM', () => {
      // Let the parent reap the child before exiting. The escalation case
      // ignores SIGTERM in the parent so the runner has to send SIGKILL.
      if (!args.includes('--ignore-term')) setTimeout(() => process.exit(0), 300);
    });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('spawn', () => process.stdout.write(JSON.stringify({ childPid: child.pid }) + '\n'));
    setInterval(() => {}, 1000);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
