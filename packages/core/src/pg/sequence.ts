// PostgreSQL 序列数据类型范围、大整数解析与有效边界计算（委托给 ../sequence.ts 唯一事实源）。
import type { SequenceOptions } from '../ir.ts';
import {
  isDescendingSequence,
  parseSequenceInt,
  resolveSequenceBounds,
  SEQUENCE_TYPE_LIMITS,
} from '../sequence.ts';

export const PG_SEQ_TYPE_LIMITS = SEQUENCE_TYPE_LIMITS;

export const PG_SEQ_TYPE_RANK: Readonly<Record<SequenceOptions['type'], number>> = {
  smallint: 1,
  integer: 2,
  bigint: 3,
};

/** 严格解析十进制整数字符串为 BigInt（拒绝空串、十六进制等非十进制字面量） */
export const parsePgSeqBigInt = (s: string | null): bigint | null =>
  s === null ? null : parseSequenceInt(s);

export const isPgDescSeq = (o: Pick<SequenceOptions, 'increment'>): boolean =>
  isDescendingSequence(o.increment);

export const pgSeqEffectiveBounds = (
  o: SequenceOptions,
): { effMin: bigint; effMax: bigint; effStart: bigint; typeMin: bigint; typeMax: bigint } | null => {
  const b = resolveSequenceBounds('pg', o);
  return b
    ? { effMin: b.min, effMax: b.max, effStart: b.start, typeMin: b.typeMin, typeMax: b.typeMax }
    : null;
};
