// 属性面板索引区块：四方言索引列表 + 统一新建/原地编辑表单（核心校验与摘要格式化复用 index-editor.ts）。
import {
  type Column,
  dialectIndexCapabilities,
  type Index,
  type Model,
  newId,
  pgMethodSupportsInclude,
  pgMethodSupportsOrder,
  pgMethodSupportsUnique,
  supportsObjectComment,
  type Table,
} from '@dowel/core';
import type { Versions } from '@dowel/sync';
import { ArrowDown, ArrowUp, Copy, ListTree, Pencil, Plus, Trash2, X } from 'lucide-react';
import { type KeyboardEvent, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  addExprElementToDraft,
  availableIncludeColumns,
  buildAddIndexArgs,
  buildUpdateIndexArgs,
  draftFromIndex,
  emptyIndexDraft,
  formatIndexSummary,
  type IndexFormDraft,
  type IndexNullsChoice,
  localizeIndexValidationError,
  moveElementInDraft,
  MYSQL_INDEX_TYPES,
  type MysqlIndexType,
  parseFillFactorInput,
  pgMethodOptions,
  removeElementFromDraft,
  toggleColumnInDraft,
  toggleIncludeColumn,
  updateElementInDraft,
  validateAndBuildIndexPayload,
} from '../index-editor.ts';
import {
  buildAtomicEditOps,
  buildCreateWithCommentOps,
  buildKeyMetaOps,
  dispatchAtomicOps,
  draftFromKeyMeta,
  emptyKeyMetaDraft,
  isIndexDefUnchanged,
  type KeyMetaDraft,
  localizeKeyRenameError,
} from '../key-meta-editor.ts';
import type { Workspace } from '../workspace.ts';
import { KeyCommentPreview, KeyMetaFields, KeyNameModeBadge } from './KeyMetaControls.tsx';
import { cx, IconButton } from './ui.tsx';

export interface IndexSectionProps {
  model: Model;
  table: Table;
  cols: readonly Column[];
  indexes: readonly Index[];
  ws: Workspace;
  locked: boolean;
  isChild: boolean;
  clip?: { copyItems: (tableId: string, itemIds: string[]) => void };
  hasOtherClustered: (excludeId: string) => boolean;
}

type FormMode = { kind: 'add' } | { kind: 'edit'; id: string };

const guardImeEnter = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'Enter' && e.nativeEvent.isComposing) {
    e.preventDefault();
  }
};

