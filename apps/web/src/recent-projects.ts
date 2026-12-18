// 最近访问的项目：按 userId 隔离保存在 localStorage（dowel.recentProjects:<userId>），供全局侧边栏上下文切换器使用。
export interface RecentProject {
  owner: string;
  slug: string;
  name: string;
  groupName: string;
  pid?: string;
}

const LEGACY_KEY = 'dowel.recentProjects';
const MAX_RECENT = 6;

const storageKey = (userId: string): string => `${LEGACY_KEY}:${userId}`;

const isRecent = (x: unknown): x is RecentProject =>
  !!x &&
  typeof x === 'object' &&
  typeof (x as RecentProject).owner === 'string' &&
  typeof (x as RecentProject).slug === 'string' &&
  typeof (x as RecentProject).name === 'string' &&
  typeof (x as RecentProject).groupName === 'string';

export const getRecentProjects = (userId: string): RecentProject[] => {
  if (!userId) return [];
  try {
    const raw = localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isRecent).slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
};

export const recordRecentProject = (userId: string, item: RecentProject): void => {
  if (!userId) return;
  try {
    const current = getRecentProjects(userId);
    const next = [
      item,
      ...current.filter((p) =>
        item.pid && p.pid ? p.pid !== item.pid : !(p.owner === item.owner && p.slug === item.slug),
      ),
    ].slice(0, MAX_RECENT);
    localStorage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // 忽略存储受限或序列化异常
  }
};

/** 退出登录时清理当前用户的最近项目记录，并顺带移除旧版未分用户的键 */
export const clearRecentProjects = (userId?: string): void => {
  try {
    if (userId) localStorage.removeItem(storageKey(userId));
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // 忽略存储受限
  }
};
