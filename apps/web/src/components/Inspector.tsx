// 属性面板（DESIGN.md：属性面板）：编辑选中的表、枚举、序列；不透明对象只读显示 DDL。
// 输入框是“草稿”：获得焦点时记下所依据对象的版本，保存时一并提交——期间别人改过这些对象，保存会被拒绝（04-ir-design.md 2.3）。
import type { CanvasSection, PublishedTables } from '@dowel/api';
import {
  all,
  buildModelIndex,
  type Column,
  childrenOf,
  columnsOf,
  rootTableId,
  deepEqual,
  effectiveColumnsOf,
  type FkAction,
  formatPartitionBound,
  formatPartitionBy,
  getDialect,
  isMssqlIdentityEligibleType,
  isMssqlPkClustered,
  isMysqlAutoIncrementType,
  isMysqlUnsignedEligibleType,
  type Model,
  type ModelIndex,
  MYSQL_SAFE_IDENT_RE,
  mssqlChooseName,
  mssqlDefaultNameOf,
  mssqlNormalizeType,
  newId,
  normalizeType,
  parsePartitionBound,
  partitionKeyColumns,
  type PartitionKey,
  type PartitionSpec,
  type PartitionStrategy,
  resolvePartitionBy,
  type Sequence,
  type SequenceOptions,
  splitMysqlTypeModifiers,
  SQLITE_STRICT_TYPES,
  type Table,
  validatePartitionBoundCode,
  withModelIndex,
} from '@dowel/core';
import type { Versions } from '@dowel/sync';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Ellipsis,
  Eye,
  FileCode,
  Fingerprint,
  Focus,
  Folder,
  Hash,
  KeyRound,
  Layers,
  Link2,
  List,
  ListTree,
  MousePointerClick,
  Pencil,
  Plus,
  Puzzle,
  Table2,
  Trash2,
  Unlink,
} from 'lucide-react';
import { memo, type ReactNode, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../api.ts';
import { planMysqlNumericFlagToggle } from '../column-advanced.ts';
import { dialectUiSpec } from '../dialects.ts';
import {
  canClearGeneratedColumn,
  canEnableGeneratedColumn,
  canUseVirtualGenerated,
  generatedStoredLabelKey,
} from '../generated-column.ts';
import { showRowInferredDescription } from '../nullability.ts';
import {
  columnSerial,
  keepsSerialOnPlainInteger,
  PG_SERIAL_TYPE_OPTIONS,
  unwrapSerialLabel,
} from '../pg-serial.ts';
import { useProject } from '../project.tsx';
import { publishedPartitionKeyChange, usePublishedHeadModel } from '../published-head.ts';
import {
  availableSchemas,
  canMoveObjectToSchema,
  enumReferencingColumns,
  enumReferencingOpaques,
  schemaChildCounts,
  schemaDeleteBlockReason,
} from '../schema-objects.ts';
import { resolveTopLevelTableId } from '../sections.ts';
import {
  eligibleSequenceOwnerColumns,
  formatSequenceGuardIssue,
  formatSequenceOptionError,
  sequenceMigrationGuardIssues,
  sequenceOptionPlaceholders,
  type SequenceTranslator,
  sequenceTypeLabel,
  validateSequenceOptionField,
  validateSequenceTypeChange,
} from '../sequence-inspector.ts';
import type { Workspace } from '../workspace.ts';
import { isUntypedColumn, shortType, typeLabel } from './Canvas.tsx';
import {
  ColumnCollationEditor,
  ColumnDefaultEditor,
  PgIdentityOptionsEditor,
  PgNotNullNameEditor,
} from './ColumnAdvancedSection.tsx';
import {
  ColumnNotNullBadge,
  ColumnNotNullCheckbox,
  ColumnNotNullInferredHint,
} from './ColumnNullability.tsx';
import { EnumInspector } from './EnumInspector.tsx';
import { ExtensionInspector } from './ExtensionInspector.tsx';
import { Field, Labeled } from './InspectorField.tsx';
import { Modal } from './Modal.tsx';
import { SchemaInspector } from './SchemaInspector.tsx';
import { Banner, cx, Empty, IconButton, Menu, type MenuItem, Sql } from './ui.tsx';

/** 复制粘贴入口（ADR 0013 第 2 节）：由模型页提供；不传则不显示复制粘贴按钮 */
export interface ClipCtx {
  copyTables: (ids: string[]) => void;
  copyItems: (tableId: string, itemIds: string[]) => void;
  /** 把剪贴板里的列 / 约束 / 索引粘贴进当前表（只读成员不传） */
  pasteInto?: () => void;
}

type Ctx = { ws: Workspace; model: Model; readOnly: boolean; modelIndex?: ModelIndex; clip?: ClipCtx };

const Section = ({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) => (
  <section className="space-y-1.5 border-t border-border pt-3">
    <h3 className="section-title">
      {title}
      {count !== undefined && <span className="count">{count}</span>}
      <span className="ml-auto flex items-center gap-1">{action}</span>
    </h3>
    {children}
  </section>
);

/** 约束、索引列表的一行：图标 + 名字 + 定义 + 删除 */
const Row = ({
  icon,
  name,
  children,
  onDelete,
  deleteLabel,
  onCopy,
  copyLabel,
}: {
  icon: ReactNode;
  name: string;
  children: ReactNode;
  onDelete?: () => void;
  deleteLabel: string;
  onCopy?: () => void;
  copyLabel?: string;
}) => (
  <li className="group grid grid-cols-[16px_minmax(0,1fr)_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover">
    <span className="mt-0.5 text-text-3">{icon}</span>
    <div className="min-w-0">
      <div className="truncate font-mono text-sm">{name}</div>
      <div className="font-mono text-xs text-text-3">{children}</div>
    </div>
    {onCopy ? (
      <IconButton
        label={copyLabel ?? name}
        size="sm"
        className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        onClick={onCopy}
      >
        <Copy size={14} aria-hidden="true" />
      </IconButton>
    ) : (
      <span />
    )}
    {onDelete && (
      <IconButton
        label={deleteLabel}
        size="sm"
        className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        onClick={onDelete}
      >
        <Trash2 size={14} aria-hidden="true" />
      </IconButton>
    )}
  </li>
);

const ColumnPicker = ({
  columns,
  value,
  onChange,
  label,
}: {
  columns: Column[];
  value: string[];
  onChange: (ids: string[]) => void;
  label: string;
}) => (
  <fieldset className="checks border-0 p-0">
    <legend className="label mb-1.5 p-0">{label}</legend>
    {columns.map((c) => (
      <label key={c.id} className="font-mono">
        <input
          type="checkbox"
          checked={value.includes(c.id)}
          onChange={(e) => onChange(e.target.checked ? [...value, c.id] : value.filter((x) => x !== c.id))}
        />
        {c.name}
      </label>
    ))}
  </fieldset>
);

/** 面板里的新增表单：标题 + 内容 + 取消 / 确认 */
const AddForm = ({
  title,
  children,
  onCancel,
  submit,
}: {
  title: string;
  children: ReactNode;
  onCancel: () => void;
  submit?: ReactNode;
}) => {
  const { t } = useTranslation();
  return (
    <div className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5">
      <div className="text-xs font-semibold text-text-2">{title}</div>
      {children}
      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          className="btn ghost"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onCancel}
        >
          {t('dlg.cancel')}
        </button>
        {submit}
      </div>
    </div>
  );
};

/**
 * 解析类型输入：枚举名（可带 schema、可带 []）→ typeRef；否则规范化成当前方言的写法。
 * PG 的 `serial (integer)` 等显示写法先换回 `serial`，由核心在写入时展开（ADR 0017 决定 6）。
 */
const parseType = (m: Model, input: string, index?: ModelIndex): { type: string; typeRef: string | null } => {
  const text = m.dialect === 'pg' ? unwrapSerialLabel(input) : input;
  const arr = /(\[\])*$/.exec(text.trim())![0];
  const base = text.trim().slice(0, text.trim().length - arr.length);
  const enums = getDialect(m.dialect).capabilities.enums
    ? index
      ? index.allRef('enum')
      : all(m, 'enum')
    : null;
  const e = enums
    ? enums.find((x) => x.name === base || `${m.objects[x.parent]?.name}.${x.name}` === base)
    : undefined;
  return e ? { type: arr, typeRef: e.id } : { type: normalizeType(text, m.dialect), typeRef: null };
};

const FK_ACTIONS: FkAction[] = ['noAction', 'restrict', 'cascade', 'setNull', 'setDefault'];

// ───── 分区边界动态表单状态 ─────

interface BoundDraft {
  isDefault: boolean;
  from: string[];
  to: string[];
  list: string;
  modulus: string;
  remainder: string;
}

const initBoundDraft = (spec: PartitionSpec, existing?: string): BoundDraft => {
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

const evaluateBoundDraft = (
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

const BoundInputs = ({
  spec,
  draft,
  onChange,
  hasDefault,
  isSelfDefault,
}: {
  spec: PartitionSpec;
  draft: BoundDraft;
  onChange: (next: BoundDraft) => void;
  hasDefault: boolean;
  isSelfDefault?: boolean;
}) => {
  const { t } = useTranslation();
  const defaultBlocked = hasDefault && !isSelfDefault;
  const keyCount = Math.max(1, spec.keys.length);

  return (
    <div className="space-y-2">
      {spec.strategy !== 'hash' && (
        <div className="space-y-1">
          <label className="check text-sm">
            <input
              type="checkbox"
              checked={draft.isDefault}
              disabled={defaultBlocked}
              onChange={(e) => onChange({ ...draft, isDefault: e.target.checked })}
            />
            {t('part.defaultPartition')}
          </label>
          {defaultBlocked && <p className="hint">{t('part.defaultExists')}</p>}
        </div>
      )}

      {!draft.isDefault && spec.strategy === 'range' && (
        <div className="space-y-2">
          {Array.from({ length: keyCount }, (_, idx) => {
            const suffix = keyCount > 1 ? ` #${idx + 1}` : '';
            const fromVal = draft.from[idx] ?? '';
            const toVal = draft.to[idx] ?? '';
            const setFrom = (v: string) => {
              const next = [...draft.from];
              next[idx] = v;
              onChange({ ...draft, from: next });
            };
            const setTo = (v: string) => {
              const next = [...draft.to];
              next[idx] = v;
              onChange({ ...draft, to: next });
            };
            return (
              <div key={idx} className="space-y-1.5">
                <div className="field">
                  <div className="flex items-center justify-between">
                    <span className="label">{`${t('part.rangeFrom')}${suffix}`}</span>
                    <button
                      type="button"
                      className="btn ghost sm font-mono text-[11px]"
                      onClick={() => setFrom('MINVALUE')}
                    >
                      MINVALUE
                    </button>
                  </div>
                  <input
                    aria-label={`${t('part.rangeFrom')}${suffix}`}
                    className="input font-mono"
                    spellCheck={false}
                    placeholder="'2025-01-01'"
                    value={fromVal}
                    onChange={(e) => setFrom(e.target.value)}
                  />
                </div>
                <div className="field">
                  <div className="flex items-center justify-between">
                    <span className="label">{`${t('part.rangeTo')}${suffix}`}</span>
                    <button
                      type="button"
                      className="btn ghost sm font-mono text-[11px]"
                      onClick={() => setTo('MAXVALUE')}
                    >
                      MAXVALUE
                    </button>
                  </div>
                  <input
                    aria-label={`${t('part.rangeTo')}${suffix}`}
                    className="input font-mono"
                    spellCheck={false}
                    placeholder="'2026-01-01'"
                    value={toVal}
                    onChange={(e) => setTo(e.target.value)}
                  />
                </div>
              </div>
            );
          })}
          <p className="hint">{t('part.rangeHint')}</p>
        </div>
      )}

      {!draft.isDefault && spec.strategy === 'list' && (
        <div className="space-y-1">
          <label className="field">
            <span className="label">{t('part.listValues')}</span>
            <input
              aria-label={t('part.listValues')}
              className="input font-mono"
              spellCheck={false}
              placeholder={t('part.listPlaceholder')}
              value={draft.list}
              onChange={(e) => onChange({ ...draft, list: e.target.value })}
            />
          </label>
          <p className="hint">{t('part.listHint')}</p>
        </div>
      )}

      {spec.strategy === 'hash' && (
        <div className="grid grid-cols-2 gap-2">
          <label className="field">
            <span className="label">{t('part.hashModulus')}</span>
            <input
              type="number"
              min={1}
              step={1}
              aria-label={t('part.hashModulus')}
              className="input font-mono"
              value={draft.modulus}
              onChange={(e) => onChange({ ...draft, modulus: e.target.value })}
            />
          </label>
          <label className="field">
            <span className="label">{t('part.hashRemainder')}</span>
            <input
              type="number"
              min={0}
              step={1}
              aria-label={t('part.hashRemainder')}
              className="input font-mono"
              value={draft.remainder}
              onChange={(e) => onChange({ ...draft, remainder: e.target.value })}
            />
          </label>
        </div>
      )}
    </div>
  );
};

/** 筛选列定义、主键与 CHECK 约束均与分区父表兼容、可挂载为子分区的普通表（与 edit.ts attachPartition 对齐） */
const compatiblePlainTables = (model: Model, parent: Table, index?: ModelIndex): Table[] => {
  const compute = (): Table[] => {
    const rootCols = effectiveColumnsOf(model, parent.id);
    const ancestorIds = new Set<string>();
    for (let cur: Table | undefined = parent; cur && !ancestorIds.has(cur.id);) {
      ancestorIds.add(cur.id);
      cur = cur.partitionOf ? (model.objects[cur.partitionOf.parent] as Table | undefined) : undefined;
    }
    const ancPks = all(model, 'primaryKey').filter((k) => ancestorIds.has(k.parent));
    const ancChecks = all(model, 'check').filter((k) => ancestorIds.has(k.parent));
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
      if (cand.id === parent.id || cand.partitionBy !== null || cand.partitionOf !== null) return false;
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
      const candPk = childrenOf(model, cand.id, 'primaryKey')[0];
      if (candPk && ancPks.length > 0) {
        const mapped = candPk.columns.map((c) => colMap.get(c) ?? c);
        if (!ancPks.some((pk) => deepEqual(pk.columns, mapped))) return false;
      }
      for (const ck of childrenOf(model, cand.id, 'check')) {
        if (ancChecks.some((ak) => ak.name === ck.name && (ak.expr !== ck.expr || ck.noInherit)))
          return false;
      }
      return true;
    });
  };
  return index ? withModelIndex(model, compute, index) : compute();
};

interface KeyDraft {
  mode: 'column' | 'expr';
  column: string;
  expr: string;
  collation: string;
  opclass: string;
}

const isIntegerColumn = (c: Column) =>
  !c.typeRef && (c.type === 'smallint' || c.type === 'integer' || c.type === 'bigint');

/** 开启 STRICT 被拦下时最多列出的列名个数，其余按数量概括 */
const STRICT_BLOCKED_MAX_NAMES = 5;

const isMysqlOnUpdateTemporalType = (type: string): boolean =>
  /^(?:datetime|timestamp)(?:\(\d+\))?$/i.test(splitMysqlTypeModifiers(type).baseType.trim());

type MysqlIndexType = 'BTREE' | 'HASH' | 'FULLTEXT' | 'SPATIAL';
const MYSQL_INDEX_TYPES: readonly MysqlIndexType[] = ['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL'];

const parseFillFactorInput = (raw: string): number | null | 'invalid' => {
  const s = raw.trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return 'invalid';
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 100) return 'invalid';
  return n;
};

