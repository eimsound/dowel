import type { Versions } from '@dowel/sync';
import { type HTMLAttributes, type ReactNode, useId, useRef, useState } from 'react';

import type { Workspace } from '../workspace.ts';
import { cx } from './ui.tsx';

/** 失焦或回车时提交，Esc 放弃；传入 validate 时仅在失焦/提交时校验并在输入时清除错误 */
export const Field = ({
  value,
  onCommit,
  label,
  basisIds,
  ws,
  name,
  list,
  placeholder,
  mono,
  inputMode,
  className,
  autoFocus,
  disabled,
  describedBy,
  validate,
}: {
  value: string;
  onCommit: (v: string, basis: Versions) => void;
  label: string;
  basisIds: string[];
  ws: Workspace;
  name?: string;
  list?: string;
  placeholder?: string;
  mono?: boolean;
  inputMode?: HTMLAttributes<HTMLInputElement>['inputMode'];
  className?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  describedBy?: string;
  validate?: (trimmed: string) => string | null;
}) => {
  const errId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const basis = useRef<Versions>({});
  const draftBaseValue = useRef<string | null>(null);
  const cancelled = useRef(false);
  const ariaDescribedBy = [describedBy, error ? errId : null].filter(Boolean).join(' ') || undefined;
  return (
    <>
      <input
        name={name}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={ariaDescribedBy}
        value={draft ?? value}
        list={list}
        placeholder={placeholder}
        inputMode={inputMode}
        autoFocus={autoFocus}
        disabled={disabled}
        autoCapitalize={mono ? 'none' : undefined}
        autoCorrect={mono ? 'off' : undefined}
        spellCheck={mono ? false : undefined}
        className={cx('input', mono && 'font-mono', className)}
        onFocus={() => {
          cancelled.current = false;
          if (draft === null) {
            setDraft(value);
            draftBaseValue.current = value;
            basis.current = ws.client.basisOf(basisIds);
          } else if (value === draftBaseValue.current) {
            basis.current = ws.client.basisOf(basisIds);
          }
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          // 输入法组字中按回车是确认候选词，不是提交（Safari / 部分安卓只给 keyCode 229）
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
          if (e.key === 'Escape') {
            cancelled.current = true;
            setError(null);
            e.currentTarget.blur();
          }
        }}
        onBlur={() => {
          if (cancelled.current || draft === null) {
            setDraft(null);
            draftBaseValue.current = null;
            setError(null);
            return;
          }
          if (draft !== value) {
            const err = validate?.(draft.trim()) ?? null;
            if (err) {
              setError(err);
              return;
            }
            setError(null);
            onCommit(draft, basis.current);
          } else {
            setError(null);
          }
          setDraft(null);
          draftBaseValue.current = null;
        }}
      />
      {error && (
        <p id={errId} className="hint error">
          {error}
        </p>
      )}
    </>
  );
};

/** 带可见标签的字段 */
export const Labeled = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="field">
    <span className="label" aria-hidden="true">
      {label}
    </span>
    {children}
  </div>
);
