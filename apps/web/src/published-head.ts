import type { VersionInfo, VersionModel } from '@dowel/api';
import {
  detectPublishedPartitionChange,
  type Model,
  type PublishedPartitionChange,
  type Table,
} from '@dowel/core';
import { useQuery } from '@tanstack/react-query';

import { api } from './api.ts';

export type { PublishedPartitionChange };

/** 从项目版本列表中找出当前活跃主链链头版本 ID（排除已作废版本；无活跃版本返回 null） */
export const activePublishedHeadVersionId = (
  versions: readonly Pick<VersionInfo, 'id' | 'number' | 'latest' | 'retiredAt'>[] | undefined,
): string | null => {
  if (!versions?.length) return null;
  const latestActive = versions.find((v) => v.latest && v.retiredAt === null);
  if (latestActive) return latestActive.id;
  let best: Pick<VersionInfo, 'id' | 'number'> | null = null;
  for (const v of versions) {
    if (v.retiredAt !== null) continue;
    if (!best || v.number > best.number) best = v;
  }
  return best?.id ?? null;
};

/** 共享查询：拉取项目版本列表及当前活跃已发布链头版本的不可变模型（SequenceInspector / TableInspector 共用同一缓存） */
export const usePublishedHeadModel = (pid: string, loadModel = true) => {
  const versions = useQuery({
    queryKey: ['versions', pid],
    queryFn: () => api<VersionInfo[]>('GET', `/api/projects/${pid}/versions`),
    refetchOnMount: false,
  });
  const activeHeadVersionId = activePublishedHeadVersionId(versions.data);
  const publishedHead = useQuery({
    queryKey: ['version-model', pid, activeHeadVersionId],
    queryFn: () =>
      api<VersionModel<Model>>('GET', `/api/projects/${pid}/versions/${activeHeadVersionId}/model`),
    enabled: loadModel && activeHeadVersionId !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const publishedHeadModel =
    loadModel && activeHeadVersionId !== null ? (publishedHead.data?.model ?? null) : null;

  return { versions, activeHeadVersionId, publishedHead, publishedHeadModel };
};

/**
 * 相对当前活跃已发布链头版本模型，判断 PG 表的分区策略或分区键是否发生了 PG 无法原地执行的变更（复用 @dowel/core 共享判定）。
 */
export const publishedPartitionKeyChange = (
  publishedHeadModel: Model | null | undefined,
  currentModel: Model,
  currentTable: Table,
): PublishedPartitionChange | null =>
  detectPublishedPartitionChange(publishedHeadModel, currentModel, currentTable.id);

/** 便捷判断：已发布表的分区策略或分区键是否已相对当前活跃已发布链头发生变更 */
export const isPublishedPartitionKeyChanged = (
  publishedHeadModel: Model | null | undefined,
  currentModel: Model,
  currentTable: Table,
): boolean => publishedPartitionKeyChange(publishedHeadModel, currentModel, currentTable) !== null;
