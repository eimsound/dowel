import { type Extension, getDialect, type Model, newId } from '@dowel/core';
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { availableSchemas, COMMON_PG_EXTENSIONS, validateExtensionInput } from '../schema-objects.ts';
import type { Workspace } from '../workspace.ts';
import { Field, Labeled } from './InspectorField.tsx';
import { Modal } from './Modal.tsx';

export const ExtensionInspector = ({
  extension,
  ws,
  model,
  readOnly,
}: {
  extension: Extension;
  ws: Workspace;
  model: Model;
  readOnly: boolean;
}) => {
  const { t } = useTranslation();
  const dialectSpec = getDialect(model.dialect);
  const schemaName = model.objects[extension.parent]?.name ?? extension.parent;

  return (
    <fieldset disabled={readOnly} className="min-w-0 space-y-3 border-0 p-0">
      <div className="field">
        <span className="label">{t('insp.name')}</span>
        <div className="flex h-[var(--ctl-h)] items-center rounded-sm border border-border bg-surface-2 px-2 font-mono text-sm text-text">
          {extension.name}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="field">
          <span className="label">{t('insp.schema')}</span>
          <div className="flex h-[var(--ctl-h)] items-center truncate rounded-sm border border-border bg-surface-2 px-2 font-mono text-sm text-text-2">
            {schemaName}
          </div>
        </div>
        <div className="field">
          <span className="label">{t('insp.extensionVersion')}</span>
          <div className="flex h-[var(--ctl-h)] items-center truncate rounded-sm border border-border bg-surface-2 px-2 font-mono text-sm text-text-2">
            {extension.version ?? t('insp.extensionDefaultVersion')}
          </div>
        </div>
      </div>

      {dialectSpec.capabilities.comments && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            name="extensionComment"
            label={t('insp.comment')}
            placeholder={t('insp.commentPlaceholder')}
            value={extension.comment ?? ''}
            basisIds={[extension.id]}
            onCommit={(v, b) => ws.act('setComment', { id: extension.id, comment: v.trim() || null }, b)}
          />
        </Labeled>
      )}
    </fieldset>
  );
};

export const CreateExtensionModal = ({
  open,
  onClose,
  model,
  ws,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  model: Model;
  ws: Workspace;
  onCreated: (id: string) => void;
}) => {
  const { t } = useTranslation();
  const formId = useId();
  const nameId = useId();
  const listId = useId();
  const schemaId = useId();
  const versionId = useId();

  const schemas = useMemo(() => availableSchemas(model), [model]);
  const [name, setName] = useState('');
  const [selectedSchema, setSelectedSchema] = useState(() => schemas[0]?.id ?? '');
  const [version, setVersion] = useState('');
  const [nameErr, setNameErr] = useState<string | null>(null);

  const effectiveSchemaId = schemas.some((s) => s.id === selectedSchema)
    ? selectedSchema
    : (schemas[0]?.id ?? '');

  const formatErr = (code: ReturnType<typeof validateExtensionInput>): string | null => {
    if (!code) return null;
    if (code === 'name_empty') return t('insp.extErrNameEmpty');
    if (code === 'name_too_long') return t('insp.extErrNameTooLong');
    return t('insp.extErrDuplicate');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = formatErr(validateExtensionInput(model, name));
    if (err) {
      setNameErr(err);
      return;
    }
    if (!effectiveSchemaId) return;
    const id = newId();
    const trimmedName = name.trim();
    const trimmedVersion = version.trim() || null;
    if (
      ws.act(
        'createExtension',
        { id, schema: effectiveSchemaId, name: trimmedName, version: trimmedVersion },
        ws.client.basisOf([effectiveSchemaId]),
      )
    ) {
      setName('');
      setVersion('');
      setNameErr(null);
      onCreated(id);
      onClose();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={t('ws.addExtension')}
      footer={
        <div className="flex w-full justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            {t('dlg.cancel')}
          </button>
          <button type="submit" form={formId} className="btn primary">
            {t('ws.addExtension')}
          </button>
        </div>
      }
    >
      <form id={formId} className="space-y-3" onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor={nameId} className="label">
            {t('insp.name')}
          </label>
          <input
            id={nameId}
            name="extensionName"
            list={listId}
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="input font-mono"
            placeholder="pg_trgm"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (nameErr) setNameErr(null);
            }}
            onBlur={() => {
              if (name.trim()) setNameErr(formatErr(validateExtensionInput(model, name)));
            }}
          />
          <datalist id={listId}>
            {COMMON_PG_EXTENSIONS.map((ext) => (
              <option key={ext} value={ext} />
            ))}
          </datalist>
          {nameErr && <p className="hint error m-0">{nameErr}</p>}
        </div>

        <div className="field">
          <label htmlFor={schemaId} className="label">
            {t('insp.schema')}
          </label>
          <select
            id={schemaId}
            name="extensionSchema"
            className="select font-mono"
            value={effectiveSchemaId}
            onChange={(e) => setSelectedSchema(e.target.value)}
          >
            {schemas.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor={versionId} className="label">
            {t('insp.extensionVersion')}
          </label>
          <input
            id={versionId}
            name="extensionVersion"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="input font-mono"
            placeholder={t('insp.extensionDefaultVersion')}
            value={version}
            onChange={(e) => setVersion(e.target.value)}
          />
        </div>
      </form>
    </Modal>
  );
};
