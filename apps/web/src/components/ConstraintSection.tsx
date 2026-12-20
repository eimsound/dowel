// 属性面板约束区块：四方言主键（含复合列重排）、外键（复合列 + 目标唯一键）、唯一约束、CHECK 约束与原子原地编辑。
import {
  type Check,
  type Column,
  dialectConstraintCapabilities,
  type FkAction,
  type ForeignKey,
  isMssqlPkClustered,
  listTargetForeignKeyKeys,
  type Model,
  newId,
  type PrimaryKey,
  supportsObjectComment,
  type Table,
  type Unique,
} from '@dowel/core';
import type { Versions } from '@dowel/sync';
import {
  ArrowDown,
  ArrowUp,
  Check as CheckIcon,
  Copy,
  Fingerprint,
  KeyRound,
  Link2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { type KeyboardEvent, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  buildAddCheckArgs,
  buildAddForeignKeyArgs,
  buildAddUniqueArgs,
  buildUpdateCheckArgs,
  buildUpdateForeignKeyArgs,
  buildUpdateUniqueArgs,
  type CheckFormDraft,
  draftFromCheck,
  draftFromForeignKey,
  draftFromPk,
  draftFromUnique,
  emptyCheckDraft,
  emptyForeignKeyDraft,
  emptyPkDraft,
  emptyUniqueDraft,
  type FkMatchType,
  type ForeignKeyFormDraft,
  formatCheckSummary,
  formatForeignKeySummary,
  formatPkSummary,
  formatTargetKeyLabel,
  formatUniqueSummary,
  localizeConstraintValidationError,
  moveForeignKeyPair,
  movePkDraftColumn,
  moveUniqueColumn,
  type PkFormDraft,
  reorderPkColumns,
  selectForeignKeyRefTable,
  selectForeignKeyTargetKey,
  toggleUniqueColumn,
  type UniqueFormDraft,
  updateForeignKeyPair,
  validateAndBuildCheckPayload,
  validateAndBuildForeignKeyPayload,
  validateAndBuildPkUpdateArgs,
  validateAndBuildUniquePayload,
} from '../constraint-editor.ts';
import {
  buildAtomicEditOps,
  buildCreateWithCommentOps,
  buildKeyMetaOps,
  canEditKeyMeta,
  dispatchAtomicOps,
  draftFromKeyMeta,
  emptyKeyMetaDraft,
  isCheckDefUnchanged,
  isForeignKeyDefUnchanged,
  isUniqueDefUnchanged,
  type KeyMetaDraft,
  localizeKeyRenameError,
} from '../key-meta-editor.ts';
import type { Workspace } from '../workspace.ts';
import { Field } from './InspectorField.tsx';
import { KeyCommentPreview, KeyMetaFields, KeyNameModeBadge } from './KeyMetaControls.tsx';
import { cx, IconButton, Menu } from './ui.tsx';

export interface ConstraintSectionProps {
  model: Model;
  table: Table;
  cols: readonly Column[];
  allTables: readonly Table[];
  tableIds: string[];
  pk?: PrimaryKey;
  fks: readonly ForeignKey[];
  uniques: readonly Unique[];
  checks: readonly Check[];
  ws: Workspace;
  locked: boolean;
  isChild: boolean;
  clip?: { copyItems: (tableId: string, itemIds: string[]) => void };
  hasOtherClustered: (excludeId: string) => boolean;
}

type FormMode =
  | { kind: 'add'; target: 'check' | 'unique' | 'fk' }
  | { kind: 'edit'; target: 'pk' | 'check' | 'unique' | 'fk'; id: string };

const guardImeEnter = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'Enter' && e.nativeEvent.isComposing) {
    e.preventDefault();
  }
};

