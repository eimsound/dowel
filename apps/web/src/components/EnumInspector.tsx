import { type Enum, getDialect, type Model, supportsObjectComment } from '@dowel/core';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useProject } from '../project.tsx';
import { usePublishedHeadModel } from '../published-head.ts';
import {
  analyzePublishedEnumValuesChange,
  availableSchemas,
  computeEnumInsertIndex,
  type EnumInsertPosition,
  enumReferencingColumns,
  enumReferencingOpaques,
  validateEnumLabel,
} from '../schema-objects.ts';
import type { Workspace } from '../workspace.ts';
import { Field, Labeled } from './InspectorField.tsx';
import { Banner, IconButton } from './ui.tsx';

export const EnumInspector = ({
  enumObj,
  ws,
  model,
  readOnly,
}: {
  enumObj: Enum;
  ws: Workspace;
  model: Model;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const { pid } = useProject();
  const dialectSpec = getDialect(model.dialect);
  const { publishedHeadModel } = usePublishedHeadModel(pid);

  const schemaSelectId = useId();
  const addValId = useId();
  const addValErrId = useId();
  const addPosId = useId();

  const [newVal, setNewVal] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [posValue, setPosValue] = useState('end');

  const schemas = useMemo(() => availableSchemas(model), [model]);
  const refCols = useMemo(() => enumReferencingColumns(model, enumObj.id), [model, enumObj.id]);
  const refOpaques = useMemo(() => enumReferencingOpaques(model, enumObj.id), [model, enumObj.id]);
  const rebuildGuard = useMemo(
    () => analyzePublishedEnumValuesChange(publishedHeadModel, model, enumObj),
    [publishedHeadModel, model, enumObj],
  );

  const effectivePosValue = useMemo(() => {
    if (posValue === 'end') return 'end';
    const colon = posValue.indexOf(':');
    const anchor = colon >= 0 ? posValue.slice(colon + 1) : '';
    return enumObj.values.includes(anchor) ? posValue : 'end';
  }, [posValue, enumObj.values]);

  const parsePosition = (raw: string): EnumInsertPosition => {
    if (raw.startsWith('before:')) return { kind: 'before', anchor: raw.slice('before:'.length) };
    if (raw.startsWith('after:')) return { kind: 'after', anchor: raw.slice('after:'.length) };
    return { kind: 'end' };
  };

  const formatLabelErr = (code: ReturnType<typeof validateEnumLabel>): string | null => {
    if (!code) return null;
    if (code === 'empty') return t('insp.enumErrEmpty');
    if (code === 'too_long') return t('insp.enumErrTooLong');
    return t('insp.enumErrDuplicate');
  };

  const submitAddValue = () => {
    const trimmed = newVal.trim();
    const err = formatLabelErr(validateEnumLabel(trimmed, enumObj.values));
    if (err) {
      setAddErr(err);
      return;
    }
    const index = computeEnumInsertIndex(enumObj.values, parsePosition(effectivePosValue));
    const ok = ws.act(
      'addEnumValue',
      { id: enumObj.id, value: trimmed, index },
      ws.client.basisOf([enumObj.id]),
    );
    if (ok) {
      setNewVal('');
      setAddErr(null);
      setPosValue('end');
    }
  };

  const moveValue = (fromIdx: number, delta: -1 | 1) => {
    const toIdx = fromIdx + delta;
    if (toIdx < 0 || toIdx >= enumObj.values.length) return;
    const next = [...enumObj.values];
    const [item] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, item!);
    ws.act('setEnumValues', { id: enumObj.id, values: next }, ws.client.basisOf([enumObj.id]));
  };

  const removeValue = (idx: number) => {
    if (enumObj.values.length <= 1) return;
    const next = enumObj.values.filter((_, i) => i !== idx);
    ws.act('setEnumValues', { id: enumObj.id, values: next }, ws.client.basisOf([enumObj.id]));
  };

  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-3 border-0 p-0">
      <Labeled label={t('insp.name')}>
        <Field
          ws={ws}
          name="enumName"
          label={t('insp.name')}
          value={enumObj.name}
          basisIds={[enumObj.id]}
          mono
          onCommit={(v, b) => {
            const trimmed = v.trim();
            if (!trimmed || trimmed === enumObj.name) return;
            ws.act('renameEnum', { id: enumObj.id, name: trimmed }, b);
          }}
        />
      </Labeled>

      {dialectSpec.capabilities.schemas && (
        <div className="field">
          <label htmlFor={schemaSelectId} className="label">
            {t('insp.schema')}
          </label>
          <select
            id={schemaSelectId}
            name="enumSchema"
            className="select font-mono"
            value={enumObj.parent}
            onChange={(e) => {
              const nextSchema = e.target.value;
              if (!nextSchema || nextSchema === enumObj.parent) return;
              ws.act(
                'moveToSchema',
                { id: enumObj.id, schema: nextSchema },
                ws.client.basisOf([enumObj.id, enumObj.parent, nextSchema]),
              );
            }}
          >
            {schemas.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {supportsObjectComment(model.dialect, 'enum') && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            name="enumComment"
            label={t('insp.comment')}
            placeholder={t('insp.commentPlaceholder')}
            value={enumObj.comment ?? ''}
            basisIds={[enumObj.id]}
            onCommit={(v, b) => ws.act('setComment', { id: enumObj.id, comment: v.trim() || null }, b)}
          />
        </Labeled>
      )}

      <section className="space-y-2 border-t border-border pt-3">
        <h3 className="section-title">
          {t('insp.values')}
          <span className="count">{enumObj.values.length}</span>
        </h3>

        {rebuildGuard.kind === 'rebuild' && <Banner kind="warn">{t('insp.enumGuard.rebuild')}</Banner>}
        {rebuildGuard.kind === 'blocked_partition_key' && (
          <Banner kind="danger">
            {t('insp.enumGuard.partitionKey', { tables: rebuildGuard.blockingNames.join(', ') })}
          </Banner>
        )}
        {rebuildGuard.kind === 'blocked_early_opaque' && (
          <Banner kind="danger">
            {t('insp.enumGuard.earlyOpaque', { objects: rebuildGuard.blockingNames.join(', ') })}
          </Banner>
        )}

        <ul className="m-0 list-none space-y-0.5 p-0">
          {enumObj.values.map((v, i) => (
            <li
              key={v}
              className="group flex h-[var(--row-h)] items-center gap-1 rounded-sm px-1.5 hover:bg-surface-hover"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-text">{v}</span>
              {!readOnly && (
                <span className="flex shrink-0 items-center gap-0.5">
                  <IconButton
                    label={t('insp.moveUp')}
                    size="sm"
                    disabled={i === 0}
                    onClick={() => moveValue(i, -1)}
                  >
                    <ArrowUp size={13} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t('insp.moveDown')}
                    size="sm"
                    disabled={i === enumObj.values.length - 1}
                    onClick={() => moveValue(i, 1)}
                  >
                    <ArrowDown size={13} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={
                      enumObj.values.length <= 1 ? t('insp.enumLastValueLocked') : `${t('insp.delete')} ${v}`
                    }
                    size="sm"
                    disabled={enumObj.values.length <= 1}
                    className="hover:!text-danger"
                    onClick={() => removeValue(i)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </IconButton>
                </span>
              )}
            </li>
          ))}
        </ul>

        {!readOnly && (
          <form
            className="space-y-2 rounded-sm border border-border bg-surface-2 p-2"
            onSubmit={(e) => {
              e.preventDefault();
              submitAddValue();
            }}
          >
            <div className="field">
              <label htmlFor={addValId} className="label">
                {t('insp.addValue')}
              </label>
              <input
                id={addValId}
                name="enumNewValue"
                className="input font-mono"
                placeholder={t('insp.enumValuePlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={newVal}
                onChange={(e) => {
                  setNewVal(e.target.value);
                  if (addErr) setAddErr(null);
                }}
              />
              {addErr && (
                <p id={addValErrId} className="hint error m-0">
                  {addErr}
                </p>
              )}
            </div>
            <div className="flex items-end gap-1.5">
              <div className="field min-w-0 flex-1">
                <label htmlFor={addPosId} className="label">
                  {t('insp.enumInsertPosition')}
                </label>
                <select
                  id={addPosId}
                  name="enumInsertPosition"
                  className="select font-mono"
                  value={effectivePosValue}
                  onChange={(e) => setPosValue(e.target.value)}
                >
                  <option value="end">{t('insp.enumPosEnd')}</option>
                  {enumObj.values.map((v) => (
                    <option key={`before:${v}`} value={`before:${v}`}>
                      {t('insp.enumPosBefore', { value: v })}
                    </option>
                  ))}
                  {enumObj.values.map((v) => (
                    <option key={`after:${v}`} value={`after:${v}`}>
                      {t('insp.enumPosAfter', { value: v })}
                    </option>
                  ))}
                </select>
              </div>
              <button type="submit" className="btn primary shrink-0">
                <Plus size={14} aria-hidden="true" />
                {t('insp.add')}
              </button>
            </div>
          </form>
        )}
      </section>

      {refCols.length > 0 && (
        <section className="space-y-1.5 border-t border-border pt-3">
          <h3 className="section-title">
            {t('insp.enumUsedBy')}
            <span className="count">{refCols.length}</span>
          </h3>
          <ul className="m-0 list-none space-y-0.5 p-0">
            {refCols.map((ref) => (
              <li
                key={ref.columnId}
                className="truncate rounded-sm px-1.5 py-0.5 font-mono text-xs text-text-2"
              >
                {ref.tableName}.{ref.columnName}
              </li>
            ))}
          </ul>
        </section>
      )}

      {refOpaques.length > 0 && (
        <section className="space-y-1.5 border-t border-border pt-3">
          <h3 className="section-title">
            {t('insp.enumUsedByObjects')}
            <span className="count">{refOpaques.length}</span>
          </h3>
          <ul className="m-0 list-none space-y-0.5 p-0">
            {refOpaques.map((ref) => (
              <li
                key={ref.opaqueId}
                className="flex items-center justify-between gap-1.5 rounded-sm px-1.5 py-0.5 font-mono text-xs text-text-2"
              >
                <span className="min-w-0 truncate">{ref.name}</span>
                <span className="badge shrink-0">{ref.objType}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </fieldset>
  );
};
