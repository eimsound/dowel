// 最近访问项目按用户隔离存储单测：确保同浏览器切换账号不泄露上一用户的项目与组名。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  clearRecentProjects,
  getRecentProjects,
  type RecentProject,
  recordRecentProject,
} from '../src/recent-projects.ts';

const makeStorage = () => {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };
};

describe('recent-projects 按用户隔离存储', () => {
  let backing: ReturnType<typeof makeStorage>;

  beforeEach(() => {
    backing = makeStorage();
    vi.stubGlobal('localStorage', backing.storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('不同用户的最近项目彼此隔离，且不读取旧版未分用户键', () => {
    const secret: RecentProject = {
      owner: 'finance',
      slug: 'payroll',
      name: '薪酬系统',
      groupName: '财务组',
      pid: 'p-secret',
    };
    backing.store.set('dowel.recentProjects', JSON.stringify([secret]));

    expect(getRecentProjects('user-a')).toEqual([]);
    recordRecentProject('user-a', secret);
    expect(getRecentProjects('user-a')).toEqual([secret]);
    expect(getRecentProjects('user-b')).toEqual([]);
  });

  test('按 pid / owner+slug 去重并截断最多 6 条', () => {
    for (let i = 1; i <= 7; i++) {
      recordRecentProject('user-a', {
        owner: 'team',
        slug: `p${i}`,
        name: `项目 ${i}`,
        groupName: '研发组',
        pid: `pid-${i}`,
      });
    }
    const list = getRecentProjects('user-a');
    expect(list).toHaveLength(6);
    expect(list[0]?.slug).toBe('p7');
    expect(list[5]?.slug).toBe('p2');

    // 重新访问已有项目时移到最前并更新名称
    recordRecentProject('user-a', {
      owner: 'team',
      slug: 'p3-renamed',
      name: '项目 3 新名',
      groupName: '研发组',
      pid: 'pid-3',
    });
    const updated = getRecentProjects('user-a');
    expect(updated).toHaveLength(6);
    expect(updated[0]).toMatchObject({ pid: 'pid-3', slug: 'p3-renamed', name: '项目 3 新名' });
    expect(updated.filter((p) => p.pid === 'pid-3')).toHaveLength(1);
  });

  test('clearRecentProjects 清理当前用户与旧版键，不影响其他用户', () => {
    const itemA: RecentProject = { owner: 'g1', slug: 'a', name: 'A', groupName: 'G1', pid: '1' };
    const itemB: RecentProject = { owner: 'g2', slug: 'b', name: 'B', groupName: 'G2', pid: '2' };
    backing.store.set('dowel.recentProjects', JSON.stringify([itemA]));
    recordRecentProject('user-a', itemA);
    recordRecentProject('user-b', itemB);

    clearRecentProjects('user-a');
    expect(getRecentProjects('user-a')).toEqual([]);
    expect(backing.store.has('dowel.recentProjects')).toBe(false);
    expect(getRecentProjects('user-b')).toEqual([itemB]);
  });
});