export const IndexSection = ({
  model,
  table,
  cols,
  indexes,
  ws,
  locked,
  isChild,
  clip,
  hasOtherClustered,
}: IndexSectionProps) => {
  const { t } = useTranslation();
  const dialect = model.dialect;
  const caps = dialectIndexCapabilities(dialect);

  const [prevTableId, setPrevTableId] = useState(table.id);
  const [mode, setMode] = useState<FormMode | null>(null);
  const [draft, setDraft] = useState<IndexFormDraft>(() => emptyIndexDraft(dialect));
  const [metaDraft, setMetaDraft] = useState<KeyMetaDraft>(() => emptyKeyMetaDraft());
  const [addComment, setAddComment] = useState('');
  const [formErr, setFormErr] = useState<string | null>(null);
  const [metaErr, setMetaErr] = useState<string | null>(null);
  const [fillFactorErr, setFillFactorErr] = useState<string | null>(null);
  const basisRef = useRef<Versions | undefined>(undefined);

  if (prevTableId !== table.id) {
    setPrevTableId(table.id);
    setMode(null);
    setDraft(emptyIndexDraft(dialect));
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
    setFillFactorErr(null);
  }

  const nameId = useId();
  const addCommentId = useId();
  const methodId = useId();
  const mysqlTypeId = useId();
  const whereId = useId();
  const fillFactorId = useId();
  const fillFactorErrId = useId();

  const activeMode = locked ? null : mode;
  const editingId = activeMode?.kind === 'edit' ? activeMode.id : undefined;
  const colName = (id: string) => model.objects[id]?.name ?? '?';

  const openAdd = () => {
    setDraft(emptyIndexDraft(dialect));
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
    setFillFactorErr(null);
    basisRef.current = undefined;
    setMode({ kind: 'add' });
  };

  const openEdit = (ix: Index) => {
    setDraft(draftFromIndex(dialect, ix));
    setMetaDraft(draftFromKeyMeta(ix));
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
    setFillFactorErr(null);
    basisRef.current = ws.client.basisOf([table.id, ix.id, ...cols.map((c) => c.id)]);
    setMode({ kind: 'edit', id: ix.id });
  };

  const closeForm = () => {
    setMode(null);
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
    setFillFactorErr(null);
  };

  const updateDraft = (updater: (prev: IndexFormDraft) => IndexFormDraft) => {
    setDraft(updater);
    if (formErr) setFormErr(null);
  };

  const pgOrdered = dialect === 'pg' && pgMethodSupportsOrder(draft.method);
  const pgCanUnique = dialect === 'pg' && pgMethodSupportsUnique(draft.method);
  const pgCanInclude = dialect === 'pg' && pgMethodSupportsInclude(draft.method);
  const mysqlSpecial =
    dialect === 'mysql' && (draft.mysqlIndexType === 'FULLTEXT' || draft.mysqlIndexType === 'SPATIAL');
  const uniqueDisabled = (dialect === 'pg' && !pgCanUnique) || (dialect === 'mysql' && mysqlSpecial);
  const clusteredConflict = dialect === 'mssql' && hasOtherClustered(editingId ?? '');
  const showOrderControl = dialect === 'pg' ? pgOrdered : dialect === 'mysql' ? !mysqlSpecial : true;
  const showIncludeSection =
    (dialect === 'pg' && pgCanInclude) || (dialect === 'mssql' && !draft.mssqlClustered);
  const showWhereInput =
    dialect === 'pg' || dialect === 'sqlite' || (dialect === 'mssql' && !draft.mssqlClustered);
  const includeCandidates = showIncludeSection ? availableIncludeColumns(cols, draft, dialect) : [];

  const handleSubmit = () => {
    if (!activeMode) return;
    if (dialect === 'mssql') {
      const parsedFf = parseFillFactorInput(draft.mssqlFillFactor);
      if (parsedFf === 'invalid') {
        setFillFactorErr(t('insp.mssqlFillFactorErr'));
        return;
      }
    }
    const res = validateAndBuildIndexPayload(model, table, draft, {
      mode: activeMode.kind,
      editingId,
      hasOtherClustered: clusteredConflict,
    });
    if (!res.ok) {
      if (res.code === 'invalid_fillfactor') setFillFactorErr(t('insp.mssqlFillFactorErr'));
      else setFormErr(localizeIndexValidationError(res, (k, opts) => (opts ? t(k, opts) : t(k))));
      return;
    }

    if (activeMode.kind === 'add') {
      const id = newId();
      const ops = buildCreateWithCommentOps(
        dialect,
        'index',
        { name: 'addIndex', args: buildAddIndexArgs(id, table.id, res) },
        id,
        addComment,
      );
      if (dispatchAtomicOps(ws, ops)) closeForm();
      else setFormErr(t('insp.indexErrInvalid'));
      return;
    }

    const target = indexes.find((ix) => ix.id === activeMode.id);
    if (!target) {
      closeForm();
      return;
    }
    const metaRes = buildKeyMetaOps(model, target, metaDraft);
    if (!metaRes.ok) {
      setMetaErr(localizeKeyRenameError(metaRes.error, (k, opts) => (opts ? t(k, opts) : t(k))));
      return;
    }
    const updateArgs = buildUpdateIndexArgs(activeMode.id, res);
    const defOp = isIndexDefUnchanged(target, updateArgs) ? null : { name: 'updateIndex', args: updateArgs };
    const ops = buildAtomicEditOps(defOp, metaRes.ops);
    if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
    else setFormErr(t('insp.indexErrInvalid'));
  };

  const editingIndexObj =
    activeMode?.kind === 'edit' ? indexes.find((ix) => ix.id === activeMode.id) : undefined;

  return (
    <section className="space-y-1.5 border-t border-border pt-3">
      <h3 className="section-title">
        {t('insp.indexes')}
        <span className="count">{indexes.length}</span>
        <span className="ml-auto flex items-center gap-1">
          {!locked && (
            <IconButton label={t('insp.addIndex')} size="sm" onClick={openAdd}>
              <Plus size={14} aria-hidden="true" />
            </IconButton>
          )}
        </span>
      </h3>

      <ul className="list-none space-y-0.5 p-0">
        {indexes.map((x) => {
          const summary = formatIndexSummary(model, x);
          const isEditing = editingId === x.id;
          return (
            <li
              key={x.id}
              className={cx(
                'group grid grid-cols-[16px_minmax(0,1fr)_auto_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover',
                isEditing && 'bg-surface-active',
              )}
            >
              <span className="mt-0.5 text-text-3">
                <ListTree size={14} aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-sm">{x.name}</span>
                  <KeyNameModeBadge dialect={dialect} kind="index" nameMode={x.nameMode} />
                </div>
                <div className="font-mono text-xs break-words text-text-3">{summary.primary}</div>
                {summary.badges.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {summary.badges.map((b) => (
                      <span key={b} className="badge font-mono">
                        {b}
                      </span>
                    ))}
                  </div>
                )}
                {summary.includeText && (
                  <div className="font-mono text-xs break-words text-text-3">{summary.includeText}</div>
                )}
                {summary.whereText && (
                  <div className="font-mono text-xs break-words text-text-3">{summary.whereText}</div>
                )}
                <KeyCommentPreview dialect={dialect} kind="index" comment={x.comment} />
              </div>
              {!locked ? (
                <IconButton
                  label={t('insp.editIndexLabel', { name: x.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => openEdit(x)}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {clip && !isChild && !locked ? (
                <IconButton
                  label={t('clip.copyItem', { name: x.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => clip.copyItems(table.id, [x.id])}
                >
                  <Copy size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {!locked ? (
                <IconButton
                  label={`${t('insp.delete')} ${x.name}`}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => {
                    if (editingId === x.id) closeForm();
                    ws.act('dropKey', { id: x.id });
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
            </li>
          );
        })}
      </ul>

      {!indexes.length && !activeMode && <p className="hint">{t('insp.noIndexes')}</p>}

      {activeMode && (
        <form
          key={activeMode.kind === 'edit' ? activeMode.id : 'add'}
          className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmit();
          }}
        >
          <div className="text-xs font-semibold text-text-2">
            {activeMode.kind === 'add' ? t('insp.addIndex') : t('insp.editIndex')}
          </div>

          {activeMode.kind === 'edit' && editingIndexObj && (
            <KeyMetaFields
              key={editingIndexObj.id}
              model={model}
              item={editingIndexObj}
              draft={metaDraft}
              error={metaErr}
              locked={locked}
              onChange={(next) => {
                setMetaDraft(next);
                if (metaErr) setMetaErr(null);
                if (formErr) setFormErr(null);
              }}
            />
          )}

          {activeMode.kind === 'add' && (
            <div className="field">
              <label htmlFor={nameId} className="label">
                {t('insp.indexName')}
              </label>
              <input
                id={nameId}
                name="indexName"
                type="text"
                className="input font-mono"
                placeholder={t('insp.indexNamePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={draft.name}
                onKeyDown={guardImeEnter}
                onChange={(e) => updateDraft((d) => ({ ...d, name: e.target.value }))}
              />
            </div>
          )}

          {/* 列快速勾选：保持与既有 E2E 复选框选择器 100% 兼容 */}
          <fieldset className="checks border-0 p-0">
            <legend className="label mb-1.5 p-0">{t('insp.pickColumns')}</legend>
            {cols.map((c) => {
              const checked = draft.elements.some((el) => el.kind === 'column' && el.column === c.id);
              return (
                <label key={c.id} className="font-mono">
                  <input
                    type="checkbox"
                    name={`keyCol_${c.id}`}
                    checked={checked}
                    onChange={(e) =>
                      updateDraft((d) => toggleColumnInDraft(d, c.id, e.target.checked, undefined, dialect))
                    }
                  />
                  {c.name}
                </label>
              );
            })}
          </fieldset>

          {/* 有序元素明细（排序、表达式与方言专属元素选项） */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-1">
              <span className="label m-0">{t('insp.indexElements')}</span>
              {caps.expressions && (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => updateDraft((d) => addExprElementToDraft(d))}
                >
                  <Plus size={12} aria-hidden="true" />
                  {t('insp.addExprElement')}
                </button>
              )}
            </div>

            {draft.elements.length > 0 && (
              <ol className="list-none space-y-1.5 p-0">
                {draft.elements.map((el, i) => (
                  <li key={el.key} className="space-y-1.5 rounded-sm border border-border bg-surface p-2">
                    <div className="flex items-center gap-1">
                      <span className="w-4 shrink-0 font-mono text-xs text-text-3">{i + 1}.</span>
                      {el.kind === 'column' ? (
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">
                          {colName(el.column)}
                        </span>
                      ) : (
                        <input
                          type="text"
                          name={`expr_${i}`}
                          aria-label={`${t('insp.expr')} ${i + 1}`}
                          className="input min-w-0 flex-1 font-mono text-xs"
                          placeholder={t('insp.indexExprPlaceholder')}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={el.expr}
                          onKeyDown={guardImeEnter}
                          onChange={(e) =>
                            updateDraft((d) => updateElementInDraft(d, i, { expr: e.target.value }))
                          }
                        />
                      )}
                      {showOrderControl && (
                        <button
                          type="button"
                          className="btn ghost sm shrink-0 font-mono"
                          onClick={() => updateDraft((d) => updateElementInDraft(d, i, { desc: !el.desc }))}
                        >
                          {el.desc ? t('insp.indexOrderDesc') : t('insp.indexOrderAsc')}
                        </button>
                      )}
                      <IconButton
                        label={t('insp.indexMoveUp')}
                        size="sm"
                        disabled={i === 0}
                        onClick={() => updateDraft((d) => moveElementInDraft(d, i, -1))}
                      >
                        <ArrowUp size={12} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t('insp.indexMoveDown')}
                        size="sm"
                        disabled={i === draft.elements.length - 1}
                        onClick={() => updateDraft((d) => moveElementInDraft(d, i, 1))}
                      >
                        <ArrowDown size={12} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t('insp.indexRemoveElement')}
                        size="sm"
                        onClick={() => updateDraft((d) => removeElementFromDraft(d, i))}
                      >
                        <X size={12} aria-hidden="true" />
                      </IconButton>
                    </div>

                    {/* PG 元素级：NULLS、opclass、collation */}
                    {dialect === 'pg' && (
                      <div className="grid grid-cols-2 gap-1.5">
                        {pgOrdered && (
                          <select
                            name={`nulls_${i}`}
                            aria-label={`NULLS ${i + 1}`}
                            className="select col-span-2 font-mono text-xs"
                            value={el.nulls}
                            onChange={(e) =>
                              updateDraft((d) =>
                                updateElementInDraft(d, i, {
                                  nulls: e.target.value as IndexNullsChoice,
                                }),
                              )
                            }
                          >
                            <option value="default">{t('insp.indexNullsDefault')}</option>
                            <option value="first">{t('insp.indexNullsFirst')}</option>
                            <option value="last">{t('insp.indexNullsLast')}</option>
                          </select>
                        )}
                        <input
                          type="text"
                          name={`opclass_${i}`}
                          aria-label={`${t('insp.indexOpclass')} ${i + 1}`}
                          className="input font-mono text-xs"
                          placeholder={t('insp.indexOpclassPlaceholder')}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={el.opclass}
                          onKeyDown={guardImeEnter}
                          onChange={(e) =>
                            updateDraft((d) => updateElementInDraft(d, i, { opclass: e.target.value }))
                          }
                        />
                        <input
                          type="text"
                          name={`collation_${i}`}
                          aria-label={`${t('insp.indexElementCollation')} ${i + 1}`}
                          className="input font-mono text-xs"
                          placeholder='pg_catalog."C"'
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={el.collation}
                          onKeyDown={guardImeEnter}
                          onChange={(e) =>
                            updateDraft((d) => updateElementInDraft(d, i, { collation: e.target.value }))
                          }
                        />
                      </div>
                    )}

                    {/* SQLite 元素级：collation */}
                    {dialect === 'sqlite' && (
                      <input
                        type="text"
                        name={`collation_${i}`}
                        aria-label={`${t('insp.indexElementCollation')} ${i + 1}`}
                        className="input font-mono text-xs"
                        placeholder="NOCASE"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={el.collation}
                        onKeyDown={guardImeEnter}
                        onChange={(e) =>
                          updateDraft((d) => updateElementInDraft(d, i, { collation: e.target.value }))
                        }
                      />
                    )}

                    {/* MySQL 元素级：列前缀长度 */}
                    {dialect === 'mysql' && el.kind === 'column' && !mysqlSpecial && (
                      <label className="field">
                        <span className="label">{t('insp.indexPrefixLength')}</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          name={`prefixLength_${i}`}
                          className="input font-mono text-xs"
                          placeholder="64"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={el.prefixLength}
                          onKeyDown={guardImeEnter}
                          onChange={(e) =>
                            updateDraft((d) => updateElementInDraft(d, i, { prefixLength: e.target.value }))
                          }
                        />
                      </label>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>

          {/* 索引级选项（严格按方言显示） */}
          {dialect === 'pg' && (
            <div className="field">
              <label htmlFor={methodId} className="label">
                {t('insp.indexMethod')}
              </label>
              <select
                id={methodId}
                name="method"
                className="select font-mono"
                value={draft.method}
                onChange={(e) => {
                  const nextMethod = e.target.value;
                  updateDraft((d) => ({
                    ...d,
                    method: nextMethod,
                    unique: pgMethodSupportsUnique(nextMethod) ? d.unique : false,
                    nullsNotDistinct: pgMethodSupportsUnique(nextMethod) ? d.nullsNotDistinct : false,
                    include: pgMethodSupportsInclude(nextMethod) ? d.include : [],
                  }));
                }}
              >
                {pgMethodOptions(draft.method).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          )}

          {dialect === 'mysql' && (
            <div className="field">
              <label htmlFor={mysqlTypeId} className="label">
                {t('insp.mysqlIndexType')}
              </label>
              <select
                id={mysqlTypeId}
                name="mysqlIndexType"
                className="select font-mono"
                value={draft.mysqlIndexType}
                onChange={(e) => {
                  const next = e.target.value as MysqlIndexType;
                  updateDraft((d) => ({
                    ...d,
                    mysqlIndexType: next,
                    unique: next === 'FULLTEXT' || next === 'SPATIAL' ? false : d.unique,
                  }));
                }}
              >
                {MYSQL_INDEX_TYPES.map((it) => (
                  <option key={it} value={it}>
                    {it}
                  </option>
                ))}
              </select>
            </div>
          )}

          <label className="check text-sm">
            <input
              type="checkbox"
              name="unique"
              checked={uniqueDisabled ? false : draft.unique}
              disabled={uniqueDisabled}
              onChange={(e) => {
                const checked = e.target.checked;
                updateDraft((d) => ({
                  ...d,
                  unique: checked,
                  nullsNotDistinct: checked ? d.nullsNotDistinct : false,
                }));
              }}
            />
            {t('insp.unique')}
          </label>

          {dialect === 'pg' && pgCanUnique && (draft.unique || draft.nullsNotDistinct) && (
            <label className="check text-sm">
              <input
                type="checkbox"
                name="nullsNotDistinct"
                checked={draft.nullsNotDistinct}
                onChange={(e) => updateDraft((d) => ({ ...d, nullsNotDistinct: e.target.checked }))}
              />
              {t('insp.indexNullsNotDistinct')}
            </label>
          )}

          {dialect === 'mssql' && (
            <div className="space-y-2">
              <div className="space-y-1">
                <label className="check text-sm">
                  <input
                    type="checkbox"
                    name="clustered"
                    checked={draft.mssqlClustered}
                    disabled={clusteredConflict}
                    onChange={(e) => {
                      const cl = e.target.checked;
                      updateDraft((d) => ({
                        ...d,
                        mssqlClustered: cl,
                        include: cl ? [] : d.include,
                        where: cl ? '' : d.where,
                      }));
                    }}
                  />
                  {t('insp.mssqlClustered')}
                </label>
                {clusteredConflict && <p className="hint m-0">{t('insp.mssqlClusteredConflict')}</p>}
              </div>
              <div className="field">
                <label htmlFor={fillFactorId} className="label">
                  {t('insp.mssqlFillFactor')}
                </label>
                <input
                  id={fillFactorId}
                  name="fillFactor"
                  type="text"
                  inputMode="numeric"
                  aria-invalid={fillFactorErr ? true : undefined}
                  aria-describedby={fillFactorErr ? fillFactorErrId : undefined}
                  className="input font-mono"
                  placeholder="80"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={draft.mssqlFillFactor}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => {
                    updateDraft((d) => ({ ...d, mssqlFillFactor: e.target.value }));
                    if (fillFactorErr) setFillFactorErr(null);
                  }}
                  onBlur={() => {
                    const parsed = parseFillFactorInput(draft.mssqlFillFactor);
                    setFillFactorErr(parsed === 'invalid' ? t('insp.mssqlFillFactorErr') : null);
                  }}
                />
                {fillFactorErr && (
                  <p id={fillFactorErrId} className="hint error m-0">
                    {fillFactorErr}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* INCLUDE 覆盖列（PG / SQL Server，使用独立 toggle 按钮避免与键列 checkbox 重名） */}
          {showIncludeSection && includeCandidates.length > 0 && (
            <div className="field">
              <span className="label">{t('insp.indexInclude')}</span>
              <div className="flex flex-wrap gap-1">
                {includeCandidates.map((c) => {
                  const active = draft.include.includes(c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-pressed={active}
                      className={cx(
                        'btn sm font-mono',
                        active ? 'border-primary bg-primary-soft text-primary-text' : 'ghost',
                      )}
                      onClick={() => updateDraft((d) => toggleIncludeColumn(d, c.id))}
                    >
                      {c.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* WHERE 部分/过滤索引条件（PG / SQLite / SQL Server） */}
          {showWhereInput && (
            <div className="field">
              <label htmlFor={whereId} className="label">
                {t('insp.indexWhere')}
              </label>
              <input
                id={whereId}
                name="where"
                type="text"
                className="input font-mono"
                placeholder={t('insp.indexWherePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={draft.where}
                onKeyDown={guardImeEnter}
                onChange={(e) => updateDraft((d) => ({ ...d, where: e.target.value }))}
              />
            </div>
          )}

          {activeMode.kind === 'add' && supportsObjectComment(dialect, 'index') && (
            <div className="field">
              <label htmlFor={addCommentId} className="label">
                {t('insp.comment')}
              </label>
              <input
                id={addCommentId}
                name="indexComment"
                type="text"
                className="input"
                placeholder={t('insp.commentPlaceholder')}
                value={addComment}
                onKeyDown={guardImeEnter}
                onChange={(e) => setAddComment(e.target.value)}
              />
            </div>
          )}

          {formErr && (
            <p className="hint error m-0" role="alert">
              {formErr}
            </p>
          )}

          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              className="btn ghost"
              onMouseDown={(e) => e.preventDefault()}
              onClick={closeForm}
            >
              {t('dlg.cancel')}
            </button>
            <button type="submit" className="btn primary">
              {activeMode.kind === 'add' ? t('insp.addIndex') : t('insp.saveIndex')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
