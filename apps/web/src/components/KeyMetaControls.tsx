// 约束与索引共享的命名状态徽标、显式改名 / 恢复推导名控件与对象注释输入框。
import {
  type Dialect,
  type KeyKind,
  type Model,
  supportsKeyExplicitName,
  supportsObjectComment,
} from '@dowel/core';
import { useTranslation } from 'react-i18next';

import {
  type KeyMetaTarget,
  type KeyMetaTranslator,
  localizeKeyRenameError,
  normalizeCommentInput,
  validateKeyRename,
} from '../key-meta-editor.ts';
import type { Workspace } from '../workspace.ts';
import { Field, Labeled } from './InspectorField.tsx';

/** 列表行上的紧凑命名模式徽标（仅在方言支持该对象显式命名时显示） */
export const KeyNameModeBadge = ({
  dialect,
  kind,
  nameMode,
}: {
  dialect: Dialect;
  kind: KeyKind;
  nameMode: 'derived' | 'explicit';
}) => {
  const { t } = useTranslation();
  if (!supportsKeyExplicitName(dialect, kind)) return null;
  return (
    <span className="badge shrink-0 font-mono">
      {nameMode === 'explicit' ? t('insp.keyNameExplicit') : t('insp.keyNameDerived')}
    </span>
  );
};

/** 列表行上的注释摘要（仅在方言支持该对象注释且非空时显示） */
export const KeyCommentPreview = ({
  dialect,
  kind,
  comment,
}: {
  dialect: Dialect;
  kind: KeyKind;
  comment: string | null;
}) => {
  if (!supportsObjectComment(dialect, kind) || !comment) return null;
  return (
    <div className="truncate text-xs text-text-3" title={comment}>
      {comment}
    </div>
  );
};

/** 编辑表单内的约束/索引命名（renameKey / resetKeyName）与注释（setComment）控件 */
export const KeyMetaFields = ({
  ws,
  model,
  tableId,
  item,
  locked,
}: {
  ws: Workspace;
  model: Model;
  tableId: string;
  item: KeyMetaTarget;
  locked: boolean;
}) => {
  const { t } = useTranslation();
  const canRename = supportsKeyExplicitName(model.dialect, item.kind);
  const canComment = supportsObjectComment(model.dialect, item.kind);
  if (!canRename && !canComment) return null;

  const tr: KeyMetaTranslator = (key, params) => (params ? t(key, params) : t(key));

  return (
    <div className="space-y-2">
      {canRename && (
        <div className="field">
          <div className="flex items-center justify-between gap-1.5">
            <span className="label m-0" aria-hidden="true">
              {item.kind === 'index' ? t('insp.indexNameLabel') : t('insp.keyName')}
            </span>
            <span className="flex items-center gap-1">
              <KeyNameModeBadge dialect={model.dialect} kind={item.kind} nameMode={item.nameMode} />
              {item.nameMode === 'explicit' && !locked && (
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={t('insp.keyNameResetLabel', { name: item.name })}
                  onClick={() =>
                    ws.act('resetKeyName', { id: item.id }, ws.client.basisOf([tableId, item.id]))
                  }
                >
                  {t('insp.keyNameReset')}
                </button>
              )}
            </span>
          </div>
          <Field
            ws={ws}
            name={`keyName_${item.id}`}
            label={`${item.kind === 'index' ? t('insp.indexNameLabel') : t('insp.keyName')} ${item.name}`}
            value={item.name}
            basisIds={[tableId, item.id]}
            mono
            disabled={locked}
            validate={(trimmed) => {
              if (!trimmed) {
                return item.nameMode === 'explicit' ? null : t('insp.keyRenameErrEmpty');
              }
              const err = validateKeyRename(model, item, trimmed);
              return err ? localizeKeyRenameError(err, tr) : null;
            }}
            onCommit={(v, b) => {
              const trimmed = v.trim();
              if (!trimmed) {
                if (item.nameMode === 'explicit') {
                  ws.act('resetKeyName', { id: item.id }, b);
                }
                return;
              }
              if (trimmed === item.name && item.nameMode === 'explicit') return;
              ws.act('renameKey', { id: item.id, name: trimmed }, b);
            }}
          />
        </div>
      )}

      {canComment && (
        <Labeled label={t('insp.comment')}>
          <Field
            ws={ws}
            name={`keyComment_${item.id}`}
            label={`${t('insp.comment')} ${item.name}`}
            placeholder={t('insp.commentPlaceholder')}
            value={item.comment ?? ''}
            basisIds={[item.id]}
            disabled={locked}
            onCommit={(v, b) => {
              const next = normalizeCommentInput(v);
              if (next === (item.comment ?? null)) return;
              ws.act('setComment', { id: item.id, comment: next }, b);
            }}
          />
        </Labeled>
      )}
    </div>
  );
};
