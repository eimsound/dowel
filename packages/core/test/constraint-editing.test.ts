// 四方言约束高级选项与原地编辑（updateUnique / updateCheck / updateForeignKey / setPrimaryKey）单元测试（Issue #228）
import { describe, expect, test } from 'vitest';

import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  type Check,
  computeVersionEngineDiff,
  copyItems,
  copyTables,
  createPartition,
  createSchema,
  createTable,
  type Dialect,
  EditError,
  emptyModel,
  type ForeignKey,
  getDialect,
  listTargetForeignKeyKeys,
  type Model,
  MutableModelIndex,
  OverlayModelIndex,
  plan,
  planPaste,
  type PrimaryKey,
  renameKey,
  runMutator,
  setComment,
  setPartitionBy,
  setPrimaryKey,
  type Unique,
  updateCheck,
  updateForeignKey,
  updateIndex,
  updateUnique,
  validate,
  withModelIndex,
} from '../src/index.ts';

const intType = (d: Dialect) => (d === 'sqlite' ? 'INTEGER' : d === 'mssql' ? 'int' : 'integer');
const textType = (d: Dialect) =>
  d === 'mysql' ? 'varchar(64)' : d === 'mssql' ? 'nvarchar(64)' : d === 'sqlite' ? 'TEXT' : 'text';

const setupTwoTables = (dialect: Dialect) => {
  const m = emptyModel(dialect);
  const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
  const parent = createTable(m, s, 'parents', 't_parent');
  const pA = addColumn(m, parent, { id: 'p_a', name: 'a', type: intType(dialect), notNull: true });
  const pB = addColumn(m, parent, { id: 'p_b', name: 'b', type: textType(dialect), notNull: true });
  const pC = addColumn(m, parent, { id: 'p_c', name: 'c', type: textType(dialect) });
  const pkId = addPrimaryKey(m, parent, [pA, pB], 'pk_parent');

  const child = createTable(m, s, 'children', 't_child');
  const cId = addColumn(m, child, { id: 'c_id', name: 'id', type: intType(dialect), notNull: true });
  const cA = addColumn(m, child, { id: 'c_a', name: 'pa', type: intType(dialect) });
  const cB = addColumn(m, child, { id: 'c_b', name: 'pb', type: textType(dialect) });
  const cC = addColumn(m, child, { id: 'c_c', name: 'pc', type: textType(dialect) });
  addPrimaryKey(m, child, [cId], 'pk_child');

  return { m, s, parent, pA, pB, pC, pkId, child, cId, cA, cB, cC };
};

