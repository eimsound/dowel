import { getDialect, type Model, type Schema, supportsObjectComment } from '@dowel/core';
import { useTranslation } from 'react-i18next';

import { canRenameSchema, isMssqlDboSchema, schemaChildCounts } from '../schema-objects.ts';
import type { Workspace } from '../workspace.ts';
import { Field, Labeled } from './InspectorField.tsx';

export const SchemaInspector = ({
  schema,
  ws,
  model,
  readOnly,
}: {
  schema: Schema;
  ws: Workspace;
  model: Model;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const dialectSpec = getDialect(model.dialect);
  const renameAllowed = canRenameSchema(model, schema);
  const isDbo = isMssqlDboSchema(model, schema);
  const counts = schemaChildCounts(model, schema.id);

  const statRows: { key: string; label: string; count: number }[] = [
    { key: 'tables', label: t('ws.tables'), count: counts.tables },
    ...(dialectSpec.capabilities.enums ? [{ key: 'enums', label: t('ws.enums'), count: counts.enums }] : []),
    ...(dialectSpec.capabilities.sequences
      ? [{ key: 'sequences', label: t('ws.sequences'), count: counts.sequences }]
      : []),
    ...(model.dialect === 'pg'
      ? [{ key: 'extensions', label: t('ws.extensions'), count: counts.extensions }]
      : []),
    { key: 'opaques', label: t('ws.others'), count: counts.opaques },
  ];

  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-3 border-0 p-0">
      <div className="field">
        <Labeled label={t('insp.schemaName')}>
          <Field
            ws={ws}
            name="schemaName"
            label={t('insp.schemaName')}
            value={schema.name}
            basisIds={[schema.id]}
            mono
            disabled={!renameAllowed}
            onCommit={(v, b) => {
              const trimmed = v.trim();
              if (!trimmed || trimmed === schema.name) return;
              ws.act('renameSchema', { id: schema.id, name: trimmed }, b);
            }}
          />
        </Labeled>
        {isDbo && <p className="hint m-0">{t('insp.schemaDboImmutable')}</p>}
      </div>

      {supportsObjectComment(model.dialect, 'schema') && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            name="schemaComment"
            label={t('insp.comment')}
            placeholder={t('insp.commentPlaceholder')}
            value={schema.comment ?? ''}
            basisIds={[schema.id]}
            onCommit={(v, b) => ws.act('setComment', { id: schema.id, comment: v.trim() || null }, b)}
          />
        </Labeled>
      )}

      <section className="space-y-1.5 border-t border-border pt-3">
        <h3 className="section-title">
          {t('insp.schemaObjects')}
          <span className="count">{counts.total}</span>
        </h3>
        <dl className="m-0 grid grid-cols-2 gap-1.5">
          {statRows.map((row) => (
            <div
              key={row.key}
              className="flex items-center justify-between rounded-sm border border-border bg-surface-2 px-2 py-1 text-xs"
            >
              <dt className="text-text-2">{row.label}</dt>
              <dd className="m-0 font-mono text-text">{row.count}</dd>
            </div>
          ))}
        </dl>
      </section>
    </fieldset>
  );
};
