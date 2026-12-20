// PostgreSQL 多级声明式分区编辑纯逻辑：边界草稿解析/校验与可挂载候选表筛选（与 edit.ts attachPartition 严格对齐）。
import {
  all,
  childrenOf,
  columnsOf,
  deepEqual,
  effectiveColumnsOf,
  formatPartitionBound,
  type Model,
  type ModelIndex,
  parsePartitionBound,
  partitionDescendants,
  type PartitionSpec,
  requiredUniquePartitionKeys,
  type Table,
  validatePartitionBoundCode,
  withModelIndex,
} from '@dowel/core';

export interface BoundDraft {
  isDefault: boolean;
  from: string[];
  to: string[];
  list: string;
  modulus: string;
  remainder: string;
}

export interface KeyDraft {
  mode: 'column' | 'expr';
  column: string;
  expr: string;
  collation: string;
  opclass: string;
}

export const initBoundDraft = (spec: PartitionSpec, existing?: string): BoundDraft => {
  const k = Math.max(1, spec.keys.length);
  const base: BoundDraft = {
    isDefault: false,
    from: Array.from({ length: k }, () => ''),
    to: Array.from({ length: k }, () => ''),
    list: '',
    modulus: '4',
    remainder: '0',
  };
  if (!existing) return base;
  const parsed = parsePartitionBound(existing);
  if (!parsed) return base;
  if (parsed.kind === 'default') return { ...base, isDefault: true };
  if (parsed.kind === 'range') {
    return {
      ...base,
      from: Array.from({ length: k }, (_, i) => parsed.from[i] ?? ''),
      to: Array.from({ length: k }, (_, i) => parsed.to[i] ?? ''),
    };
  }
  if (parsed.kind === 'list') return { ...base, list: parsed.values.join(', ') };
  return { ...base, modulus: String(parsed.modulus), remainder: String(parsed.remainder) };
};

export const evaluateBoundDraft = (
  spec: PartitionSpec,
  draft: BoundDraft,
): { bound: string; errorKey: string | null; errorParams?: Record<string, string | number> } => {
  if (draft.isDefault && spec.strategy !== 'hash') {
    return { bound: formatPartitionBound({ kind: 'default' }), errorKey: null };
  }
  let bound = '';
  if (spec.strategy === 'range') {
    const from = draft.from.map((s) => s.trim());
    const to = draft.to.map((s) => s.trim());
    if (from.some((v) => !v) || to.some((v) => !v)) return { bound: '', errorKey: null };
    bound = formatPartitionBound({ kind: 'range', from, to });
  } else if (spec.strategy === 'list') {
    const raw = draft.list.trim();
    if (!raw) return { bound: '', errorKey: null };
    bound = `FOR VALUES IN (${raw})`;
  } else {
    const modText = draft.modulus.trim();
    const remText = draft.remainder.trim();
    if (!modText || !remText) return { bound: '', errorKey: null };
    if (!/^\d+$/.test(modText) || !/^\d+$/.test(remText)) {
      return { bound: '', errorKey: 'part.boundErr.hash_integer' };
    }
    const modulus = Number(modText);
    const remainder = Number(remText);
    if (!Number.isSafeInteger(modulus) || !Number.isSafeInteger(remainder)) {
      return { bound: '', errorKey: 'part.boundErr.hash_integer' };
    }
    bound = formatPartitionBound({ kind: 'hash', modulus, remainder });
  }
  const err = validatePartitionBoundCode(spec.strategy, bound, spec.keys.length);
  if (!err) return { bound, errorKey: null };
  const { code, ...params } = err;
  return { bound, errorKey: `part.boundErr.${code}`, errorParams: params };
};

/**
 * 筛选可挂载为 `parent` 子分区的独立表（普通表或兼容的独立分区表）：
 * 排除自身与任意祖先、已有父分区的表、被外部外键引用的表、带 IDENTITY/归属序列的表，
 * 并校验列定义、主键、CHECK/下传约束名以及祖先唯一键与下级分区键的兼容性（与 edit.ts attachPartition 严格一致）。
 */
