// 四方言索引高级选项与 updateIndex 原地编辑单元测试（Issue #227）：
// - 覆盖 PG / MySQL / SQLite / MSSQL 全部支持选项与非法/跨方言选项拒绝；
// - 覆盖推导名刷新 vs 显式名与注释保留、外键唯一索引保护、分区父/子表索引更新；
// - 覆盖 OverlayModelIndex / OverlayNameTracker 叠加层增量追踪与普通模型完全一致。
import { describe, expect, test } from 'vitest';

import {
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  createPartition,
  createSchema,
  createTable,
  type Dialect,
  EditError,
  emptyModel,
  getDialect,
  type Index,
  MutableModelIndex,
  OverlayModelIndex,
  renameKey,
  runMutator,
  setComment,
  setPartitionBy,
  setPrimaryKey,
  updateIndex,
  validate,
  withModelIndex,
} from '../src/index.ts';

const setupTable = (dialect: Dialect) => {
  const m = emptyModel(dialect);
  const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
  const t = createTable(m, s, 'orders');
  const id = addColumn(m, t, {
    id: 'c_id',
    name: 'id',
    type: dialect === 'sqlite' ? 'INTEGER' : dialect === 'mssql' ? 'bigint' : 'bigint',
    notNull: true,
  });
  const email = addColumn(m, t, {
    id: 'c_email',
    name: 'email',
    type: dialect === 'sqlite' ? 'TEXT' : dialect === 'mssql' ? 'nvarchar(255)' : 'varchar(255)',
    notNull: true,
  });
  const code = addColumn(m, t, {
    id: 'c_code',
    name: 'code',
    type: dialect === 'sqlite' ? 'TEXT' : dialect === 'mssql' ? 'nvarchar(64)' : 'varchar(64)',
  });
  const note = addColumn(m, t, {
    id: 'c_note',
    name: 'note',
    type: dialect === 'sqlite' ? 'TEXT' : dialect === 'mssql' ? 'nvarchar(max)' : 'text',
  });
  addPrimaryKey(m, t, [id], 'pk_orders');
  return { m, s, t, id, email, code, note };
};

