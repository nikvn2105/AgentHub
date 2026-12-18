import { AgentHubDatabase } from '../db/database.js';
import { removePromptDirectory } from './prompt-file.js';
import { readProcessIdentity } from './process-identity.js';
import { terminateProcessTree } from './process-tree.js';

export async function recoverInterruptedTasks(db: AgentHubDatabase): Promise<void> {
  for (const task of db.listActiveTasks()) {
    const queued = task.status === 'queued';
    let message = queued
      ? 'Daemon đã khởi động lại khi task đang chờ quota reset.'
      : 'Daemon đã khởi động lại khi task đang thực thi.';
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
    task.status = queued ? 'failed' : 'interrupted';
    task.updatedAt = now;
    task.completedAt = now;
    db.upsertTask(task);
    db.appendTaskLog(task.id, 'system', message, now);
    if (queued) {
      const chatMessage = db.getChatMessage(`chat_task_${task.id}`);
      if (chatMessage) db.addChatMessage({ ...chatMessage, content: `[Thất bại] **${task.title}**\n\n${message}` });
    }
  }
}