describe('PostgreSQL 约束高级选项与原地编辑（#228）', () => {
  test('UNIQUE: NULLS NOT DISTINCT + DEFERRABLE/INITIALLY DEFERRED + 外键引用守门与显式名/注释保留', () => {
    const { m, parent, pA, pB, pC, child, cA, cB } = setupTwoTables('pg');

    // 1. addUnique 支持显式名、nullsNotDistinct、deferrable、initiallyDeferred
    const uqDef = addUnique(m, parent, [pC], true, 'uq_def', undefined, {
      deferrable: true,
      initiallyDeferred: true,
      name: 'uq_parent_c_custom',
    });
    setComment(m, uqDef, 'deferred unique on c');
    expect(m.objects[uqDef]).toMatchObject({
      name: 'uq_parent_c_custom',
      nameMode: 'explicit',
      nullsNotDistinct: true,
      deferrable: true,
      initiallyDeferred: true,
      comment: 'deferred unique on c',
    });
    expect(validate(m)).toEqual([]);

    // PG 实测禁止外键引用 DEFERRABLE 唯一约束
    expect(() => addForeignKey(m, child, [cB], parent, [pC])).toThrow(EditError);
    // listTargetForeignKeyKeys 也过滤掉 DEFERRABLE 唯一约束
    expect(listTargetForeignKeyKeys(m, parent).some((k) => k.id === uqDef)).toBe(false);

    // PG 允许外键引用非 DEFERRABLE 的 UNIQUE NULLS NOT DISTINCT 约束与唯一索引
    const uqNnd = addUnique(m, parent, [pB, pC], true, 'uq_nnd');
    const fkId = addForeignKey(m, child, [cA, cB], parent, [pB, pC], {
      onDelete: 'cascade',
      onUpdate: 'restrict',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
      name: 'fk_child_nnd',
    });
    expect(m.objects[fkId]).toMatchObject({
      name: 'fk_child_nnd',
      nameMode: 'explicit',
      onDelete: 'cascade',
      onUpdate: 'restrict',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
    });
    expect(validate(m)).toEqual([]);

    // 被外键引用的唯一约束不允许通过 updateUnique 改为 DEFERRABLE（无其他兜底键）
    expect(() =>
      updateUnique(m, uqNnd, { columns: [pB, pC], nullsNotDistinct: true, deferrable: true }),
    ).toThrow(/外键/);
    // PG 允许无序重排被外键引用的唯一约束列
    updateUnique(m, uqNnd, { columns: [pC, pB], nullsNotDistinct: false });
    expect((m.objects[uqNnd] as Unique).columns).toEqual([pC, pB]);
    expect((m.objects[uqNnd] as Unique).name).toBe('parents_c_b_key');

    // 原地 updateUnique 保留显式名与注释
    updateUnique(m, uqDef, {
      columns: [pA, pC],
      nullsNotDistinct: false,
      deferrable: true,
      initiallyDeferred: false,
    });
    expect(m.objects[uqDef]).toMatchObject({
      id: uqDef,
      name: 'uq_parent_c_custom',
      nameMode: 'explicit',
      comment: 'deferred unique on c',
      columns: [pA, pC],
      deferrable: true,
      initiallyDeferred: false,
    });

    // initiallyDeferred=true 而 deferrable=false 被拒绝
    expect(() => updateUnique(m, uqDef, { columns: [pC], initiallyDeferred: true })).toThrow(EditError);
    // 重复列被拒绝
    expect(() => addUnique(m, parent, [pA, pA])).toThrow(EditError);
    // MSSQL ext 在 PG 上被拒绝
    expect(() => addUnique(m, parent, [pC], false, undefined, { mssql: { clustered: true } })).toThrow(
      EditError,
    );
  });

  test('CHECK: NO INHERIT 原地切换、显式名/注释保留与分区父表保护', () => {
    const { m, s, parent } = setupTwoTables('pg');
    const ckDerived = addCheck(m, parent, 'a > 0', 'ck_d', true);
    expect((m.objects[ckDerived] as Check).noInherit).toBe(true);
    expect((m.objects[ckDerived] as Check).name).toBe('parents_a_check');

    updateCheck(m, ckDerived, { expr: "b <> ''", noInherit: false });
    expect((m.objects[ckDerived] as Check).name).toBe('parents_b_check');
    expect((m.objects[ckDerived] as Check).noInherit).toBe(false);

    const ckExplicit = addCheck(m, parent, 'a >= 1', 'ck_e', false, { name: 'ck_a_positive' });
    setComment(m, ckExplicit, 'must be positive');
    updateCheck(m, ckExplicit, { expr: 'a >= 10', noInherit: true });
    expect(m.objects[ckExplicit]).toMatchObject({
      id: ckExplicit,
      name: 'ck_a_positive',
      nameMode: 'explicit',
      comment: 'must be positive',
      expr: 'a >= 10',
      noInherit: true,
    });
    expect(() => updateCheck(m, ckExplicit, { expr: '   ' })).toThrow(EditError);

    // 分区父表拒绝 CHECK NO INHERIT
    const pt = createTable(m, s, 'logs');
    const yr = addColumn(m, pt, { name: 'yr', type: 'integer', notNull: true });
    setPartitionBy(m, pt, {
      strategy: 'range',
      keys: [{ column: yr, expr: null, opclass: null, collation: null }],
    });
    const ptCk = addCheck(m, pt, 'yr > 2000');
    expect(() => updateCheck(m, ptCk, { expr: 'yr > 2000', noInherit: true })).toThrow(/NO INHERIT/);
    expect(validate(m)).toEqual([]);

    // 确认 pg/plan.ts 在切换 noInherit 时生成 dropCheck + addCheck
    const mNext = structuredClone(m);
    updateCheck(mNext, ckExplicit, { expr: 'a >= 10', noInherit: false });
    const steps = plan(m, mNext);
    expect(steps.some((st) => st.kind === 'dropCheck')).toBe(true);
    expect(steps.some((st) => st.kind === 'addCheck' && !st.sql.includes('NO INHERIT'))).toBe(true);
  });

  test('FOREIGN KEY: 复合列、目标唯一索引、updateForeignKey 与 PK 重排（无序放行）', () => {
    const { m, parent, pA, pB, pC, pkId, child, cA, cB, cC } = setupTwoTables('pg');
    addIndex(m, parent, [{ column: pA }, { column: pC }], { unique: true }, 'ix_p_ac');
    const fkId = addForeignKey(m, child, [cA, cB], parent, [pA, pB], {
      onDelete: 'noAction',
      onUpdate: 'cascade',
      match: 'simple',
    });
    setComment(m, fkId, 'link to parent');

    // PG 允许无序重排被外键引用的复合主键，且保留 PK id、显式名与注释
    renameKey(m, pkId, 'pk_parent_custom');
    setComment(m, pkId, 'composite pk');
    const keptId = setPrimaryKey(m, parent, [pB, pA]);
    expect(keptId).toBe(pkId);
    expect(m.objects[pkId]).toMatchObject({
      id: pkId,
      name: 'pk_parent_custom',
      nameMode: 'explicit',
      comment: 'composite pk',
      columns: [pB, pA],
    });

    // updateForeignKey 切换到目标唯一索引并开启 MATCH FULL + DEFERRABLE INITIALLY DEFERRED
    updateForeignKey(m, fkId, {
      columns: [cA, cC],
      refTable: parent,
      refColumns: [pA, pC],
      onDelete: 'setNull',
      onUpdate: 'setDefault',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
    });
    expect(m.objects[fkId]).toMatchObject({
      id: fkId,
      name: 'children_pa_pc_fkey',
      columns: [cA, cC],
      refColumns: [pA, pC],
      onDelete: 'setNull',
      onUpdate: 'setDefault',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
      comment: 'link to parent',
    });

    // 重复引用列拒绝（PG 允许重复子表列，详见 B6 回归测试）
    expect(() =>
      updateForeignKey(m, fkId, {
        columns: [cA, cC],
        refTable: parent,
        refColumns: [pA, pA],
      }),
    ).toThrow(EditError);
    expect(validate(m)).toEqual([]);
  });

  test('剪贴板整表粘贴保留 PG UNIQUE DEFERRABLE / INITIALLY DEFERRED', () => {
    const { m, parent, pC } = setupTwoTables('pg');
    addUnique(m, parent, [pC], true, 'uq_clip_def', undefined, {
      deferrable: true,
      initiallyDeferred: true,
    });
    const payload = copyTables(m, [parent], {
      source: { projectId: 'p1', projectName: 't', origin: 'canvas', seq: null },
    });
    const target = emptyModel('pg');
    createSchema(target, 'public');
    const pPlan = planPaste(target, payload);
    runMutator(target, 'paste', { ops: pPlan.ops });
    const pastedUq = Object.values(target.objects).find((o): o is Unique => o.kind === 'unique');
    expect(pastedUq).toMatchObject({
      nullsNotDistinct: true,
      deferrable: true,
      initiallyDeferred: true,
    });
    expect(validate(target)).toEqual([]);
  });
});

