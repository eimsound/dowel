// PostgreSQL / SQL Server 独立序列参数解析、规范化、静态校验、有效边界与迁移规划守门（唯一事实源）。
import type { Dialect, SequenceOptions } from './ir.ts';

/** 独立序列各整数类型允许的闭区间 [min, max] */
export const SEQUENCE_TYPE_LIMITS: Readonly<Record<SequenceOptions['type'], readonly [bigint, bigint]>> = {
  smallint: [-32768n, 32767n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-9223372036854775808n, 9223372036854775807n],
};

const SEQUENCE_INT64_MIN = -9223372036854775808n;
const SEQUENCE_INT64_MAX = 9223372036854775807n;
const SEQUENCE_MSSQL_CACHE_MAX = 2147483647n;

export type SequenceOptionField = 'type' | 'increment' | 'min' | 'max' | 'start' | 'cache';

export type SequenceOptionErrorCode =
  | 'dialect_unsupported'
  | 'invalid_int'
  | 'increment_zero'
  | 'increment_out_of_range'
  | 'increment_exceeds_span'
  | 'min_out_of_range'
  | 'max_out_of_range'
  | 'min_gte_max'
  | 'start_out_of_range'
  | 'cache_min_pg'
  | 'cache_min_mssql'
  | 'cache_max_pg'
  | 'cache_max_mssql';

export interface SequenceOptionError {
  field: SequenceOptionField;
  code: SequenceOptionErrorCode;
  message: string;
}

export interface SequenceBounds {
  min: bigint;
  max: bigint;
  start: bigint;
}

export interface ResolvedSequenceBounds extends SequenceBounds {
  typeMin: bigint;
  typeMax: bigint;
}

export type SequenceGuardCode =
  | 'mssql_type_change'
  | 'mssql_start_change'
  | 'bounds_exclude_origin_start'
  | 'pg_rollback_excludes_target_start';

export type SequenceGuardSeverity = 'blocked';

export interface SequenceGuardIssue {
  code: SequenceGuardCode;
  /** 命中项均会在迁移规划期抛出 PlanError 拦截（ADR 08 §3 / #173 / #217 / #224） */
  severity: SequenceGuardSeverity;
}

/** 严格解析十进制整数字面量（允许前导 +/- 与首尾空白），拒绝十六进制/浮点/科学计数法 */
export const parseSequenceInt = (raw: string): bigint | null => {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
};

/** 判断序列步长是否为降序（无法解析为整数时按前导 `-` 回退判断） */
export const isDescendingSequence = (increment: string): boolean => {
  const inc = parseSequenceInt(increment);
  return inc !== null ? inc < 0n : increment.trim().startsWith('-');
};

const normalizeRequiredInt = (raw: string): string => {
  const parsed = parseSequenceInt(raw);
  return parsed !== null ? parsed.toString() : raw.trim();
};

const normalizeOptionalInt = (raw: string | null): string | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = parseSequenceInt(trimmed);
  return parsed !== null ? parsed.toString() : trimmed;
};

/** 规范化序列参数中的整数字面量（去除首尾空白、前导 `+` 与冗余前导零） */
export const normalizeSequenceOptions = (options: SequenceOptions): SequenceOptions => ({
  type: options.type,
  increment: normalizeRequiredInt(options.increment),
  min: normalizeOptionalInt(options.min),
  max: normalizeOptionalInt(options.max),
  start: normalizeOptionalInt(options.start),
  cache: normalizeRequiredInt(options.cache),
  cycle: options.cycle,
});

/** 计算指定方言、整数类型与递增方向下的默认 [min, max] 边界 */
export const defaultSequenceMinMax = (
  dialect: 'pg' | 'mssql',
  type: SequenceOptions['type'],
  descending: boolean,
): readonly [bigint, bigint] => {
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[type];
  if (dialect === 'pg') {
    return descending ? [typeMin, -1n] : [1n, typeMax];
  }
  return [typeMin, typeMax];
};

/**
 * 按方言规则解析序列的原始有效边界（不做范围合法性拦截，供规划器夹紧与静态校验共用）；
 * 仅当显式填写的 min/max/start 无法解析为整数时返回 null。
 */
export const resolveSequenceBounds = (
  dialect: 'pg' | 'mssql',
  options: SequenceOptions,
): ResolvedSequenceBounds | null => {
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[options.type];
  const desc = isDescendingSequence(options.increment);
  const [defMin, defMax] = defaultSequenceMinMax(dialect, options.type, desc);
  const min = options.min === null ? defMin : parseSequenceInt(options.min);
  const max = options.max === null ? defMax : parseSequenceInt(options.max);
  if (min === null || max === null) return null;
  const start = options.start === null ? (desc ? max : min) : parseSequenceInt(options.start);
  if (start === null) return null;
  return { min, max, start, typeMin, typeMax };
};