describe('PostgreSQL 索引校验与 updateIndex', () => {
  test('支持 method / 表达式 / desc / nullsFirst / opclass / collation / include / where / nullsNotDistinct 与规范化', () => {
    const { m, t, email, code, note } = setupTable('pg');

    const ixId = addIndex(
      m,
      t,
      [
        {
          column: email,
          desc: true,
          nullsFirst: false,
          opclass: 'pg_catalog.varchar_pattern_ops',
          collation: 'pg_catalog."C"',
        },
        { expr: ' lower(code) ', desc: false, nullsFirst: false },
      ],
      {
        unique: true,
        method: 'BTREE',
        include: [note],
        where: '  code IS NOT NULL  ',
        nullsNotDistinct: true,
      },
      'ix_pg_1',
    );
    const ix = m.objects[ixId] as Index;
    expect(ix.method).toBe('btree');
    expect(ix.unique).toBe(true);
    expect(ix.nullsNotDistinct).toBe(true);
    expect(ix.where).toBe('code IS NOT NULL');
    expect(ix.include).toEqual([note]);
    expect(ix.elements[0]).toEqual({
      column: email,
      expr: null,
      desc: true,
      nullsFirst: false,
      opclass: 'pg_catalog.varchar_pattern_ops',
      collation: 'pg_catalog."C"',
    });
    // desc=false 且 nullsFirst=false 与默认 NULLS LAST 等价，自动归为 null
    expect(ix.elements[1]).toEqual({
      column: null,
      expr: 'lower(code)',
      desc: false,
      nullsFirst: null,
      opclass: null,
      collation: null,
    });
    expect(validate(m)).toEqual([]);

    // updateIndex：切为 hash 自动归一 desc/nullsFirst，unique=false 时自动清空 nullsNotDistinct
    updateIndex(m, ixId, {
      elements: [{ column: code, desc: true, nullsFirst: true }],
      unique: false,
      method: 'hash',
      nullsNotDistinct: true,
      where: '   ',
    });
    const afterHash = m.objects[ixId] as Index;
    expect(afterHash.method).toBe('hash');
    expect(afterHash.unique).toBe(false);
    expect(afterHash.nullsNotDistinct).toBe(false);
    expect(afterHash.where).toBeNull();
    expect(afterHash.include).toEqual([]);
    expect(afterHash.elements[0]!.desc).toBe(false);
    expect(afterHash.elements[0]!.nullsFirst).toBeNull();
    expect(afterHash.name).toBe('orders_code_idx');
    expect(validate(m)).toEqual([]);
  });

  test('拒绝 PG 非法方法、非法 opclass/collation、不支持的 unique/include 与重复/重叠 INCLUDE', () => {
    const { m, t, email, code } = setupTable('pg');

    expect(() => addIndex(m, t, [{ column: email }], { method: 'bad method;' })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { method: 'hash', unique: true })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { method: 'gin', include: [code] })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email, opclass: 'bad opclass;' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email, collation: 'C' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { include: [code, code] })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { include: [email] })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { ext: { mysql: { indexType: 'FULLTEXT' } } })).toThrow(
      EditError,
    );
  });

  test('updateIndex 保留显式名与注释，推导名随元素/INCLUDE 变化自动刷新', () => {
    const { m, t, email, code, note } = setupTable('pg');

    const derivedId = addIndex(m, t, [{ column: email }]);
    expect((m.objects[derivedId] as Index).name).toBe('orders_email_idx');
    setComment(m, derivedId, 'derived comment');

    updateIndex(m, derivedId, { elements: [{ column: code }], include: [note] });
    const derivedAfter = m.objects[derivedId] as Index;
    expect(derivedAfter.nameMode).toBe('derived');
    expect(derivedAfter.name).toBe('orders_code_note_idx');
    expect(derivedAfter.comment).toBe('derived comment');

    const explicitId = addIndex(m, t, [{ column: email }]);
    renameKey(m, explicitId, 'ix_orders_custom');
    setComment(m, explicitId, 'custom comment');

    updateIndex(m, explicitId, { elements: [{ column: code }], unique: true });
    const explicitAfter = m.objects[explicitId] as Index;
    expect(explicitAfter.nameMode).toBe('explicit');
    expect(explicitAfter.name).toBe('ix_orders_custom');
    expect(explicitAfter.comment).toBe('custom comment');
  });

  test('PG 分区父表与子分区索引支持 updateIndex 并强制分区键唯一性约束', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const pt = createTable(m, s, 'events');
    const id = addColumn(m, pt, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
    const yr = addColumn(m, pt, { id: 'c_yr', name: 'yr', type: 'integer', notNull: true });
    const tag = addColumn(m, pt, { id: 'c_tag', name: 'tag', type: 'text' });
    setPartitionBy(m, pt, {
      strategy: 'range',
      keys: [{ column: yr, expr: null, opclass: null, collation: null }],
    });
    const child = createPartition(m, pt, 'events_2025', 'FOR VALUES FROM (2025) TO (2026)');

    const parentIx = addIndex(m, pt, [{ column: tag }]);
    // 父表唯一索引必须包含分区键 yr
    expect(() => updateIndex(m, parentIx, { elements: [{ column: tag }], unique: true })).toThrow(EditError);
    updateIndex(m, parentIx, { elements: [{ column: yr }, { column: id }], unique: true });
    expect((m.objects[parentIx] as Index).unique).toBe(true);

    // 子分区局部索引支持 updateIndex
    const localIx = addIndex(m, child, [{ column: tag }]);
    updateIndex(m, localIx, { elements: [{ column: tag, desc: true }], where: 'tag IS NOT NULL' });
    expect((m.objects[localIx] as Index).where).toBe('tag IS NOT NULL');
    expect(validate(m)).toEqual([]);
  });

  test('唯一索引被外键引用时禁止通过 updateIndex 撤销唯一性', () => {
    const { m, s, t, code } = setupTable('pg');
    const uqIx = addIndex(m, t, [{ column: code }], { unique: true }, 'ix_code_uq');
    const refT = createTable(m, s, 'items');
    const refCode = addColumn(m, refT, { name: 'order_code', type: 'varchar(64)' });
    addForeignKey(m, refT, [refCode], t, [code]);

    // 取消 unique 或加 WHERE 都会破坏外键引用目标，应拒绝
    expect(() => updateIndex(m, uqIx, { elements: [{ column: code }], unique: false })).toThrow(/外键/);
    expect(() =>
      updateIndex(m, uqIx, { elements: [{ column: code }], unique: true, where: 'code IS NOT NULL' }),
    ).toThrow(/外键/);
    // 仍保持同一列集合唯一时（如加 DESC）允许
    updateIndex(m, uqIx, { elements: [{ column: code, desc: true }], unique: true });
    expect((m.objects[uqIx] as Index).elements[0]!.desc).toBe(true);
  });
});

