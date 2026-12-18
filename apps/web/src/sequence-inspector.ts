import type { VersionInfo } from '@dowel/api';
import {
  all,
  analyzeSequenceMigrationGuard,
  defaultSequenceMinMax,
  type Dialect,
  get,
  isDescendingSequence,
  type Model,
  parseSequenceInt,
  resolveSequenceBounds,
  SEQUENCE_TYPE_LIMITS,
  type Sequence,
  type SequenceGuardIssue,
  type SequenceOptionError,
  type SequenceOptionField,
  type SequenceOptions,
  validateSequenceOptions,
} from '@dowel/core';

export type SequenceTranslator = (key: string, params?: Record<string, string>) => string;

export interface SequenceOwnerOption {
  id: string;
  tableName: string;
  columnName: string;
  label: string;
}

/** 计算序列在当前方言、类型与步长方向下 min / max / start 留空时的默认值字符串 */
export const sequenceOptionPlaceholders = (
  dialect: Dialect,
  options: SequenceOptions,
): { min: string; max: string; start: string } => {
  if (dialect !== 'pg' && dialect !== 'mssql') {
    return { min: '', max: '', start: '' };
  }
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[options.type];
  const desc = isDescendingSequence(options.increment);
  const [defaultMin, defaultMax] = defaultSequenceMinMax(dialect, options.type, desc);

  const parsedMin = options.min !== null ? parseSequenceInt(options.min) : null;
  const parsedMax = options.max !== null ? parseSequenceInt(options.max) : null;
  const validMin =
    parsedMin !== null && parsedMin >= typeMin && parsedMin <= typeMax ? parsedMin : defaultMin;
  const validMax =
    parsedMax !== null && parsedMax >= typeMin && parsedMax <= typeMax ? parsedMax : defaultMax;
  const defaultStart = desc ? validMax : validMin;

  return {
    min: defaultMin.toString(),
    max: defaultMax.toString(),
    start: defaultStart.toString(),
  };
};

const pickValidationError = (
  dialect: Dialect,
  current: SequenceOptions,
  nextOptions: SequenceOptions,
  field: SequenceOptionField,
): SequenceOptionError | null => {
  const nextErrors = validateSequenceOptions(dialect, nextOptions);
  if (nextErrors.length === 0) return null;
  const prevErrors = validateSequenceOptions(dialect, current);
  return (
    nextErrors.find((e) => e.field === field) ??
    nextErrors.find((e) => !prevErrors.some((p) => p.field === e.field && p.code === e.code)) ??
    null
  );
};

/** 校验单个序列文本字段提交时的候选值（min/max/start 空串视为恢复默认 null） */
export const validateSequenceOptionField = (
  dialect: Dialect,
  current: SequenceOptions,
  field: Exclude<SequenceOptionField, 'type'>,
  rawTrimmed: string,
): { error: SequenceOptionError | null; nextOptions: SequenceOptions } => {
  const trimmed = rawTrimmed.trim();
  const nextOptions: SequenceOptions =
    field === 'increment' || field === 'cache'
      ? { ...current, [field]: trimmed }
      : { ...current, [field]: trimmed || null };
  return {
    error: pickValidationError(dialect, current, nextOptions, field),
    nextOptions,
  };
};

/** 校验切换序列整数类型是否与现有 increment / min / max / start 兼容 */
export const validateSequenceTypeChange = (
  dialect: Dialect,
  current: SequenceOptions,
  nextType: SequenceOptions['type'],
): SequenceOptionError | null =>
  pickValidationError(dialect, current, { ...current, type: nextType }, 'type');