export const compatibleAttachTables = (model: Model, parent: Table, index?: ModelIndex): Table[] => {
  const compute = (): Table[] => {
    const rootCols = effectiveColumnsOf(model, parent.id);
    const ancestors: Table[] = [];
    const ancestorIds = new Set<string>();
    for (let cur: Table | undefined = parent; cur && !ancestorIds.has(cur.id);) {
      ancestorIds.add(cur.id);
      ancestors.push(cur);
      cur = cur.partitionOf ? (model.objects[cur.partitionOf.parent] as Table | undefined) : undefined;
    }

    const ancPks = all(model, 'primaryKey').filter((k) => ancestorIds.has(k.parent));
    const ancUniques = all(model, 'unique').filter((u) => ancestorIds.has(u.parent));
    const ancChecks = all(model, 'check').filter((k) => ancestorIds.has(k.parent));
    const ancFks = all(model, 'foreignKey').filter((f) => ancestorIds.has(f.parent));
    const ancPropagatedConNames = new Set<string>();
    for (const ak of ancChecks) ancPropagatedConNames.add(ak.name);
    for (const af of ancFks) ancPropagatedConNames.add(af.name);
    for (const rc of rootCols) {
      if (rc.notNull && rc.notNullName) ancPropagatedConNames.add(rc.notNullName);
    }

    const referencedByExternalFk = new Set(
      all(model, 'foreignKey')
        .filter((fk) => fk.refTable !== fk.parent)
        .map((fk) => fk.refTable),
    );
    const ownedColIds = new Set(
      all(model, 'sequence')
        .map((s) => s.ownedBy)
        .filter((x): x is string => x !== null),
    );

    return all(model, 'table').filter((cand) => {
      if (cand.partitionOf !== null || ancestorIds.has(cand.id)) return false;
      if (referencedByExternalFk.has(cand.id)) return false;
      const cols = columnsOf(model, cand.id);
      if (cols.length !== rootCols.length) return false;
      if (cols.some((c) => c.identity !== null || ownedColIds.has(c.id))) return false;

      const colMap = new Map<string, string>();
      for (const rc of rootCols) {
        const cc = cols.find((x) => x.name === rc.name);
        if (!cc) return false;
        if (
          cc.type !== rc.type ||
          cc.typeRef !== rc.typeRef ||
          cc.collation !== rc.collation ||
          cc.notNull !== rc.notNull ||
          !deepEqual(cc.generated, rc.generated) ||
          !deepEqual(cc.default, rc.default)
        ) {
          return false;
        }
        colMap.set(cc.id, rc.id);
      }

      const mapCol = (c: string) => colMap.get(c) ?? c;
      const descendants = partitionDescendants(model, cand.id);
      const subtree = [cand, ...descendants];
      const subtreeIds = new Set(subtree.map((s) => s.id));

      const candPk = childrenOf(model, cand.id, 'primaryKey')[0];
      if (candPk && ancPks.length > 0) {
        const mapped = candPk.columns.map(mapCol);
        if (!ancPks.some((pk) => deepEqual(pk.columns, mapped))) return false;
      }
      if (ancPks.length > 0) {
        for (const desc of descendants) {
          if (childrenOf(model, desc.id, 'primaryKey').length > 0) return false;
        }
      }

      const absorbedIds = new Set<string>();
      if (candPk && ancPks.length > 0) absorbedIds.add(candPk.id);
      for (const u of childrenOf(model, cand.id, 'unique')) {
        const mappedCols = u.columns.map(mapCol);
        if (
          ancUniques.some(
            (au) =>
              Boolean(au.nullsNotDistinct) === Boolean(u.nullsNotDistinct) &&
              deepEqual(au.columns, mappedCols),
          )
        ) {
          absorbedIds.add(u.id);
        }
      }
      for (const sub of subtree) {
        for (const ck of childrenOf(model, sub.id, 'check')) {
          if (!ck.noInherit && ancChecks.some((ak) => ak.name === ck.name && ak.expr === ck.expr)) {
            absorbedIds.add(ck.id);
          }
        }
      }
      for (const fk of childrenOf(model, cand.id, 'foreignKey')) {
        const mappedCols = fk.columns.map(mapCol);
        const mappedRefCols = subtreeIds.has(fk.refTable) ? fk.refColumns.map(mapCol) : fk.refColumns;
        if (
          ancFks.some(
            (af) =>
              deepEqual(af.columns, mappedCols) &&
              af.refTable === fk.refTable &&
              deepEqual(af.refColumns, mappedRefCols) &&
              af.onDelete === fk.onDelete &&
              af.onUpdate === fk.onUpdate &&
              af.match === fk.match &&
              Boolean(af.deferrable) === Boolean(fk.deferrable) &&
              Boolean(af.initiallyDeferred) === Boolean(fk.initiallyDeferred),
          )
        ) {
          absorbedIds.add(fk.id);
        }
      }

      for (const sub of subtree) {
        for (const ck of childrenOf(model, sub.id, 'check')) {
          if (absorbedIds.has(ck.id)) continue;
          if (ancChecks.some((ak) => ak.name === ck.name) || ancPropagatedConNames.has(ck.name)) {
            return false;
          }
        }
        for (const k of [
          ...childrenOf(model, sub.id, 'primaryKey'),
          ...childrenOf(model, sub.id, 'unique'),
          ...childrenOf(model, sub.id, 'foreignKey'),
        ]) {
          if (absorbedIds.has(k.id)) continue;
          if (ancPropagatedConNames.has(k.name)) return false;
        }
      }

      if (cand.partitionBy !== null) {
        const childReq = requiredUniquePartitionKeys(model, cand.id);
        const mappedChildCols = childReq.directCols.map(mapCol);
        for (const anc of ancestors) {
          const ancReq = requiredUniquePartitionKeys(model, anc.id);
          const hasExprKey = ancReq.hasExprKey || childReq.hasExprKey;
          const directCols = [...new Set([...ancReq.directCols, ...mappedChildCols])];
          for (const pk of childrenOf(model, anc.id, 'primaryKey')) {
            if (hasExprKey || directCols.some((c) => !pk.columns.includes(c))) return false;
          }
          for (const u of childrenOf(model, anc.id, 'unique')) {
            if (hasExprKey || directCols.some((c) => !u.columns.includes(c))) return false;
          }
          for (const x of childrenOf(model, anc.id, 'index')) {
            if (x.unique && (hasExprKey || directCols.some((c) => !x.elements.some((e) => e.column === c)))) {
              return false;
            }
          }
        }
      }

      return true;
    });
  };
  return index ? withModelIndex(model, compute, index) : compute();
};