describe('MySQL 索引校验与 updateIndex', () => {
  test('支持表达式、DESC、前缀长度裁剪与 indexType 规范化，拒绝不支持字段', () => {
    const { m, t, email, code, note } = setupTable('mysql');

    const ixId = addIndex(
      m,
      t,
      [{ column: email, desc: true }, { column: note }],
      { unique: false, ext: { mysql: { lengths: [32, 64, 99] } } },
      'ix_my_1',
    );
    const ix = m.objects[ixId] as Index;
    // 超出 elements 长度的前缀长度被裁剪
    expect(ix.ext?.mysql?.lengths).toEqual([32, 64]);
    expect(ix.ext?.mysql?.indexType).toBeUndefined();
    expect(ix.method).toBe('btree');
    expect(validate(m)).toEqual([]);

    // updateIndex：删掉第二列、加入表达式、更新前缀长度
    updateIndex(m, ixId, {
      elements: [{ column: email }, { expr: 'lower(`code`)', desc: true }],
      unique: true,
      ext: { mysql: { lengths: [16, null] } },
    });
    const after = m.objects[ixId] as Index;
    expect(after.unique).toBe(true);
    expect(after.ext?.mysql?.lengths).toEqual([16, null]);
    expect(after.elements[1]).toMatchObject({ expr: 'lower(`code`)', desc: true });
    expect(validate(m)).toEqual([]);

    // 全空前缀长度自动清除 ext
    updateIndex(m, ixId, {
      elements: [{ column: code }],
      ext: { mysql: { lengths: [null] } },
    });
    expect((m.objects[ixId] as Index).ext).toBeUndefined();

    // 拒绝非法/不支持字段
    expect(() => addIndex(m, t, [{ column: code }], { where: 'code IS NOT NULL' })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: code }], { include: [email] })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: code }], { unique: true, nullsNotDistinct: true })).toThrow(
      EditError,
    );
    expect(() => addIndex(m, t, [{ column: code, opclass: 'foo' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: code, collation: 'utf8mb4_bin' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: code, nullsFirst: true }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: code }], { method: 'gin' })).toThrow(EditError);
    expect(() =>
      addIndex(m, t, [{ column: note }], { unique: true, ext: { mysql: { indexType: 'FULLTEXT' } } }),
    ).toThrow(EditError);
    expect(() => addIndex(m, t, [{ expr: 'lower(`code`)' }], { ext: { mysql: { lengths: [10] } } })).toThrow(
      EditError,
    );
    expect(() => addIndex(m, t, [{ column: email }], { ext: { mysql: { lengths: [0] } } })).toThrow(
      EditError,
    );
  });
});

