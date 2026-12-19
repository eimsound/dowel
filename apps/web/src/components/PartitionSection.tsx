// PostgreSQL 多级声明式分区属性面板区块：支持根表、多级子分区表与叶子分区的策略配置、边界编辑、新建/挂载/脱离。
import {
  type Column,
  formatPartitionBy,
  type Model,
  type ModelIndex,
  newId,
  parsePartitionBound,
  type PartitionKey,
  type PartitionSpec,
  type PartitionStrategy,
  type PublishedPartitionChange,
  resolvePartitionBy,
  type Table,
} from '@dowel/core';
import { Layers, Pencil, Plus, Trash2, Unlink } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  type BoundDraft,
  compatibleAttachTables,
  evaluateBoundDraft,
  initBoundDraft,
  type KeyDraft,
} from '../partition-editor.ts';
import type { Workspace } from '../workspace.ts';
import { Banner, IconButton } from './ui.tsx';

const guardImeEnter = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'Enter' && e.nativeEvent.isComposing) {
    e.preventDefault();
  }
};

const PartSubForm = ({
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

export const BoundInputs = ({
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
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="'2025-01-01'"
                    value={fromVal}
                    onKeyDown={guardImeEnter}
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
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="'2026-01-01'"
                    value={toVal}
                    onKeyDown={guardImeEnter}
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
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={t('part.listPlaceholder')}
              value={draft.list}
              onKeyDown={guardImeEnter}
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

/** 子分区表自身相对父表的分区边界编辑与脱离区块（对叶子分区与多级子分区表均开放） */
export const PartitionBoundSection = ({
  model,
  table,
  parentTable,
  parentSpec,
  parentHasDefault,
  ws,
  locked,
}: {
  model: Model;
  table: Table;
  parentTable: Table | undefined;
  parentSpec: PartitionSpec | null;
  parentHasDefault: boolean;
  ws: Workspace;
  locked: boolean;
}) => {
  const { t } = useTranslation();
  const [editingSelfBound, setEditingSelfBound] = useState(false);
  const [editBoundDraft, setEditBoundDraft] = useState<BoundDraft>(() =>
    initBoundDraft(parentSpec ?? { strategy: 'range', keys: [] }, table.partitionOf?.bound),
  );

  if (!table.partitionOf) return null;
  const selfIsDefault = parsePartitionBound(table.partitionOf.bound)?.kind === 'default';
  const activeEditing = !locked && editingSelfBound && parentSpec !== null;
  const evalRes = parentSpec ? evaluateBoundDraft(parentSpec, editBoundDraft) : { bound: '', errorKey: null };
  const editBoundError = evalRes.errorKey ? t(evalRes.errorKey, evalRes.errorParams ?? {}) : null;

  return (
    <section className="space-y-1.5 border-t border-border pt-3">
      <h3 className="section-title">
        {t('part.bound')}
        <span className="ml-auto flex items-center gap-1">
          {!locked && (
            <>
              {parentSpec && (
                <IconButton
                  label={t('part.editBoundLabel', { name: table.name })}
                  size="sm"
                  onClick={() => {
                    setEditBoundDraft(initBoundDraft(parentSpec, table.partitionOf?.bound));
                    setEditingSelfBound(true);
                  }}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              )}
              {parentTable && (
                <IconButton
                  label={t('part.detachLabel', { name: table.name })}
                  size="sm"
                  onClick={() => ws.act('detachPartition', { id: table.id })}
                >
                  <Unlink size={14} aria-hidden="true" />
                </IconButton>
              )}
            </>
          )}
        </span>
      </h3>

      <div className="rounded-sm border border-border bg-surface px-2.5 py-1.5 font-mono text-xs text-text-2">
        {table.partitionOf.bound}
      </div>

      {table.partitionBy && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="badge">{t('part.subPartitionBadge')}</span>
          <span className="font-mono text-xs text-text-3">{formatPartitionBy(model, table)}</span>
        </div>
      )}

      {activeEditing && parentSpec && (
        <PartSubForm
          title={t('part.editBound')}
          onCancel={() => setEditingSelfBound(false)}
          submit={
            <button
              type="button"
              className="btn primary"
              disabled={!evalRes.bound || !!editBoundError}
              onClick={() => {
                if (ws.act('setPartitionBound', { id: table.id, bound: evalRes.bound })) {
                  setEditingSelfBound(false);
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
        </PartSubForm>
      )}
    </section>
  );
};

export interface PartitionSectionProps {
  model: Model;
  modelIndex: ModelIndex;
  table: Table;
  cols: readonly Column[];
  ws: Workspace;
  locked: boolean;
  publishedUnknown: boolean;
  isPublished: boolean;
  partitionKeyGuard: PublishedPartitionChange | null;
  pgBlocksPartitionIdentity: boolean;
  targetPgMajor: number | null;
  onSelect: (id: string | null) => void;
}

/** 分区策略与子分区管理区块（同时适用于根表、叶子分区与任意层级多级子分区表） */
export const PartitionSection = ({
  model,
  modelIndex,
  table,
  cols,
  ws,
  locked,
  publishedUnknown,
  isPublished,
  partitionKeyGuard,
  pgBlocksPartitionIdentity,
  targetPgMajor,
  onSelect,
}: PartitionSectionProps) => {
  const { t } = useTranslation();
  const spec = table.partitionBy ? resolvePartitionBy(model, table) : null;
  const children = modelIndex.partitionsOf(table.id);
  const hasDefaultChild = children.some((c) => parsePartitionBound(c.partitionOf!.bound)?.kind === 'default');
  const identityCols = cols.filter((c) => c.identity !== null);
  const eligibleKeyCols = cols.filter((c) => c.generated === null);

  const [editingStrategy, setEditingStrategy] = useState(false);
  const [draftStrategy, setDraftStrategy] = useState<PartitionStrategy>('range');
  const [draftKeys, setDraftKeys] = useState<KeyDraft[]>([]);
  const [partForm, setPartForm] = useState<'add' | 'attach' | null>(null);
  const [childName, setChildName] = useState('');
  const [attachTableId, setAttachTableId] = useState('');
  const [boundDraft, setBoundDraft] = useState<BoundDraft>(() =>
    initBoundDraft(spec ?? { strategy: 'range', keys: [] }),
  );
  const [editingChildBoundId, setEditingChildBoundId] = useState<string | null>(null);
  const [childBoundDraft, setChildBoundDraft] = useState<BoundDraft>(() =>
    initBoundDraft(spec ?? { strategy: 'range', keys: [] }),
  );

  const strategyLocked = locked || publishedUnknown || isPublished;
  const activeEditingStrategy = !strategyLocked && editingStrategy;
  const activePartForm = locked ? null : partForm;
  const activeEditingChildBoundId = locked ? null : editingChildBoundId;

  const openStrategyEditor = () => {
    setDraftStrategy(spec?.strategy ?? 'range');
    if (spec?.keys.length) {
      setDraftKeys(
        spec.keys.map((k) => ({
          mode: k.column ? 'column' : 'expr',
          column: k.column ?? eligibleKeyCols[0]?.id ?? '',
          expr: k.expr ?? '',
          collation: k.collation ?? '',
          opclass: k.opclass ?? '',
        })),
      );
    } else {
      setDraftKeys([
        { mode: 'column', column: eligibleKeyCols[0]?.id ?? '', expr: '', collation: '', opclass: '' },
      ]);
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
    const allTables = modelIndex.allRef('table');
    while (allTables.some((x) => x.name === `${table.name}_p${n}`)) n++;
    setChildName(`${table.name}_p${n}`);
    setBoundDraft(initBoundDraft(spec));
    setPartForm('add');
  };

  const openAttachPartition = () => {
    if (!spec) return;
    const cands = compatibleAttachTables(model, table, modelIndex);
    setAttachTableId(cands[0]?.id ?? '');
    setBoundDraft(initBoundDraft(spec));
    setPartForm('attach');
  };

  const attachCandidates =
    activePartForm === 'attach' ? compatibleAttachTables(model, table, modelIndex) : [];

  const formBoundEval = spec ? evaluateBoundDraft(spec, boundDraft) : { bound: '', errorKey: null };
  const formBoundStr = formBoundEval.bound;
  const formBoundError = formBoundEval.errorKey
    ? t(formBoundEval.errorKey, formBoundEval.errorParams ?? {})
    : null;

  const childBoundEval = spec ? evaluateBoundDraft(spec, childBoundDraft) : { bound: '', errorKey: null };
  const childBoundStr = childBoundEval.bound;
  const childBoundError = childBoundEval.errorKey
    ? t(childBoundEval.errorKey, childBoundEval.errorParams ?? {})
    : null;

  return (
    <section className="space-y-1.5 border-t border-border pt-3">
      <h3 className="section-title">
        {t('part.section')}
        {table.partitionBy && <span className="count">{children.length}</span>}
        <span className="ml-auto flex items-center gap-1">
          {!strategyLocked && !activeEditingStrategy && !table.partitionBy && (
            <button type="button" className="btn ghost sm" onClick={openStrategyEditor}>
              {t('part.configure')}
            </button>
          )}
        </span>
      </h3>

      {partitionKeyGuard !== null && (
        <Banner kind="warn">
          {t(partitionKeyGuard === 'partitioning_toggled' ? 'part.guard.toggled' : 'part.guard.keyChanged')}
        </Banner>
      )}

      {!table.partitionBy && !activeEditingStrategy && (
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
            {!strategyLocked && (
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
          {publishedUnknown && !locked && <p className="hint">{t('part.publishedChecking')}</p>}
          {isPublished && partitionKeyGuard === null && <p className="hint">{t('part.publishedHint')}</p>}
          {table.partitionOf === null && pgBlocksPartitionIdentity && identityCols.length > 0 && (
            <Banner kind="warn">
              {t('part.identityRequiresPg17Banner', {
                target: targetPgMajor,
                columns: identityCols.map((c) => c.name).join(', '),
              })}
            </Banner>
          )}
        </div>
      )}

      {activeEditingStrategy && (
        <PartSubForm
          title={t('part.configure')}
          onCancel={() => setEditingStrategy(false)}
          submit={
            <button type="button" className="btn primary" disabled={!strategyValid} onClick={commitStrategy}>
              {t('part.applyStrategy')}
            </button>
          }
        >
          {table.partitionOf === null && pgBlocksPartitionIdentity && identityCols.length > 0 && (
            <Banner kind="warn">
              {t('part.identityRequiresPg17Banner', {
                target: targetPgMajor,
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
                        column: eligibleKeyCols[0]?.id ?? '',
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
                      {eligibleKeyCols.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      aria-label={`${t('part.keyExpr')} ${idx + 1}`}
                      className="input min-w-0 flex-1 font-mono"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={t('part.keyExprPlaceholder')}
                      value={k.expr}
                      onKeyDown={guardImeEnter}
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
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder={t('part.collation')}
                    value={k.collation}
                    onKeyDown={guardImeEnter}
                    onChange={(e) =>
                      setDraftKeys((ks) =>
                        ks.map((item, i) => (i === idx ? { ...item, collation: e.target.value } : item)),
                      )
                    }
                  />
                  <input
                    aria-label={`${t('part.opclass')} ${idx + 1}`}
                    className="input font-mono text-xs"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder={t('part.opclass')}
                    value={k.opclass}
                    onKeyDown={guardImeEnter}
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
        </PartSubForm>
      )}

      {table.partitionBy && (
        <div className="space-y-2 pt-1">
          <div className="flex items-center gap-1.5">
            <span className="label">{t('part.children')}</span>
            <span className="count">{children.length}</span>
            {!locked && spec && (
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
                          {spec && (
                            <IconButton
                              label={t('part.editBoundLabel', { name: ch.name })}
                              size="sm"
                              onClick={() => {
                                setChildBoundDraft(initBoundDraft(spec, ch.partitionOf?.bound));
                                setEditingChildBoundId(ch.id);
                              }}
                            >
                              <Pencil size={13} aria-hidden="true" />
                            </IconButton>
                          )}
                          <IconButton
                            label={t('part.detachLabel', { name: ch.name })}
                            size="sm"
                            onClick={() => ws.act('detachPartition', { id: ch.id })}
                          >
                            <Unlink size={13} aria-hidden="true" />
                          </IconButton>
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
                    <div className="mt-0.5 pl-5 font-mono text-xs text-text-3">{ch.partitionOf!.bound}</div>

                    {activeEditingChildBoundId === ch.id && spec && (
                      <div className="mt-2">
                        <PartSubForm
                          title={t('part.editBound')}
                          onCancel={() => setEditingChildBoundId(null)}
                          submit={
                            <button
                              type="button"
                              className="btn primary"
                              disabled={!childBoundStr || !!childBoundError}
                              onClick={() => {
                                if (ws.act('setPartitionBound', { id: ch.id, bound: childBoundStr })) {
                                  setEditingChildBoundId(null);
                                }
                              }}
                            >
                              {t('part.saveBound')}
                            </button>
                          }
                        >
                          <BoundInputs
                            spec={spec}
                            draft={childBoundDraft}
                            onChange={setChildBoundDraft}
                            hasDefault={hasDefaultChild}
                            isSelfDefault={chIsDefault}
                          />
                          {childBoundError && <p className="hint text-danger">{childBoundError}</p>}
                        </PartSubForm>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {children.length === 0 && activePartForm === null && <p className="hint">{t('part.noChildren')}</p>}

          {activePartForm === 'add' && spec && (
            <PartSubForm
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
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  value={childName}
                  onKeyDown={guardImeEnter}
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
            </PartSubForm>
          )}

          {activePartForm === 'attach' && spec && (
            <PartSubForm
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
            </PartSubForm>
          )}
        </div>
      )}
    </section>
  );
};