describe('MySQL / SQLite / SQL Server 约束方言规则与外键守门（#228）', () => {
  test('MySQL: 有序复合主键重排被外键拦截，存在同序兜底唯一约束后放行；拒绝 PG 专属选项', () => {
    const { m, parent, pA, pB, pC, pkId, child, cA, cB } = setupTwoTables('mysql');
    addForeignKey(m, child, [cA, cB], parent, [pA, pB], { onUpdate: 'cascade', onDelete: 'restrict' });

    // 无兜底键时重排 PK (a, b) -> (b, a) 必须拒绝
    expect(() => setPrimaryKey(m, parent, [pB, pA])).toThrow(/外键/);
    // 反序 UNIQUE (b, a) 不能兜底
    addUnique(m, parent, [pB, pA]);
    expect(() => setPrimaryKey(m, parent, [pB, pA])).toThrow(/外键/);
    // 同序 UNIQUE (a, b) 兜底后允许重排 PK
    addUnique(m, parent, [pA, pB]);
    expect(setPrimaryKey(m, parent, [pB, pA])).toBe(pkId);
    expect((m.objects[pkId] as PrimaryKey).columns).toEqual([pB, pA]);

    // MySQL 拒绝 PG 专属选项与 MSSQL clustered
    expect(() => addUnique(m, parent, [pC], true)).toThrow(EditError);
    expect(() => addUnique(m, parent, [pC], false, undefined, undefined, { deferrable: true })).toThrow(
      EditError,
    );
    expect(() => addCheck(m, parent, '`a` > 0', undefined, true)).toThrow(EditError);
    expect(() => addForeignKey(m, child, [cA, cB], parent, [pA, pB], { match: 'full' })).toThrow(EditError);
    expect(() => addForeignKey(m, child, [cA, cB], parent, [pA, pB], { deferrable: true })).toThrow(
      EditError,
    );
    expect(validate(m)).toEqual([]);
  });

  test('SQLite: 支持 FK DEFERRABLE 与无序复合 PK 重排；拒绝 UNIQUE DEFERRABLE、CHECK NO INHERIT 与 MATCH FULL', () => {
    const { m, parent, pA, pB, pC, pkId, child, cA, cB } = setupTwoTables('sqlite');
    const fkId = addForeignKey(m, child, [cA, cB], parent, [pA, pB], {
      onDelete: 'cascade',
      onUpdate: 'setNull',
      deferrable: true,
      initiallyDeferred: true,
    });
    // SQLite 外键引用无序，允许重排复合 PK
    expect(setPrimaryKey(m, parent, [pB, pA])).toBe(pkId);
    expect(m.objects[fkId]).toMatchObject({ deferrable: true, initiallyDeferred: true });

    expect(() => addUnique(m, parent, [pC], false, undefined, undefined, { deferrable: true })).toThrow(
      EditError,
    );
    expect(() => addCheck(m, parent, 'a > 0', undefined, true)).toThrow(EditError);
    expect(() =>
      updateForeignKey(m, fkId, { columns: [cA, cB], refTable: parent, refColumns: [pA, pB], match: 'full' }),
    ).toThrow(EditError);
    expect(validate(m)).toEqual([]);
  });

  test('SQL Server: 拒绝 RESTRICT 动作与 PG 选项；强制每表至多 1 个 CLUSTERED；有序 PK 重排受外键守门', () => {
    const { m, parent, pA, pB, pC, pkId, child, cA, cB } = setupTwoTables('mssql');
    const fkId = addForeignKey(m, child, [cA, cB], parent, [pA, pB], {
      onDelete: 'cascade',
      onUpdate: 'setDefault',
    });

    // SQL Server 不支持 RESTRICT
    expect(() => addForeignKey(m, child, [cA, cB], parent, [pA, pB], { onDelete: 'restrict' })).toThrow(
      EditError,
    );
    expect(() =>
      updateForeignKey(m, fkId, {
        columns: [cA, cB],
        refTable: parent,
        refColumns: [pA, pB],
        onUpdate: 'restrict',
      }),
    ).toThrow(EditError);
    expect(() =>
      updateForeignKey(m, fkId, {
        columns: [cA, cB],
        refTable: parent,
        refColumns: [pA, pB],
        deferrable: true,
      }),
    ).toThrow(EditError);

    // 默认隐式 PK 允许让位给 CLUSTERED UNIQUE；显式 CLUSTERED PK 与 CLUSTERED UNIQUE 互斥
    setPrimaryKey(m, parent, [pA, pB], pkId, { mssql: { clustered: true } });
    expect(() => addUnique(m, parent, [pC], false, 'uq_cl', { mssql: { clustered: true } })).toThrow(
      /CLUSTERED/,
    );
    setPrimaryKey(m, parent, [pA, pB], pkId, { mssql: { clustered: false } });
    const uqCl = addUnique(m, parent, [pC], false, 'uq_cl', { mssql: { clustered: true } });
    expect((m.objects[uqCl] as Unique).ext?.mssql?.clustered).toBe(true);
    expect(() => setPrimaryKey(m, parent, [pA, pB], pkId, { mssql: { clustered: true } })).toThrow(
      /CLUSTERED/,
    );

    // 有序复合 PK 重排受外键保护
    expect(() => setPrimaryKey(m, parent, [pB, pA])).toThrow(/外键/);
    addUnique(m, parent, [pA, pB]);
    expect(setPrimaryKey(m, parent, [pB, pA])).toBe(pkId);
    expect(validate(m)).toEqual([]);
  });
});