export const ColumnGeneratedEditor = ({
  ws,
  model,
  column: c,
  tableIds,
  isPk,
  targetPgMajor,
  readOnly,
  drafting,
  draftExpr,
  draftStored,
  draftErr,
  onChangeDraftExpr,
  onChangeDraftStored,
  onCancelDraft,
  onCommitDraft,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  tableIds: string[];
  isPk: boolean;
  targetPgMajor: number | null;
  readOnly: boolean;
  drafting: boolean;
  draftExpr: string;
  draftStored: boolean;
  draftErr: string | null;
  onChangeDraftExpr: (next: string) => void;
  onChangeDraftStored: (stored: boolean) => void;
  onCancelDraft: () => void;
  onCommitDraft: () => void;
}) => {
  const { t } = useTranslation();
  const errId = useId();
  const storedLabel = t(generatedStoredLabelKey(model.dialect));
  const virtualGen = canUseVirtualGenerated(model, c, isPk, targetPgMajor);
  const clearGen = canClearGeneratedColumn(model, c, isPk);
  const pgBlocksVirtualGenerated = model.dialect === 'pg' && targetPgMajor !== null && targetPgMajor < 18;
  const pgTargetParams = targetPgMajor !== null ? { target: targetPgMajor } : undefined;
  const virtualTitle = virtualGen.reasonKey
    ? pgTargetParams
      ? t(virtualGen.reasonKey, pgTargetParams)
      : t(virtualGen.reasonKey)
    : undefined;

  if (c.generated !== null) {
    const gen = c.generated;
    return (
      <div className="space-y-2 rounded-sm border border-border bg-surface px-2 py-2">
        <div className="flex items-center justify-between gap-1.5">
          <label
            className="check m-0 text-xs font-medium text-text-2"
            title={clearGen.reasonKey ? t(clearGen.reasonKey) : undefined}
          >
            <input
              type="checkbox"
              name={`generatedToggle_${c.id}`}
              checked
              disabled={readOnly || !clearGen.allowed}
              onChange={(e) => {
                if (!e.target.checked) {
                  ws.act('setGenerated', { id: c.id, generated: null });
                }
              }}
            />
            {t('insp.generated')}
          </label>
          <div className="seg" aria-label={t('insp.generatedStorage')}>
            <button
              type="button"
              className="h-[22px] px-1.5 font-mono text-[11px]"
              aria-pressed={gen.stored}
              disabled={readOnly}
              onClick={() => {
                if (!gen.stored) {
                  ws.act('setGenerated', {
                    id: c.id,
                    generated: { expr: gen.expr, stored: true },
                  });
                }
              }}
            >
              {storedLabel}
            </button>
            <button
              type="button"
              className="h-[22px] px-1.5 font-mono text-[11px]"
              aria-pressed={!gen.stored}
              disabled={readOnly || (gen.stored && !virtualGen.allowed)}
              title={gen.stored ? virtualTitle : undefined}
              onClick={() => {
                if (gen.stored && virtualGen.allowed) {
                  ws.act('setGenerated', {
                    id: c.id,
                    generated: { expr: gen.expr, stored: false },
                  });
                }
              }}
            >
              {t('insp.generatedVirtual')}
            </button>
          </div>
        </div>
        <Field
          ws={ws}
          name={`generatedExpr_${c.id}`}
          label={`${t('insp.generatedExpr')} ${c.name}`}
          placeholder={t('insp.generatedExprPlaceholder')}
          value={gen.expr}
          basisIds={[c.id, ...tableIds]}
          mono
          disabled={readOnly}
          validate={(trimmed) => (trimmed ? null : t('insp.generatedExprRequired'))}
          onCommit={(v, b) => {
            const trimmed = v.trim();
            if (!trimmed || trimmed === gen.expr) return;
            ws.act('setGenerated', { id: c.id, generated: { expr: trimmed, stored: gen.stored } }, b);
          }}
        />
        {pgBlocksVirtualGenerated && !gen.stored && (
          <p className="hint m-0 text-warn">
            {t('insp.generatedVirtualRequiresPg18', { target: targetPgMajor })}
          </p>
        )}
      </div>
    );
  }

  if (!readOnly && drafting) {
    return (
      <div className="space-y-2 rounded-sm border border-border bg-surface px-2 py-2">
        <div className="flex items-center justify-between gap-1.5">
          <label className="check m-0 text-xs font-medium text-text-2">
            <input type="checkbox" name={`generatedToggle_${c.id}`} checked onChange={onCancelDraft} />
            {t('insp.generated')}
          </label>
          <div className="seg" aria-label={t('insp.generatedStorage')}>
            <button
              type="button"
              className="h-[22px] px-1.5 font-mono text-[11px]"
              aria-pressed={draftStored || !virtualGen.allowed}
              onClick={() => onChangeDraftStored(true)}
            >
              {storedLabel}
            </button>
            <button
              type="button"
              className="h-[22px] px-1.5 font-mono text-[11px]"
              aria-pressed={!draftStored && virtualGen.allowed}
              disabled={!virtualGen.allowed}
              title={virtualTitle}
              onClick={() => {
                if (virtualGen.allowed) onChangeDraftStored(false);
              }}
            >
              {t('insp.generatedVirtual')}
            </button>
          </div>
        </div>
        <input
          name={`generatedExpr_${c.id}`}
          aria-label={`${t('insp.generatedExpr')} ${c.name}`}
          aria-invalid={draftErr ? true : undefined}
          aria-describedby={draftErr ? errId : undefined}
          className="input font-mono"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          placeholder={t('insp.generatedExprPlaceholder')}
          value={draftExpr}
          onChange={(e) => onChangeDraftExpr(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              onCommitDraft();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancelDraft();
            }
          }}
        />
        {draftErr && (
          <p id={errId} className="hint error m-0">
            {draftErr}
          </p>
        )}
        <div className="flex justify-end gap-1.5">
          <button type="button" className="btn ghost sm" onClick={onCancelDraft}>
            {t('dlg.cancel')}
          </button>
          <button type="button" className="btn primary sm" onClick={onCommitDraft}>
            {t('insp.generatedApply')}
          </button>
        </div>
      </div>
    );
  }

  return null;
};