/** 计算序列在指定方言下的合法有效边界 [min, max, start]；参数不合法或方言不支持时返回 null */
export const effectiveSequenceBounds = (
  dialect: Dialect,
  options: SequenceOptions,
): SequenceBounds | null => {
  if (dialect !== 'pg' && dialect !== 'mssql') return null;
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[options.type];
  const [incMin, incMax] = dialect === 'pg' ? [SEQUENCE_INT64_MIN, SEQUENCE_INT64_MAX] : [typeMin, typeMax];
  const inc = parseSequenceInt(options.increment);
  if (inc === null || inc === 0n || inc < incMin || inc > incMax) {
    return null;
  }

  const resolved = resolveSequenceBounds(dialect, options);
  if (!resolved) return null;
  if (
    resolved.min < typeMin ||
    resolved.min > typeMax ||
    resolved.max < typeMin ||
    resolved.max > typeMax ||
    resolved.min >= resolved.max ||
    resolved.start < resolved.min ||
    resolved.start > resolved.max
  ) {
    return null;
  }

  return { min: resolved.min, max: resolved.max, start: resolved.start };
};

/** 静态校验序列参数在目标方言下的合法性，返回所有字段级错误 */
export const validateSequenceOptions = (
  dialect: Dialect,
  options: SequenceOptions,
): SequenceOptionError[] => {
  if (dialect !== 'pg' && dialect !== 'mssql') {
    return [{ field: 'type', code: 'dialect_unsupported', message: '当前方言不支持独立序列' }];
  }

  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[options.type];
  const [incMin, incMax] = dialect === 'pg' ? [SEQUENCE_INT64_MIN, SEQUENCE_INT64_MAX] : [typeMin, typeMax];
  const errors: SequenceOptionError[] = [];

  const inc = parseSequenceInt(options.increment);
  let incValid = false;
  if (inc === null) {
    errors.push({ field: 'increment', code: 'invalid_int', message: '步长必须是合法整数' });
  } else if (inc === 0n) {
    errors.push({ field: 'increment', code: 'increment_zero', message: '步长不能为 0' });
  } else if (inc < incMin || inc > incMax) {
    const incRangeType = dialect === 'pg' ? 'bigint' : options.type;
    errors.push({
      field: 'increment',
      code: 'increment_out_of_range',
      message: `步长超出 ${incRangeType} 范围 [${incMin}, ${incMax}]`,
    });
  } else {
    incValid = true;
  }

  const desc = isDescendingSequence(options.increment);
  const [defMin, defMax] = defaultSequenceMinMax(dialect, options.type, desc);

  const parsedMin = options.min !== null ? parseSequenceInt(options.min) : null;
  let minInTypeRange = true;
  if (options.min !== null) {
    if (parsedMin === null) {
      minInTypeRange = false;
      errors.push({ field: 'min', code: 'invalid_int', message: '最小值必须是合法整数' });
    } else if (parsedMin < typeMin || parsedMin > typeMax) {
      minInTypeRange = false;
      errors.push({
        field: 'min',
        code: 'min_out_of_range',
        message: `最小值超出 ${options.type} 范围 [${typeMin}, ${typeMax}]`,
      });
    }
  }

  const parsedMax = options.max !== null ? parseSequenceInt(options.max) : null;
  let maxInTypeRange = true;
  if (options.max !== null) {
    if (parsedMax === null) {
      maxInTypeRange = false;
      errors.push({ field: 'max', code: 'invalid_int', message: '最大值必须是合法整数' });
    } else if (parsedMax < typeMin || parsedMax > typeMax) {
      maxInTypeRange = false;
      errors.push({
        field: 'max',
        code: 'max_out_of_range',
        message: `最大值超出 ${options.type} 范围 [${typeMin}, ${typeMax}]`,
      });
    }
  }

  let boundsValid = false;
  let effMin = defMin;
  let effMax = defMax;
  if (minInTypeRange && maxInTypeRange) {
    effMin = parsedMin ?? defMin;
    effMax = parsedMax ?? defMax;
    if (effMin >= effMax) {
      errors.push({
        field: options.min === null && options.max !== null ? 'max' : 'min',
        code: 'min_gte_max',
        message: `最小值 (${effMin}) 必须严格小于最大值 (${effMax})`,
      });
    } else {
      boundsValid = true;
    }
  }

  if (dialect === 'mssql' && incValid && inc !== null && boundsValid) {
    const absInc = inc < 0n ? -inc : inc;
    const span = effMax - effMin;
    if (absInc > span) {
      errors.push({
        field: 'increment',
        code: 'increment_exceeds_span',
        message: `步长绝对值 (${absInc}) 不能大于有效范围跨度 (${span})`,
      });
    }
  }

  if (options.start !== null) {
    const parsedStart = parseSequenceInt(options.start);
    if (parsedStart === null) {
      errors.push({ field: 'start', code: 'invalid_int', message: '起始值必须是合法整数' });
    } else {
      const [lo, hi] = boundsValid ? [effMin, effMax] : [typeMin, typeMax];
      if (parsedStart < lo || parsedStart > hi) {
        errors.push({
          field: 'start',
          code: 'start_out_of_range',
          message: `起始值 (${parsedStart}) 必须位于 [${lo}, ${hi}] 范围内`,
        });
      }
    }
  }

  const parsedCache = parseSequenceInt(options.cache);
  if (parsedCache === null) {
    errors.push({ field: 'cache', code: 'invalid_int', message: '缓存值必须是合法整数' });
  } else {
    const minCache = dialect === 'pg' ? 1n : 0n;
    const maxCache = dialect === 'mssql' ? SEQUENCE_MSSQL_CACHE_MAX : SEQUENCE_INT64_MAX;
    if (parsedCache < minCache) {
      errors.push({
        field: 'cache',
        code: dialect === 'pg' ? 'cache_min_pg' : 'cache_min_mssql',
        message: dialect === 'pg' ? 'PG 序列缓存值必须 >= 1' : 'MSSQL 序列缓存值必须 >= 0（0 表示 NO CACHE）',
      });
    } else if (parsedCache > maxCache) {
      errors.push({
        field: 'cache',
        code: dialect === 'mssql' ? 'cache_max_mssql' : 'cache_max_pg',
        message:
          dialect === 'mssql'
            ? `MSSQL 序列缓存值不能超过 ${SEQUENCE_MSSQL_CACHE_MAX}`
            : `PG 序列缓存值不能超过 ${SEQUENCE_INT64_MAX}`,
      });
    }
  }

  return errors;
};

