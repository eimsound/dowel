// WebSocket 入站消息文本解码单元测试：覆盖字符串、ArrayBuffer、带偏移视图与非法类型。
import { describe, expect, test } from 'vitest';

import { decodeMessageText } from '../src/routes/sync.ts';

describe('decodeMessageText', () => {
  test('原样返回普通字符串（含空串与多字节 UTF-8）', () => {
    expect(decodeMessageText('')).toBe('');
    expect(decodeMessageText('{"type":"ping","text":"你好"}')).toBe('{"type":"ping","text":"你好"}');
  });

  test('解码 ArrayBuffer 为 UTF-8 文本', () => {
    const encoded = new TextEncoder().encode('{"type":"hello","name":"数据库"}');
    const ab = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    expect(ab).toBeInstanceOf(ArrayBuffer);
    expect(decodeMessageText(ab)).toBe('{"type":"hello","name":"数据库"}');
  });

  test('解码带非零 byteOffset 与子区间 byteLength 的 Uint8Array 切片', () => {
    const full = new TextEncoder().encode('PREFIX{"ok":true,"label":"中文"}SUFFIX');
    const prefixLen = 'PREFIX'.length;
    const suffixLen = 'SUFFIX'.length;
    const slice = full.subarray(prefixLen, full.byteLength - suffixLen);
    expect(slice.byteOffset).toBe(prefixLen);
    expect(slice.byteLength).toBeLessThan(slice.buffer.byteLength);
    expect(decodeMessageText(slice)).toBe('{"ok":true,"label":"中文"}');
  });

  test('解码 Buffer 及其带偏移子切片', () => {
    const buf = Buffer.from('{"type":"op","seq":1}', 'utf8');
    expect(decodeMessageText(buf)).toBe('{"type":"op","seq":1}');

    const padded = Buffer.from('___PAYLOAD_内容___', 'utf8');
    const sub = padded.subarray(3, padded.byteLength - 3);
    expect(sub.byteOffset).toBeGreaterThanOrEqual(3);
    expect(decodeMessageText(sub)).toBe('PAYLOAD_内容');
  });

  test('解码带非零 byteOffset 与子区间 byteLength 的 DataView', () => {
    const full = new TextEncoder().encode('HEAD{"view":42,"msg":"视图"}TAIL');
    const offset = 'HEAD'.length;
    const len = full.byteLength - offset - 'TAIL'.length;
    const view = new DataView(full.buffer, full.byteOffset + offset, len);
    expect(view.byteOffset).toBeGreaterThan(0);
    expect(decodeMessageText(view)).toBe('{"view":42,"msg":"视图"}');
  });

  test('不支持的类型返回 null 而非 "[object Object]"', () => {
    expect(decodeMessageText(new Blob(['{"type":"blob"}']))).toBeNull();
    expect(decodeMessageText({ type: 'op' })).toBeNull();
    expect(decodeMessageText(null)).toBeNull();
    expect(decodeMessageText(undefined)).toBeNull();
    expect(decodeMessageText(123)).toBeNull();
    expect(decodeMessageText(true)).toBeNull();
    expect(decodeMessageText(['a'])).toBeNull();
  });
});
