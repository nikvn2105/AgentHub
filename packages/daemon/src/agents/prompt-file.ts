import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIRECTORY_PREFIX = 'agenthub-prompt-';

export function createPromptDirectory(): string {
  return fs.mkdtempSync(path.resolve(os.tmpdir(), DIRECTORY_PREFIX));
}

export function removePromptDirectory(directory: string): void {
  // Recovery reads this path from persisted metadata. Only remove directories
  // shaped like the ones created above in the daemon's own temp directory.
  const absolute = path.resolve(directory);
  if (path.dirname(absolute) !== path.resolve(os.tmpdir()) ||
      !/^agenthub-prompt-[a-z\d]{6}$/i.test(path.basename(absolute))) {
    throw new Error('Thư mục file prompt nằm ngoài thư mục tạm của AgentHub.');
  }
  fs.rmSync(absolute, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
