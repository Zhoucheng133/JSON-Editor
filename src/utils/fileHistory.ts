import type { DocFormat } from './json.ts';

/** 一条最近打开的文件记录 */
export interface RecentFile {
  path: string;
  name: string;
  openedAt: number;
  format: DocFormat;
}

const STORAGE_KEY = 'json-editor/recent-files';
const MAX_ENTRIES = 8;

function sanitize(list: unknown): RecentFile[] {
  if (!Array.isArray(list)) return [];
  return (list as RecentFile[])
    .filter(
      (item): item is RecentFile =>
        !!item && typeof item.path === 'string' && typeof item.name === 'string',
    )
    .slice(0, MAX_ENTRIES);
}

/** 从本地存储读取最近打开的文件列表（按打开时间倒序） */
export function loadRecentFiles(): RecentFile[] {
  try {
    return sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]'));
  } catch {
    return [];
  }
}

function saveRecentFiles(list: RecentFile[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_ENTRIES)));
  } catch {
    // 存储不可用时静默忽略
  }
}

/** 记录一次打开，按路径去重并置顶，返回最新列表 */
export function recordRecentFile(entry: RecentFile): RecentFile[] {
  const list = loadRecentFiles().filter((item) => item.path !== entry.path);
  list.unshift(entry);
  saveRecentFiles(list);
  return list.slice(0, MAX_ENTRIES);
}

/** 移除一条历史记录，返回最新列表 */
export function removeRecentFile(path: string): RecentFile[] {
  const list = loadRecentFiles().filter((item) => item.path !== path);
  saveRecentFiles(list);
  return list;
}

/** 清空全部历史记录 */
export function clearRecentFiles(): RecentFile[] {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 忽略
  }
  return [];
}