export const ConstraintSection = ({
  model,
  table,
  cols,
  allTables,
  tableIds,
  pk,
  fks,
  uniques,
  checks,
  ws,
  locked,
  isChild,
  clip,
  hasOtherClustered,
}: ConstraintSectionProps) => {
  const { t } = useTranslation();
  const dialect = model.dialect;
  const caps = dialectConstraintCapabilities(dialect);

  const [prevTableId, setPrevTableId] = useState(table.id);
  const [mode, setMode] = useState<FormMode | null>(null);
  const [pkDraft, setPkDraft] = useState<PkFormDraft>(() => emptyPkDraft());
  const [uniqueDraft, setUniqueDraft] = useState<UniqueFormDraft>(() => emptyUniqueDraft());
  const [checkDraft, setCheckDraft] = useState<CheckFormDraft>(() => emptyCheckDraft());
  const [fkDraft, setFkDraft] = useState<ForeignKeyFormDraft>(() => emptyForeignKeyDraft());
  const [metaDraft, setMetaDraft] = useState<KeyMetaDraft>(() => emptyKeyMetaDraft());
  const [addComment, setAddComment] = useState('');
  const [formErr, setFormErr] = useState<string | null>(null);
  const [metaErr, setMetaErr] = useState<string | null>(null);
  const [pkErr, setPkErr] = useState<string | null>(null);
  const basisRef = useRef<Versions | undefined>(undefined);

  // 切换选中表时同步清空草稿与错误，防止跨表污染
  if (prevTableId !== table.id) {
    setPrevTableId(table.id);
    setMode(null);
    setPkDraft(emptyPkDraft());
    setUniqueDraft(emptyUniqueDraft());
    setCheckDraft(emptyCheckDraft());
    setFkDraft(emptyForeignKeyDraft());
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
    setPkErr(null);
  } else if (mode?.kind === 'edit') {
    // 正在编辑的对象被删除、主键换 ID 或主键列集合在外部被修改（例如列列表取消/勾选主键列）时，立刻清理残留表单状态
    const pkColsMatch =
      pk?.id === mode.id &&
      pk.columns.length === pkDraft.columns.length &&
      pk.columns.every((c) => pkDraft.columns.includes(c));
    const stillExists =
      mode.target === 'pk'
        ? pkColsMatch
        : mode.target === 'unique'
          ? uniques.some((x) => x.id === mode.id)
          : mode.target === 'check'
            ? checks.some((x) => x.id === mode.id)
            : fks.some((x) => x.id === mode.id);
    if (!stillExists) {
      setMode(null);
      setPkDraft(emptyPkDraft());
      setMetaDraft(emptyKeyMetaDraft());
      setFormErr(null);
      setMetaErr(null);
    }
  }

  const nameId = useId();
  const addCommentId = useId();
  const checkExprId = useId();
  const fkRefTableId = useId();
  const fkTargetKeyId = useId();
  const fkOnDeleteId = useId();
  const fkOnUpdateId = useId();
  const fkMatchId = useId();

  const activeMode = locked ? null : mode;
  const editingId = activeMode?.kind === 'edit' ? activeMode.id : undefined;
  const colName = (id: string) => model.objects[id]?.name ?? '?';
  const tr = (key: string, opts?: Record<string, unknown>) => (opts ? t(key, opts) : t(key));

  const closeForm = () => {
    setMode(null);
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    setFormErr(null);
    setMetaErr(null);
  };

  const openAdd = (target: 'check' | 'unique' | 'fk') => {
    setFormErr(null);
    setMetaErr(null);
    setPkErr(null);
    setMetaDraft(emptyKeyMetaDraft());
    setAddComment('');
    if (target === 'check') {
      setCheckDraft(emptyCheckDraft());
      basisRef.current = ws.client.basisOf(tableIds);
    } else if (target === 'unique') {
      setUniqueDraft(emptyUniqueDraft());
      basisRef.current = undefined;
    } else {
      setFkDraft(emptyForeignKeyDraft());
      basisRef.current = undefined;
    }
    setMode({ kind: 'add', target });
  };

  const openEditPk = (targetPk: PrimaryKey) => {
    setPkDraft(draftFromPk(model, targetPk));
    setMetaDraft(draftFromKeyMeta(targetPk));
    setMetaErr(null);
    setFormErr(null);
    setPkErr(null);
    basisRef.current = ws.client.basisOf([table.id, targetPk.id, ...cols.map((c) => c.id)]);
    setMode({ kind: 'edit', target: 'pk', id: targetPk.id });
  };

  const openEditUnique = (u: Unique) => {
    setUniqueDraft(draftFromUnique(u));
    setMetaDraft(draftFromKeyMeta(u));
    setMetaErr(null);
    setFormErr(null);
    basisRef.current = ws.client.basisOf([table.id, u.id, ...cols.map((c) => c.id)]);
    setMode({ kind: 'edit', target: 'unique', id: u.id });
  };

  const openEditCheck = (ck: Check) => {
    setCheckDraft(draftFromCheck(ck));
    setMetaDraft(draftFromKeyMeta(ck));
    setMetaErr(null);
    setFormErr(null);
    basisRef.current = ws.client.basisOf([ck.id, ...tableIds]);
    setMode({ kind: 'edit', target: 'check', id: ck.id });
  };

  const openEditFk = (fk: ForeignKey) => {
    setFkDraft(draftFromForeignKey(model, fk));
    setMetaDraft(draftFromKeyMeta(fk));
    setMetaErr(null);
    setFormErr(null);
    basisRef.current = ws.client.basisOf([table.id, fk.id, fk.refTable, ...cols.map((c) => c.id)]);
    setMode({ kind: 'edit', target: 'fk', id: fk.id });
  };

  const handleSubmitPk = () => {
    if (!activeMode || activeMode.target !== 'pk') return;
    if (!pk || pk.id !== activeMode.id) {
      closeForm();
      return;
    }
    const pkRes = validateAndBuildPkUpdateArgs(
      model,
      table,
      pk,
      pkDraft,
      caps.pkClustered && hasOtherClustered(pk.id),
    );
    if (!pkRes.ok) {
      setFormErr(localizeConstraintValidationError(pkRes, tr));
      return;
    }
    const metaRes = buildKeyMetaOps(model, pk, metaDraft);
    if (!metaRes.ok) {
      setMetaErr(localizeKeyRenameError(metaRes.error, tr));
      return;
    }
    const defOp = pkRes.args ? { name: 'setPrimaryKey', args: pkRes.args } : null;
    const ops = buildAtomicEditOps(defOp, metaRes.ops);
    if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
    else setFormErr(t('insp.constraintErrInvalid'));
  };

  const handleReorderPk = (index: number, delta: -1 | 1) => {
    if (!pk || locked) return;
    setPkErr(null);
    const res = reorderPkColumns(model, pk, index, delta);
    if (!res.ok) {
      setPkErr(localizeConstraintValidationError(res, tr));
      return;
    }
    const ok = ws.act('setPrimaryKey', {
      id: pk.id,
      table: table.id,
      columns: res.columns,
    });
    if (!ok) setPkErr(t('insp.constraintErrInvalid'));
  };

  const handleSubmitCheck = () => {
    if (!activeMode || activeMode.target !== 'check') return;
    const res = validateAndBuildCheckPayload(model, table, checkDraft, { mode: activeMode.kind });
    if (!res.ok) {
      setFormErr(localizeConstraintValidationError(res, tr));
      return;
    }
    if (activeMode.kind === 'add') {
      const id = newId();
      const ops = buildCreateWithCommentOps(
        dialect,
        'check',
        { name: 'addCheck', args: buildAddCheckArgs(id, table.id, res) },
        id,
        addComment,
      );
      if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
      else setFormErr(t('insp.constraintErrInvalid'));
      return;
    }
    const target = checks.find((x) => x.id === activeMode.id);
    if (!target) {
      closeForm();
      return;
    }
    const metaRes = buildKeyMetaOps(model, target, metaDraft);
    if (!metaRes.ok) {
      setMetaErr(localizeKeyRenameError(metaRes.error, tr));
      return;
    }
    const updateArgs = buildUpdateCheckArgs(activeMode.id, res);
    const defOp = isCheckDefUnchanged(target, updateArgs) ? null : { name: 'updateCheck', args: updateArgs };
    const ops = buildAtomicEditOps(defOp, metaRes.ops);
    if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
    else setFormErr(t('insp.constraintErrInvalid'));
  };

  const handleSubmitUnique = () => {
    if (!activeMode || activeMode.target !== 'unique') return;
    const conflict = caps.uniqueClustered && hasOtherClustered(editingId ?? '');
    const res = validateAndBuildUniquePayload(model, table, uniqueDraft, {
      mode: activeMode.kind,
      editingId,
      hasOtherClustered: conflict,
    });
    if (!res.ok) {
      setFormErr(localizeConstraintValidationError(res, tr));
      return;
    }
    if (activeMode.kind === 'add') {
      const id = newId();
      const ops = buildCreateWithCommentOps(
        dialect,
        'unique',
        { name: 'addUnique', args: buildAddUniqueArgs(id, table.id, res) },
        id,
        addComment,
      );
      if (dispatchAtomicOps(ws, ops)) closeForm();
      else setFormErr(t('insp.constraintErrInvalid'));
      return;
    }
    const target = uniques.find((x) => x.id === activeMode.id);
    if (!target) {
      closeForm();
      return;
    }
    const metaRes = buildKeyMetaOps(model, target, metaDraft);
    if (!metaRes.ok) {
      setMetaErr(localizeKeyRenameError(metaRes.error, tr));
      return;
    }
    const updateArgs = buildUpdateUniqueArgs(activeMode.id, res);
    const defOp = isUniqueDefUnchanged(target, updateArgs)
      ? null
      : { name: 'updateUnique', args: updateArgs };
    const ops = buildAtomicEditOps(defOp, metaRes.ops);
    if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
    else setFormErr(t('insp.constraintErrInvalid'));
  };

  const handleSubmitFk = () => {
    if (!activeMode || activeMode.target !== 'fk') return;
    const res = validateAndBuildForeignKeyPayload(model, table, fkDraft, { mode: activeMode.kind });
    if (!res.ok) {
      setFormErr(localizeConstraintValidationError(res, tr));
      return;
    }
    if (activeMode.kind === 'add') {
      const id = newId();
      const ops = buildCreateWithCommentOps(
        dialect,
        'foreignKey',
        { name: 'addForeignKey', args: buildAddForeignKeyArgs(id, table.id, res) },
        id,
        addComment,
      );
      if (dispatchAtomicOps(ws, ops)) closeForm();
      else setFormErr(t('insp.constraintErrInvalid'));
      return;
    }
    const target = fks.find((x) => x.id === activeMode.id);
    if (!target) {
      closeForm();
      return;
    }
    const metaRes = buildKeyMetaOps(model, target, metaDraft);
    if (!metaRes.ok) {
      setMetaErr(localizeKeyRenameError(metaRes.error, tr));
      return;
    }
    const updateArgs = buildUpdateForeignKeyArgs(activeMode.id, res);
    const defOp = isForeignKeyDefUnchanged(target, updateArgs)
      ? null
      : { name: 'updateForeignKey', args: updateArgs };
    const ops = buildAtomicEditOps(defOp, metaRes.ops);
    if (dispatchAtomicOps(ws, ops, basisRef.current)) closeForm();
    else setFormErr(t('insp.constraintErrInvalid'));
  };

  const totalCount = (pk ? 1 : 0) + fks.length + uniques.length + checks.length;
  const fkTargetKeys = fkDraft.refTable ? listTargetForeignKeyKeys(model, fkDraft.refTable) : [];
  const activeTargetKey = fkTargetKeys.find((k) => k.id === fkDraft.targetKeyId);
  const selectableRefTables = allTables.filter((x) => !x.partitionOf);
  const uniqueClusteredConflict = caps.uniqueClustered && hasOtherClustered(editingId ?? '');
  const editingCheckObj =
    activeMode?.kind === 'edit' && activeMode.target === 'check'
      ? checks.find((x) => x.id === activeMode.id)
      : undefined;
  const editingUniqueObj =
    activeMode?.kind === 'edit' && activeMode.target === 'unique'
      ? uniques.find((x) => x.id === activeMode.id)
      : undefined;
  const editingFkObj =
    activeMode?.kind === 'edit' && activeMode.target === 'fk'
      ? fks.find((x) => x.id === activeMode.id)
      : undefined;

  return (
    <section className="space-y-1.5 border-t border-border pt-3">
      <h3 className="section-title">
        {t('insp.constraints')}
        <span className="count">{totalCount}</span>
        <span className="ml-auto flex items-center gap-1">
          {!locked && (
            <Menu
              label={t('insp.addConstraint')}
              trigger={<Plus size={14} aria-hidden="true" />}
              triggerClassName="btn icon ghost sm"
              items={[
                { label: t('insp.check'), onSelect: () => openAdd('check') },
                { label: t('insp.uniqueConstraint'), onSelect: () => openAdd('unique') },
                { label: t('insp.fk'), onSelect: () => openAdd('fk') },
              ]}
            />
          )}
        </span>
      </h3>

      <ul className="list-none space-y-0.5 p-0">
        {pk && (
          <li
            className={cx(
              'group grid grid-cols-[16px_minmax(0,1fr)_auto_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover',
              editingId === pk.id && 'bg-surface-active',
            )}
          >
            <span className="mt-0.5 text-pk">
              <KeyRound size={14} aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-sm">{pk.name}</span>
                <KeyNameModeBadge dialect={dialect} kind="primaryKey" nameMode={pk.nameMode} />
              </div>
              <div className="font-mono text-xs break-words text-text-3">
                {formatPkSummary(model, pk).primary}
              </div>
              <KeyCommentPreview dialect={dialect} kind="primaryKey" comment={pk.comment} />
              {pk.columns.length > 1 && !locked && editingId !== pk.id && (
                <ol className="list-none space-y-0.5 p-0 pt-0.5">
                  {pk.columns.map((cid, i) => (
                    <li
                      key={cid}
                      className="flex items-center gap-1 rounded-xs bg-surface-2 px-1.5 py-0.5 font-mono text-xs"
                    >
                      <span className="w-3.5 shrink-0 text-text-3">{i + 1}.</span>
                      <span className="min-w-0 flex-1 truncate">{colName(cid)}</span>
                      <IconButton
                        label={t('insp.pkMoveUp', { name: colName(cid) })}
                        size="sm"
                        disabled={i === 0}
                        onClick={() => handleReorderPk(i, -1)}
                      >
                        <ArrowUp size={12} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t('insp.pkMoveDown', { name: colName(cid) })}
                        size="sm"
                        disabled={i === pk.columns.length - 1}
                        onClick={() => handleReorderPk(i, 1)}
                      >
                        <ArrowDown size={12} aria-hidden="true" />
                      </IconButton>
                    </li>
                  ))}
                </ol>
              )}
              {pkErr && <p className="hint error m-0">{pkErr}</p>}
              {caps.pkClustered && !locked && editingId !== pk.id && (
                <label className="mt-1 inline-flex items-center gap-1.5 font-sans text-xs text-text-2">
                  <input
                    type="checkbox"
                    name="pkClustered"
                    checked={isMssqlPkClustered(model, pk)}
                    disabled={!isMssqlPkClustered(model, pk) && hasOtherClustered(pk.id)}
                    title={
                      !isMssqlPkClustered(model, pk) && hasOtherClustered(pk.id)
                        ? t('insp.mssqlClusteredConflict')
                        : undefined
                    }
                    onChange={(e) => {
                      setPkErr(null);
                      ws.act('setPrimaryKey', {
                        id: pk.id,
                        table: table.id,
                        columns: pk.columns,
                        ext: { mssql: { clustered: e.target.checked } },
                      });
                    }}
                  />
                  {t('insp.mssqlClustered')}
                </label>
              )}
            </div>
            {!locked && canEditKeyMeta(dialect, 'primaryKey') ? (
              <IconButton
                label={t('insp.editPkLabel', { name: pk.name })}
                size="sm"
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={() => openEditPk(pk)}
              >
                <Pencil size={14} aria-hidden="true" />
              </IconButton>
            ) : (
              <span />
            )}
            {clip && !isChild && !locked ? (
              <IconButton
                label={t('clip.copyItem', { name: pk.name })}
                size="sm"
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={() => clip.copyItems(table.id, [pk.id])}
              >
                <Copy size={14} aria-hidden="true" />
              </IconButton>
            ) : (
              <span />
            )}
            {!locked ? (
              <IconButton
                label={`${t('insp.delete')} ${pk.name}`}
                size="sm"
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={() => {
                  setPkErr(null);
                  if (editingId === pk.id) closeForm();
                  ws.act('dropKey', { id: pk.id });
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
              </IconButton>
            ) : (
              <span />
            )}
          </li>
        )}

        {fks.map((f) => {
          const summary = formatForeignKeySummary(model, f);
          const isEditing = editingId === f.id;
          return (
            <li
              key={f.id}
              className={cx(
                'group grid grid-cols-[16px_minmax(0,1fr)_auto_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover',
                isEditing && 'bg-surface-active',
              )}
            >
              <span className="mt-0.5 text-fk">
                <Link2 size={14} aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-sm">{f.name}</span>
                  <KeyNameModeBadge dialect={dialect} kind="foreignKey" nameMode={f.nameMode} />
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
                <KeyCommentPreview dialect={dialect} kind="foreignKey" comment={f.comment} />
              </div>
              {!locked ? (
                <IconButton
                  label={t('insp.editFkLabel', { name: f.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => openEditFk(f)}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {clip && !isChild && !locked ? (
                <IconButton
                  label={t('clip.copyItem', { name: f.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => clip.copyItems(table.id, [f.id])}
                >
                  <Copy size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {!locked ? (
                <IconButton
                  label={`${t('insp.delete')} ${f.name}`}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => {
                    if (editingId === f.id) closeForm();
                    ws.act('dropKey', { id: f.id });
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

        {uniques.map((u) => {
          const summary = formatUniqueSummary(model, u);
          const isEditing = editingId === u.id;
          return (
            <li
              key={u.id}
              className={cx(
                'group grid grid-cols-[16px_minmax(0,1fr)_auto_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover',
                isEditing && 'bg-surface-active',
              )}
            >
              <span className="mt-0.5 text-text-3">
                <Fingerprint size={14} aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-sm">{u.name}</span>
                  <KeyNameModeBadge dialect={dialect} kind="unique" nameMode={u.nameMode} />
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
                <KeyCommentPreview dialect={dialect} kind="unique" comment={u.comment} />
              </div>
              {!locked ? (
                <IconButton
                  label={t('insp.editUniqueLabel', { name: u.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => openEditUnique(u)}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {clip && !isChild && !locked ? (
                <IconButton
                  label={t('clip.copyItem', { name: u.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => clip.copyItems(table.id, [u.id])}
                >
                  <Copy size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {!locked ? (
                <IconButton
                  label={`${t('insp.delete')} ${u.name}`}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => {
                    if (editingId === u.id) closeForm();
                    ws.act('dropKey', { id: u.id });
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

        {checks.map((k) => {
          const summary = formatCheckSummary(model, k);
          const isEditing = editingId === k.id;
          return (
            <li
              key={k.id}
              className={cx(
                'group grid grid-cols-[16px_minmax(0,1fr)_auto_auto_auto] items-start gap-x-1 rounded-sm px-1.5 py-1 hover:bg-surface-hover',
                isEditing && 'bg-surface-active',
              )}
            >
              <span className="mt-0.5 text-text-3">
                <CheckIcon size={14} aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-sm">{k.name}</span>
                  <KeyNameModeBadge dialect={dialect} kind="check" nameMode={k.nameMode} />
                </div>
                <div className="font-mono text-xs text-text-3">
                  <Field
                    ws={ws}
                    label={`${t('insp.expr')} ${k.name}`}
                    value={k.expr}
                    basisIds={[k.id, ...tableIds]}
                    mono
                    disabled={locked || isEditing}
                    className="inline-edit"
                    onCommit={(v, b) => ws.act('setCheckExpr', { id: k.id, expr: v.trim() }, b)}
                  />
                </div>
                {summary.badges.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {summary.badges.map((b) => (
                      <span key={b} className="badge font-mono">
                        {b}
                      </span>
                    ))}
                  </div>
                )}
                <KeyCommentPreview dialect={dialect} kind="check" comment={k.comment} />
              </div>
              {!locked ? (
                <IconButton
                  label={t('insp.editCheckLabel', { name: k.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => openEditCheck(k)}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {clip && !isChild && !locked ? (
                <IconButton
                  label={t('clip.copyItem', { name: k.name })}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => clip.copyItems(table.id, [k.id])}
                >
                  <Copy size={14} aria-hidden="true" />
                </IconButton>
              ) : (
                <span />
              )}
              {!locked ? (
                <IconButton
                  label={`${t('insp.delete')} ${k.name}`}
                  size="sm"
                  className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                  onClick={() => {
                    if (editingId === k.id) closeForm();
                    ws.act('dropKey', { id: k.id });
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

      {totalCount === 0 && !activeMode && <p className="hint">{t('insp.noConstraints')}</p>}

      {activeMode?.target === 'pk' && pk && (
        <form
          key={pk.id}
          className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitPk();
          }}
        >
          <div className="text-xs font-semibold text-text-2">{t('insp.editPk')}</div>
          <KeyMetaFields
            key={pk.id}
            model={model}
            item={pk}
            draft={metaDraft}
            error={metaErr}
            locked={locked}
            onChange={(next) => {
              setMetaDraft(next);
              if (metaErr) setMetaErr(null);
              if (formErr) setFormErr(null);
            }}
          />
          {pkDraft.columns.length > 1 && (
            <ol className="list-none space-y-0.5 p-0">
              {pkDraft.columns.map((cid, i) => (
                <li
                  key={cid}
                  className="bg-surface-1 flex items-center gap-1 rounded-xs px-1.5 py-0.5 font-mono text-xs"
                >
                  <span className="w-3.5 shrink-0 text-text-3">{i + 1}.</span>
                  <span className="min-w-0 flex-1 truncate">{colName(cid)}</span>
                  <IconButton
                    label={t('insp.pkMoveUp', { name: colName(cid) })}
                    size="sm"
                    disabled={i === 0}
                    onClick={() => {
                      setPkDraft((prev) => movePkDraftColumn(prev, i, -1));
                      if (formErr) setFormErr(null);
                    }}
                  >
                    <ArrowUp size={12} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t('insp.pkMoveDown', { name: colName(cid) })}
                    size="sm"
                    disabled={i === pkDraft.columns.length - 1}
                    onClick={() => {
                      setPkDraft((prev) => movePkDraftColumn(prev, i, 1));
                      if (formErr) setFormErr(null);
                    }}
                  >
                    <ArrowDown size={12} aria-hidden="true" />
                  </IconButton>
                </li>
              ))}
            </ol>
          )}
          {caps.pkClustered && (
            <label className="inline-flex items-center gap-1.5 font-sans text-xs text-text-2">
              <input
                type="checkbox"
                name="pkClusteredEdit"
                checked={pkDraft.clustered}
                disabled={!pkDraft.clustered && hasOtherClustered(pk.id)}
                title={
                  !pkDraft.clustered && hasOtherClustered(pk.id)
                    ? t('insp.mssqlClusteredConflict')
                    : undefined
                }
                onChange={(e) => {
                  setPkDraft((prev) => ({ ...prev, clustered: e.target.checked }));
                  if (formErr) setFormErr(null);
                }}
              />
              {t('insp.mssqlClustered')}
            </label>
          )}
          {formErr && <p className="hint error m-0">{formErr}</p>}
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
              {t('insp.savePk')}
            </button>
          </div>
        </form>
      )}

      {activeMode?.target === 'check' && (
        <form
          key={activeMode.kind === 'edit' ? activeMode.id : 'add-check'}
          className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitCheck();
          }}
        >
          <div className="text-xs font-semibold text-text-2">
            {activeMode.kind === 'add' ? t('insp.addCheck') : t('insp.editCheck')}
          </div>

          {activeMode.kind === 'edit' && editingCheckObj && (
            <KeyMetaFields
              key={editingCheckObj.id}
              model={model}
              item={editingCheckObj}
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
                {t('insp.constraintName')}
              </label>
              <input
                id={nameId}
                name="constraintName"
                type="text"
                className="input font-mono"
                placeholder={t('insp.constraintNamePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={checkDraft.name}
                onKeyDown={guardImeEnter}
                onChange={(e) => {
                  setCheckDraft((d) => ({ ...d, name: e.target.value }));
                  if (formErr) setFormErr(null);
                }}
              />
            </div>
          )}

          <div className="field">
            <label htmlFor={checkExprId} className="label">
              {t('insp.checkExpr')}
            </label>
            <input
              id={checkExprId}
              name="checkExpr"
              type="text"
              className="input font-mono"
              placeholder="price > 0"
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={checkDraft.expr}
              onKeyDown={guardImeEnter}
              onChange={(e) => {
                setCheckDraft((d) => ({ ...d, expr: e.target.value }));
                if (formErr) setFormErr(null);
              }}
            />
          </div>

          {caps.checkNoInherit && (
            <label className="check text-sm">
              <input
                type="checkbox"
                name="noInherit"
                checked={checkDraft.noInherit}
                disabled={table.partitionBy !== null}
                onChange={(e) => {
                  setCheckDraft((d) => ({ ...d, noInherit: e.target.checked }));
                  if (formErr) setFormErr(null);
                }}
              />
              {t('insp.checkNoInherit')}
            </label>
          )}

          {activeMode.kind === 'add' && supportsObjectComment(dialect, 'check') && (
            <div className="field">
              <label htmlFor={addCommentId} className="label">
                {t('insp.comment')}
              </label>
              <input
                id={addCommentId}
                name="constraintComment"
                type="text"
                className="input"
                placeholder={t('insp.commentPlaceholder')}
                value={addComment}
                onKeyDown={guardImeEnter}
                onChange={(e) => setAddComment(e.target.value)}
              />
            </div>
          )}

          {formErr && <p className="hint error m-0">{formErr}</p>}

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
              {activeMode.kind === 'add' ? t('insp.addCheck') : t('insp.saveCheck')}
            </button>
          </div>
        </form>
      )}

      {activeMode?.target === 'unique' && (
        <form
          key={activeMode.kind === 'edit' ? activeMode.id : 'add-unique'}
          className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitUnique();
          }}
        >
          <div className="text-xs font-semibold text-text-2">
            {activeMode.kind === 'add' ? t('insp.addUnique') : t('insp.editUnique')}
          </div>

          {activeMode.kind === 'edit' && editingUniqueObj && (
            <KeyMetaFields
              key={editingUniqueObj.id}
              model={model}
              item={editingUniqueObj}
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
                {t('insp.constraintName')}
              </label>
              <input
                id={nameId}
                name="constraintName"
                type="text"
                className="input font-mono"
                placeholder={t('insp.constraintNamePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={uniqueDraft.name}
                onKeyDown={guardImeEnter}
                onChange={(e) => {
                  setUniqueDraft((d) => ({ ...d, name: e.target.value }));
                  if (formErr) setFormErr(null);
                }}
              />
            </div>
          )}

          <fieldset className="checks border-0 p-0">
            <legend className="label mb-1.5 p-0">{t('insp.pickColumns')}</legend>
            {cols.map((c) => (
              <label key={c.id} className="font-mono">
                <input
                  type="checkbox"
                  name={`uqCol_${c.id}`}
                  checked={uniqueDraft.columns.includes(c.id)}
                  onChange={(e) => {
                    setUniqueDraft((d) => toggleUniqueColumn(d, c.id, e.target.checked));
                    if (formErr) setFormErr(null);
                  }}
                />
                {c.name}
              </label>
            ))}
          </fieldset>

          {uniqueDraft.columns.length > 1 && (
            <ol className="list-none space-y-1 p-0">
              {uniqueDraft.columns.map((cid, i) => (
                <li
                  key={cid}
                  className="flex items-center gap-1 rounded-sm border border-border bg-surface px-2 py-1 font-mono text-xs"
                >
                  <span className="w-4 shrink-0 text-text-3">{i + 1}.</span>
                  <span className="min-w-0 flex-1 truncate">{colName(cid)}</span>
                  <IconButton
                    label={t('insp.indexMoveUp')}
                    size="sm"
                    disabled={i === 0}
                    onClick={() => setUniqueDraft((d) => moveUniqueColumn(d, i, -1))}
                  >
                    <ArrowUp size={12} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t('insp.indexMoveDown')}
                    size="sm"
                    disabled={i === uniqueDraft.columns.length - 1}
                    onClick={() => setUniqueDraft((d) => moveUniqueColumn(d, i, 1))}
                  >
                    <ArrowDown size={12} aria-hidden="true" />
                  </IconButton>
                </li>
              ))}
            </ol>
          )}

          {caps.uniqueNullsNotDistinct && (
            <label className="check text-sm">
              <input
                type="checkbox"
                name="nullsNotDistinct"
                checked={uniqueDraft.nullsNotDistinct}
                onChange={(e) => {
                  setUniqueDraft((d) => ({ ...d, nullsNotDistinct: e.target.checked }));
                  if (formErr) setFormErr(null);
                }}
              />
              {t('insp.indexNullsNotDistinct')}
            </label>
          )}

          {caps.uniqueDeferrable && (
            <div className="space-y-1.5">
              <label className="check text-sm">
                <input
                  type="checkbox"
                  name="deferrable"
                  checked={uniqueDraft.deferrable}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setUniqueDraft((d) => ({
                      ...d,
                      deferrable: next,
                      initiallyDeferred: next ? d.initiallyDeferred : false,
                    }));
                    if (formErr) setFormErr(null);
                  }}
                />
                {t('insp.constraintDeferrable')}
              </label>
              {uniqueDraft.deferrable && (
                <label className="check pl-4 text-sm">
                  <input
                    type="checkbox"
                    name="initiallyDeferred"
                    checked={uniqueDraft.initiallyDeferred}
                    onChange={(e) => {
                      setUniqueDraft((d) => ({ ...d, initiallyDeferred: e.target.checked }));
                      if (formErr) setFormErr(null);
                    }}
                  />
                  {t('insp.constraintInitiallyDeferred')}
                </label>
              )}
            </div>
          )}

          {caps.uniqueClustered && (
            <div className="space-y-1">
              <label className="check text-sm">
                <input
                  type="checkbox"
                  name="uniqueClustered"
                  checked={uniqueDraft.mssqlClustered}
                  disabled={uniqueClusteredConflict}
                  onChange={(e) => {
                    setUniqueDraft((d) => ({ ...d, mssqlClustered: e.target.checked }));
                    if (formErr) setFormErr(null);
                  }}
                />
                {t('insp.mssqlClustered')}
              </label>
              {uniqueClusteredConflict && <p className="hint m-0">{t('insp.mssqlClusteredConflict')}</p>}
            </div>
          )}

          {activeMode.kind === 'add' && supportsObjectComment(dialect, 'unique') && (
            <div className="field">
              <label htmlFor={addCommentId} className="label">
                {t('insp.comment')}
              </label>
              <input
                id={addCommentId}
                name="constraintComment"
                type="text"
                className="input"
                placeholder={t('insp.commentPlaceholder')}
                value={addComment}
                onKeyDown={guardImeEnter}
                onChange={(e) => setAddComment(e.target.value)}
              />
            </div>
          )}

          {formErr && <p className="hint error m-0">{formErr}</p>}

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
              {activeMode.kind === 'add' ? t('insp.addUnique') : t('insp.saveUnique')}
            </button>
          </div>
        </form>
      )}

      {activeMode?.target === 'fk' && (
        <form
          key={activeMode.kind === 'edit' ? activeMode.id : 'add-fk'}
          className="space-y-2.5 rounded-sm border border-border bg-surface-2 p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitFk();
          }}
        >
          <div className="text-xs font-semibold text-text-2">
            {activeMode.kind === 'add' ? t('insp.addFk') : t('insp.editFk')}
          </div>

          {activeMode.kind === 'edit' && editingFkObj && (
            <KeyMetaFields
              key={editingFkObj.id}
              model={model}
              item={editingFkObj}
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
                {t('insp.constraintName')}
              </label>
              <input
                id={nameId}
                name="constraintName"
                type="text"
                className="input font-mono"
                placeholder={t('insp.constraintNamePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={fkDraft.name}
                onKeyDown={guardImeEnter}
                onChange={(e) => {
                  setFkDraft((d) => ({ ...d, name: e.target.value }));
                  if (formErr) setFormErr(null);
                }}
              />
            </div>
          )}

          <div className="field">
            <label htmlFor={fkRefTableId} className="label">
              {t('insp.refTable')}
            </label>
            <select
              id={fkRefTableId}
              name="refTable"
              className="select font-mono"
              value={fkDraft.refTable}
              onChange={(e) => {
                setFkDraft((d) => selectForeignKeyRefTable(model, d, e.target.value));
                if (formErr) setFormErr(null);
              }}
            >
              <option value="">—</option>
              {selectableRefTables.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </div>

          {fkDraft.refTable && fkTargetKeys.length === 0 && <p className="hint m-0">{t('insp.fkNoKey')}</p>}

          {fkDraft.refTable && fkTargetKeys.length > 0 && (
            <div className="field">
              <label htmlFor={fkTargetKeyId} className="label">
                {t('insp.refKey')}
              </label>
              <select
                id={fkTargetKeyId}
                name="targetKey"
                className="select font-mono text-xs"
                value={fkDraft.targetKeyId}
                onChange={(e) => {
                  setFkDraft((d) => selectForeignKeyTargetKey(model, d, e.target.value));
                  if (formErr) setFormErr(null);
                }}
              >
                {fkTargetKeys.map((k) => (
                  <option key={k.id} value={k.id}>
                    {formatTargetKeyLabel(model, k)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {fkDraft.pairs.length > 0 && (
            <div className="space-y-1.5">
              <span className="label">{t('insp.fkPairs')}</span>
              <ol className="list-none space-y-1.5 p-0">
                {fkDraft.pairs.map((p, i) => {
                  const refColChoices = activeTargetKey?.columns ?? [p.refColumn].filter(Boolean);
                  return (
                    <li
                      key={p.key}
                      className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-1 rounded-sm border border-border bg-surface p-1.5"
                    >
                      <select
                        name={`fkCol_${i}`}
                        aria-label={`${t('insp.fkColumn')} ${i + 1}`}
                        className="select font-mono text-xs"
                        value={p.column}
                        onChange={(e) => {
                          setFkDraft((d) => updateForeignKeyPair(d, i, { column: e.target.value }));
                          if (formErr) setFormErr(null);
                        }}
                      >
                        <option value="">—</option>
                        {cols.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                      <span className="font-mono text-xs text-text-3">→</span>
                      <select
                        name={`fkRefCol_${i}`}
                        aria-label={`${t('insp.refColumn')} ${i + 1}`}
                        className="select font-mono text-xs"
                        value={p.refColumn}
                        disabled={caps.orderedFkRef}
                        onChange={(e) => {
                          setFkDraft((d) => updateForeignKeyPair(d, i, { refColumn: e.target.value }));
                          if (formErr) setFormErr(null);
                        }}
                      >
                        {refColChoices.map((cid) => (
                          <option key={cid} value={cid}>
                            {colName(cid)}
                          </option>
                        ))}
                      </select>
                      {fkDraft.pairs.length > 1 && !caps.orderedFkRef ? (
                        <span className="flex items-center">
                          <IconButton
                            label={t('insp.indexMoveUp')}
                            size="sm"
                            disabled={i === 0}
                            onClick={() => setFkDraft((d) => moveForeignKeyPair(d, i, -1))}
                          >
                            <ArrowUp size={12} aria-hidden="true" />
                          </IconButton>
                          <IconButton
                            label={t('insp.indexMoveDown')}
                            size="sm"
                            disabled={i === fkDraft.pairs.length - 1}
                            onClick={() => setFkDraft((d) => moveForeignKeyPair(d, i, 1))}
                          >
                            <ArrowDown size={12} aria-hidden="true" />
                          </IconButton>
                        </span>
                      ) : (
                        <span />
                      )}
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <div className="field">
              <label htmlFor={fkOnDeleteId} className="label">
                {t('insp.onDelete')}
              </label>
              <select
                id={fkOnDeleteId}
                name="onDelete"
                className="select font-mono text-xs"
                value={fkDraft.onDelete}
                onChange={(e) => {
                  setFkDraft((d) => ({ ...d, onDelete: e.target.value as FkAction }));
                  if (formErr) setFormErr(null);
                }}
              >
                {caps.fkActions.map((a) => (
                  <option key={a} value={a}>
                    {t(`insp.fkAction.${a}`)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor={fkOnUpdateId} className="label">
                {t('insp.onUpdate')}
              </label>
              <select
                id={fkOnUpdateId}
                name="onUpdate"
                className="select font-mono text-xs"
                value={fkDraft.onUpdate}
                onChange={(e) => {
                  setFkDraft((d) => ({ ...d, onUpdate: e.target.value as FkAction }));
                  if (formErr) setFormErr(null);
                }}
              >
                {caps.fkActions.map((a) => (
                  <option key={a} value={a}>
                    {t(`insp.fkAction.${a}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {caps.fkMatch && (
            <div className="field">
              <label htmlFor={fkMatchId} className="label">
                {t('insp.fkMatch')}
              </label>
              <select
                id={fkMatchId}
                name="match"
                className="select font-mono text-xs"
                value={fkDraft.match}
                onChange={(e) => {
                  setFkDraft((d) => ({ ...d, match: e.target.value as FkMatchType }));
                  if (formErr) setFormErr(null);
                }}
              >
                <option value="simple">{t('insp.fkMatchSimple')}</option>
                <option value="full">{t('insp.fkMatchFull')}</option>
              </select>
            </div>
          )}

          {caps.fkDeferrable && (
            <div className="space-y-1.5">
              <label className="check text-sm">
                <input
                  type="checkbox"
                  name="deferrable"
                  checked={fkDraft.deferrable}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFkDraft((d) => ({
                      ...d,
                      deferrable: next,
                      initiallyDeferred: next ? d.initiallyDeferred : false,
                    }));
                    if (formErr) setFormErr(null);
                  }}
                />
                {t('insp.constraintDeferrable')}
              </label>
              {fkDraft.deferrable && (
                <label className="check pl-4 text-sm">
                  <input
                    type="checkbox"
                    name="initiallyDeferred"
                    checked={fkDraft.initiallyDeferred}
                    onChange={(e) => {
                      setFkDraft((d) => ({ ...d, initiallyDeferred: e.target.checked }));
                      if (formErr) setFormErr(null);
                    }}
                  />
                  {t('insp.constraintInitiallyDeferred')}
                </label>
              )}
            </div>
          )}

          {activeMode.kind === 'add' && supportsObjectComment(dialect, 'foreignKey') && (
            <div className="field">
              <label htmlFor={addCommentId} className="label">
                {t('insp.comment')}
              </label>
              <input
                id={addCommentId}
                name="constraintComment"
                type="text"
                className="input"
                placeholder={t('insp.commentPlaceholder')}
                value={addComment}
                onKeyDown={guardImeEnter}
                onChange={(e) => setAddComment(e.target.value)}
              />
            </div>
          )}

          {formErr && <p className="hint error m-0">{formErr}</p>}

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
              {activeMode.kind === 'add' ? t('insp.addFk') : t('insp.saveFk')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
