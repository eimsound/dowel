// 约束与索引共享的命名状态徽标、受控显式改名 / 恢复推导名控件与对象注释输入框（随外层表单原子提交，无失焦提前提交）。
import {
  type Dialect,
  type KeyKind,
  type Model,
  supportsKeyExplicitName,
  supportsObjectComment,
} from '@dowel/core';
import { type KeyboardEvent, useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { KeyMetaDraft, KeyMetaTarget } from '../key-meta-editor.ts';
import { Labeled } from './InspectorField.tsx';

const guardImeEnter = (e: KeyboardEvent<HTMLInputElement>) => {
  if (e.key === 'Enter' && e.nativeEvent.isComposing) {
    e.preventDefault();
  }
};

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

/** 编辑表单内的受控约束/索引命名（renameKey / resetKeyName）与注释（setComment）草稿字段 */
export const KeyMetaFields = ({
  model,
  item,
  draft,
  error,
  locked,
  onChange,
}: {
  model: Model;
  item: KeyMetaTarget;
  draft: KeyMetaDraft;
  error: string | null;
  locked: boolean;
  onChange: (next: KeyMetaDraft) => void;
}) => {
  const { t } = useTranslation();
  const errId = useId();
  const canRename = supportsKeyExplicitName(model.dialect, item.kind);
  const canComment = supportsObjectComment(model.dialect, item.kind);
  if (!canRename && !canComment) return null;

  const effectiveMode = draft.resetToDerived ? 'derived' : item.nameMode;
  const nameLabel = item.kind === 'index' ? t('insp.indexNameLabel') : t('insp.keyName');
  const resetPlaceholder =
    item.kind === 'index' ? t('insp.indexNamePlaceholder') : t('insp.constraintNamePlaceholder');

  return (
    <div className="space-y-2">
      {canRename && (
        <div className="field">
          <div className="flex items-center justify-between gap-1.5">
            <span className="label m-0" aria-hidden="true">
              {nameLabel}
            </span>
            <span className="flex items-center gap-1">
              <KeyNameModeBadge dialect={model.dialect} kind={item.kind} nameMode={effectiveMode} />
              {item.nameMode === 'explicit' && !draft.resetToDerived && !locked && (
                <button
                  type="button"
                  className="btn ghost sm"
                  aria-label={t('insp.keyNameResetLabel', { name: item.name })}
                  onClick={() => onChange({ ...draft, name: '', resetToDerived: true })}
                >
                  {t('insp.keyNameReset')}
                </button>
              )}
            </span>
          </div>
          <input
            type="text"
            name={`keyName_${item.id}`}
            aria-label={`${nameLabel} ${item.name}`}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errId : undefined}
            className="input font-mono"
            placeholder={draft.resetToDerived ? resetPlaceholder : undefined}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={locked}
            value={draft.name}
            onKeyDown={guardImeEnter}
            onChange={(e) => onChange({ ...draft, name: e.target.value, resetToDerived: false })}
          />
          {error && (
            <p id={errId} className="hint error m-0">
              {error}
            </p>
          )}
        </div>
      )}

      {canComment && (
        <Labeled label={t('insp.comment')}>
          <input
            type="text"
            name={`keyComment_${item.id}`}
            aria-label={`${t('insp.comment')} ${item.name}`}
            className="input"
            placeholder={t('insp.commentPlaceholder')}
            disabled={locked}
            value={draft.comment}
            onKeyDown={guardImeEnter}
            onChange={(e) => onChange({ ...draft, comment: e.target.value })}
          />
        </Labeled>
      )}
    </div>
  );
};
