import { type Column, getDialect, type Model, supportsObjectComment } from '@dowel/core';
import type { Versions } from '@dowel/sync';
import { X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  availableDefaultSequences,
  canEditPgNotNullName,
  collationPlaceholder,
  columnCollationState,
  type ColumnDefaultMode,
  columnDefaultMode,
  isColumnDefaultDisabled,
  pgIdentityOptionPlaceholders,
  validateColumnCollation,
  validatePgIdentityOptionField,
  validatePgIdentitySequenceName,
  validatePgNotNullName,
} from '../column-advanced.ts';
import { normalizeCommentInput } from '../key-meta-editor.ts';
import type { SequenceTranslator } from '../sequence-inspector.ts';
import type { Workspace } from '../workspace.ts';
import { Field, Labeled } from './InspectorField.tsx';
import { IconButton } from './ui.tsx';

/** 列默认值编辑：PG / MSSQL 支持在表达式与独立序列（nextval）间切换；其余方言为表达式输入 */
export const ColumnDefaultEditor = ({
  ws,
  model,
  column: c,
  readOnly,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const supportsSeq = getDialect(model.dialect).capabilities.sequences;
  const disabled = readOnly || isColumnDefaultDisabled(model.dialect, c);
  const actualMode = columnDefaultMode(c);
  const defaultSig = c.default
    ? 'nextval' in c.default
      ? `seq:${c.default.nextval}`
      : `expr:${c.default.expr}`
    : 'none';
  const overrideKey = `${c.id}|${defaultSig}`;
  const [prevKey, setPrevKey] = useState(overrideKey);
  const [modeOverride, setModeOverride] = useState<ColumnDefaultMode | null>(null);
  if (overrideKey !== prevKey) {
    setPrevKey(overrideKey);
    if (modeOverride !== null) setModeOverride(null);
  }
  const mode: ColumnDefaultMode = !supportsSeq ? 'expr' : (modeOverride ?? actualMode);

  const sequences = useMemo(
    () => (supportsSeq ? availableDefaultSequences(model) : []),
    [model, supportsSeq],
  );
  const currentSeqId = c.default && 'nextval' in c.default ? c.default.nextval : '';
  const exprValue = c.default && 'expr' in c.default ? c.default.expr : '';
  const hasCurrentSeqInList = !currentSeqId || sequences.some((s) => s.id === currentSeqId);

  if (!supportsSeq) {
    return (
      <Labeled label={t('insp.default')}>
        <Field
          ws={ws}
          name={`defaultExpr_${c.id}`}
          label={`${t('insp.default')} ${c.name}`}
          placeholder={t('insp.none')}
          value={exprValue}
          basisIds={[c.id]}
          mono
          disabled={disabled}
          onCommit={(v, b) => {
            const trimmed = v.trim();
            if (trimmed === exprValue) return;
            ws.act('setDefault', { id: c.id, default: trimmed ? { expr: trimmed } : null }, b);
          }}
        />
      </Labeled>
    );
  }

  return (
    <div className="field">
      <div className="flex items-center justify-between gap-1.5">
        <span className="label m-0" aria-hidden="true">
          {t('insp.default')}
        </span>
        <div className="flex items-center gap-1">
          <div className="seg" aria-label={t('insp.defaultMode')}>
            <button
              type="button"
              className="h-[22px] px-1.5 text-[11px]"
              aria-pressed={mode === 'expr'}
              disabled={disabled}
              onClick={() => setModeOverride('expr')}
            >
              {t('insp.defaultExpr')}
            </button>
            <button
              type="button"
              className="h-[22px] px-1.5 text-[11px]"
              aria-pressed={mode === 'sequence'}
              disabled={disabled}
              onClick={() => setModeOverride('sequence')}
            >
              {t('insp.defaultSeq')}
            </button>
          </div>
          {c.default !== null && !disabled && (
            <IconButton
              label={`${t('insp.defaultClear')} ${c.name}`}
              size="sm"
              onClick={() => {
                setModeOverride(null);
                ws.act('setDefault', { id: c.id, default: null });
              }}
            >
              <X size={13} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </div>

      {mode === 'expr' ? (
        <Field
          ws={ws}
          name={`defaultExpr_${c.id}`}
          label={`${t('insp.default')} ${c.name}`}
          placeholder={t('insp.none')}
          value={exprValue}
          basisIds={[c.id]}
          mono
          disabled={disabled}
          onCommit={(v, b) => {
            const trimmed = v.trim();
            if (trimmed === exprValue && actualMode === 'expr') return;
            if (!trimmed && actualMode === 'sequence') {
              ws.act('setDefault', { id: c.id, default: null }, b);
              return;
            }
            if (trimmed && model.dialect === 'mssql' && !!c.ext?.mssql?.sparse) return;
            ws.act('setDefault', { id: c.id, default: trimmed ? { expr: trimmed } : null }, b);
          }}
        />
      ) : (
        <select
          name={`defaultSeq_${c.id}`}
          aria-label={`${t('insp.defaultSeqSelect')} ${c.name}`}
          className="select font-mono"
          disabled={disabled || (sequences.length === 0 && !currentSeqId)}
          value={currentSeqId}
          onChange={(e) => {
            const seqId = e.target.value;
            if (seqId === currentSeqId) return;
            const basisIds = seqId ? [c.id, seqId] : [c.id];
            ws.act(
              'setDefault',
              { id: c.id, default: seqId ? { nextval: seqId } : null },
              ws.client.basisOf(basisIds),
            );
          }}
        >
          <option value="">{sequences.length === 0 ? t('insp.defaultSeqEmpty') : t('insp.none')}</option>
          {!hasCurrentSeqInList && currentSeqId && (
            <option value={currentSeqId}>{model.objects[currentSeqId]?.name ?? currentSeqId}</option>
          )}
          {sequences.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

/** 列级排序规则编辑（四方言通用；SQL Server 计算列隐藏） */
export const ColumnCollationEditor = ({
  ws,
  model,
  column: c,
  isPartKey,
  readOnly,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  isPartKey: boolean;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const state = columnCollationState(model.dialect, c, isPartKey);
  if (!state.visible) return null;
  const disabled = readOnly || state.disabled;

  return (
    <div className="field">
      <div className="flex items-center justify-between gap-1.5">
        <span className="label m-0" aria-hidden="true">
          {t('insp.collation')}
        </span>
        {c.collation !== null && !disabled && (
          <IconButton
            label={`${t('insp.collationClear')} ${c.name}`}
            size="sm"
            onClick={() => ws.act('setCollation', { id: c.id, collation: null })}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        )}
      </div>
      <Field
        ws={ws}
        name={`collation_${c.id}`}
        label={`${t('insp.collation')} ${c.name}`}
        placeholder={collationPlaceholder(model.dialect)}
        value={c.collation ?? ''}
        basisIds={[c.id]}
        mono
        disabled={disabled}
        validate={(trimmed) => validateColumnCollation(model.dialect, trimmed)}
        onCommit={(v, b) => {
          const next = v.trim() || null;
          if (next === c.collation) return;
          ws.act('setCollation', { id: c.id, collation: next }, b);
        }}
      />
    </div>
  );
};

/** PostgreSQL IDENTITY 完整配置面板（ALWAYS / BY DEFAULT、嵌入序列参数、隐式序列名） */
export const PgIdentityOptionsEditor = ({
  ws,
  model,
  column: c,
  tableId,
  readOnly,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  tableId: string;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  if (model.dialect !== 'pg' || c.identity === null) return null;
  const ident = c.identity;
  const tr: SequenceTranslator = (key, params) => (params ? t(key, params) : t(key));
  const placeholders = pgIdentityOptionPlaceholders(ident.options);

  const commitOption = (
    field: 'increment' | 'cache' | 'min' | 'max' | 'start',
    raw: string,
    basis: Versions,
  ) => {
    const trimmed = raw.trim();
    const nextVal = field === 'increment' || field === 'cache' ? trimmed : trimmed || null;
    if (nextVal === ident.options[field]) return;
    ws.act(
      'setIdentity',
      { id: c.id, identity: { always: ident.always, options: { [field]: nextVal } } },
      basis,
    );
  };

  return (
    <div className="space-y-2 rounded-sm border border-border bg-surface px-2 py-2">
      <div className="flex items-center justify-between gap-1.5">
        <span className="label m-0">{t('insp.identityMode')}</span>
        <div className="seg" aria-label={t('insp.identityMode')}>
          <button
            type="button"
            className="h-[22px] px-1.5 font-mono text-[11px]"
            aria-pressed={!ident.always}
            disabled={readOnly}
            onClick={() => {
              if (ident.always) {
                ws.act('setIdentity', { id: c.id, identity: { always: false } });
              }
            }}
          >
            {t('insp.identityByDefault')}
          </button>
          <button
            type="button"
            className="h-[22px] px-1.5 font-mono text-[11px]"
            aria-pressed={ident.always}
            disabled={readOnly}
            onClick={() => {
              if (!ident.always) {
                ws.act('setIdentity', { id: c.id, identity: { always: true } });
              }
            }}
          >
            {t('insp.identityAlways')}
          </button>
        </div>
      </div>

      <div className="field">
        <div className="flex items-center justify-between gap-1.5">
          <span className="label m-0" aria-hidden="true">
            {t('insp.identitySequenceName')}
          </span>
          <span className="flex items-center gap-1">
            <span className="badge font-mono">
              {ident.sequenceNameMode === 'explicit'
                ? t('insp.mssqlDefaultNameExplicit')
                : t('insp.mssqlDefaultNameDerived')}
            </span>
            {ident.sequenceNameMode === 'explicit' && !readOnly && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() =>
                  ws.act('setIdentity', {
                    id: c.id,
                    identity: { always: ident.always, sequenceNameMode: 'derived' },
                  })
                }
              >
                {t('insp.identitySequenceReset')}
              </button>
            )}
          </span>
        </div>
        <Field
          ws={ws}
          name={`identitySeqName_${c.id}`}
          label={`${t('insp.identitySequenceName')} ${c.name}`}
          value={ident.sequenceName}
          basisIds={[c.id, tableId]}
          mono
          disabled={readOnly}
          validate={(trimmed) => validatePgIdentitySequenceName(model, c, trimmed, tr)}
          onCommit={(v, b) => {
            const trimmed = v.trim();
            if (!trimmed) {
              if (ident.sequenceNameMode === 'explicit') {
                ws.act(
                  'setIdentity',
                  { id: c.id, identity: { always: ident.always, sequenceNameMode: 'derived' } },
                  b,
                );
              }
              return;
            }
            if (trimmed === ident.sequenceName && ident.sequenceNameMode === 'explicit') return;
            ws.act(
              'setIdentity',
              {
                id: c.id,
                identity: { always: ident.always, sequenceName: trimmed, sequenceNameMode: 'explicit' },
              },
              b,
            );
          }}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <Labeled label={t('insp.sequenceStart')}>
          <Field
            ws={ws}
            name={`identityStart_${c.id}`}
            label={`${t('insp.sequenceStart')} ${c.name}`}
            value={ident.options.start ?? ''}
            placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.start })}
            basisIds={[c.id]}
            mono
            inputMode="numeric"
            disabled={readOnly}
            validate={(trimmed) => validatePgIdentityOptionField(ident.options, 'start', trimmed, tr)}
            onCommit={(v, b) => commitOption('start', v, b)}
          />
        </Labeled>
        <Labeled label={t('insp.sequenceIncrement')}>
          <Field
            ws={ws}
            name={`identityIncrement_${c.id}`}
            label={`${t('insp.sequenceIncrement')} ${c.name}`}
            value={ident.options.increment}
            basisIds={[c.id]}
            mono
            inputMode="numeric"
            disabled={readOnly}
            validate={(trimmed) => validatePgIdentityOptionField(ident.options, 'increment', trimmed, tr)}
            onCommit={(v, b) => commitOption('increment', v, b)}
          />
        </Labeled>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <Labeled label={t('insp.sequenceMin')}>
          <Field
            ws={ws}
            name={`identityMin_${c.id}`}
            label={`${t('insp.sequenceMin')} ${c.name}`}
            value={ident.options.min ?? ''}
            placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.min })}
            basisIds={[c.id]}
            mono
            inputMode="numeric"
            disabled={readOnly}
            validate={(trimmed) => validatePgIdentityOptionField(ident.options, 'min', trimmed, tr)}
            onCommit={(v, b) => commitOption('min', v, b)}
          />
        </Labeled>
        <Labeled label={t('insp.sequenceMax')}>
          <Field
            ws={ws}
            name={`identityMax_${c.id}`}
            label={`${t('insp.sequenceMax')} ${c.name}`}
            value={ident.options.max ?? ''}
            placeholder={t('insp.sequenceDefaultPlaceholder', { value: placeholders.max })}
            basisIds={[c.id]}
            mono
            inputMode="numeric"
            disabled={readOnly}
            validate={(trimmed) => validatePgIdentityOptionField(ident.options, 'max', trimmed, tr)}
            onCommit={(v, b) => commitOption('max', v, b)}
          />
        </Labeled>
      </div>

      <div className="grid grid-cols-2 items-end gap-2">
        <Labeled label={t('insp.sequenceCache')}>
          <Field
            ws={ws}
            name={`identityCache_${c.id}`}
            label={`${t('insp.sequenceCache')} ${c.name}`}
            value={ident.options.cache}
            placeholder="1"
            basisIds={[c.id]}
            mono
            inputMode="numeric"
            disabled={readOnly}
            validate={(trimmed) => validatePgIdentityOptionField(ident.options, 'cache', trimmed, tr)}
            onCommit={(v, b) => commitOption('cache', v, b)}
          />
        </Labeled>
        <div className="checks pb-1">
          <label>
            <input
              type="checkbox"
              name={`identityCycle_${c.id}`}
              checked={ident.options.cycle}
              disabled={readOnly}
              onChange={(e) =>
                ws.act('setIdentity', {
                  id: c.id,
                  identity: { always: ident.always, options: { cycle: e.target.checked } },
                })
              }
            />
            {t('insp.sequenceCycle')}
          </label>
        </div>
      </div>
    </div>
  );
};

/** PostgreSQL 18+ NOT NULL 约束命名与重置（PG < 18 时门禁禁用） */
export const PgNotNullNameEditor = ({
  ws,
  model,
  column: c,
  tableId,
  targetPgMajor,
  readOnly,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  tableId: string;
  targetPgMajor: number | null;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  if (model.dialect !== 'pg' || !c.notNull) return null;
  const tr: SequenceTranslator = (key, params) => (params ? t(key, params) : t(key));
  const supported = canEditPgNotNullName(targetPgMajor);
  const disabled = readOnly || !supported;

  return (
    <div className="field">
      <div className="flex items-center justify-between gap-1.5">
        <span className="label m-0" aria-hidden="true">
          {t('insp.notNullName')}
        </span>
        <span className="flex items-center gap-1">
          <span className="badge font-mono">
            {c.notNullNameMode === 'explicit'
              ? t('insp.mssqlDefaultNameExplicit')
              : t('insp.mssqlDefaultNameDerived')}
          </span>
          {c.notNullNameMode === 'explicit' && !readOnly && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => ws.act('resetNotNullName', { id: c.id })}
            >
              {t('insp.notNullNameReset')}
            </button>
          )}
        </span>
      </div>
      <Field
        ws={ws}
        name={`notNullName_${c.id}`}
        label={`${t('insp.notNullName')} ${c.name}`}
        value={c.notNullName ?? ''}
        basisIds={[c.id, tableId]}
        mono
        disabled={disabled}
        validate={(trimmed) => validatePgNotNullName(model, c, trimmed, tr)}
        onCommit={(v, b) => {
          const trimmed = v.trim();
          if (!trimmed) {
            if (c.notNullNameMode === 'explicit') {
              ws.act('resetNotNullName', { id: c.id }, b);
            }
            return;
          }
          if (trimmed === c.notNullName && c.notNullNameMode === 'explicit') return;
          ws.act('renameNotNull', { id: c.id, name: trimmed }, b);
        }}
      />
      {!supported && targetPgMajor !== null && (
        <p className="hint m-0">{t('insp.notNullNameRequiresPg18', { target: targetPgMajor })}</p>
      )}
    </div>
  );
};

/** 列注释编辑（按方言真实能力门控：PG / MySQL / SQL Server 显示，SQLite 隐藏） */
export const ColumnCommentEditor = ({
  ws,
  model,
  column: c,
  readOnly,
}: {
  ws: Workspace;
  model: Model;
  column: Column;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  if (!supportsObjectComment(model.dialect, 'column')) return null;

  return (
    <Labeled label={t('insp.comment')}>
      <Field
        ws={ws}
        name={`colComment_${c.id}`}
        label={`${t('insp.comment')} ${c.name}`}
        placeholder={t('insp.commentPlaceholder')}
        value={c.comment ?? ''}
        basisIds={[c.id]}
        disabled={readOnly}
        onCommit={(v, b) => {
          const next = normalizeCommentInput(v);
          if (next === (c.comment ?? null)) return;
          ws.act('setComment', { id: c.id, comment: next }, b);
        }}
      />
    </Labeled>
  );
};