/** 将底层序列参数错误转换为当前语言可读提示 */
export const formatSequenceOptionError = (
  error: SequenceOptionError,
  options: SequenceOptions,
  dialect: Dialect,
  t: SequenceTranslator,
): string => {
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[options.type];
  const range = {
    type: sequenceTypeLabel(options.type, dialect),
    min: typeMin.toString(),
    max: typeMax.toString(),
  };

  switch (error.code) {
    case 'dialect_unsupported':
      return t('insp.seqErr.dialectUnsupported');
    case 'invalid_int':
      return t('insp.seqErr.invalidInt');
    case 'increment_zero':
      return t('insp.seqErr.incrementZero');
    case 'increment_out_of_range': {
      if (dialect === 'pg') {
        const [bigMin, bigMax] = SEQUENCE_TYPE_LIMITS.bigint;
        return t('insp.seqErr.incrementOutOfRange', {
          type: 'bigint',
          min: bigMin.toString(),
          max: bigMax.toString(),
        });
      }
      return t('insp.seqErr.incrementOutOfRange', range);
    }
    case 'increment_exceeds_span': {
      const resolved = dialect === 'mssql' ? resolveSequenceBounds('mssql', options) : null;
      const span = resolved && resolved.max > resolved.min ? resolved.max - resolved.min : typeMax - typeMin;
      return t('insp.seqErr.incrementExceedsSpan', { span: span.toString() });
    }
    case 'min_out_of_range':
      return t('insp.seqErr.minOutOfRange', range);
    case 'max_out_of_range':
      return t('insp.seqErr.maxOutOfRange', range);
    case 'min_gte_max': {
      const defaults = sequenceOptionPlaceholders(dialect, options);
      const effMin =
        (options.min !== null ? parseSequenceInt(options.min)?.toString() : null) ?? defaults.min;
      const effMax =
        (options.max !== null ? parseSequenceInt(options.max)?.toString() : null) ?? defaults.max;
      return t('insp.seqErr.minGteMax', { min: effMin, max: effMax });
    }
    case 'start_out_of_range': {
      const defaults = sequenceOptionPlaceholders(dialect, options);
      const parsedMin = options.min !== null ? parseSequenceInt(options.min) : null;
      const parsedMax = options.max !== null ? parseSequenceInt(options.max) : null;
      const defMin = parseSequenceInt(defaults.min);
      const defMax = parseSequenceInt(defaults.max);
      const effMin = parsedMin !== null && parsedMin >= typeMin && parsedMin <= typeMax ? parsedMin : defMin;
      const effMax = parsedMax !== null && parsedMax >= typeMin && parsedMax <= typeMax ? parsedMax : defMax;
      const validEff = effMin !== null && effMax !== null && effMin < effMax;
      return t('insp.seqErr.startOutOfRange', {
        min: (validEff ? effMin : typeMin).toString(),
        max: (validEff ? effMax : typeMax).toString(),
      });
    }
    case 'cache_min_pg':
      return t('insp.seqErr.cacheMinPg');
    case 'cache_min_mssql':
      return t('insp.seqErr.cacheMinMssql');
    case 'cache_max_pg':
      return t('insp.seqErr.cacheMaxPg');
    case 'cache_max_mssql':
      return t('insp.seqErr.cacheMaxMssql');
  }
};

/** 展示层类型名（MSSQL 中 IR 的 integer 对应 SQL 的 int） */
export const sequenceTypeLabel = (type: SequenceOptions['type'], dialect: Dialect): string =>
  dialect === 'mssql' && type === 'integer' ? 'int' : type;

/** 枚举可作为序列归属列的同 schema 表列，按表名、列名排序 */
export const eligibleSequenceOwnerColumns = (
  model: Parameters<typeof all>[0],
  sequence: Sequence,
): SequenceOwnerOption[] => {
  const out: SequenceOwnerOption[] = [];
  for (const col of all(model, 'column')) {
    const table = get(model, col.parent, 'table');
    if (table.parent !== sequence.parent) continue;
    out.push({
      id: col.id,
      tableName: table.name,
      columnName: col.name,
      label: `${table.name}.${col.name}`,
    });
  }
  return out.sort(
    (a, b) => a.tableName.localeCompare(b.tableName) || a.columnName.localeCompare(b.columnName),
  );
};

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

/**
 * 相对当前活跃已发布链头版本模型，计算草稿序列在迁移规划期会被 PlanError 拦截的变更：
 * - 无活跃已发布版本（或尚在加载）时返回空数组；
 * - 序列在已发布链头中不存在（新建未发布序列）时返回空数组；
 * - 已存在于活跃链头时，直接以该不可变版本的序列选项作为基线对比当前草稿选项。
 */
export const sequenceMigrationGuardIssues = (
  dialect: Dialect,
  publishedHeadModel: Model | null | undefined,
  sequence: Sequence,
): SequenceGuardIssue[] => {
  const published = publishedHeadModel?.objects[sequence.id];
  if (!published || published.kind !== 'sequence') return [];
  return analyzeSequenceMigrationGuard(dialect, published.options, sequence.options);
};

/** 格式化已发布序列在迁移规划期会被拦截的守护横幅文案 */
export const formatSequenceGuardIssue = (issue: SequenceGuardIssue, t: SequenceTranslator): string => {
  switch (issue.code) {
    case 'mssql_type_change':
      return t('insp.seqGuard.mssqlTypeChange');
    case 'mssql_start_change':
      return t('insp.seqGuard.mssqlStartChange');
    case 'bounds_exclude_origin_start':
      return t('insp.seqGuard.boundsExcludeOriginStart');
    case 'pg_rollback_excludes_target_start':
      return t('insp.seqGuard.pgRollbackExcludesTargetStart');
  }
};