/**
 * 分析已发布序列从 fromOptions 变更为 toOptions 时会在迁移规划期被 PlanError 拦截的变更
 * （对应 ADR 08 §3 / #173 / #217 / #224）：
 * - MSSQL 修改既有序列数据类型：ALTER SEQUENCE 不支持且绝不静默 DROP + CREATE，规划期直接拒绝（优先判定）
 * - 边界收紧排除原有效起始值（PG / MSSQL）：绝不静默发射 RESTART，规划期直接拒绝
 * - MSSQL 修改有效起始值（含显式改 start 或放宽边界/反转方向导致默认起点偏移）：绝不静默 RESTART，规划期直接拒绝
 * - PG 新有效起始值落入旧边界之外：回滚脚本（down）对称收紧将被规划期拒绝，须显式保留原起始值
 */
export const analyzeSequenceMigrationGuard = (
  dialect: Dialect,
  fromOptions: SequenceOptions,
  toOptions: SequenceOptions,
): SequenceGuardIssue[] => {
  if (dialect !== 'pg' && dialect !== 'mssql') return [];
  const issues: SequenceGuardIssue[] = [];

  if (dialect === 'mssql' && fromOptions.type !== toOptions.type) {
    issues.push({ code: 'mssql_type_change', severity: 'blocked' });
    return issues;
  }

  const fromBounds = effectiveSequenceBounds(dialect, fromOptions);
  const toBounds = effectiveSequenceBounds(dialect, toOptions);
  if (fromBounds && toBounds) {
    if (fromBounds.start < toBounds.min || fromBounds.start > toBounds.max) {
      issues.push({ code: 'bounds_exclude_origin_start', severity: 'blocked' });
    } else if (dialect === 'mssql' && fromBounds.start !== toBounds.start) {
      issues.push({ code: 'mssql_start_change', severity: 'blocked' });
    } else if (dialect === 'pg' && (toBounds.start < fromBounds.min || toBounds.start > fromBounds.max)) {
      issues.push({ code: 'pg_rollback_excludes_target_start', severity: 'blocked' });
    }
  }

  return issues;
};
