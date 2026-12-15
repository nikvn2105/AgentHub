import fs from 'node:fs';
import path from 'node:path';

function canonicalizePath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }

  // Walk up to nearest existing ancestor so symlinks in parent directories are still resolved
  const suffixSegments: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    suffixSegments.unshift(path.basename(cursor));
    cursor = parent;
    if (fs.existsSync(cursor)) {
      const realAncestor = fs.realpathSync(cursor);
      return path.join(realAncestor, ...suffixSegments);
    }
  }
}

function isContainedInRoot(
  candidateRealPath: string,
  rootRealPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate =
    platform === 'win32' ? candidateRealPath.toLowerCase() : candidateRealPath;
  const normRoot = platform === 'win32' ? rootRealPath.toLowerCase() : rootRealPath;

  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

export function validateWorkspaceRepoPath(
  candidatePath: string,
  allowedWorkspaceRoots: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = candidatePath.trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Đường dẫn repoPath không hợp lệ.');
  }

  // Explicitly block any ".." traversal segments before path normalization
  const rawSegments = raw.split(/[\\/]/);
  if (rawSegments.includes('..')) {
    throw new Error('Đường dẫn repoPath bị từ chối: không được chứa ".." (path traversal).');
  }

  const validRoots = (allowedWorkspaceRoots ?? [])
    .map((r) => r.trim())
    .filter((r) => r.length > 0);

  if (validRoots.length === 0) {
    throw new Error(
      'Chưa cấu hình settings.allowedWorkspaceRoots. Vui lòng thêm ít nhất một thư mục gốc hợp lệ trong Cài đặt.',
    );
  }

  const realCandidate = canonicalizePath(raw);

  for (const root of validRoots) {
    const realRoot = canonicalizePath(root);
    if (isContainedInRoot(realCandidate, realRoot, platform)) {
      return realCandidate;
    }
  }

  throw new Error(
    `Đường dẫn repoPath "${raw}" nằm ngoài danh sách allowedWorkspaceRoots được phép.`,
  );
}
