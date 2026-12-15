import { AgentHubDatabase } from '../db/database.js';
import { removePromptDirectory } from './prompt-file.js';
import { readProcessIdentity } from './process-identity.js';
import { terminateProcessTree } from './process-tree.js';

export async function recoverInterruptedTasks(db: AgentHubDatabase): Promise<void> {
  for (const task of db.listActiveTasks()) {
    let message = 'Daemon đã khởi động lại khi task đang thực thi.';
    const saved = task.process;
    if (saved?.identity) {
      if (await readProcessIdentity(saved.pid) === saved.identity) {
        try {
          await terminateProcessTree(saved.pid);
          message += ` Đã gửi lệnh dừng cây tiến trình cho PID ${saved.pid}.`;
        } catch {
          message += ` Không thể dừng cây tiến trình của PID ${saved.pid}.`;
        }
      } else {
        message += ` PID ${saved.pid} đã thoát hoặc không thể xác minh danh tính.`;
      }
    } else if (saved) {
      message += ` Thiếu thông tin xác minh cho PID ${saved.pid}.`;
    }

    if (saved?.promptDirectory) {
      try {
        removePromptDirectory(saved.promptDirectory);
        delete saved.promptDirectory;
      } catch {
        message += ' Không thể xóa file prompt tạm.';
      }
    }

    const now = new Date().toISOString();
    task.status = 'interrupted';
    task.updatedAt = now;
    task.completedAt = now;
    task.logs.push({ timestamp: now, stream: 'system', text: message });
    db.upsertTask(task);
  }
}