describe('OverlayNameTracker 与约束原地编辑推导名等价性（#228）', () => {
  for (const dialect of ['pg', 'mysql', 'sqlite', 'mssql'] as const) {
    test(`${dialect}: OverlayModelIndex + OverlayNameTracker 执行 updateUnique/updateCheck/updateForeignKey/setPrimaryKey 与普通模型等价`, () => {
      const makeBase = () => {
        const { m, parent, pA, pB, pC, child, cA, cB, cC } = setupTwoTables(dialect);
        const uqId = addUnique(m, parent, [pC], false, 'uq_1');
        const ckId = addCheck(m, parent, 'a > 0', 'ck_1');
        const fkId = addForeignKey(m, child, [cA, cB], parent, [pA, pB], {}, 'fk_1');
        if (dialect === 'mysql' || dialect === 'mssql') {
          addUnique(m, parent, [pA, pB], false, 'uq_backup');
        }
        return { m, parent, pA, pB, pC, child, cA, cB, cC, uqId, ckId, fkId };
      };

      const runSeq = (m: Model, ids: ReturnType<typeof makeBase>) => {
        runMutator(m, 'setPrimaryKey', { table: ids.parent, columns: [ids.pB, ids.pA] });
        runMutator(m, 'updateUnique', {
          id: ids.uqId,
          columns: [ids.pB, ids.pC],
          ...(dialect === 'pg' ? { nullsNotDistinct: true, deferrable: true, initiallyDeferred: true } : {}),
        });
        runMutator(m, 'updateCheck', {
          id: ids.ckId,
          expr: "b <> ''",
          ...(dialect === 'pg' ? { noInherit: true } : {}),
        });
        runMutator(m, 'updateForeignKey', {
          id: ids.fkId,
          columns: [ids.cA, ids.cC],
          refTable: ids.parent,
          refColumns: [ids.pA, ids.pB],
          onDelete: 'cascade',
          onUpdate: 'setNull',
          ...(dialect === 'pg' ? { match: 'full', deferrable: true, initiallyDeferred: true } : {}),
          ...(dialect === 'sqlite' ? { deferrable: true, initiallyDeferred: true } : {}),
        });
      };

      const plain = makeBase();
      const overlayBase = { ...plain, m: structuredClone(plain.m) };
      runSeq(plain.m, plain);
      const baseIdx = new MutableModelIndex(overlayBase.m);
      baseIdx.namingState();
      const overlay = new Map<string, (typeof overlayBase.m.objects)[string] | undefined>();
      const wrapObj = <T extends (typeof overlayBase.m.objects)[string]>(o: T): T =>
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
      const objectsProxy = new Proxy(overlayBase.m.objects, {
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
      const proxyModel: Model = { ...overlayBase.m, objects: objectsProxy };
      const ovIdx = new OverlayModelIndex(baseIdx, overlay, proxyModel, wrapObj);
      const noteWrite = ovIdx.trackWrites();
      expect(ovIdx.nameTracker()).toBeDefined();

      withModelIndex(proxyModel, () => runSeq(proxyModel, overlayBase), ovIdx);
      ovIdx.finishTracking();

      const materialized: Model = {
        ...overlayBase.m,
        objects: Object.fromEntries(
          Object.keys(proxyModel.objects).map((k) => [k, JSON.parse(JSON.stringify(proxyModel.objects[k]!))]),
        ),
      };

      expect(materialized).toEqual(plain.m);
      expect(validate(materialized)).toEqual([]);
    });
  }
});

const TEST_COPY_OPTS = {
  source: { projectId: 'p1', projectName: 't', origin: 'canvas' as const, seq: null },
};

describe('Round 2 回归测试（B1 / B3 / B4 / B5 / B6）', () => {
  test('B1: 存量 PG 模型缺失 Unique.deferrable / initiallyDeferred 时零 diff、零 versionDiff、验证通过', () => {
    const { m: normalized, parent, pC } = setupTwoTables('pg');
    const uqId = addUnique(normalized, parent, [pC], false, 'uq_legacy');

    const legacy = structuredClone(normalized);
    const legacyUq = legacy.objects[uqId] as unknown as Record<string, unknown>;
    delete legacyUq.deferrable;
    delete legacyUq.initiallyDeferred;

    expect(validate(legacy)).toEqual([]);
    expect(plan(legacy, normalized)).toEqual([]);
    expect(plan(normalized, legacy)).toEqual([]);
    expect(computeVersionEngineDiff(legacy, normalized)).toBeNull();
    expect(computeVersionEngineDiff(normalized, legacy)).toBeNull();
  });

  test('B3: 整表粘贴外部外键遇到 MySQL/MSSQL 逆序唯一键、MySQL 前缀索引、SQLite 排序规则不匹配唯一索引时跳过为 refNotUnique 而非抛 EditError', () => {
    // 1. MySQL: 源表外键引用 (a, b)，目标表仅有 UNIQUE(b, a)
    {
      const src = setupTwoTables('mysql');
      addForeignKey(src.m, src.child, [src.cA, src.cB], src.parent, [src.pA, src.pB], {}, 'fk_src');
      const payload = copyTables(src.m, [src.child], TEST_COPY_OPTS);

      const tgt = emptyModel('mysql');
      const s = createSchema(tgt, 'default');
      const p = createTable(tgt, s, 'parents', 'tp');
      const ta = addColumn(tgt, p, { id: 'ta', name: 'a', type: 'integer', notNull: true });
      const tb = addColumn(tgt, p, { id: 'tb', name: 'b', type: 'varchar(64)', notNull: true });
      addUnique(tgt, p, [tb, ta], false, 'uq_ba');

      const pastePlan = planPaste(tgt, payload, { targetTable: null });
      expect(pastePlan.report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'foreignKey', reason: 'refNotUnique' })]),
      );
      expect(() => runMutator(tgt, 'paste', { ops: pastePlan.ops })).not.toThrow();
      expect(Object.values(tgt.objects).filter((o) => o.kind === 'foreignKey')).toHaveLength(0);
    }

    // 2. MySQL: 目标表仅有带前缀长度的索引 (b(10), a) 对应外键引用 (b, a)
    {
      const src = setupTwoTables('mysql');
      addUnique(src.m, src.parent, [src.pB, src.pA], false, 'uq_src_ba');
      addForeignKey(src.m, src.child, [src.cB, src.cA], src.parent, [src.pB, src.pA], {}, 'fk_src_pref');
      const payload = copyTables(src.m, [src.child], TEST_COPY_OPTS);

      const tgt = emptyModel('mysql');
      const s = createSchema(tgt, 'default');
      const p = createTable(tgt, s, 'parents', 'tp');
      const ta = addColumn(tgt, p, { id: 'ta', name: 'a', type: 'integer', notNull: true });
      const tb = addColumn(tgt, p, { id: 'tb', name: 'b', type: 'varchar(64)', notNull: true });
      addIndex(
        tgt,
        p,
        [{ column: tb }, { column: ta }],
        { ext: { mysql: { lengths: [10, null] } } },
        'ix_pref',
      );

      const pastePlan = planPaste(tgt, payload, { targetTable: null });
      expect(pastePlan.report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'foreignKey', reason: 'refNotUnique' })]),
      );
      expect(() => runMutator(tgt, 'paste', { ops: pastePlan.ops })).not.toThrow();
    }

    // 3. MSSQL: 源表外键引用 (a, b)，目标表仅有 UNIQUE(b, a)
    {
      const src = setupTwoTables('mssql');
      addForeignKey(src.m, src.child, [src.cA, src.cB], src.parent, [src.pA, src.pB], {}, 'fk_src');
      const payload = copyTables(src.m, [src.child], TEST_COPY_OPTS);

      const tgt = emptyModel('mssql');
      const s = createSchema(tgt, 'dbo');
      const p = createTable(tgt, s, 'parents', 'tp');
      const ta = addColumn(tgt, p, { id: 'ta', name: 'a', type: 'int', notNull: true });
      const tb = addColumn(tgt, p, { id: 'tb', name: 'b', type: 'nvarchar(64)', notNull: true });
      addUnique(tgt, p, [tb, ta], false, 'uq_ba');

      const pastePlan = planPaste(tgt, payload, { targetTable: null });
      expect(pastePlan.report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'foreignKey', reason: 'refNotUnique' })]),
      );
      expect(() => runMutator(tgt, 'paste', { ops: pastePlan.ops })).not.toThrow();
    }

    // 4. SQLite: 目标表仅有 COLLATE NOCASE 唯一索引（列本身为默认 BINARY）
    {
      const src = setupTwoTables('sqlite');
      addUnique(src.m, src.parent, [src.pC], false, 'uq_src_c');
      addForeignKey(src.m, src.child, [src.cC], src.parent, [src.pC], {}, 'fk_src_c');
      const payload = copyTables(src.m, [src.child], TEST_COPY_OPTS);

      const tgt = emptyModel('sqlite');
      const s = createSchema(tgt, 'main');
      const p = createTable(tgt, s, 'parents', 'tp');
      const tc = addColumn(tgt, p, { id: 'tc', name: 'c', type: 'TEXT' });
      addIndex(tgt, p, [{ column: tc, collation: 'NOCASE' }], { unique: true }, 'ix_nocase');

      const pastePlan = planPaste(tgt, payload, { targetTable: null });
      expect(pastePlan.report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'foreignKey', reason: 'refNotUnique' })]),
      );
      expect(() => runMutator(tgt, 'paste', { ops: pastePlan.ops })).not.toThrow();
    }
  });

  test('B4: PG 子分区外键引用由父分区表 UNIQUE/PK/唯一索引支撑时，整表粘贴保留外键且父键原地修改/删除受守门保护', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const pt = createTable(m, s, 'pt', 't_pt');
    const pA = addColumn(m, pt, { id: 'pt_a', name: 'a', type: 'integer', notNull: true });
    const pB = addColumn(m, pt, { id: 'pt_b', name: 'b', type: 'integer', notNull: true });
    const pC = addColumn(m, pt, { id: 'pt_c', name: 'c', type: 'integer', notNull: true });
    setPartitionBy(m, pt, {
      strategy: 'range',
      keys: [{ column: pA, expr: null, opclass: null, collation: null }],
    });
    const pt1 = createPartition(m, pt, 'pt1', 'FOR VALUES FROM (0) TO (100)', 't_pt1', s);
    const uqParent = addUnique(m, pt, [pA, pB], false, 'uq_pt_ab');

    const ref = createTable(m, s, 'child_ref', 't_ref');
    const rId = addColumn(m, ref, { id: 'r_id', name: 'id', type: 'integer', notNull: true });
    const rA = addColumn(m, ref, { id: 'r_a', name: 'a', type: 'integer' });
    const rB = addColumn(m, ref, { id: 'r_b', name: 'b', type: 'integer' });
    addPrimaryKey(m, ref, [rId], 'pk_ref');
    addForeignKey(m, ref, [rA, rB], pt1, [pA, pB], {}, 'fk_ref_pt1');
    expect(validate(m)).toEqual([]);

    // 1. 整表复制粘贴（父表 pt + 子分区 pt1 + 引用表 child_ref）：外键不应被误判为 refNotUnique
    const payload = copyTables(m, [pt, ref], TEST_COPY_OPTS);
    const tgt = emptyModel('pg');
    createSchema(tgt, 'public');
    const pastePlan = planPaste(tgt, payload, { targetTable: null });
    expect(pastePlan.report.skipped.filter((sk) => sk.kind === 'foreignKey')).toEqual([]);
    runMutator(tgt, 'paste', { ops: pastePlan.ops });
    const pastedFks = Object.values(tgt.objects).filter((o): o is ForeignKey => o.kind === 'foreignKey');
    expect(pastedFks).toHaveLength(1);
    expect(tgt.objects[pastedFks[0]!.refTable]?.name).toBe('pt1');
    expect(validate(tgt)).toEqual([]);

    // 2. 无兜底键时，父表 updateUnique 移除列 b 或改为 DEFERRABLE 应被外键守门拒绝；仅切换 nullsNotDistinct 放行
    expect(() => updateUnique(m, uqParent, { columns: [pA] })).toThrow(/外键/);
    expect(() => updateUnique(m, uqParent, { columns: [pA, pB], deferrable: true })).toThrow(/外键/);
    expect(() => updateUnique(m, uqParent, { columns: [pA, pB], nullsNotDistinct: true })).not.toThrow();

    // 3. 在父表加一个替代唯一索引后，原唯一约束允许变更，但替代唯一索引自身再降级为非唯一时会被拦截
    const ixAlt = addIndex(m, pt, [{ column: pA }, { column: pB }], { unique: true }, 'ix_pt_ab');
    updateUnique(m, uqParent, { columns: [pA, pC] });
    expect(() =>
      updateIndex(m, ixAlt, { elements: [{ column: pA }, { column: pB }], unique: false }),
    ).toThrow(/外键/);
  });

  test('B5: 存量 SQL Server 含 restrict 外键可通过 validate/plan/paste（粘贴自动归一化为 noAction），新建/编辑仍拒 restrict', () => {
    const { m, parent, pA, pB, child, cA, cB } = setupTwoTables('mssql');
    const fkId = addForeignKey(m, child, [cA, cB], parent, [pA, pB], {}, 'fk_legacy');
    // 模拟历史存量 MSSQL 模型中的 restrict
    const legacyFk = m.objects[fkId] as ForeignKey;
    legacyFk.onDelete = 'restrict';
    legacyFk.onUpdate = 'restrict';

    expect(validate(m)).toEqual([]);
    const steps = plan(emptyModel('mssql'), m);
    const fkSql = steps.map((s) => s.sql).join('\n');
    expect(fkSql).not.toMatch(/RESTRICT/i);

    // 整表粘贴：自动归一化 restrict -> noAction，不抛 EditError
    const tblPayload = copyTables(m, [parent, child], TEST_COPY_OPTS);
    const tgt = emptyModel('mssql');
    createSchema(tgt, 'dbo');
    const tblPlan = planPaste(tgt, tblPayload, { targetTable: null });
    expect(tblPlan.report.skipped).toEqual([]);
    runMutator(tgt, 'paste', { ops: tblPlan.ops });
    const pastedFk = Object.values(tgt.objects).find((o): o is ForeignKey => o.kind === 'foreignKey');
    expect(pastedFk).toBeDefined();
    expect(pastedFk!.onDelete).toBe('noAction');
    expect(pastedFk!.onUpdate).toBe('noAction');
    expect(validate(tgt)).toEqual([]);

    // 表内项粘贴：同样归一化 restrict -> noAction
    const itemPayload = copyItems(m, child, [fkId], TEST_COPY_OPTS);
    const itemTgt = structuredClone(m);
    delete itemTgt.objects[fkId];
    const itemPlan = planPaste(itemTgt, itemPayload, { targetTable: child });
    expect(itemPlan.report.skipped).toEqual([]);
    runMutator(itemTgt, 'paste', { ops: itemPlan.ops });
    const pastedItemFk = Object.values(itemTgt.objects).find((o): o is ForeignKey => o.kind === 'foreignKey');
    expect(pastedItemFk?.onDelete).toBe('noAction');
    expect(pastedItemFk?.onUpdate).toBe('noAction');

    // 新建 / 原地编辑仍拒绝 restrict
    expect(() => addForeignKey(m, child, [cA, cB], parent, [pA, pB], { onDelete: 'restrict' })).toThrow(
      EditError,
    );
    expect(() =>
      updateForeignKey(m, fkId, {
        columns: [cA, cB],
        refTable: parent,
        refColumns: [pA, pB],
        onUpdate: 'restrict',
      }),
    ).toThrow(EditError);
  });

  test('B6: PG 与 SQLite 允许外键子表重复列 (a, a) REFERENCES p(x, y)，MySQL 与 SQL Server 拒绝', () => {
    for (const dialect of ['pg', 'sqlite'] as const) {
      const m = emptyModel(dialect);
      const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
      const p = createTable(m, s, 'p', 't_p');
      const x = addColumn(m, p, { id: 'p_x', name: 'x', type: intType(dialect), notNull: true });
      const y = addColumn(m, p, { id: 'p_y', name: 'y', type: intType(dialect), notNull: true });
      addPrimaryKey(m, p, [x, y], 'pk_p');

      const c = createTable(m, s, 'c', 't_c');
      const cid = addColumn(m, c, { id: 'c_id', name: 'id', type: intType(dialect), notNull: true });
      const a = addColumn(m, c, { id: 'c_a', name: 'a', type: intType(dialect) });
      addPrimaryKey(m, c, [cid], 'pk_c');

      const fkId = addForeignKey(m, c, [a, a], p, [x, y], {}, 'fk_dup');
      expect((m.objects[fkId] as ForeignKey).columns).toEqual([a, a]);
      updateForeignKey(m, fkId, { columns: [a, a], refTable: p, refColumns: [y, x], onDelete: 'cascade' });
      expect((m.objects[fkId] as ForeignKey).columns).toEqual([a, a]);
      expect(validate(m)).toEqual([]);

      // 整表粘贴同样保留重复子列外键
      const payload = copyTables(m, [p, c], TEST_COPY_OPTS);
      const tgt = emptyModel(dialect);
      createSchema(tgt, getDialect(dialect).capabilities.defaultSchema);
      const pPlan = planPaste(tgt, payload, { targetTable: null });
      expect(pPlan.report.skipped).toEqual([]);
      runMutator(tgt, 'paste', { ops: pPlan.ops });
      const pastedFk = Object.values(tgt.objects).find((o): o is ForeignKey => o.kind === 'foreignKey');
      expect(pastedFk?.columns).toHaveLength(2);
      expect(pastedFk?.columns[0]).toBe(pastedFk?.columns[1]);
      expect(validate(tgt)).toEqual([]);

      // 被引用列重复在所有方言下仍被拒绝
      expect(() => addForeignKey(m, c, [a, a], p, [x, x])).toThrow(EditError);
    }

    for (const dialect of ['mysql', 'mssql'] as const) {
      const m = emptyModel(dialect);
      const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
      const p = createTable(m, s, 'p', 't_p');
      const x = addColumn(m, p, { id: 'p_x', name: 'x', type: intType(dialect), notNull: true });
      const y = addColumn(m, p, { id: 'p_y', name: 'y', type: intType(dialect), notNull: true });
      addPrimaryKey(m, p, [x, y], 'pk_p');

      const c = createTable(m, s, 'c', 't_c');
      const a = addColumn(m, c, { id: 'c_a', name: 'a', type: intType(dialect) });

      expect(() => addForeignKey(m, c, [a, a], p, [x, y])).toThrow(EditError);
    }
  });
});