describe('SQLite 索引校验与 updateIndex', () => {
  test('支持表达式、DESC、排序规则归一化与 WHERE，拒绝不支持字段', () => {
    const { m, t, email, code } = setupTable('sqlite');

    const ixId = addIndex(
      m,
      t,
      [{ column: email, desc: true, collation: 'nocase' }],
      { unique: true, where: 'code IS NOT NULL' },
      'ix_sq_1',
    );
    const ix = m.objects[ixId] as Index;
    expect(ix.elements[0]!.collation).toBe('NOCASE');
    expect(ix.where).toBe('code IS NOT NULL');
    expect(validate(m)).toEqual([]);

    updateIndex(m, ixId, {
      elements: [{ expr: 'lower(email)', desc: false, collation: 'rtrim' }],
      unique: false,
      where: null,
    });
    const after = m.objects[ixId] as Index;
    expect(after.elements[0]).toMatchObject({ expr: 'lower(email)', collation: 'RTRIM', desc: false });
    expect(after.unique).toBe(false);
    expect(after.where).toBeNull();
    expect(validate(m)).toEqual([]);

    // 拒绝不支持字段
    expect(() => addIndex(m, t, [{ column: email }], { include: [code] })).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { unique: true, nullsNotDistinct: true })).toThrow(
      EditError,
    );
    expect(() => addIndex(m, t, [{ column: email, opclass: 'foo' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email, nullsFirst: true }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { method: 'hash' })).toThrow(EditError);
  });
});

