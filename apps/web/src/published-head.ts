import type { VersionInfo, VersionModel } from '@dowel/api';
import {
  columnsOf,
  formatPartitionBy,
  type Model,
  partitionKeyColumns,
  renameInExpr,
  resolvePartitionBy,
  rootTableId,
  type Table,
} from '@dowel/core';
import { useQuery } from '@tanstack/react-query';

import { api } from './api.ts';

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

export type PublishedPartitionChange = 'key_or_strategy_changed' | 'partitioning_toggled';

/** 同时将表达式里多处列名改写为新名（通过占位符避免 a <-> b 互换串写） */
const migratePgExprRenames = (expr: string, renames: readonly [string, string][]): string => {
  if (renames.length === 0) return expr;
  const placeholders = renames.map((_, i) => {
    let token = `__dowel_pk_ren_${i}__`;
    while (expr.includes(token)) token += '_';
    return token;
  });
  let out = expr;
  for (let i = 0; i < renames.length; i++) {
    out = renameInExpr(out, renames[i]![0], placeholders[i]!);
  }
  for (let i = 0; i < renames.length; i++) {
    out = renameInExpr(out, placeholders[i]!, renames[i]![1]);
  }
  return out;
};

/**
 * 相对当前活跃已发布链头版本模型，判断 PG 表的分区策略或分区键是否发生了 PG 无法原地执行的变更：
 * - 非 PG 方言、无活跃已发布版本（或尚在加载）、或表在已发布链头中不存在（未发布新表）时返回 null；
 * - 已发布表在普通表与分区表之间互转返回 `'partitioning_toggled'`；
 * - 已发布分区表的分区策略、分区键列/表达式、opclass 或 collation 变化返回 `'key_or_strategy_changed'`；
 * - 仅重命名分区键列（列 ID 不变，表达式中的列名同步改写）不误报。
 */
export const publishedPartitionKeyChange = (
  publishedHeadModel: Model | null | undefined,
  currentModel: Model,
  currentTable: Table,
): PublishedPartitionChange | null => {
  if (currentModel.dialect !== 'pg' || !publishedHeadModel) return null;
  const publishedTable = publishedHeadModel.objects[currentTable.id];
  if (!publishedTable || publishedTable.kind !== 'table') return null;

  if (publishedTable.partitionBy === null && currentTable.partitionBy === null) return null;
  if ((publishedTable.partitionBy === null) !== (currentTable.partitionBy === null)) {
    return 'partitioning_toggled';
  }

  const pubRoot = rootTableId(publishedHeadModel, publishedTable.id);
  const curRoot = rootTableId(currentModel, currentTable.id);
  const pubCols = columnsOf(publishedHeadModel, pubRoot);
  const curCols = columnsOf(currentModel, curRoot);
  const sameRoot = pubRoot === curRoot;

  // 收集从已发布根表列到当前根表列的重命名映射
  const renames: [string, string][] = [];
  if (sameRoot) {
    for (const pc of pubCols) {
      const cc = currentModel.objects[pc.id];
      if (cc?.kind === 'column' && cc.name !== pc.name) renames.push([pc.name, cc.name]);
    }
  }

  const pubSpec = resolvePartitionBy(publishedHeadModel, publishedTable);
  const curSpec = resolvePartitionBy(currentModel, currentTable);
  if (!pubSpec || !curSpec) {
    const pubSql = formatPartitionBy(publishedHeadModel, publishedTable) ?? '';
    const curSql = formatPartitionBy(currentModel, currentTable) ?? '';
    return migratePgExprRenames(pubSql, renames) === curSql ? null : 'key_or_strategy_changed';
  }

  if (pubSpec.strategy !== curSpec.strategy || pubSpec.keys.length !== curSpec.keys.length) {
    return 'key_or_strategy_changed';
  }

  const curColByName = !sameRoot ? new Map(curCols.map((c) => [c.name, c.id])) : null;
  for (let i = 0; i < curSpec.keys.length; i++) {
    const pk = pubSpec.keys[i]!;
    const ck = curSpec.keys[i]!;
    if (pk.opclass !== ck.opclass || pk.collation !== ck.collation) return 'key_or_strategy_changed';
    if ((pk.column === null) !== (ck.column === null)) return 'key_or_strategy_changed';
    if ((pk.expr === null) !== (ck.expr === null)) return 'key_or_strategy_changed';
    if (pk.column !== null && ck.column !== null) {
      if (sameRoot) {
        if (pk.column !== ck.column || currentModel.objects[pk.column]?.kind !== 'column') {
          return 'key_or_strategy_changed';
        }
      } else {
        const pubCol = publishedHeadModel.objects[pk.column];
        const mappedId = pubCol?.kind === 'column' ? curColByName?.get(pubCol.name) : undefined;
        if (!mappedId || mappedId !== ck.column) return 'key_or_strategy_changed';
      }
    }
    if (pk.expr !== null && ck.expr !== null) {
      if (migratePgExprRenames(pk.expr, renames) !== ck.expr) return 'key_or_strategy_changed';
    }
  }

  // 防绕过：同根表上表达式分区键引用的列 ID 必须仍然存活且集合一致（防止删列重建同名列）
  if (sameRoot) {
    const pubKeyCols = partitionKeyColumns(publishedHeadModel, publishedTable).all;
    const curKeyCols = new Set(partitionKeyColumns(currentModel, currentTable).all);
    if (pubKeyCols.some((cid) => !curKeyCols.has(cid)) || new Set(pubKeyCols).size !== curKeyCols.size) {
      return 'key_or_strategy_changed';
    }
  }

  return null;
};

/** 便捷判断：已发布表的分区策略或分区键是否已相对当前活跃已发布链头发生变更 */
export const isPublishedPartitionKeyChanged = (
  publishedHeadModel: Model | null | undefined,
  currentModel: Model,
  currentTable: Table,
): boolean => publishedPartitionKeyChange(publishedHeadModel, currentModel, currentTable) !== null;
