// PostgreSQL 序列数据类型范围、大整数解析与有效边界计算（编辑裁剪与规划校验共用唯一事实源）。
import type { SequenceOptions } from '../ir.ts';

export const PG_SEQ_TYPE_LIMITS: Readonly<Record<SequenceOptions['type'], readonly [bigint, bigint]>> = {
  smallint: [-32768n, 32767n],
  integer: [-2147483648n, 2147483647n],
  bigint: [-9223372036854775808n, 9223372036854775807n],
};

export const PG_SEQ_TYPE_RANK: Readonly<Record<SequenceOptions['type'], number>> = {
  smallint: 1,
  integer: 2,
  bigint: 3,
};

/** 严格解析十进制整数字符串为 BigInt（拒绝空串、十六进制等非十进制字面量） */
export const parsePgSeqBigInt = (s: string | null): bigint | null => {
  if (s === null) return null;
  const trimmed = s.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
};

export const isPgDescSeq = (o: Pick<SequenceOptions, 'increment'>): boolean => {
  const inc = parsePgSeqBigInt(o.increment);
  return inc !== null ? inc < 0n : o.increment.trim().startsWith('-');
};

export const pgSeqEffectiveBounds = (
  o: SequenceOptions,
): { effMin: bigint; effMax: bigint; effStart: bigint; typeMin: bigint; typeMax: bigint } | null => {
  const [typeMin, typeMax] = PG_SEQ_TYPE_LIMITS[o.type];
  const desc = isPgDescSeq(o);
  const effMin = o.min === null ? (desc ? typeMin : 1n) : parsePgSeqBigInt(o.min);
  const effMax = o.max === null ? (desc ? -1n : typeMax) : parsePgSeqBigInt(o.max);
  if (effMin === null || effMax === null) return null;
  const effStart = o.start === null ? (desc ? effMax : effMin) : parsePgSeqBigInt(o.start);
  if (effStart === null) return null;
  return { effMin, effMax, effStart, typeMin, typeMax };
};