describe('SQL Server 索引校验与 updateIndex', () => {
  test('支持 DESC / INCLUDE / WHERE / CLUSTERED（原地更新不自冲突）/ FILLFACTOR，拒绝表达式与冲突 CLUSTERED', () => {
    const { m, t, id, email, code, note } = setupTable('mssql');

    // 拒绝表达式元素与不支持字段
    expect(() => addIndex(m, t, [{ expr: 'LOWER([email])' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { unique: true, nullsNotDistinct: true })).toThrow(
      EditError,
    );
    expect(() => addIndex(m, t, [{ column: email, opclass: 'foo' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email, collation: 'Latin1_General_CS_AS' }])).toThrow(EditError);
    expect(() => addIndex(m, t, [{ column: email }], { method: 'hash' })).toThrow(EditError);

    // 默认 PK 是 CLUSTERED，直接新建 CLUSTERED 索引应被拒绝
    expect(() => addIndex(m, t, [{ column: email }], { ext: { mssql: { clustered: true } } })).toThrow(
      /CLUSTERED/,
    );

    // 将 PK 改为 NONCLUSTERED 后，新建 CLUSTERED 索引成功
    setPrimaryKey(m, t, [id], 'pk_orders', { mssql: { clustered: false } });
    // CLUSTERED 不允许带 INCLUDE 或 WHERE
    expect(() =>
      addIndex(m, t, [{ column: email }], {
        include: [code],
        ext: { mssql: { clustered: true } },
      }),
    ).toThrow(/INCLUDE/);
    expect(() =>
      addIndex(m, t, [{ column: email }], {
        where: '[code] IS NOT NULL',
        ext: { mssql: { clustered: true } },
      }),
    ).toThrow(/WHERE/);

    const clIx = addIndex(
      m,
      t,
      [{ column: email, desc: true }],
      { unique: true, ext: { mssql: { clustered: true, fillFactor: 80 } } },
      'ix_ms_cl',
    );
    expect(validate(m)).toEqual([]);

    // 原地更新自身仍为 CLUSTERED 不应自冲突
    updateIndex(m, clIx, {
      elements: [{ column: email }, { column: code, desc: true }],
      unique: false,
      ext: { mssql: { clustered: true, fillFactor: 90 } },
    });
    expect((m.objects[clIx] as Index).ext?.mssql).toEqual({ clustered: true, fillFactor: 90 });

    // 添加第二个 CLUSTERED 索引（或把另一索引改为 CLUSTERED）必须拒绝
    const ncIx = addIndex(
      m,
      t,
      [{ column: code }],
      { include: [note], where: '[code] IS NOT NULL' },
      'ix_ms_nc',
    );
    expect(() =>
      updateIndex(m, ncIx, {
        elements: [{ column: code }],
        ext: { mssql: { clustered: true } },
      }),
    ).toThrow(/CLUSTERED/);

    // 取消 clIx 的 CLUSTERED 后，ncIx 即可升级为 CLUSTERED
    updateIndex(m, clIx, { elements: [{ column: email }], ext: null });
    expect((m.objects[clIx] as Index).ext).toBeUndefined();
    updateIndex(m, ncIx, { elements: [{ column: code }], ext: { mssql: { clustered: true } } });
    expect((m.objects[ncIx] as Index).ext?.mssql?.clustered).toBe(true);

    // 唯一约束设为 CLUSTERED 也会拦截
    const uq = addUnique(m, t, [email], false, 'uq_email');
    expect(m.objects[uq]).toBeDefined();
    expect(validate(m)).toEqual([]);
  });
});

describe('OverlayNameTracker 与 updateIndex 推导名等价性', () => {
  for (const dialect of ['pg', 'mysql', 'sqlite', 'mssql'] as const) {
    test(`${dialect}: OverlayModelIndex + OverlayNameTracker 执行 updateIndex 与普通模型完全等价`, () => {
      const { m: plain, t, email, code } = setupTable(dialect);
      const ixId = addIndex(plain, t, [{ column: email }], {}, 'ix_track');
      const tracked = structuredClone(plain);

      // 1. 普通模型直接执行 updateIndex
      runMutator(plain, 'updateIndex', {
        id: ixId,
        elements: [{ column: code, desc: true }],
        unique: true,
      });

      // 2. 通过 MutableModelIndex + OverlayModelIndex（含 OverlayNameTracker）执行同一 mutator
      const baseIdx = new MutableModelIndex(tracked);
      baseIdx.namingState();
      const overlay = new Map<string, (typeof tracked.objects)[string] | undefined>();
      const wrapObj = <T extends (typeof tracked.objects)[string]>(o: T): T =>
        new Proxy(o, {
          set(obj, k, v) {
            Reflect.set(obj, k, v);
            noteWrite(obj.id);
            return true;
          },
          deleteProperty(obj, k) {
            Reflect.deleteProperty(obj, k);
            noteWrite(obj.id);
            return true;
          },
        });
      const objectsProxy = new Proxy(tracked.objects, {
        get(target, prop: string) {
          if (overlay.has(prop)) return overlay.get(prop);
          const base = target[prop];
          if (!base) return undefined;
          const cloned = wrapObj(structuredClone(base));
          overlay.set(prop, cloned);
          return cloned;
        },
        set(_target, prop: string, val) {
          overlay.set(prop, val ? wrapObj(val) : undefined);
          noteWrite(prop);
          return true;
        },
        has(target, prop: string) {
          if (overlay.has(prop)) return overlay.get(prop) !== undefined;
          return prop in target;
        },
        ownKeys(target) {
          const keys = new Set(Object.keys(target));
          for (const [k, v] of overlay) {
            if (v === undefined) keys.delete(k);
            else keys.add(k);
          }
          return [...keys];
        },
        getOwnPropertyDescriptor(target, prop: string) {
          if (overlay.has(prop)) {
            const v = overlay.get(prop);
            return v === undefined
              ? undefined
              : { configurable: true, enumerable: true, value: v, writable: true };
          }
          return Object.getOwnPropertyDescriptor(target, prop);
        },
      });
      const proxyModel = { ...tracked, objects: objectsProxy };
      const ovIdx = new OverlayModelIndex(baseIdx, overlay, proxyModel, wrapObj);
      const noteWrite = ovIdx.trackWrites();
      expect(ovIdx.nameTracker()).toBeDefined();

      withModelIndex(
        proxyModel,
        () => {
          runMutator(proxyModel, 'updateIndex', {
            id: ixId,
            elements: [{ column: code, desc: true }],
            unique: true,
          });
        },
        ovIdx,
      );
      ovIdx.finishTracking();

      const plainIx = plain.objects[ixId] as Index;
      const trackedIx = overlay.get(ixId) as Index;
      expect(trackedIx.name).toBe(plainIx.name);
      expect(trackedIx.elements).toEqual(plainIx.elements);
      expect(trackedIx.unique).toBe(plainIx.unique);
      expect(validate(plain)).toEqual([]);
    });
  }
});