const TableInspector = ({
  table,
  ws,
  model,
  modelIndex,
  readOnly,
  clip,
  onSelect,
  sections,
  onSetSections,
}: Ctx & {
  table: Table;
  onSelect: (id: string | null) => void;
  sections?: CanvasSection[];
  onSetSections?: (next: CanvasSection[]) => void;
}) => {
  const { t } = useTranslation();
  const { pid, project } = useProject();
  const dialectSpec = getDialect(model.dialect);
  const uiSpec = dialectUiSpec(model.dialect);
  const idx = useMemo(() => modelIndex ?? buildModelIndex(model), [model, modelIndex]);
  // 尝试开启 STRICT 但有不兼容列时，在表选项下就地提示（列改好、切换表或已开启后自动消失）
  const [strictBlockedTable, setStrictBlockedTable] = useState<string | null>(null);
  const { versions, publishedHeadModel } = usePublishedHeadModel(pid, dialectSpec.capabilities.partitioning);
  const versionCount = versions.data?.length ?? 0;
  const latestId = versions.data?.find((v) => v.latest)?.id;
  const publishedTables = useQuery({
    queryKey: ['published-tables', pid, latestId, versionCount],
    queryFn: async () => {
      const res = await api<PublishedTables>('GET', `/api/projects/${pid}/published-tables`);
      return new Set(res.tableIds);
    },
    enabled: versionCount > 0,
    staleTime: Infinity,
  });
  // Fail-closed：版本列表或已发布表集合仍在加载/重拉/出错时，默认锁定策略编辑，避免发布后短暂暴露非法操作
  const publishedUnknown =
    versions.isPending ||
    versions.isFetching ||
    versions.isError ||
    (versionCount > 0 &&
      (publishedTables.isPending || publishedTables.isFetching || publishedTables.isError));
  const isPublished = !publishedUnknown && versionCount > 0 && !!publishedTables.data?.has(table.id);
  const partitionKeyGuard = dialectSpec.capabilities.partitioning
    ? publishedPartitionKeyChange(publishedHeadModel, model, table)
    : null;
  const pgBlocksPartitionIdentity =
    model.dialect === 'pg' && project.targetPgMajor !== null && project.targetPgMajor < 17;

  const isChild = table.partitionOf !== null;
  const showPartitionSection =
    dialectSpec.capabilities.partitioning &&
    (!isChild || table.partitionBy !== null || partitionKeyGuard !== null);
  const cols = isChild
    ? withModelIndex(model, () => effectiveColumnsOf(model, table.id), idx)
    : idx.columnsOf(table.id);
  const pk = idx.childrenRef(table.id, 'primaryKey')[0];
  const sqliteStrict = model.dialect === 'sqlite' && !!table.ext?.sqlite?.strict;
  // 开启 STRICT 前不兼容的列：无类型，或类型不在 INT / INTEGER / REAL / TEXT / BLOB / ANY 之内（与核心校验同一规则）
  const strictIncompatible =
    model.dialect === 'sqlite' && !sqliteStrict
      ? cols.filter((c) => !SQLITE_STRICT_TYPES.has(c.type.trim().toUpperCase()))
      : [];
  const strictBlockedShown = strictBlockedTable === table.id && strictIncompatible.length > 0;
  /** 列类型框的提交前校验：STRICT 表只接受白名单类型且必须声明；SQLite 非 STRICT 表允许清空（无类型）；其他方言不能为空 */
  const validateColumnType = (v: string): string | null => {
    if (model.dialect === 'sqlite') {
      if (!sqliteStrict) return null;
      if (!v) return t('insp.sqliteStrictTypeRequiredErr');
      return SQLITE_STRICT_TYPES.has(normalizeType(v, 'sqlite'))
        ? null
        : t('insp.sqliteStrictTypeInvalidErr', { type: v });
    }
    return v ? null : t('insp.typeRequiredErr');
  };
  const checks = idx.childrenRef(table.id, 'check');
  const uniques = idx.childrenRef(table.id, 'unique');
  const fks = idx.childrenRef(table.id, 'foreignKey');
  const indexes = idx.childrenRef(table.id, 'index');
  const tableIds = [table.id, ...cols.map((c) => c.id)];
  const name = (id: string) => model.objects[id]?.name ?? '?';
  const locked = readOnly;
  const fkCols = new Set(fks.flatMap((f) => f.columns));

  const partKeyCols = useMemo(() => {
    const ids = new Set<string>();
    const tablesToScan = isChild ? [table] : [table, ...idx.partitionDescendants(table.id)];
    for (const tb of tablesToScan) {
      if (tb.partitionBy) {
        for (const id of partitionKeyColumns(model, tb).all) ids.add(id);
      }
    }
    return ids;
  }, [idx, isChild, model, table]);

  const spec = table.partitionBy ? resolvePartitionBy(model, table) : null;
  const children = idx.partitionsOf(table.id);
  const parentTable = table.partitionOf
    ? (model.objects[table.partitionOf.parent] as Table | undefined)
    : undefined;
  const parentSpec = parentTable?.partitionBy ? resolvePartitionBy(model, parentTable) : null;
  const hasDefaultChild = children.some((c) => parsePartitionBound(c.partitionOf!.bound)?.kind === 'default');
  const parentHasDefault = parentTable
    ? idx
        .partitionsRef(parentTable.id)
        .some((c) => parsePartitionBound(c.partitionOf!.bound)?.kind === 'default')
    : false;
  const selfIsDefault = !!(
    table.partitionOf && parsePartitionBound(table.partitionOf.bound)?.kind === 'default'
  );

  const [openCol, setOpenCol] = useState<string | null>(null);
  const [focusNew, setFocusNew] = useState<string | null>(null);
  const [genDraftCol, setGenDraftCol] = useState<string | null>(null);
  const [genDraftExpr, setGenDraftExpr] = useState('');
  const [genDraftStored, setGenDraftStored] = useState(true);
  const [genDraftErr, setGenDraftErr] = useState<string | null>(null);
  const genDraftBasisRef = useRef<Versions | null>(null);
  const [adding, setAdding] = useState<'check' | 'unique' | 'fk' | 'index' | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [indexUnique, setIndexUnique] = useState(false);
  const [uniqueClustered, setUniqueClustered] = useState(false);
  const [mysqlIndexType, setMysqlIndexType] = useState<MysqlIndexType>('BTREE');
  const [mssqlIndexClustered, setMssqlIndexClustered] = useState(false);
  const [mssqlFillFactor, setMssqlFillFactor] = useState('');
  const [mssqlFillFactorErr, setMssqlFillFactorErr] = useState<string | null>(null);
  const emptyFk = { col: '', ref: '', refCol: '', onDelete: 'noAction' as FkAction };
  const [fk, setFk] = useState(emptyFk);
  const typesId = useId();
  const mysqlTypeHintId = useId();
  const serialHintId = useId();
  const nnInferredBaseId = useId();
  const untypedHintId = useId();
  const fillFactorErrId = useId();
  // PG serial 列被重新选成普通整数类型时，在该列类型框下提示“自增仍保留”（只是提示，不改默认值与序列）
  const [serialHintCol, setSerialHintCol] = useState<string | null>(null);
  const serialLive = useRef<HTMLDivElement>(null);
  const announceSerialHint = (text: string) => {
    // 有 ariaNotify 用它；否则写入常驻的 live region（先清空再写，连续两次同样的提示也会再次播报）
    const doc = document as Document & { ariaNotify?: (s: string) => void };
    if (doc.ariaNotify) return doc.ariaNotify(text);
    const el = serialLive.current;
    if (!el) return;
    el.textContent = '';
    requestAnimationFrame(() => {
      el.textContent = text;
    });
  };

  // 分区配置与子分区操作状态
  const [editingStrategy, setEditingStrategy] = useState(false);
  const [draftStrategy, setDraftStrategy] = useState<PartitionStrategy>('range');
  const [draftKeys, setDraftKeys] = useState<KeyDraft[]>([]);
  const [partForm, setPartForm] = useState<'add' | 'attach' | null>(null);
  const [childName, setChildName] = useState('');
  const [attachTableId, setAttachTableId] = useState('');
  const [boundDraft, setBoundDraft] = useState<BoundDraft>(() =>
    initBoundDraft(spec ?? { strategy: 'range', keys: [] }),
  );
  const [editingBoundId, setEditingBoundId] = useState<string | null>(null);
  const [editBoundDraft, setEditBoundDraft] = useState<BoundDraft>(() =>
    initBoundDraft(spec ?? parentSpec ?? { strategy: 'range', keys: [] }),
  );

  const strategyLocked = locked || publishedUnknown || isPublished;
  const activeAdding = locked ? null : adding;
  const activeEditingStrategy = !strategyLocked && !isChild && editingStrategy;
  const activePartForm = locked || isChild ? null : partForm;
  const activeEditingBoundId = locked ? null : editingBoundId;
  const identityCols = cols.filter((c) => c.identity !== null);

  const startAdding = (k: typeof adding) => {
    setAdding(k);
    setPicked([]);
    setIndexUnique(false);
    setUniqueClustered(false);
    setMysqlIndexType('BTREE');
    setMssqlIndexClustered(false);
    setMssqlFillFactor('');
    setMssqlFillFactorErr(null);
    setFk(emptyFk);
  };
  const validateMysqlSafeIdent = (trimmed: string): string | null =>
    trimmed && !MYSQL_SAFE_IDENT_RE.test(trimmed) ? t('insp.mysqlSafeIdentErr') : null;
  const hasOtherClustered = (excludeId: string): boolean =>
    (pk !== undefined && pk.id !== excludeId && isMssqlPkClustered(model, pk)) ||
    uniques.some((u) => u.id !== excludeId && !!u.ext?.mssql?.clustered) ||
    indexes.some((ix) => ix.id !== excludeId && !!ix.ext?.mssql?.clustered);
  const isMysqlColIndexedFirst = (colId: string): boolean =>
    pk?.columns[0] === colId ||
    uniques.some((u) => u.columns[0] === colId) ||
    indexes.some((ix) => {
      const it = (ix.ext?.mysql?.indexType ?? ix.method).toUpperCase();
      return it !== 'FULLTEXT' && it !== 'SPATIAL' && ix.elements[0]?.column === colId;
    });
  const updateMysqlTableExt = (
    patch: Partial<{ engine: string; charset: string; collation: string }>,
    basis?: Versions,
  ) => {
    const nextMysql = { ...table.ext?.mysql, ...patch };
    const nextExt = { ...table.ext, mysql: nextMysql };
    ws.act('setTableExt', { id: table.id, ext: nextExt }, basis);
  };
  const updateMysqlColumnExt = (
    c: Column,
    patch: Partial<{
      unsigned: boolean;
      zerofill: boolean;
      autoIncrement: boolean;
      onUpdateCurrentTimestamp: boolean;
      charset: string;
      enumValues: string[];
      setValues: string[];
    }>,
    basis?: Versions,
  ) => {
    const nextMysql = { ...c.ext?.mysql, enumValues: undefined, setValues: undefined, ...patch };
    ws.act('setColumnExt', { id: c.id, ext: { ...c.ext, mysql: nextMysql } }, basis);
  };
  const updateMssqlColumnExt = (
    c: Column,
    patch: Partial<{
      identity: { seed: string; increment: string };
      defaultName: string;
      defaultNameMode: 'derived' | 'explicit';
      sparse: boolean;
      rowguidcol: boolean;
    }>,
    basis?: Versions,
  ) => {
    const nextMssql = { ...c.ext?.mssql, ...patch };
    ws.act('setColumnExt', { id: c.id, ext: { ...c.ext, mssql: nextMssql } }, basis);
  };
  const resetMssqlDefaultName = (c: Column, b?: Versions) => {
    const derived =
      c.default !== null
        ? mssqlChooseName('DF', table.name, c.name, (n) =>
            getDialect('mssql').isNameTaken(model, 'rel', table.parent, n, `${c.id}#df`),
          )
        : undefined;
    updateMssqlColumnExt(
      c,
      derived
        ? { defaultName: derived, defaultNameMode: 'derived' }
        : { defaultName: undefined, defaultNameMode: undefined },
      b,
    );
  };
  const setPk = (colId: string, on: boolean) => {
    if (on && model.dialect === 'mssql' && cols.find((c) => c.id === colId)?.ext?.mssql?.sparse) return;
    const next = on ? [...(pk?.columns ?? []), colId] : (pk?.columns ?? []).filter((c) => c !== colId);
    ws.act('setPrimaryKey', { id: newId(), table: table.id, columns: next });
  };
  // 外键可引用的列：被引用表上单列主键或唯一约束的列
  const refCols = fk.ref
    ? [...idx.childrenRef(fk.ref, 'primaryKey'), ...idx.childrenRef(fk.ref, 'unique')]
        .filter((k) => k.columns.length === 1)
        .map((k) => k.columns[0]!)
    : [];
  const addColumn = () => {
    let n = cols.length + 1;
    while (cols.some((c) => c.name === `column_${n}`)) n++;
    const id = newId();
    if (
      ws.act('addColumn', {
        table: table.id,
        column: { id, name: `column_${n}`, type: uiSpec.defaultColumnType },
      })
    ) {
      setOpenCol(id);
      setFocusNew(id);
    }
  };

  const openStrategyEditor = () => {
    const curSpec = spec;
    setDraftStrategy(curSpec?.strategy ?? 'range');
    if (curSpec?.keys.length) {
      setDraftKeys(
        curSpec.keys.map((k) => ({
          mode: k.column ? 'column' : 'expr',
          column: k.column ?? cols[0]?.id ?? '',
          expr: k.expr ?? '',
          collation: k.collation ?? '',
          opclass: k.opclass ?? '',
        })),
      );
    } else {
      setDraftKeys([{ mode: 'column', column: cols[0]?.id ?? '', expr: '', collation: '', opclass: '' }]);
    }
    setEditingStrategy(true);
  };

  const commitStrategy = () => {
    const keys: PartitionKey[] = draftKeys.map((k) =>
      k.mode === 'column'
        ? {
            column: k.column,
            expr: null,
            collation: k.collation.trim() || null,
            opclass: k.opclass.trim() || null,
          }
        : {
            column: null,
            expr: k.expr.trim(),
            collation: k.collation.trim() || null,
            opclass: k.opclass.trim() || null,
          },
    );
    const nextSpec: PartitionSpec = { strategy: draftStrategy, keys };
    if (ws.act('setPartitionBy', { id: table.id, partitionBy: nextSpec })) {
      setEditingStrategy(false);
    }
  };

  const strategyValid =
    draftKeys.length > 0 &&
    (draftStrategy !== 'list' || draftKeys.length === 1) &&
    draftKeys.every((k) => (k.mode === 'column' ? !!k.column : !!k.expr.trim()));

  const openAddPartition = () => {
    if (!spec) return;
    let n = children.length + 1;
    const allTables = idx.allRef('table');
    while (allTables.some((x) => x.name === `${table.name}_p${n}`)) n++;
    setChildName(`${table.name}_p${n}`);
    setBoundDraft(initBoundDraft(spec));
    setPartForm('add');
  };

  const openAttachPartition = () => {
    if (!spec) return;
    const cands = compatiblePlainTables(model, table, idx);
    setAttachTableId(cands[0]?.id ?? '');
    setBoundDraft(initBoundDraft(spec));
    setPartForm('attach');
  };

  const openEditBound = (target: Table, activeSpec: PartitionSpec) => {
    setEditBoundDraft(initBoundDraft(activeSpec, target.partitionOf?.bound));
    setEditingBoundId(target.id);
  };

  const attachCandidates = activePartForm === 'attach' ? compatiblePlainTables(model, table, idx) : [];
  const enumNames = useMemo(
    () => (dialectSpec.capabilities.enums ? idx.allRef('enum').map((e) => e.name) : []),
    [dialectSpec.capabilities.enums, idx],
  );
  const formBoundEval = spec ? evaluateBoundDraft(spec, boundDraft) : { bound: '', errorKey: null };
  const formBoundStr = formBoundEval.bound;
  const formBoundError = formBoundEval.errorKey
    ? t(formBoundEval.errorKey, formBoundEval.errorParams ?? {})
    : null;

  const activeEditSpec = isChild ? parentSpec : spec;
  const editBoundEval = activeEditSpec
    ? evaluateBoundDraft(activeEditSpec, editBoundDraft)
    : { bound: '', errorKey: null };
  const editBoundStr = editBoundEval.bound;
  const editBoundError = editBoundEval.errorKey
    ? t(editBoundEval.errorKey, editBoundEval.errorParams ?? {})
    : null;
  const tableSchemaSelectId = useId();
  const tableSchemas = useMemo(
    () => (dialectSpec.capabilities.schemas ? availableSchemas(model) : []),
    [dialectSpec.capabilities.schemas, model],
  );

  return (
    <fieldset disabled={locked} className="min-w-0 space-y-3 border-0 p-0">
      {isChild && parentTable && (
        <div className="flex items-center gap-2 rounded-sm border border-border bg-surface-2 px-2.5 py-2 text-xs">
          <Layers size={14} aria-hidden="true" className="shrink-0 text-text-3" />
          <span className="min-w-0 flex-1 truncate text-text-2">
            {t('part.childOf', { parent: parentTable.name })}
          </span>
          <button
            type="button"
            className="btn ghost sm shrink-0"
            disabled={false}
            onClick={() => onSelect(parentTable.id)}
          >
            {t('part.viewParent')}
          </button>
        </div>
      )}

      <Labeled label={t('insp.tableName')}>
        <Field
          ws={ws}
          label={t('insp.tableName')}
          value={table.name}
          basisIds={[table.id]}
          mono
          onCommit={(v, b) => ws.act('renameTable', { id: table.id, name: v.trim() }, b)}
        />
      </Labeled>
      {dialectSpec.capabilities.schemas && (
        <div className="field">
          <label htmlFor={tableSchemaSelectId} className="label">
            {t('insp.schema')}
          </label>
          <select
            id={tableSchemaSelectId}
            name="tableSchema"
            className="select font-mono"
            value={table.parent}
            onChange={(e) => {
              const nextSchema = e.target.value;
              if (!nextSchema || nextSchema === table.parent) return;
              ws.act(
                'moveToSchema',
                { id: table.id, schema: nextSchema },
                ws.client.basisOf([table.id, table.parent, nextSchema]),
              );
            }}
          >
            {tableSchemas.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {dialectSpec.capabilities.comments && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            label={t('insp.comment')}
            placeholder={t('insp.commentPlaceholder')}
            value={table.comment ?? ''}
            basisIds={[table.id]}
            onCommit={(v, b) => ws.act('setComment', { id: table.id, comment: v.trim() || null }, b)}
          />
        </Labeled>
      )}
      {model.dialect === 'sqlite' && (
        <div className="field">
          <span className="label">{t('insp.sqliteOptions')}</span>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                checked={!!table.ext?.sqlite?.strict}
                aria-describedby={strictBlockedShown ? `${untypedHintId}-strict` : undefined}
                onChange={(e) => {
                  if (e.target.checked && strictIncompatible.length > 0) {
                    setStrictBlockedTable(table.id);
                    return;
                  }
                  setStrictBlockedTable(null);
                  const next = { ...table.ext?.sqlite, strict: e.target.checked };
                  ws.act('setTableExt', {
                    id: table.id,
                    ext: next.strict || next.withoutRowid ? { ...table.ext, sqlite: next } : null,
                  });
                }}
              />
              {t('insp.sqliteStrict')}
            </label>
            <label>
              <input
                type="checkbox"
                checked={!!table.ext?.sqlite?.withoutRowid}
                disabled={!pk}
                onChange={(e) => {
                  const next = { ...table.ext?.sqlite, withoutRowid: e.target.checked };
                  ws.act('setTableExt', {
                    id: table.id,
                    ext: next.strict || next.withoutRowid ? { ...table.ext, sqlite: next } : null,
                  });
                }}
              />
              {t('insp.sqliteWithoutRowid')}
            </label>
          </div>
          {strictBlockedShown && (
            <p id={`${untypedHintId}-strict`} className="hint error" role="alert">
              {strictIncompatible.length > STRICT_BLOCKED_MAX_NAMES
                ? t('insp.sqliteStrictBlockedMore', {
                    cols: strictIncompatible
                      .slice(0, STRICT_BLOCKED_MAX_NAMES)
                      .map((c) => c.name)
                      .join(t('insp.listSep')),
                    rest: strictIncompatible.length - STRICT_BLOCKED_MAX_NAMES,
                  })
                : t('insp.sqliteStrictBlocked', {
                    cols: strictIncompatible.map((c) => c.name).join(t('insp.listSep')),
                  })}
            </p>
          )}
        </div>
      )}

      {model.dialect === 'mysql' && (
        <div className="space-y-2">
          <div className="label">{t('insp.mysqlTableOptions')}</div>
          <div className="grid grid-cols-2 gap-2">
            <Labeled label={t('insp.mysqlEngine')}>
              <Field
                ws={ws}
                label={t('insp.mysqlEngine')}
                placeholder="InnoDB"
                value={table.ext?.mysql?.engine ?? ''}
                basisIds={[table.id]}
                mono
                validate={validateMysqlSafeIdent}
                onCommit={(v, b) => updateMysqlTableExt({ engine: v.trim() || undefined }, b)}
              />
            </Labeled>
            <Labeled label={t('insp.mysqlCharset')}>
              <Field
                ws={ws}
                label={t('insp.mysqlCharset')}
                placeholder="utf8mb4"
                value={table.ext?.mysql?.charset ?? ''}
                basisIds={[table.id]}
                mono
                validate={validateMysqlSafeIdent}
                onCommit={(v, b) => updateMysqlTableExt({ charset: v.trim() || undefined }, b)}
              />
            </Labeled>
          </div>
          <Labeled label={t('insp.mysqlCollation')}>
            <Field
              ws={ws}
              label={t('insp.mysqlCollation')}
              placeholder="utf8mb4_0900_ai_ci"
              value={table.ext?.mysql?.collation ?? ''}
              basisIds={[table.id]}
              mono
              validate={validateMysqlSafeIdent}
              onCommit={(v, b) => updateMysqlTableExt({ collation: v.trim() || undefined }, b)}
            />
          </Labeled>
        </div>
      )}

      {isChild && table.partitionOf && (
        <Section
          title={t('part.bound')}
          action={
            !locked &&
            !table.partitionBy && (
              <>
                {parentSpec && (
                  <IconButton
                    label={t('part.editBoundLabel', { name: table.name })}
                    size="sm"
                    onClick={() => openEditBound(table, parentSpec)}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </IconButton>
                )}
                <IconButton
                  label={t('part.detachLabel', { name: table.name })}
                  size="sm"
                  onClick={() => ws.act('detachPartition', { id: table.id })}
                >
                  <Unlink size={14} aria-hidden="true" />
                </IconButton>
              </>
            )
          }
        >
          <div className="rounded-sm border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-text-2">
            {table.partitionOf.bound}
          </div>
          {table.partitionBy && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="badge">{t('part.subPartitionBadge')}</span>
              <span className="font-mono text-xs text-text-3">{formatPartitionBy(model, table)}</span>
            </div>
          )}
          {activeEditingBoundId === table.id && !table.partitionBy && parentSpec && (
            <AddForm
              title={t('part.editBound')}
              onCancel={() => setEditingBoundId(null)}
              submit={
                <button
                  type="button"
                  className="btn primary"
                  disabled={!editBoundStr || !!editBoundError}
                  onClick={() => {
                    if (ws.act('setPartitionBound', { id: table.id, bound: editBoundStr })) {
                      setEditingBoundId(null);
                    }
                  }}
                >
                  {t('part.saveBound')}
                </button>
              }
            >
              <BoundInputs
                spec={parentSpec}
                draft={editBoundDraft}
                onChange={setEditBoundDraft}
                hasDefault={parentHasDefault}
                isSelfDefault={selfIsDefault}
              />
              {editBoundError && <p className="hint text-danger">{editBoundError}</p>}
            </AddForm>
          )}
        </Section>
      )}

      <Section
        title={t('insp.columns')}
        count={cols.length}
        action={
          <>
            {!locked && !isChild && (
              <IconButton label={t('insp.addColumn')} size="sm" onClick={addColumn}>
                <Plus size={14} aria-hidden="true" />
              </IconButton>
            )}
          </>
        }
      >
        {!isChild && (
          <datalist id={typesId}>
            {[
              ...(sqliteStrict ? [...SQLITE_STRICT_TYPES] : dialectSpec.commonTypes),
              ...(model.dialect === 'pg' ? PG_SERIAL_TYPE_OPTIONS : []),
              ...(model.dialect === 'mysql' ? ["enum('a','b')", "set('x','y')"] : []),
              ...enumNames,
            ].map((x) => (
              <option key={x} value={x} />
            ))}
          </datalist>
        )}
        <ul className="list-none overflow-hidden rounded-sm border border-border bg-surface p-0">
          {cols.map((c, i) => {
            const open = !isChild && openCol === c.id;
            const isPk = !!pk?.columns.includes(c.id);
            const isPartKey = partKeyCols.has(c.id);
            const mysqlSplit = open && model.dialect === 'mysql' ? splitMysqlTypeModifiers(c.type) : null;
            const isMysqlZerofill = !!mysqlSplit && !!(c.ext?.mysql?.zerofill || mysqlSplit.zerofill);
            const isMysqlUnsigned =
              !!mysqlSplit && !!(c.ext?.mysql?.unsigned || mysqlSplit.unsigned || isMysqlZerofill);
            // PG serial 形态（整数类型 + 默认值指向序列 + 序列归属此列）：折叠行显示 serial，类型框显示 serial (integer)
            const serial = columnSerial(model, c);
            const rowType = serial ? serial.kind : shortType(typeLabel(model, c));
            // 提示只在列仍是 serial 形态时显示：清空默认值、改成其他类型或协作者改动后自动消失
            const showSerialHint = open && serial !== null && serialHintCol === c.id;
            // 显式 NOT NULL 与引擎推断的非空分开（SQL Server 持久化计算列，ADR 0019）：复选框只绑显式，徽标按有效值
            // 只由推断得出的 NN 用虚线框区分（不降对比度）；鼠标悬停看 title，读屏经行按钮的 aria-describedby 读到同一句
            const rowInferredId = `${nnInferredBaseId}-row-${c.id}`;
            const hintInferredId = `${nnInferredBaseId}-hint-${c.id}`;
            const showRowInferred = showRowInferredDescription(model, c, isPk);
            // SQLite 非 STRICT 表的无类型列：类型框下说明 BLOB 亲和性
            const showUntypedHint = open && !sqliteStrict && isUntypedColumn(model, c);
            // 单列 INT / BIGINT 等整数主键不是 rowid 别名，说明为什么没有 AUTOINCREMENT
            const showNotRowidAliasHint =
              open &&
              model.dialect === 'sqlite' &&
              isPk &&
              pk?.columns.length === 1 &&
              !table.ext?.sqlite?.withoutRowid &&
              c.generated === null &&
              /INT/i.test(c.type) &&
              c.type.trim().toUpperCase() !== 'INTEGER';
            if (isChild) {
              return (
                <li
                  key={c.id}
                  className="flex h-[var(--row-h)] items-center gap-1.5 border-border px-2.5 text-sm not-first:border-t"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-text-2">{c.name}</span>
                  <span
                    className={cx('truncate font-mono text-xs', c.typeRef ? 'text-enum' : 'text-text-3')}
                    title={serial?.label}
                  >
                    {rowType}
                  </span>
                  <span className="flex w-[52px] justify-end gap-[3px]">
                    <ColumnNotNullBadge model={model} column={c} inferredTitle={t('insp.notNullInferred')} />
                  </span>
                </li>
              );
            }
            return (
              <li key={c.id} className="border-border not-first:border-t">
                <button
                  type="button"
                  aria-expanded={open}
                  aria-describedby={showRowInferred ? rowInferredId : undefined}
                  onClick={() => {
                    setOpenCol(open ? null : c.id);
                    setSerialHintCol(null);
                    setGenDraftCol(null);
                    setGenDraftErr(null);
                  }}
                  className={cx(
                    'flex h-[var(--row-h)] w-full items-center gap-1.5 pr-2 pl-1.5 text-left text-sm',
                    open ? 'bg-primary-soft' : 'hover:bg-surface-hover',
                  )}
                >
                  {open ? (
                    <ChevronDown size={14} aria-hidden="true" className="text-text-3" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" className="text-text-3" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
                  {isUntypedColumn(model, c) ? (
                    <span className="truncate font-sans text-xs text-text-3 italic">{t('insp.untyped')}</span>
                  ) : (
                    <span
                      className={cx('truncate font-mono text-xs', c.typeRef ? 'text-enum' : 'text-text-3')}
                      title={serial?.label}
                    >
                      {rowType}
                    </span>
                  )}
                  <span className="flex min-w-[52px] shrink-0 justify-end gap-[3px]">
                    {isPk && <b className="flag pk">PK</b>}
                    {fkCols.has(c.id) && <b className="flag fk">FK</b>}
                    {isPartKey && <b className="flag">PT</b>}
                    {!isPk && (
                      <ColumnNotNullBadge
                        model={model}
                        column={c}
                        inferredTitle={t('insp.notNullInferred')}
                      />
                    )}
                  </span>
                </button>
                {showRowInferred && (
                  <span id={rowInferredId} className="sr-only">
                    {t('insp.notNullInferred')}
                  </span>
                )}
                {open && (
                  <div className="space-y-2 border-t border-border bg-surface-2 px-2.5 pt-2.5 pb-3">
                    <div className="grid grid-cols-2 gap-2">
                      <Labeled label={t('insp.columnName')}>
                        <Field
                          ws={ws}
                          label={`${t('insp.columnName')} ${c.name}`}
                          value={c.name}
                          basisIds={[c.id, table.id]}
                          mono
                          autoFocus={focusNew === c.id}
                          onCommit={(v, b) => ws.act('renameColumn', { id: c.id, name: v.trim() }, b)}
                        />
                      </Labeled>
                      <Labeled label={t('insp.type')}>
                        <Field
                          ws={ws}
                          label={`${t('insp.type')} ${c.name}`}
                          value={serial?.label ?? typeLabel(model, c)}
                          list={typesId}
                          placeholder={
                            model.dialect === 'sqlite' && !sqliteStrict
                              ? t('insp.sqliteUntypedPlaceholder')
                              : undefined
                          }
                          basisIds={
                            model.dialect === 'pg'
                              ? // 改成 serial 会改写（或新建）归属此列的序列，派生序列名还取决于表名
                                [c.id, table.id, ...idx.sequencesOwnedBy(c.id).map((s) => s.id)]
                              : model.dialect === 'sqlite'
                                ? // 能否清空 / 用哪些类型取决于表的 STRICT 选项
                                  [c.id, table.id]
                                : [c.id]
                          }
                          mono
                          disabled={isPartKey}
                          validate={validateColumnType}
                          describedBy={
                            model.dialect === 'mysql'
                              ? mysqlTypeHintId
                              : showSerialHint
                                ? serialHintId
                                : showUntypedHint
                                  ? untypedHintId
                                  : undefined
                          }
                          onCommit={(v, b) => {
                            // 只在显示写法前后加了空格：不算修改
                            if (serial && v.trim() === serial.label) return;
                            const parsed = parseType(model, v, idx);
                            if (model.dialect === 'mysql') {
                              const { baseType, unsigned, zerofill } = splitMysqlTypeModifiers(parsed.type);
                              let usedTypeOp = false;
                              if (baseType !== c.type || parsed.typeRef !== c.typeRef) {
                                if (
                                  !ws.act(
                                    'setColumnType',
                                    { id: c.id, type: baseType, typeRef: parsed.typeRef },
                                    b,
                                  )
                                )
                                  return;
                                usedTypeOp = true;
                              }
                              if (
                                (unsigned || zerofill) &&
                                c.generated === null &&
                                isMysqlUnsignedEligibleType(baseType)
                              ) {
                                updateMysqlColumnExt(
                                  c,
                                  { unsigned: true, ...(zerofill ? { zerofill: true } : {}) },
                                  usedTypeOp ? undefined : b,
                                );
                              } else if (
                                !usedTypeOp &&
                                !isMysqlUnsignedEligibleType(baseType) &&
                                (c.ext?.mysql?.unsigned || c.ext?.mysql?.zerofill)
                              ) {
                                updateMysqlColumnExt(c, { unsigned: undefined, zerofill: undefined }, b);
                              }
                              return;
                            }
                            // serial 列重新选成普通整数类型：只改类型（类型相同就什么都不改），默认值与序列不动，提示自增仍保留
                            const keepsSerial = keepsSerialOnPlainInteger(model, c, parsed);
                            const unchanged = parsed.type === c.type && parsed.typeRef === c.typeRef;
                            if (!unchanged && !ws.act('setColumnType', { id: c.id, ...parsed }, b)) return;
                            setSerialHintCol(keepsSerial ? c.id : null);
                            if (keepsSerial) announceSerialHint(t('insp.serialKeptHint'));
                          }}
                        />
                      </Labeled>
                    </div>
                    {model.dialect === 'mysql' && (
                      <p id={mysqlTypeHintId} className="hint m-0">
                        {t('insp.mysqlTypeHint')}
                      </p>
                    )}
                    {showSerialHint && (
                      <p id={serialHintId} className="hint m-0 block">
                        {t('insp.serialKeptHint')}
                      </p>
                    )}
                    {showUntypedHint && (
                      <p id={untypedHintId} className="hint m-0">
                        {t('insp.sqliteUntypedHint')}
                      </p>
                    )}
                    {isPartKey && <p className="hint">{t('part.keyColLockedHint')}</p>}
                    <ColumnDefaultEditor ws={ws} model={model} column={c} readOnly={locked} />
                    <ColumnGeneratedEditor
                      ws={ws}
                      model={model}
                      column={c}
                      tableIds={tableIds}
                      isPk={isPk}
                      targetPgMajor={project.targetPgMajor}
                      readOnly={locked}
                      drafting={genDraftCol === c.id}
                      draftExpr={genDraftExpr}
                      draftStored={genDraftStored}
                      draftErr={genDraftErr}
                      onChangeDraftExpr={(next) => {
                        setGenDraftExpr(next);
                        if (genDraftErr) setGenDraftErr(null);
                      }}
                      onChangeDraftStored={setGenDraftStored}
                      onCancelDraft={() => {
                        setGenDraftCol(null);
                        setGenDraftErr(null);
                        genDraftBasisRef.current = null;
                      }}
                      onCommitDraft={() => {
                        const trimmed = genDraftExpr.trim();
                        if (!trimmed) {
                          setGenDraftErr(t('insp.generatedExprRequired'));
                          return;
                        }
                        const virtualGen = canUseVirtualGenerated(model, c, isPk, project.targetPgMajor);
                        const stored = virtualGen.allowed ? genDraftStored : true;
                        const basis = genDraftBasisRef.current ?? ws.client.basisOf([c.id, ...tableIds]);
                        if (
                          ws.act('setGenerated', { id: c.id, generated: { expr: trimmed, stored } }, basis)
                        ) {
                          setGenDraftCol(null);
                          setGenDraftExpr('');
                          setGenDraftErr(null);
                          genDraftBasisRef.current = null;
                        }
                      }}
                    />
                    <ColumnCollationEditor
                      ws={ws}
                      model={model}
                      column={c}
                      isPartKey={isPartKey}
                      readOnly={locked}
                    />
                    <div className="flex items-center gap-1">
                      <div className="checks flex-1">
                        <ColumnNotNullCheckbox
                          model={model}
                          column={c}
                          hintId={hintInferredId}
                          label={t('insp.notNull')}
                          onChange={(on) => ws.act('setNotNull', { id: c.id, notNull: on })}
                        />
                        <label>
                          <input
                            type="checkbox"
                            checked={isPk}
                            disabled={
                              !isPk &&
                              ((model.dialect === 'sqlite' && c.generated !== null) ||
                                ((model.dialect === 'pg' || model.dialect === 'mysql') &&
                                  c.generated !== null &&
                                  !c.generated.stored) ||
                                (model.dialect === 'mssql' &&
                                  (!!c.ext?.mssql?.sparse || (c.generated !== null && !c.generated.stored))))
                            }
                            onChange={(e) => setPk(c.id, e.target.checked)}
                          />
                          {t('insp.pk')}
                        </label>
                        {c.generated === null &&
                          genDraftCol !== c.id &&
                          (() => {
                            const enableGen = canEnableGeneratedColumn(model, c, isPartKey);
                            return (
                              <label title={enableGen.reasonKey ? t(enableGen.reasonKey) : undefined}>
                                <input
                                  type="checkbox"
                                  name={`generatedToggle_${c.id}`}
                                  checked={false}
                                  disabled={!enableGen.allowed}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      genDraftBasisRef.current = ws.client.basisOf([c.id, ...tableIds]);
                                      setGenDraftCol(c.id);
                                      setGenDraftExpr('');
                                      setGenDraftStored(true);
                                      setGenDraftErr(null);
                                    }
                                  }}
                                />
                                {t('insp.generated')}
                              </label>
                            );
                          })()}
                        {model.dialect === 'pg' && (isIntegerColumn(c) || c.identity !== null) && (
                          <label
                            title={
                              table.partitionBy !== null && pgBlocksPartitionIdentity && !c.identity
                                ? t('part.identityRequiresPg17', { target: project.targetPgMajor })
                                : undefined
                            }
                          >
                            <input
                              type="checkbox"
                              checked={c.identity !== null}
                              disabled={
                                c.generated !== null ||
                                (table.partitionBy !== null && pgBlocksPartitionIdentity && !c.identity)
                              }
                              onChange={(e) =>
                                ws.act('setIdentity', {
                                  id: c.id,
                                  identity: e.target.checked ? { always: false } : null,
                                })
                              }
                            />
                            {t('part.identity')}
                          </label>
                        )}
                        {model.dialect === 'sqlite' &&
                          isPk &&
                          pk?.columns.length === 1 &&
                          c.type.trim().toUpperCase() === 'INTEGER' &&
                          !table.ext?.sqlite?.withoutRowid && (
                            <label>
                              <input
                                type="checkbox"
                                checked={!!c.ext?.sqlite?.autoincrement}
                                disabled={c.generated !== null}
                                onChange={(e) =>
                                  ws.act('setColumnExt', {
                                    id: c.id,
                                    ext: e.target.checked
                                      ? { ...c.ext, sqlite: { autoincrement: true } }
                                      : null,
                                  })
                                }
                              />
                              {t('insp.sqliteAutoincrement')}
                            </label>
                          )}
                      </div>
                      <IconButton
                        label={`${t('insp.moveUp')} ${c.name}`}
                        size="sm"
                        disabled={i === 0}
                        onClick={() => ws.act('moveColumn', { id: c.id, before: cols[i - 1]!.id })}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={`${t('insp.moveDown')} ${c.name}`}
                        size="sm"
                        disabled={i === cols.length - 1}
                        onClick={() => ws.act('moveColumn', { id: c.id, before: cols[i + 2]?.id ?? null })}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </IconButton>
                      {clip && !locked && (
                        <IconButton
                          label={t('clip.copyColumn', { name: c.name })}
                          size="sm"
                          onClick={() => clip.copyItems(table.id, [c.id])}
                        >
                          <Copy size={14} aria-hidden="true" />
                        </IconButton>
                      )}
                      <IconButton
                        label={
                          isPartKey
                            ? t('part.keyColDeleteLocked', { name: c.name })
                            : (model.dialect === 'sqlite' || model.dialect === 'mysql') && cols.length <= 1
                              ? model.dialect === 'sqlite'
                                ? t('insp.sqliteLastColumnLocked', { name: c.name })
                                : t('insp.lastColumnLocked', { name: c.name, dialect: uiSpec.name })
                              : `${t('insp.delete')} ${c.name}`
                        }
                        size="sm"
                        disabled={
                          isPartKey ||
                          ((model.dialect === 'sqlite' || model.dialect === 'mysql') && cols.length <= 1)
                        }
                        className="hover:!text-danger"
                        onClick={() => ws.act('dropColumn', { id: c.id })}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </IconButton>
                    </div>
                    <ColumnNotNullInferredHint
                      model={model}
                      column={c}
                      id={hintInferredId}
                      text={t('insp.notNullInferredHint')}
                    />
                    {model.dialect === 'pg' && c.identity !== null && (
                      <PgIdentityOptionsEditor
                        ws={ws}
                        model={model}
                        column={c}
                        tableId={table.id}
                        readOnly={locked}
                      />
                    )}
                    {model.dialect === 'pg' && c.notNull && (
                      <PgNotNullNameEditor
                        ws={ws}
                        model={model}
                        column={c}
                        tableId={table.id}
                        targetPgMajor={project.targetPgMajor}
                        readOnly={locked}
                      />
                    )}
                    {showNotRowidAliasHint && (
                      <p className="hint m-0">{t('insp.sqliteNotRowidAliasHint', { type: c.type })}</p>
                    )}
                    {model.dialect === 'mysql' && mysqlSplit && (
                      <div className="space-y-2 border-t border-border pt-2">
                        <div className="checks">
                          <label>
                            <input
                              type="checkbox"
                              checked={isMysqlUnsigned}
                              disabled={
                                !isMysqlUnsigned &&
                                (c.generated !== null || !isMysqlUnsignedEligibleType(c.type))
                              }
                              onChange={(e) => {
                                const plan = planMysqlNumericFlagToggle(c, 'unsigned', e.target.checked);
                                if (plan.nextType !== null) {
                                  if (
                                    !ws.act('setColumnType', {
                                      id: c.id,
                                      type: plan.nextType,
                                      typeRef: c.typeRef,
                                    })
                                  ) {
                                    return;
                                  }
                                }
                                updateMysqlColumnExt(c, plan.extPatch);
                              }}
                            />
                            {t('insp.mysqlUnsigned')}
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={isMysqlZerofill}
                              disabled={
                                !isMysqlZerofill &&
                                (c.generated !== null || !isMysqlUnsignedEligibleType(c.type))
                              }
                              onChange={(e) => {
                                const plan = planMysqlNumericFlagToggle(c, 'zerofill', e.target.checked);
                                if (plan.nextType !== null) {
                                  if (
                                    !ws.act('setColumnType', {
                                      id: c.id,
                                      type: plan.nextType,
                                      typeRef: c.typeRef,
                                    })
                                  ) {
                                    return;
                                  }
                                }
                                updateMysqlColumnExt(c, plan.extPatch);
                              }}
                            />
                            {t('insp.mysqlZerofill')}
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={!!c.ext?.mysql?.autoIncrement}
                              disabled={
                                !c.ext?.mysql?.autoIncrement &&
                                (c.generated !== null ||
                                  c.default !== null ||
                                  !isMysqlAutoIncrementType(c.type) ||
                                  cols.some((x) => x.id !== c.id && !!x.ext?.mysql?.autoIncrement))
                              }
                              onChange={(e) => {
                                const on = e.target.checked;
                                if (on && !c.notNull) {
                                  ws.act('setNotNull', { id: c.id, notNull: true });
                                }
                                updateMysqlColumnExt(c, { autoIncrement: on ? true : undefined });
                              }}
                            />
                            {t('insp.mysqlAutoIncrement')}
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={!!c.ext?.mysql?.onUpdateCurrentTimestamp}
                              disabled={
                                !c.ext?.mysql?.onUpdateCurrentTimestamp &&
                                (c.generated !== null || !isMysqlOnUpdateTemporalType(c.type))
                              }
                              onChange={(e) =>
                                updateMysqlColumnExt(c, {
                                  onUpdateCurrentTimestamp: e.target.checked ? true : undefined,
                                })
                              }
                            />
                            {t('insp.mysqlOnUpdateCurrentTimestamp')}
                          </label>
                        </div>
                        {c.ext?.mysql?.autoIncrement && !isMysqlColIndexedFirst(c.id) && (
                          <p className="hint m-0 text-warn">{t('insp.mysqlAutoIncrementIndexHint')}</p>
                        )}
                        <Labeled label={t('insp.mysqlCharset')}>
                          <Field
                            ws={ws}
                            label={`${t('insp.mysqlCharset')} ${c.name}`}
                            placeholder="utf8mb4"
                            value={c.ext?.mysql?.charset ?? ''}
                            basisIds={[c.id]}
                            mono
                            validate={validateMysqlSafeIdent}
                            onCommit={(v, b) =>
                              updateMysqlColumnExt(c, { charset: v.trim() || undefined }, b)
                            }
                          />
                        </Labeled>
                      </div>
                    )}
                    {model.dialect === 'mssql' && (
                      <div className="space-y-2 border-t border-border pt-2">
                        <div className="checks">
                          <label>
                            <input
                              type="checkbox"
                              checked={!!c.ext?.mssql?.identity}
                              disabled={
                                !c.ext?.mssql?.identity &&
                                (c.generated !== null ||
                                  c.default !== null ||
                                  !!c.ext?.mssql?.sparse ||
                                  !isMssqlIdentityEligibleType(c.type) ||
                                  cols.some((x) => x.id !== c.id && !!x.ext?.mssql?.identity))
                              }
                              onChange={(e) => {
                                const on = e.target.checked;
                                if (on && !c.notNull) {
                                  ws.act('setNotNull', { id: c.id, notNull: true });
                                }
                                updateMssqlColumnExt(c, {
                                  identity: on ? { seed: '1', increment: '1' } : undefined,
                                });
                              }}
                            />
                            {t('insp.mssqlIdentity')}
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={!!c.ext?.mssql?.sparse}
                              disabled={
                                !c.ext?.mssql?.sparse &&
                                (c.notNull ||
                                  isPk ||
                                  c.default !== null ||
                                  !!c.ext?.mssql?.identity ||
                                  c.generated !== null ||
                                  !!c.ext?.mssql?.rowguidcol)
                              }
                              onChange={(e) => {
                                const on = e.target.checked;
                                if (
                                  on &&
                                  (c.notNull ||
                                    isPk ||
                                    c.default !== null ||
                                    !!c.ext?.mssql?.identity ||
                                    c.generated !== null ||
                                    !!c.ext?.mssql?.rowguidcol)
                                ) {
                                  return;
                                }
                                updateMssqlColumnExt(c, { sparse: on ? true : undefined });
                              }}
                            />
                            {t('insp.mssqlSparse')}
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={!!c.ext?.mssql?.rowguidcol}
                              disabled={
                                !c.ext?.mssql?.rowguidcol &&
                                (mssqlNormalizeType(c.type) !== 'uniqueidentifier' ||
                                  !!c.ext?.mssql?.sparse ||
                                  c.generated !== null)
                              }
                              onChange={(e) =>
                                updateMssqlColumnExt(c, { rowguidcol: e.target.checked ? true : undefined })
                              }
                            />
                            {t('insp.mssqlRowguidcol')}
                          </label>
                        </div>
                        {c.ext?.mssql?.identity && (
                          <div className="grid grid-cols-2 gap-2">
                            <Labeled label={t('insp.mssqlIdentitySeed')}>
                              <Field
                                ws={ws}
                                label={`${t('insp.mssqlIdentitySeed')} ${c.name}`}
                                value={c.ext.mssql.identity.seed}
                                basisIds={[c.id]}
                                mono
                                validate={(v) => (/^-?\d+$/.test(v) ? null : t('insp.mssqlIdentityIntErr'))}
                                onCommit={(v, b) =>
                                  updateMssqlColumnExt(
                                    c,
                                    {
                                      identity: {
                                        seed: v.trim(),
                                        increment: c.ext?.mssql?.identity?.increment ?? '1',
                                      },
                                    },
                                    b,
                                  )
                                }
                              />
                            </Labeled>
                            <Labeled label={t('insp.mssqlIdentityIncrement')}>
                              <Field
                                ws={ws}
                                label={`${t('insp.mssqlIdentityIncrement')} ${c.name}`}
                                value={c.ext.mssql.identity.increment}
                                basisIds={[c.id]}
                                mono
                                validate={(v) => {
                                  if (!/^-?\d+$/.test(v)) return t('insp.mssqlIdentityIntErr');
                                  if (Number.parseInt(v, 10) === 0) return t('insp.mssqlIdentityIncZeroErr');
                                  return null;
                                }}
                                onCommit={(v, b) =>
                                  updateMssqlColumnExt(
                                    c,
                                    {
                                      identity: {
                                        seed: c.ext?.mssql?.identity?.seed ?? '1',
                                        increment: v.trim(),
                                      },
                                    },
                                    b,
                                  )
                                }
                              />
                            </Labeled>
                          </div>
                        )}
                        {(c.default !== null || !!c.ext?.mssql?.defaultName) && (
                          <div className="field">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="label m-0" aria-hidden="true">
                                {t('insp.mssqlDefaultName')}
                              </span>
                              <span className="flex items-center gap-1">
                                <span className="badge font-mono">
                                  {c.ext?.mssql?.defaultNameMode === 'explicit'
                                    ? t('insp.mssqlDefaultNameExplicit')
                                    : t('insp.mssqlDefaultNameDerived')}
                                </span>
                                {c.ext?.mssql?.defaultNameMode === 'explicit' && (
                                  <button
                                    type="button"
                                    className="btn ghost sm"
                                    onClick={() => resetMssqlDefaultName(c)}
                                  >
                                    {t('insp.mssqlDefaultNameReset')}
                                  </button>
                                )}
                              </span>
                            </div>
                            <Field
                              ws={ws}
                              label={`${t('insp.mssqlDefaultName')} ${c.name}`}
                              placeholder={mssqlDefaultNameOf(c, table.name)}
                              value={c.ext?.mssql?.defaultName ?? ''}
                              basisIds={[c.id, table.id]}
                              mono
                              onCommit={(v, b) => {
                                const trimmed = v.trim();
                                if (trimmed) {
                                  updateMssqlColumnExt(
                                    c,
                                    { defaultName: trimmed, defaultNameMode: 'explicit' },
                                    b,
                                  );
                                } else {
                                  resetMssqlDefaultName(c, b);
                                }
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {table.partitionBy !== null &&
                      pgBlocksPartitionIdentity &&
                      (isIntegerColumn(c) || c.identity !== null) && (
                        <p className={cx('hint', c.identity && 'text-warn')}>
                          {t('part.identityRequiresPg17', { target: project.targetPgMajor })}
                        </p>
                      )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {isChild && <p className="hint">{t('part.inheritedColumns')}</p>}
        {model.dialect === 'pg' && !isChild && (
          <div ref={serialLive} role="status" aria-atomic="true" className="sr-only" />
        )}
        {cols.length === 0 && <p className="hint">{t('insp.noColumns')}</p>}
      </Section>

      <Section
        title={t('insp.constraints')}
        count={(pk ? 1 : 0) + fks.length + uniques.length + checks.length}
        action={
          <>
            {!locked && (
              <Menu
                label={t('insp.addConstraint')}
                trigger={<Plus size={14} aria-hidden="true" />}
                triggerClassName="btn icon ghost sm"
                items={[
                  { label: t('insp.check'), onSelect: () => startAdding('check') },
                  { label: t('insp.uniqueConstraint'), onSelect: () => startAdding('unique') },
                  { label: t('insp.fk'), onSelect: () => startAdding('fk') },
                ]}
              />
            )}
          </>
        }
      >
        <ul className="list-none space-y-0.5 p-0">
          {pk && (
            <Row
              icon={<KeyRound size={14} aria-hidden="true" className="text-pk" />}
              name={pk.name}
              deleteLabel={`${t('insp.delete')} ${pk.name}`}
              onDelete={locked ? undefined : () => ws.act('dropKey', { id: pk.id })}
              onCopy={clip && !isChild && !locked ? () => clip.copyItems(table.id, [pk.id]) : undefined}
              copyLabel={t('clip.copyItem', { name: pk.name })}
            >
              <div>
                {model.dialect === 'mssql' &&
                  `${isMssqlPkClustered(model, pk) ? 'CLUSTERED' : 'NONCLUSTERED'} `}
                ({pk.columns.map(name).join(', ')})
              </div>
              {model.dialect === 'mssql' && !locked && (
                <label className="mt-1 inline-flex items-center gap-1.5 font-sans text-xs text-text-2">
                  <input
                    type="checkbox"
                    checked={isMssqlPkClustered(model, pk)}
                    disabled={!isMssqlPkClustered(model, pk) && hasOtherClustered(pk.id)}
                    title={
                      !isMssqlPkClustered(model, pk) && hasOtherClustered(pk.id)
                        ? t('insp.mssqlClusteredConflict')
                        : undefined
                    }
                    onChange={(e) =>
                      ws.act('setPrimaryKey', {
                        id: pk.id,
                        table: table.id,
                        columns: pk.columns,
                        ext: { mssql: { clustered: e.target.checked } },
                      })
                    }
                  />
                  {t('insp.mssqlClustered')}
                </label>
              )}
            </Row>
          )}
          {fks.map((f) => (
            <Row
              key={f.id}
              icon={<Link2 size={14} aria-hidden="true" className="text-fk" />}
              name={f.name}
              deleteLabel={`${t('insp.delete')} ${f.name}`}
              onDelete={locked ? undefined : () => ws.act('dropKey', { id: f.id })}
              onCopy={clip && !isChild && !locked ? () => clip.copyItems(table.id, [f.id]) : undefined}
              copyLabel={t('clip.copyItem', { name: f.name })}
            >
              {f.columns.map(name).join(', ')} → {name(f.refTable)}.{f.refColumns.map(name).join(', ')}
              {f.onDelete !== 'noAction' && ` · ON DELETE ${f.onDelete}`}
            </Row>
          ))}
          {uniques.map((u) => (
            <Row
              key={u.id}
              icon={<Fingerprint size={14} aria-hidden="true" />}
              name={u.name}
              deleteLabel={`${t('insp.delete')} ${u.name}`}
              onDelete={locked ? undefined : () => ws.act('dropKey', { id: u.id })}
              onCopy={clip && !isChild && !locked ? () => clip.copyItems(table.id, [u.id]) : undefined}
              copyLabel={t('clip.copyItem', { name: u.name })}
            >
              UNIQUE{' '}
              {model.dialect === 'mssql' ? `${u.ext?.mssql?.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} ` : ''}(
              {u.columns.map(name).join(', ')})
            </Row>
          ))}
          {checks.map((k) => (
            <Row
              key={k.id}
              icon={<Check size={14} aria-hidden="true" />}
              name={k.name}
              deleteLabel={`${t('insp.delete')} ${k.name}`}
              onDelete={locked ? undefined : () => ws.act('dropKey', { id: k.id })}
              onCopy={clip && !isChild && !locked ? () => clip.copyItems(table.id, [k.id]) : undefined}
              copyLabel={t('clip.copyItem', { name: k.name })}
            >
              <Field
                ws={ws}
                label={`${t('insp.expr')} ${k.name}`}
                value={k.expr}
                basisIds={[k.id, ...tableIds]}
                mono
                className="inline-edit"
                onCommit={(v, b) => ws.act('setCheckExpr', { id: k.id, expr: v.trim() }, b)}
              />
            </Row>
          ))}
        </ul>
        {!pk && !fks.length && !uniques.length && !checks.length && activeAdding === null && (
          <p className="hint">{t('insp.noConstraints')}</p>
        )}
        {activeAdding === 'check' && (
          <AddForm title={t('insp.addCheck')} onCancel={() => setAdding(null)}>
            <Field
              ws={ws}
              label={t('insp.checkExpr')}
              placeholder="price > 0"
              value=""
              basisIds={tableIds}
              mono
              autoFocus
              onCommit={(v, b) => {
                if (v.trim() && ws.act('addCheck', { id: newId(), table: table.id, expr: v.trim() }, b))
                  setAdding(null);
              }}
            />
            <p className="hint">{t('insp.checkHint', { dialect: uiSpec.name })}</p>
          </AddForm>
        )}
        {activeAdding === 'unique' && (
          <AddForm
            title={t('insp.addUnique')}
            onCancel={() => setAdding(null)}
            submit={
              <button
                type="button"
                className="btn primary"
                disabled={!picked.length}
                onClick={() =>
                  ws.act('addUnique', {
                    id: newId(),
                    table: table.id,
                    columns: picked,
                    ...(model.dialect === 'mssql' && uniqueClustered
                      ? { ext: { mssql: { clustered: true } } }
                      : {}),
                  }) && setAdding(null)
                }
              >
                {t('insp.addUnique')}
              </button>
            }
          >
            <ColumnPicker label={t('insp.pickColumns')} columns={cols} value={picked} onChange={setPicked} />
            {model.dialect === 'mssql' && (
              <div className="space-y-1">
                <label className="check text-sm">
                  <input
                    type="checkbox"
                    checked={uniqueClustered}
                    disabled={hasOtherClustered('')}
                    onChange={(e) => setUniqueClustered(e.target.checked)}
                  />
                  {t('insp.mssqlClustered')}
                </label>
                {hasOtherClustered('') && <p className="hint m-0">{t('insp.mssqlClusteredConflict')}</p>}
              </div>
            )}
          </AddForm>
        )}
        {activeAdding === 'fk' && (
          <AddForm
            title={t('insp.addFk')}
            onCancel={() => setAdding(null)}
            submit={
              <button
                type="button"
                className="btn primary"
                disabled={!fk.col || !fk.ref || !fk.refCol}
                onClick={() =>
                  ws.act('addForeignKey', {
                    id: newId(),
                    table: table.id,
                    columns: [fk.col],
                    refTable: fk.ref,
                    refColumns: [fk.refCol],
                    onDelete: fk.onDelete,
                  }) && setAdding(null)
                }
              >
                {t('insp.addFk')}
              </button>
            }
          >
            <div className="grid grid-cols-2 gap-2">
              <label className="field">
                <span className="label">{t('insp.fkColumn')}</span>
                <select
                  className="select font-mono"
                  value={fk.col}
                  onChange={(e) => setFk({ ...fk, col: e.target.value })}
                >
                  <option value="">—</option>
                  {cols.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="label">{t('insp.refTable')}</span>
                <select
                  className="select font-mono"
                  value={fk.ref}
                  onChange={(e) => setFk({ ...fk, ref: e.target.value, refCol: '' })}
                >
                  <option value="">—</option>
                  {idx
                    .allRef('table')
                    .filter((x) => !x.partitionOf)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span className="label">{t('insp.refColumn')}</span>
                <select
                  className="select font-mono"
                  value={fk.refCol}
                  onChange={(e) => setFk({ ...fk, refCol: e.target.value })}
                >
                  <option value="">—</option>
                  {refCols.map((c) => (
                    <option key={c} value={c}>
                      {name(c)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="label">{t('insp.onDelete')}</span>
                <select
                  className="select font-mono"
                  value={fk.onDelete}
                  onChange={(e) => setFk({ ...fk, onDelete: e.target.value as FkAction })}
                >
                  {FK_ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {t(`insp.fkAction.${a}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {fk.ref && !refCols.length && <p className="hint">{t('insp.fkNoKey')}</p>}
          </AddForm>
        )}
      </Section>

      <Section
        title={t('insp.indexes')}
        count={indexes.length}
        action={
          <>
            {!locked && (
              <IconButton label={t('insp.addIndex')} size="sm" onClick={() => startAdding('index')}>
                <Plus size={14} aria-hidden="true" />
              </IconButton>
            )}
          </>
        }
      >
        <ul className="list-none space-y-0.5 p-0">
          {indexes.map((x) => {
            const colList = x.elements.map((e) => (e.column ? name(e.column) : e.expr)).join(', ');
            const label =
              model.dialect === 'mysql'
                ? `${x.ext?.mysql?.indexType ?? x.method.toUpperCase()} (${colList})`
                : model.dialect === 'mssql'
                  ? `${x.ext?.mssql?.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} (${colList})${
                      x.ext?.mssql?.fillFactor !== undefined
                        ? ` · FILLFACTOR = ${x.ext.mssql.fillFactor}`
                        : ''
                    }`
                  : `${x.method} (${colList})`;
            return (
              <Row
                key={x.id}
                icon={<ListTree size={14} aria-hidden="true" />}
                name={x.name}
                deleteLabel={`${t('insp.delete')} ${x.name}`}
                onDelete={locked ? undefined : () => ws.act('dropKey', { id: x.id })}
                onCopy={clip && !isChild && !locked ? () => clip.copyItems(table.id, [x.id]) : undefined}
                copyLabel={t('clip.copyItem', { name: x.name })}
              >
                {x.unique && 'UNIQUE '}
                {label}
              </Row>
            );
          })}
        </ul>
        {!indexes.length && activeAdding !== 'index' && <p className="hint">{t('insp.noIndexes')}</p>}
        {activeAdding === 'index' && (
          <AddForm
            title={t('insp.addIndex')}
            onCancel={() => setAdding(null)}
            submit={
              <button
                type="button"
                className="btn primary"
                disabled={!picked.length}
                onClick={() => {
                  if (model.dialect === 'mysql') {
                    const isUnique =
                      mysqlIndexType !== 'FULLTEXT' && mysqlIndexType !== 'SPATIAL' && indexUnique;
                    if (
                      ws.act('addIndex', {
                        id: newId(),
                        table: table.id,
                        elements: picked.map((column) => ({ column })),
                        unique: isUnique,
                        method: mysqlIndexType === 'HASH' ? 'hash' : 'btree',
                        ext: { mysql: { indexType: mysqlIndexType } },
                      })
                    ) {
                      setAdding(null);
                    }
                    return;
                  }
                  if (model.dialect === 'mssql') {
                    const parsedFf = parseFillFactorInput(mssqlFillFactor);
                    if (parsedFf === 'invalid') {
                      setMssqlFillFactorErr(t('insp.mssqlFillFactorErr'));
                      return;
                    }
                    const mssqlExt = {
                      ...(mssqlIndexClustered ? { clustered: true } : {}),
                      ...(parsedFf !== null ? { fillFactor: parsedFf } : {}),
                    };
                    if (
                      ws.act('addIndex', {
                        id: newId(),
                        table: table.id,
                        elements: picked.map((column) => ({ column })),
                        unique: indexUnique,
                        ...(Object.keys(mssqlExt).length > 0 ? { ext: { mssql: mssqlExt } } : {}),
                      })
                    ) {
                      setAdding(null);
                    }
                    return;
                  }
                  if (
                    ws.act('addIndex', {
                      id: newId(),
                      table: table.id,
                      elements: picked.map((column) => ({ column })),
                      unique: indexUnique,
                    })
                  ) {
                    setAdding(null);
                  }
                }}
              >
                {t('insp.addIndex')}
              </button>
            }
          >
            <ColumnPicker label={t('insp.pickColumns')} columns={cols} value={picked} onChange={setPicked} />
            {model.dialect === 'mysql' && (
              <label className="field">
                <span className="label">{t('insp.mysqlIndexType')}</span>
                <select
                  aria-label={t('insp.mysqlIndexType')}
                  className="select font-mono"
                  value={mysqlIndexType}
                  onChange={(e) => {
                    const next = e.target.value as MysqlIndexType;
                    setMysqlIndexType(next);
                    if (next === 'FULLTEXT' || next === 'SPATIAL') setIndexUnique(false);
                  }}
                >
                  {MYSQL_INDEX_TYPES.map((it) => (
                    <option key={it} value={it}>
                      {it}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="check text-sm">
              <input
                type="checkbox"
                checked={indexUnique}
                disabled={
                  model.dialect === 'mysql' && (mysqlIndexType === 'FULLTEXT' || mysqlIndexType === 'SPATIAL')
                }
                onChange={(e) => setIndexUnique(e.target.checked)}
              />
              {t('insp.unique')}
            </label>
            {model.dialect === 'mssql' && (
              <div className="space-y-2">
                <div className="space-y-1">
                  <label className="check text-sm">
                    <input
                      type="checkbox"
                      checked={mssqlIndexClustered}
                      disabled={hasOtherClustered('')}
                      onChange={(e) => setMssqlIndexClustered(e.target.checked)}
                    />
                    {t('insp.mssqlClustered')}
                  </label>
                  {hasOtherClustered('') && <p className="hint m-0">{t('insp.mssqlClusteredConflict')}</p>}
                </div>
                <label className="field">
                  <span className="label">{t('insp.mssqlFillFactor')}</span>
                  <input
                    aria-label={t('insp.mssqlFillFactor')}
                    aria-invalid={mssqlFillFactorErr ? true : undefined}
                    aria-describedby={mssqlFillFactorErr ? fillFactorErrId : undefined}
                    className="input font-mono"
                    placeholder="80"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={mssqlFillFactor}
                    onChange={(e) => {
                      setMssqlFillFactor(e.target.value);
                      if (mssqlFillFactorErr) setMssqlFillFactorErr(null);
                    }}
                    onBlur={() => {
                      const parsed = parseFillFactorInput(mssqlFillFactor);
                      setMssqlFillFactorErr(parsed === 'invalid' ? t('insp.mssqlFillFactorErr') : null);
                    }}
                  />
                  {mssqlFillFactorErr && (
                    <p id={fillFactorErrId} className="hint error m-0">
                      {mssqlFillFactorErr}
                    </p>
                  )}
                </label>
              </div>
            )}
          </AddForm>
        )}
      </Section>

      {showPartitionSection && (
        <Section
          title={t('part.section')}
          count={table.partitionBy ? children.length : undefined}
          action={
            !isChild &&
            !strategyLocked &&
            !activeEditingStrategy &&
            !table.partitionBy && (
              <button type="button" className="btn ghost sm" onClick={openStrategyEditor}>
                {t('part.configure')}
              </button>
            )
          }
        >
          {partitionKeyGuard !== null && (
            <Banner kind="warn">
              {t(
                partitionKeyGuard === 'partitioning_toggled' ? 'part.guard.toggled' : 'part.guard.keyChanged',
              )}
            </Banner>
          )}
          {!isChild && !table.partitionBy && !activeEditingStrategy && (
            <p className="hint">
              {publishedUnknown && !locked
                ? t('part.publishedChecking')
                : isPublished && partitionKeyGuard === null
                  ? t('part.publishedHint')
                  : t('part.notPartitioned')}
            </p>
          )}

          {table.partitionBy && !activeEditingStrategy && (
            <div className="space-y-2">
              <div className="rounded-sm border border-border bg-surface px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="badge font-mono uppercase">{spec?.strategy ?? 'PARTITION'}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-text-2">
                    {formatPartitionBy(model, table)}
                  </span>
                </div>
                {!isChild && !strategyLocked && (
                  <div className="mt-2 flex items-center gap-1.5">
                    <button type="button" className="btn sm" onClick={openStrategyEditor}>
                      {t('part.editStrategy')}
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={children.length > 0}
                      title={children.length > 0 ? t('part.clearHasChildren') : undefined}
                      onClick={() => ws.act('setPartitionBy', { id: table.id, partitionBy: null })}
                    >
                      {t('part.clearStrategy')}
                    </button>
                  </div>
                )}
              </div>
              {!isChild && publishedUnknown && !locked && (
                <p className="hint">{t('part.publishedChecking')}</p>
              )}
              {!isChild && isPublished && partitionKeyGuard === null && (
                <p className="hint">{t('part.publishedHint')}</p>
              )}
              {!isChild && pgBlocksPartitionIdentity && identityCols.length > 0 && (
                <Banner kind="warn">
                  {t('part.identityRequiresPg17Banner', {
                    target: project.targetPgMajor,
                    columns: identityCols.map((c) => c.name).join(', '),
                  })}
                </Banner>
              )}
            </div>
          )}

          {activeEditingStrategy && (
            <AddForm
              title={t('part.configure')}
              onCancel={() => setEditingStrategy(false)}
              submit={
                <button
                  type="button"
                  className="btn primary"
                  disabled={!strategyValid}
                  onClick={commitStrategy}
                >
                  {t('part.applyStrategy')}
                </button>
              }
            >
              {pgBlocksPartitionIdentity && identityCols.length > 0 && (
                <Banner kind="warn">
                  {t('part.identityRequiresPg17Banner', {
                    target: project.targetPgMajor,
                    columns: identityCols.map((c) => c.name).join(', '),
                  })}
                </Banner>
              )}
              <label className="field">
                <span className="label">{t('part.strategy')}</span>
                <select
                  name="partitionStrategy"
                  aria-label={t('part.strategy')}
                  className="select font-mono"
                  value={draftStrategy}
                  onChange={(e) => {
                    const next = e.target.value as PartitionStrategy;
                    setDraftStrategy(next);
                    if (next === 'list' && draftKeys.length > 1) {
                      setDraftKeys((ks) => ks.slice(0, 1));
                    }
                  }}
                >
                  <option value="range">RANGE</option>
                  <option value="list">LIST</option>
                  <option value="hash">HASH</option>
                </select>
              </label>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="label">{t('part.keys')}</span>
                  {draftStrategy !== 'list' && (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        setDraftKeys((ks) => [
                          ...ks,
                          {
                            mode: 'column',
                            column: cols[0]?.id ?? '',
                            expr: '',
                            collation: '',
                            opclass: '',
                          },
                        ])
                      }
                    >
                      <Plus size={12} aria-hidden="true" />
                      {t('part.addKey')}
                    </button>
                  )}
                </div>
                {draftStrategy === 'list' && <p className="hint">{t('part.listSingleKey')}</p>}

                {draftKeys.map((k, idx) => (
                  <div key={idx} className="space-y-1.5 rounded-sm border border-border bg-surface p-2">
                    <div className="flex items-center gap-1.5">
                      <select
                        name={`partitionKeyMode_${idx}`}
                        aria-label={`${t('part.keyMode')} ${idx + 1}`}
                        className="select w-24 shrink-0"
                        value={k.mode}
                        onChange={(e) => {
                          const mode = e.target.value as 'column' | 'expr';
                          setDraftKeys((ks) => ks.map((item, i) => (i === idx ? { ...item, mode } : item)));
                        }}
                      >
                        <option value="column">{t('part.keyColumn')}</option>
                        <option value="expr">{t('part.keyExpr')}</option>
                      </select>

                      {k.mode === 'column' ? (
                        <select
                          name={`partitionKeyCol_${idx}`}
                          aria-label={`${t('part.pickColumn')} ${idx + 1}`}
                          className="select min-w-0 flex-1 font-mono"
                          value={k.column}
                          onChange={(e) =>
                            setDraftKeys((ks) =>
                              ks.map((item, i) => (i === idx ? { ...item, column: e.target.value } : item)),
                            )
                          }
                        >
                          <option value="">—</option>
                          {cols.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          aria-label={`${t('part.keyExpr')} ${idx + 1}`}
                          className="input min-w-0 flex-1 font-mono"
                          spellCheck={false}
                          placeholder={t('part.keyExprPlaceholder')}
                          value={k.expr}
                          onChange={(e) =>
                            setDraftKeys((ks) =>
                              ks.map((item, i) => (i === idx ? { ...item, expr: e.target.value } : item)),
                            )
                          }
                        />
                      )}

                      {draftKeys.length > 1 && (
                        <IconButton
                          label={`${t('part.removeKey')} ${idx + 1}`}
                          size="sm"
                          onClick={() => setDraftKeys((ks) => ks.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </IconButton>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        aria-label={`${t('part.collation')} ${idx + 1}`}
                        className="input font-mono text-xs"
                        spellCheck={false}
                        placeholder={t('part.collation')}
                        value={k.collation}
                        onChange={(e) =>
                          setDraftKeys((ks) =>
                            ks.map((item, i) => (i === idx ? { ...item, collation: e.target.value } : item)),
                          )
                        }
                      />
                      <input
                        aria-label={`${t('part.opclass')} ${idx + 1}`}
                        className="input font-mono text-xs"
                        spellCheck={false}
                        placeholder={t('part.opclass')}
                        value={k.opclass}
                        onChange={(e) =>
                          setDraftKeys((ks) =>
                            ks.map((item, i) => (i === idx ? { ...item, opclass: e.target.value } : item)),
                          )
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            </AddForm>
          )}

          {table.partitionBy && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1.5">
                <span className="label">{t('part.children')}</span>
                <span className="count">{children.length}</span>
                {!locked && !isChild && spec && (
                  <span className="ml-auto flex items-center gap-1">
                    <button type="button" className="btn ghost sm" onClick={openAddPartition}>
                      <Plus size={12} aria-hidden="true" />
                      {t('part.addChild')}
                    </button>
                    <button type="button" className="btn ghost sm" onClick={openAttachPartition}>
                      {t('part.attachTable')}
                    </button>
                  </span>
                )}
              </div>

              {children.length > 0 && (
                <ul className="list-none space-y-1 p-0">
                  {children.map((ch) => {
                    const isSubPart = ch.partitionBy !== null;
                    const chIsDefault = parsePartitionBound(ch.partitionOf!.bound)?.kind === 'default';
                    return (
                      <li key={ch.id} className="rounded-sm border border-border bg-surface px-2 py-1.5">
                        <div className="flex items-center gap-1.5">
                          <Layers size={13} aria-hidden="true" className="shrink-0 text-text-3" />
                          <button
                            type="button"
                            className="min-w-0 flex-1 truncate text-left font-mono text-sm hover:underline"
                            disabled={false}
                            onClick={() => onSelect(ch.id)}
                          >
                            {ch.name}
                          </button>
                          {isSubPart && <span className="badge shrink-0">{t('part.subPartitionBadge')}</span>}
                          {!locked && (
                            <span className="flex shrink-0 items-center gap-0.5">
                              {!isChild && spec && !isSubPart && (
                                <IconButton
                                  label={t('part.editBoundLabel', { name: ch.name })}
                                  size="sm"
                                  onClick={() => openEditBound(ch, spec)}
                                >
                                  <Pencil size={13} aria-hidden="true" />
                                </IconButton>
                              )}
                              {!isChild && !isSubPart && (
                                <IconButton
                                  label={t('part.detachLabel', { name: ch.name })}
                                  size="sm"
                                  onClick={() => ws.act('detachPartition', { id: ch.id })}
                                >
                                  <Unlink size={13} aria-hidden="true" />
                                </IconButton>
                              )}
                              <IconButton
                                label={t('part.deleteLabel', { name: ch.name })}
                                size="sm"
                                className="hover:!text-danger"
                                onClick={() => ws.act('dropTable', { id: ch.id })}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </IconButton>
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 pl-5 font-mono text-xs text-text-3">
                          {ch.partitionOf!.bound}
                        </div>

                        {!isChild && activeEditingBoundId === ch.id && spec && (
                          <div className="mt-2">
                            <AddForm
                              title={t('part.editBound')}
                              onCancel={() => setEditingBoundId(null)}
                              submit={
                                <button
                                  type="button"
                                  className="btn primary"
                                  disabled={!editBoundStr || !!editBoundError}
                                  onClick={() => {
                                    if (ws.act('setPartitionBound', { id: ch.id, bound: editBoundStr })) {
                                      setEditingBoundId(null);
                                    }
                                  }}
                                >
                                  {t('part.saveBound')}
                                </button>
                              }
                            >
                              <BoundInputs
                                spec={spec}
                                draft={editBoundDraft}
                                onChange={setEditBoundDraft}
                                hasDefault={hasDefaultChild}
                                isSelfDefault={chIsDefault}
                              />
                              {editBoundError && <p className="hint text-danger">{editBoundError}</p>}
                            </AddForm>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {children.length === 0 && activePartForm === null && (
                <p className="hint">{t('part.noChildren')}</p>
              )}

              {activePartForm === 'add' && spec && (
                <AddForm
                  title={t('part.addChild')}
                  onCancel={() => setPartForm(null)}
                  submit={
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!childName.trim() || !formBoundStr || !!formBoundError}
                      onClick={() => {
                        if (
                          ws.act('createPartition', {
                            id: newId(),
                            parent: table.id,
                            name: childName.trim(),
                            bound: formBoundStr,
                          })
                        ) {
                          setPartForm(null);
                        }
                      }}
                    >
                      {t('part.addChild')}
                    </button>
                  }
                >
                  <label className="field">
                    <span className="label">{t('part.childName')}</span>
                    <input
                      aria-label={t('part.childName')}
                      className="input font-mono"
                      spellCheck={false}
                      autoFocus
                      value={childName}
                      onChange={(e) => setChildName(e.target.value)}
                    />
                  </label>
                  <BoundInputs
                    spec={spec}
                    draft={boundDraft}
                    onChange={setBoundDraft}
                    hasDefault={hasDefaultChild}
                  />
                  {formBoundError && <p className="hint text-danger">{formBoundError}</p>}
                </AddForm>
              )}

              {activePartForm === 'attach' && spec && (
                <AddForm
                  title={t('part.attachTable')}
                  onCancel={() => setPartForm(null)}
                  submit={
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!attachTableId || !formBoundStr || !!formBoundError}
                      onClick={() => {
                        if (
                          ws.act('attachPartition', {
                            parent: table.id,
                            child: attachTableId,
                            bound: formBoundStr,
                          })
                        ) {
                          setPartForm(null);
                        }
                      }}
                    >
                      {t('part.attachSubmit')}
                    </button>
                  }
                >
                  {attachCandidates.length === 0 ? (
                    <p className="hint">{t('part.attachNone')}</p>
                  ) : (
                    <>
                      <label className="field">
                        <span className="label">{t('part.attachPickTable')}</span>
                        <select
                          name="attachPartitionTable"
                          aria-label={t('part.attachPickTable')}
                          className="select font-mono"
                          value={attachTableId}
                          onChange={(e) => setAttachTableId(e.target.value)}
                        >
                          {attachCandidates.map((cand) => (
                            <option key={cand.id} value={cand.id}>
                              {cand.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <BoundInputs
                        spec={spec}
                        draft={boundDraft}
                        onChange={setBoundDraft}
                        hasDefault={hasDefaultChild}
                      />
                      {formBoundError && <p className="hint text-danger">{formBoundError}</p>}
                    </>
                  )}
                </AddForm>
              )}
            </div>
          )}
        </Section>
      )}

      {!isChild && sections && sections.length > 0 && onSetSections && (
        <Section title={t('sec.tableSection')}>
          <select
            aria-label={t('sec.tableSection')}
            className="select"
            disabled={locked}
            value={sections.find((s) => s.tables.includes(table.id))?.id ?? ''}
            onChange={(e) => {
              const targetId = e.target.value;
              onSetSections(
                sections.map((s) => ({
                  ...s,
                  tables:
                    s.id === targetId
                      ? [...s.tables.filter((x) => x !== table.id), table.id]
                      : s.tables.filter((x) => x !== table.id),
                })),
              );
            }}
          >
            <option value="">{t('sec.unassigned')}</option>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Section>
      )}
    </fieldset>
  );
};

const KIND_ICON = {
  schema: Folder,
  table: Table2,
  enum: List,
  sequence: Hash,
  extension: Puzzle,
} as const;

/**
 * 表的复制菜单（放在面板标题栏、表单之外，查看者也能用）：复制整张表，或它的全部列 / 约束 / 索引。
 * 单个列、约束、索引的复制按钮在各自的行上（只对编辑者显示，查看者的表单整体禁用）。
 */
const CopyMenu = ({ table, model, clip }: { table: Table; model: Model; clip: ClipCtx }) => {
  const { t } = useTranslation();
  const root = rootTableId(model, table.id);
  const cols = columnsOf(model, root);
  const keys = [
    ...childrenOf(model, table.id, 'primaryKey'),
    ...childrenOf(model, table.id, 'unique'),
    ...childrenOf(model, table.id, 'check'),
    ...childrenOf(model, table.id, 'foreignKey'),
  ];
  const indexes = childrenOf(model, table.id, 'index');
  const child = table.partitionOf !== null;
  const items: MenuItem[] = [
    {
      label: t('clip.copyTable', { name: table.name }),
      icon: <Table2 size={16} aria-hidden="true" />,
      onSelect: () => clip.copyTables([table.id]),
    },
  ];
  if (!child && cols.length)
    items.push({
      label: t('clip.copyAllColumns', { count: cols.length }),
      onSelect: () =>
        clip.copyItems(
          table.id,
          cols.map((c) => c.id),
        ),
      separatorBefore: true,
    });
  if (!child && keys.length)
    items.push({
      label: t('clip.copyAllConstraints', { count: keys.length }),
      onSelect: () =>
        clip.copyItems(
          table.id,
          keys.map((k) => k.id),
        ),
      separatorBefore: !cols.length,
    });
  if (!child && indexes.length)
    items.push({
      label: t('clip.copyAllIndexes', { count: indexes.length }),
      onSelect: () =>
        clip.copyItems(
          table.id,
          indexes.map((x) => x.id),
        ),
      separatorBefore: !cols.length && !keys.length,
    });
  return (
    <Menu
      label={t('clip.copyMenu', { name: table.name })}
      trigger={<Copy size={16} aria-hidden="true" />}
      items={items}
    />
  );
};

/** 画布上多选了几张表：列出表名，提供“复制这些表”和“取消选择” */
const MultiSelection = ({
  ids,
  model,
  clip,
  onClear,
}: {
  ids: readonly string[];
  model: Model;
  clip?: ClipCtx;
  onClear?: () => void;
}) => {
  const { t } = useTranslation();
  const tables = ids.flatMap((id) => {
    const o = model.objects[id];
    return o?.kind === 'table' ? [o] : [];
  });
  return (
    <>
      <div className="flex h-[46px] shrink-0 items-center gap-2 border-b border-border pr-2.5 pl-3.5">
        <Table2 size={16} aria-hidden="true" className="text-text-3" />
        <h2 className="min-w-0 flex-1 truncate text-[length:var(--fs-lg)] font-semibold">
          {t('clip.selectedTables', { count: tables.length })}
        </h2>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto px-3.5 pt-3 pb-5">
        <div className="flex flex-wrap gap-1.5">
          {clip && (
            <button type="button" className="btn" onClick={() => clip.copyTables(tables.map((x) => x.id))}>
              <Copy size={16} aria-hidden="true" />
              {t('clip.copyTables', { count: tables.length })}
            </button>
          )}
          {onClear && (
            <button type="button" className="btn ghost" onClick={onClear}>
              {t('clip.clearSelection')}
            </button>
          )}
        </div>
        <ul className="m-0 list-none space-y-0.5 p-0">
          {tables.map((tb) => (
            <li key={tb.id} className="truncate rounded-sm px-1.5 py-1 font-mono text-sm">
              {model.objects[tb.parent]?.name && getDialect(model.dialect).capabilities.schemas && (
                <span className="text-text-3">{model.objects[tb.parent]!.name}.</span>
              )}
              {tb.name}
            </li>
          ))}
        </ul>
        <p className="hint">{t('clip.multiHint')}</p>
      </div>
    </>
  );
};

const SEQUENCE_TYPES: readonly SequenceOptions['type'][] = ['smallint', 'integer', 'bigint'];

const SequenceInspector = ({
  sequence,
  ws,
  model,
  readOnly,
}: {
  sequence: Sequence;
  ws: Workspace;
  model: Model;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const tr: SequenceTranslator = (key, params) => (params ? t(key, params) : t(key));
  const { pid } = useProject();
  const dialectSpec = getDialect(model.dialect);
  const supportsOwnership = model.dialect === 'pg';
  const typeId = useId();
  const typeErrId = useId();
  const ownedById = useId();
  const seqSchemaId = useId();
  const [rejectedType, setRejectedType] = useState<SequenceOptions['type'] | null>(null);

  const { publishedHeadModel } = usePublishedHeadModel(pid);
  const schemas = useMemo(
    () => (dialectSpec.capabilities.schemas ? availableSchemas(model) : []),
    [dialectSpec.capabilities.schemas, model],
  );
  const canMoveSeq = canMoveObjectToSchema(model, sequence);

  const placeholders = sequenceOptionPlaceholders(model.dialect, sequence.options);
  const typeErrObj = rejectedType
    ? validateSequenceTypeChange(model.dialect, sequence.options, rejectedType)
    : null;
  const typeError =
    typeErrObj && rejectedType
      ? formatSequenceOptionError(typeErrObj, { ...sequence.options, type: rejectedType }, model.dialect, tr)
      : null;

  const ownerColumns = useMemo(
    () => (supportsOwnership ? eligibleSequenceOwnerColumns(model, sequence) : []),
    [model, sequence, supportsOwnership],
  );
  const guardIssues = sequenceMigrationGuardIssues(model.dialect, publishedHeadModel, sequence);
  const currentOwnerMissing =
    sequence.ownedBy !== null && !ownerColumns.some((c) => c.id === sequence.ownedBy);

  const commitNullableBound = (field: 'min' | 'max' | 'start', raw: string, basis: Versions) => {
    const nextVal = raw.trim() || null;
    if (nextVal === sequence.options[field]) return;
    setRejectedType(null);
    ws.act('updateSequence', { id: sequence.id, options: { [field]: nextVal } }, basis);
  };

  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-3 border-0 p-0">
      <Labeled label={t('insp.name')}>
        <Field
          ws={ws}
          name="sequenceName"
          label={t('insp.name')}
          value={sequence.name}
          basisIds={[sequence.id]}
          mono
          onCommit={(v, b) => ws.act('renameSequence', { id: sequence.id, name: v.trim() }, b)}
        />
      </Labeled>
      {dialectSpec.capabilities.schemas && (
        <div className="field">
          <label htmlFor={seqSchemaId} className="label">
            {t('insp.schema')}
          </label>
          <select
            id={seqSchemaId}
            name="sequenceSchema"
            className="select font-mono"
            disabled={!canMoveSeq}
            value={sequence.parent}
            onChange={(e) => {
              const nextSchema = e.target.value;
              if (!nextSchema || nextSchema === sequence.parent) return;
              ws.act(
                'moveToSchema',
                { id: sequence.id, schema: nextSchema },
                ws.client.basisOf([sequence.id, sequence.parent, nextSchema]),
              );
            }}
          >
            {schemas.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {!canMoveSeq && <p className="hint m-0">{t('insp.sequenceMoveOwnedLocked')}</p>}
        </div>
      )}
      {dialectSpec.capabilities.comments && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            name="sequenceComment"
            label={t('insp.comment')}
            placeholder={t('insp.commentPlaceholder')}
            value={sequence.comment ?? ''}
            basisIds={[sequence.id]}
            onCommit={(v, b) => ws.act('setComment', { id: sequence.id, comment: v.trim() || null }, b)}
          />
        </Labeled>
      )}
      <Section title={t('insp.sequenceOptions')}>
        <div className="space-y-2.5">
          {guardIssues.map((issue) => (
            <Banner key={issue.code} kind="warn">
              {formatSequenceGuardIssue(issue, tr)}
            </Banner>
          ))}
          <div className="field">
            <label htmlFor={typeId} className="label">
              {t('insp.sequenceType')}
            </label>
            <select
              id={typeId}
              name="sequenceType"
              aria-invalid={typeError ? true : undefined}
              aria-describedby={typeError ? typeErrId : undefined}
              className="select font-mono"
              value={sequence.options.type}
              onChange={(e) => {
                const nextType = e.target.value as SequenceOptions['type'];
                if (nextType === sequence.options.type) return;
                const err = validateSequenceTypeChange(model.dialect, sequence.options, nextType);
                if (err) {
                  setRejectedType(nextType);
                  return;
                }
                setRejectedType(null);
                ws.act(
                  'updateSequence',
                  { id: sequence.id, options: { type: nextType } },
                  ws.client.basisOf([sequence.id]),
                );
              }}
            >
              {SEQUENCE_TYPES.map((tp) => (
                <option key={tp} value={tp}>
                  {sequenceTypeLabel(tp, model.dialect)}
                </option>
              ))}
            </select>
            {typeError && (
              <p id={typeErrId} className="hint error">
                {typeError}
              </p>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Labeled label={t('insp.sequenceIncrement')}>
              <Field
                ws={ws}
                name="sequenceIncrement"
                label={t('insp.sequenceIncrement')}
                value={sequence.options.increment}
                basisIds={[sequence.id]}
                mono
                validate={(trimmed) => {
                  const { error, nextOptions } = validateSequenceOptionField(
                    model.dialect,
                    sequence.options,
                    'increment',
                    trimmed,
                  );
                  return error ? formatSequenceOptionError(error, nextOptions, model.dialect, tr) : null;
                }}
                onCommit={(v, b) => {
                  const nextVal = v.trim();
                  if (nextVal === sequence.options.increment) return;
                  setRejectedType(null);
                  ws.act('updateSequence', { id: sequence.id, options: { increment: nextVal } }, b);
                }}
              />
            </Labeled>
            <Labeled label={t('insp.sequenceCache')}>
              <Field
                ws={ws}
                name="sequenceCache"
                label={t('insp.sequenceCache')}
                value={sequence.options.cache}
                placeholder={model.dialect === 'mssql' ? t('insp.sequenceCachePlaceholderMssql') : '1'}
                basisIds={[sequence.id]}
                mono
                inputMode="numeric"
                validate={(trimmed) => {
                  const { error, nextOptions } = validateSequenceOptionField(
                    model.dialect,
                    sequence.options,
                    'cache',
                    trimmed,
                  );
                  return error ? formatSequenceOptionError(error, nextOptions, model.dialect, tr) : null;
                }}
                onCommit={(v, b) => {
                  const nextVal = v.trim();
                  if (nextVal === sequence.options.cache) return;
                  setRejectedType(null);
                  ws.act('updateSequence', { id: sequence.id, options: { cache: nextVal } }, b);
                }}
              />
            </Labeled>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Labeled label={t('insp.sequenceMin')}>
              <Field
                ws={ws}
                name="sequenceMin"
                label={t('insp.sequenceMin')}
                value={sequence.options.min ?? ''}
                placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.min })}
                basisIds={[sequence.id]}
                mono
                validate={(trimmed) => {
                  const { error, nextOptions } = validateSequenceOptionField(
                    model.dialect,
                    sequence.options,
                    'min',
                    trimmed,
                  );
                  return error ? formatSequenceOptionError(error, nextOptions, model.dialect, tr) : null;
                }}
                onCommit={(v, b) => commitNullableBound('min', v, b)}
              />
            </Labeled>
            <Labeled label={t('insp.sequenceMax')}>
              <Field
                ws={ws}
                name="sequenceMax"
                label={t('insp.sequenceMax')}
                value={sequence.options.max ?? ''}
                placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.max })}
                basisIds={[sequence.id]}
                mono
                validate={(trimmed) => {
                  const { error, nextOptions } = validateSequenceOptionField(
                    model.dialect,
                    sequence.options,
                    'max',
                    trimmed,
                  );
                  return error ? formatSequenceOptionError(error, nextOptions, model.dialect, tr) : null;
                }}
                onCommit={(v, b) => commitNullableBound('max', v, b)}
              />
            </Labeled>
          </div>
          <Labeled label={t('insp.sequenceStart')}>
            <Field
              ws={ws}
              name="sequenceStart"
              label={t('insp.sequenceStart')}
              value={sequence.options.start ?? ''}
              placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.start })}
              basisIds={[sequence.id]}
              mono
              validate={(trimmed) => {
                const { error, nextOptions } = validateSequenceOptionField(
                  model.dialect,
                  sequence.options,
                  'start',
                  trimmed,
                );
                return error ? formatSequenceOptionError(error, nextOptions, model.dialect, tr) : null;
              }}
              onCommit={(v, b) => commitNullableBound('start', v, b)}
            />
          </Labeled>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                name="sequenceCycle"
                checked={sequence.options.cycle}
                onChange={(e) => {
                  setRejectedType(null);
                  ws.act(
                    'updateSequence',
                    { id: sequence.id, options: { cycle: e.target.checked } },
                    ws.client.basisOf([sequence.id]),
                  );
                }}
              />
              {t('insp.sequenceCycle')}
            </label>
          </div>
          {supportsOwnership && (
            <div className="field">
              <label htmlFor={ownedById} className="label">
                {t('insp.sequenceOwnedBy')}
              </label>
              <select
                id={ownedById}
                name="sequenceOwnedBy"
                className="select font-mono"
                value={sequence.ownedBy ?? ''}
                onChange={(e) => {
                  const nextCol = e.target.value || null;
                  if (nextCol === sequence.ownedBy) return;
                  ws.act(
                    'setSequenceOwnedBy',
                    { id: sequence.id, column: nextCol },
                    ws.client.basisOf(
                      [sequence.id, sequence.ownedBy, nextCol].filter((x): x is string => x !== null),
                    ),
                  );
                }}
              >
                <option value="">{t('insp.sequenceOwnedByNone')}</option>
                {currentOwnerMissing && sequence.ownedBy && (
                  <option value={sequence.ownedBy}>
                    {model.objects[sequence.ownedBy]?.name ?? sequence.ownedBy}
                  </option>
                )}
                {ownerColumns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </Section>
    </fieldset>
  );
};

const InspectorContent = ({
  o,
  onSelect,
  sections,
  onSetSections,
  onOpenSectionManager,
  focusedTableId,
  onFocusTable,
  onExitFocus,
  ...ctx
}: Ctx & {
  o: NonNullable<Model['objects'][string]>;
  onSelect: (id: string | null) => void;
  sections?: CanvasSection[];
  onSetSections?: (next: CanvasSection[]) => void;
  onOpenSectionManager?: () => void;
  focusedTableId?: string | null;
  onFocusTable?: (tableId: string) => void;
  onExitFocus?: () => void;
}) => {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const { ws, readOnly, model } = ctx;
  const schema = 'parent' in o ? model.objects[o.parent]?.name : undefined;
  const Icon =
    o.kind === 'opaque'
      ? o.objType.includes('iew')
        ? Eye
        : FileCode
      : o.kind === 'table' && o.partitionOf
        ? Layers
        : KIND_ICON[o.kind as keyof typeof KIND_ICON];
  const canDelete = o.kind === 'table' && !readOnly;
  const canDeleteSequence = o.kind === 'sequence' && !readOnly && !o.ownedBy;
  const canDeleteExtension = o.kind === 'extension' && !readOnly;
  const schemaBlockReason = o.kind === 'schema' ? schemaDeleteBlockReason(model, o) : null;
  const showSchemaMenu = o.kind === 'schema' && !readOnly;
  const enumRefCols = o.kind === 'enum' ? enumReferencingColumns(model, o.id) : [];
  const enumRefOpaques = o.kind === 'enum' ? enumReferencingOpaques(model, o.id) : [];
  const enumBlocked = enumRefCols.length > 0 || enumRefOpaques.length > 0;
  const showEnumMenu = o.kind === 'enum' && !readOnly;
  const schemaBlockTitle =
    schemaBlockReason === 'mssql_dbo'
      ? t('insp.schemaDeleteBlockedDbo')
      : schemaBlockReason === 'last_schema'
        ? t('insp.schemaDeleteBlockedLast')
        : schemaBlockReason === 'enum_referenced_outside'
          ? t('insp.schemaDeleteBlockedEnumRef')
          : undefined;
  const enumBlockTitle =
    enumRefCols.length > 0 && enumRefOpaques.length > 0
      ? t('insp.enumDeleteBlockedMixed', { cols: enumRefCols.length, objects: enumRefOpaques.length })
      : enumRefCols.length > 0
        ? t('insp.enumDeleteBlocked', { count: enumRefCols.length })
        : enumRefOpaques.length > 0
          ? t('insp.enumDeleteBlockedOpaque', { count: enumRefOpaques.length })
          : undefined;
  const focusTargetId = o.kind === 'table' ? (resolveTopLevelTableId(model, o.id) ?? o.id) : null;
  const isFocusedTable = focusTargetId !== null && focusedTableId === focusTargetId;

  const moreMenuItems: MenuItem[] = [];
  if (o.kind === 'table' && !readOnly) {
    if (onOpenSectionManager) {
      moreMenuItems.push({
        label: t('sec.manage'),
        icon: <Layers size={16} aria-hidden="true" />,
        onSelect: onOpenSectionManager,
      });
    }
    moreMenuItems.push({
      label: t('insp.deleteTable'),
      icon: <Trash2 size={16} aria-hidden="true" />,
      danger: true,
      separatorBefore: Boolean(onOpenSectionManager),
      onSelect: () => setConfirm(true),
    });
  } else if (canDeleteSequence) {
    moreMenuItems.push({
      label: t('insp.deleteSequence'),
      icon: <Trash2 size={16} aria-hidden="true" />,
      danger: true,
      onSelect: () => {
        if (ws.act('dropSequence', { id: o.id })) onSelect(null);
      },
    });
  } else if (showSchemaMenu) {
    moreMenuItems.push({
      label: t('insp.deleteSchema'),
      icon: <Trash2 size={16} aria-hidden="true" />,
      danger: true,
      disabled: schemaBlockReason !== null,
      title: schemaBlockTitle,
      onSelect: () => setConfirm(true),
    });
  } else if (showEnumMenu) {
    moreMenuItems.push({
      label: t('insp.deleteEnum'),
      icon: <Trash2 size={16} aria-hidden="true" />,
      danger: true,
      disabled: enumBlocked,
      title: enumBlockTitle,
      onSelect: () => setConfirm(true),
    });
  } else if (canDeleteExtension) {
    moreMenuItems.push({
      label: t('insp.deleteExtension'),
      icon: <Trash2 size={16} aria-hidden="true" />,
      danger: true,
      onSelect: () => setConfirm(true),
    });
  }

  return (
    <>
      <div className="flex h-[46px] shrink-0 items-center gap-2 border-b border-border pr-2.5 pl-3.5">
        <Icon size={16} aria-hidden="true" className="text-text-3" />
        <h2 className="min-w-0 flex-1 truncate font-mono text-[length:var(--fs-lg)] font-semibold">
          {schema &&
            o.kind !== 'extension' &&
            (getDialect(model.dialect).capabilities.schemas ||
              schema !== getDialect(model.dialect).capabilities.defaultSchema) && (
              <span className="font-normal text-text-3">{schema}.</span>
            )}
          {o.name}
        </h2>
        {o.kind === 'opaque' && <span className="badge">{o.objType}</span>}
        {o.kind === 'table' && ctx.clip && <CopyMenu table={o} model={model} clip={ctx.clip} />}
        {o.kind === 'table' && !o.partitionOf && !readOnly && ctx.clip?.pasteInto && (
          <IconButton label={t('clip.pasteInto', { name: o.name })} onClick={ctx.clip.pasteInto}>
            <ClipboardPaste size={16} aria-hidden="true" />
          </IconButton>
        )}
        {o.kind === 'table' && focusTargetId && (onFocusTable || onExitFocus) && (
          <IconButton
            label={t('sec.focusAction')}
            aria-pressed={isFocusedTable}
            onClick={() => (isFocusedTable ? onExitFocus?.() : onFocusTable?.(focusTargetId))}
          >
            <Focus
              size={16}
              aria-hidden="true"
              className={isFocusedTable ? 'text-primary-text' : undefined}
            />
          </IconButton>
        )}
        {moreMenuItems.length > 0 && (
          <Menu
            label={t('insp.more')}
            trigger={<Ellipsis size={16} aria-hidden="true" />}
            items={moreMenuItems}
          />
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3.5 pt-3 pb-5">
        {o.kind === 'schema' && (
          <SchemaInspector key={o.id} schema={o} ws={ws} model={model} readOnly={readOnly} />
        )}
        {o.kind === 'table' && (
          <TableInspector
            table={o}
            onSelect={onSelect}
            sections={sections}
            onSetSections={onSetSections}
            {...ctx}
          />
        )}
        {o.kind === 'enum' && (
          <EnumInspector key={o.id} enumObj={o} ws={ws} model={model} readOnly={readOnly} />
        )}
        {o.kind === 'sequence' && (
          <SequenceInspector key={o.id} sequence={o} ws={ws} model={model} readOnly={readOnly} />
        )}
        {o.kind === 'extension' && (
          <ExtensionInspector key={o.id} extension={o} ws={ws} model={model} readOnly={readOnly} />
        )}
        {o.kind === 'opaque' && (
          <div className="space-y-3">
            <Banner kind="info">{t('insp.readonlyObject')}</Banner>
            <pre className="code text-xs">
              <Sql text={`${o.ddl.join(';\n\n')};`} />
            </pre>
          </div>
        )}
      </div>
      {canDelete && confirm && (
        <Modal
          open
          onClose={() => setConfirm(false)}
          size="sm"
          title={t('insp.deleteTableTitle', { name: o.name })}
          footer={
            <form
              method="dialog"
              className="flex w-full justify-end gap-2"
              onSubmit={(e) => {
                if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'delete') {
                  ws.act('dropTable', { id: o.id });
                  onSelect(null);
                }
              }}
            >
              <button type="submit" value="cancel" className="btn" autoFocus>
                {t('dlg.cancel')}
              </button>
              <button type="submit" value="delete" className="btn danger solid">
                {t('insp.deleteTable')}
              </button>
            </form>
          }
        >
          <p className="text-sm text-text-2">{t('insp.deleteTableHint')}</p>
        </Modal>
      )}
      {o.kind === 'schema' && confirm && !readOnly && schemaBlockReason === null && (
        <Modal
          open
          onClose={() => setConfirm(false)}
          size="sm"
          title={t('insp.deleteSchemaTitle', { name: o.name })}
          footer={
            <form
              method="dialog"
              className="flex w-full justify-end gap-2"
              onSubmit={(e) => {
                if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'delete') {
                  if (ws.act('dropSchema', { id: o.id })) onSelect(null);
                }
              }}
            >
              <button type="submit" value="cancel" className="btn" autoFocus>
                {t('dlg.cancel')}
              </button>
              <button type="submit" value="delete" className="btn danger solid">
                {t('insp.deleteSchema')}
              </button>
            </form>
          }
        >
          <p className="text-sm text-text-2">
            {t('insp.deleteSchemaHint', { count: schemaChildCounts(model, o.id).total })}
          </p>
        </Modal>
      )}
      {o.kind === 'enum' && confirm && !readOnly && !enumBlocked && (
        <Modal
          open
          onClose={() => setConfirm(false)}
          size="sm"
          title={t('insp.deleteEnumTitle', { name: o.name })}
          footer={
            <form
              method="dialog"
              className="flex w-full justify-end gap-2"
              onSubmit={(e) => {
                if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'delete') {
                  if (ws.act('dropEnum', { id: o.id })) onSelect(null);
                }
              }}
            >
              <button type="submit" value="cancel" className="btn" autoFocus>
                {t('dlg.cancel')}
              </button>
              <button type="submit" value="delete" className="btn danger solid">
                {t('insp.deleteEnum')}
              </button>
            </form>
          }
        >
          <p className="text-sm text-text-2">{t('insp.deleteEnumHint')}</p>
        </Modal>
      )}
      {o.kind === 'extension' && confirm && !readOnly && (
        <Modal
          open
          onClose={() => setConfirm(false)}
          size="sm"
          title={t('insp.deleteExtensionTitle', { name: o.name })}
          footer={
            <form
              method="dialog"
              className="flex w-full justify-end gap-2"
              onSubmit={(e) => {
                if ((e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'delete') {
                  if (ws.act('dropExtension', { id: o.id })) onSelect(null);
                }
              }}
            >
              <button type="submit" value="cancel" className="btn" autoFocus>
                {t('dlg.cancel')}
              </button>
              <button type="submit" value="delete" className="btn danger solid">
                {t('insp.deleteExtension')}
              </button>
            </form>
          }
        >
          <p className="text-sm text-text-2">{t('insp.deleteExtensionHint')}</p>
        </Modal>
      )}
    </>
  );
};

export const Inspector = memo(
  ({
    selected,
    onSelect,
    sections,
    onSetSections,
    onOpenSectionManager,
    focusedTableId,
    onFocusTable,
    onExitFocus,
    multi,
    onClearMulti,
    ...ctx
  }: Ctx & {
    /** 画布上多选的表（≥ 2 时显示多选面板） */
    multi?: readonly string[];
    onClearMulti?: () => void;
    selected: string | null;
    onSelect: (id: string | null) => void;
    sections?: CanvasSection[];
    onSetSections?: (next: CanvasSection[]) => void;
    onOpenSectionManager?: () => void;
    focusedTableId?: string | null;
    onFocusTable?: (tableId: string) => void;
    onExitFocus?: () => void;
  }) => {
    const { t } = useTranslation();
    const { readOnly, model } = ctx;
    const effectiveIndex = useMemo(() => ctx.modelIndex ?? buildModelIndex(model), [model, ctx.modelIndex]);

    if (multi && multi.length > 1)
      return <MultiSelection ids={multi} model={model} clip={ctx.clip} onClear={onClearMulti} />;

    const o = selected ? model.objects[selected] : undefined;
    if (!o || !['schema', 'table', 'enum', 'sequence', 'extension', 'opaque'].includes(o.kind))
      return (
        <div className="p-4">
          <Empty
            icon={<MousePointerClick size={28} strokeWidth={1.5} aria-hidden="true" />}
            title={t('insp.nothingTitle')}
          >
            {t('insp.nothing')}
          </Empty>
        </div>
      );

    // 通过对象 ID 与只读状态联合 key 挂载内容，实时降级只读时自动彻底重置全部内联表单与确认弹窗状态
    return (
      <InspectorContent
        key={`${o.id}:${readOnly ? 'ro' : 'rw'}`}
        o={o}
        onSelect={onSelect}
        sections={sections}
        onSetSections={onSetSections}
        onOpenSectionManager={onOpenSectionManager}
        focusedTableId={focusedTableId}
        onFocusTable={onFocusTable}
        onExitFocus={onExitFocus}
        {...ctx}
        modelIndex={effectiveIndex}
      />
    );
  },
);
