// Issue #196：ClipboardNamespace.reserveDerivedName 游标化后的语义等价性与线性复杂度守门测试（四方言全覆盖）。
import { describe, expect, test, vi } from 'vitest';

import { ClipboardNamespace, type DerivedNameInput } from '../src/clipboard-dialect.ts';
import {
  addCheck,
  addColumn,
  addIndex,
  addPrimaryKey,
  childrenOf,
  copyTables,
  createSchema,
  createTable,
  type Dialect,
  emptyModel,
  getDialect,
  type Model,
  MutableModelIndex,
  planPaste,
  renameKey,
  runMutator,
  validate,
} from '../src/index.ts';
import { mssqlChooseName, mssqlJoinNames, mssqlMakeObjectName } from '../src/mssql/naming.ts';
import { mysqlChooseName, mysqlJoinNames, mysqlMakeObjectName } from '../src/mysql/naming.ts';
import { chooseName, joinNames, makeObjectName } from '../src/pg/naming.ts';
import { sqliteChooseName, sqliteJoinNames, sqliteMakeObjectName } from '../src/sqlite/naming.ts';

const SRC = { projectId: 'p1', projectName: '测试项目', origin: 'canvas' as const, seq: null };
const DIALECTS: readonly Dialect[] = ['pg', 'sqlite', 'mysql', 'mssql'];

const intTypeOf = (d: Dialect): string => (d === 'sqlite' ? 'INTEGER' : d === 'pg' ? 'integer' : 'int');

const makePkObj = (id: string, tableId: string, colId: string) => ({
  id,
  kind: 'primaryKey' as const,
  parent: tableId,
  name: '',
  nameMode: 'derived' as const,
  columns: [colId],
  comment: null,
});

const makeCheckObj = (id: string, tableId: string, expr: string) => ({
  id,
  kind: 'check' as const,
  parent: tableId,
  name: '',
  nameMode: 'derived' as const,
  expr,
  noInherit: false,
  comment: null,
});

const makeIndexObj = (id: string, tableId: string, colId: string) => ({
  id,
  kind: 'index' as const,
  parent: tableId,
  name: '',
  nameMode: 'derived' as const,
  unique: false,
  method: 'btree',
  elements: [{ column: colId, expr: null, desc: false, nullsFirst: null, opclass: null, collation: null }],
  include: [],
  where: null,
  nullsNotDistinct: false,
  comment: null,
});

const makeUniqueObj = (id: string, tableId: string, colId: string) => ({
  id,
  kind: 'unique' as const,
  parent: tableId,
  name: '',
  nameMode: 'derived' as const,
  columns: [colId],
  nullsNotDistinct: false,
  deferrable: false,
  initiallyDeferred: false,
  comment: null,
});

const makeFkObj = (id: string, tableId: string, colId: string) => ({
  id,
  kind: 'foreignKey' as const,
  parent: tableId,
  name: '',
  nameMode: 'derived' as const,
  columns: [colId],
  refTable: tableId,
  refColumns: [colId],
  onDelete: 'noAction' as const,
  onUpdate: 'noAction' as const,
  match: 'simple' as const,
  deferrable: false,
  initiallyDeferred: false,
  comment: null,
});

type DerivedKind = 'primaryKey' | 'check' | 'index' | 'unique' | 'foreignKey';

const derivedLabel = (dialect: Dialect, kind: DerivedKind): string => {
  if (dialect === 'mssql') {
    if (kind === 'primaryKey') return 'PK';
    if (kind === 'check') return 'CK';
    if (kind === 'index') return 'IX';
    if (kind === 'unique') return 'UQ';
    return 'FK';
  }
  if (kind === 'primaryKey') return 'pkey';
  if (kind === 'check') return 'check';
  if (kind === 'index') return 'idx';
  if (kind === 'unique') return 'key';
  return 'fkey';
};

const derivedCandidate = (
  dialect: Dialect,
  kind: DerivedKind,
  tableName: string,
  colName: string | null,
  pass: number,
): string => {
  const label = derivedLabel(dialect, kind);
  if (dialect === 'mssql') {
    return mssqlMakeObjectName(label, tableName, colName, pass === 0 ? null : String(pass));
  }
  const mod = pass === 0 ? label : `${label}${pass}`;
  if (dialect === 'pg') return makeObjectName(tableName, colName, mod);
  if (dialect === 'sqlite') return sqliteMakeObjectName(tableName, colName, mod);
  return mysqlMakeObjectName(tableName, colName, mod);
};

type ReserveDerivedFn = (
  this: ClipboardNamespace,
  scope: readonly string[],
  label: string,
  name1: string,
  name2: string | null,
  cand: (pass: number) => string,
  isTaken: (candidate: string) => boolean,
  reserve: (chosen: string) => void,
) => string;

interface ReserveDerivedStats {
  calls: number;
  probes: number;
  chosen: string[];
}

/**
 * 统一拦截 ClipboardNamespace.reserveDerived，包裹其 isTaken 谓词以精确统计每类推导名的调用次数与探查次数。
 * 这样可覆盖所有方言路径（包括 MSSQL FK/CHECK/DF 的私有 isDefaultTaken 与 PG not_null/seq 的私有 isConTaken/isRelTaken）。
 */
const spyReserveDerived = (
  target: object,
): {
  stat: (label: string) => ReserveDerivedStats;
  restore: () => void;
} => {
  const host = target as { reserveDerived: ReserveDerivedFn };
  const orig = host.reserveDerived;
  const byLabel = new Map<string, ReserveDerivedStats>();
  const getStat = (label: string): ReserveDerivedStats => {
    let s = byLabel.get(label);
    if (!s) {
      s = { calls: 0, probes: 0, chosen: [] };
      byLabel.set(label, s);
    }
    return s;
  };
  const spy = vi.spyOn(host, 'reserveDerived').mockImplementation(function (
    this: ClipboardNamespace,
    scope,
    label,
    name1,
    name2,
    cand,
    isTaken,
    reserve,
  ) {
    const s = getStat(label);
    s.calls++;
    const countedIsTaken = (candidate: string): boolean => {
      s.probes++;
      return isTaken(candidate);
    };
    const chosen = orig.call(this, scope, label, name1, name2, cand, countedIsTaken, reserve);
    s.chosen.push(chosen);
    return chosen;
  });
  return {
    stat: (label) => byLabel.get(label) ?? { calls: 0, probes: 0, chosen: [] },
    restore: () => spy.mockRestore(),
  };
};

const oracleChoose = (
  dialect: Dialect,
  kind: 'check' | 'index' | 'unique' | 'foreignKey',
  tableName: string,
  colName: string | null,
  taken: (n: string) => boolean,
): string => {
  if (dialect === 'mssql') {
    const prefix = kind === 'check' ? 'CK' : kind === 'index' ? 'IX' : kind === 'unique' ? 'UQ' : 'FK';
    return mssqlChooseName(prefix, tableName, colName ? mssqlJoinNames([colName]) : null, taken);
  }
  const label = kind === 'check' ? 'check' : kind === 'index' ? 'idx' : kind === 'unique' ? 'key' : 'fkey';
  if (dialect === 'pg') return chooseName(tableName, colName ? joinNames([colName]) : null, label, taken);
  if (dialect === 'sqlite')
    return sqliteChooseName(tableName, colName ? sqliteJoinNames([colName]) : null, label, taken);
  return mysqlChooseName(tableName, colName ? mysqlJoinNames([colName]) : null, label, taken);
};

const setupEmpty = (dialect: Dialect): { m: Model; schemaId: string; ns: ClipboardNamespace } => {
  const m = emptyModel(dialect);
  const d = getDialect(dialect);
  const schemaId = createSchema(m, d.capabilities.defaultSchema);
  const idx = new MutableModelIndex(m);
  const ns = d.clipboard.createNamespace(m, idx, d);
  return { m, schemaId, ns };
};

const makeInput = (
  schemaId: string,
  tableId: string,
  tableName: string,
  obj: DerivedNameInput['obj'],
  colName: string | null,
): DerivedNameInput => ({
  schemaId,
  tableId,
  tableName,
  obj,
  columnNames: () => (colName ? [colName] : []),
  indexElementNames: () => (colName ? [colName] : []),
  singleCheckRef: () => colName,
});

describe('Issue #196: ClipboardNamespace.reserveDerivedName 游标等价性与线性复杂度', () => {
  for (const dialect of DIALECTS) {
    test(`${dialect}: 与从 0 起试探的基准规则逐项一致（含预占空洞、穿插显式占位与大小写规则）`, () => {
      const { schemaId, ns } = setupEmpty(dialect);
      const tableId = 't_new';
      const tableName = 'orders';
      const colName = 'amount';
      const ci = dialect !== 'pg';

      const kinds: readonly ('check' | 'index' | 'unique' | 'foreignKey')[] = [
        'check',
        'index',
        'unique',
        'foreignKey',
      ];

      for (const kind of kinds) {
        const oracleTaken = new Set<string>();
        const norm = (s: string) => (ci ? s.toLowerCase() : s);
        const addPreTaken = (name: string) => {
          oracleTaken.add(norm(name));
          if (kind === 'index') ns.addIndex(schemaId, tableId, name);
          else ns.addKey(schemaId, tableId, kind, name);
        };

        // 预置带空洞的碰撞：0、2、3、5、6、10 被占（其中 slot 3 用大写，验证 PG 区分大小写 / 其余不区分）
        for (const p of [0, 2, 5, 6, 10]) {
          addPreTaken(derivedCandidate(dialect, kind, tableName, kind === 'check' ? null : colName, p));
        }
        const slot3Upper = derivedCandidate(
          dialect,
          kind,
          tableName,
          kind === 'check' ? null : colName,
          3,
        ).toUpperCase();
        addPreTaken(slot3Upper);

        const actual: string[] = [];
        const addSpy =
          kind === 'index'
            ? vi.spyOn(ns, 'addIndex').mockImplementation(function (this: ClipboardNamespace, s, t, name) {
                actual.push(name);
                return Object.getPrototypeOf(ns).addIndex.call(this, s, t, name);
              })
            : vi.spyOn(ns, 'addKey').mockImplementation(function (this: ClipboardNamespace, s, t, k, name) {
                actual.push(name);
                return Object.getPrototypeOf(ns).addKey.call(this, s, t, k, name);
              });

        const expected: string[] = [];
        for (let i = 0; i < 20; i++) {
          // 中途模拟显式对象抢占后续槽位 12、13、15
          if (i === 4) {
            for (const p of [12, 13, 15]) {
              const explicit = derivedCandidate(
                dialect,
                kind,
                tableName,
                kind === 'check' ? null : colName,
                p,
              );
              oracleTaken.add(norm(explicit));
              if (kind === 'index') Object.getPrototypeOf(ns).addIndex.call(ns, schemaId, tableId, explicit);
              else Object.getPrototypeOf(ns).addKey.call(ns, schemaId, tableId, kind, explicit);
            }
          }

          const obj =
            kind === 'check'
              ? makeCheckObj(`ck_${i}`, tableId, `a > ${i} AND b > 0`)
              : kind === 'index'
                ? makeIndexObj(`ix_${i}`, tableId, 'c1')
                : kind === 'unique'
                  ? makeUniqueObj(`uq_${i}`, tableId, 'c1')
                  : makeFkObj(`fk_${i}`, tableId, 'c1');

          const oracleName = oracleChoose(dialect, kind, tableName, kind === 'check' ? null : colName, (n) =>
            oracleTaken.has(norm(n)),
          );
          oracleTaken.add(norm(oracleName));
          expected.push(oracleName);

          ns.reserveDerivedName(
            makeInput(schemaId, tableId, tableName, obj, kind === 'check' ? null : colName),
          );
        }

        addSpy.mockRestore();
        expect(actual).toEqual(expected);

        // PG 区分大小写：大写 slot3Upper 不阻塞小写 slot3；其余三方言不区分大小写：必须跳过 slot3
        const slot3 = derivedCandidate(dialect, kind, tableName, kind === 'check' ? null : colName, 3);
        if (dialect === 'pg') {
          expect(actual).toContain(slot3);
        } else {
          expect(actual).not.toContain(slot3);
        }
      }
    });

    test(`${dialect}: 多表 / 多 schema 间游标按作用域隔离，互不跳号`, () => {
      const m = emptyModel(dialect);
      const d = getDialect(dialect);
      const s1 = createSchema(m, d.capabilities.defaultSchema);
      const s2 = d.capabilities.schemas ? createSchema(m, 'second_schema') : s1;
      const idx = new MutableModelIndex(m);
      const ns = d.clipboard.createNamespace(m, idx, d);

      const recorded: string[] = [];
      const addKeySpy = vi.spyOn(ns, 'addKey').mockImplementation(function (
        this: ClipboardNamespace,
        s,
        t,
        k,
        name,
      ) {
        recorded.push(name);
        return Object.getPrototypeOf(ns).addKey.call(this, s, t, k, name);
      });

      // 表 t1 连续预占 5 个 UNIQUE 推导名（PG/MSSQL 占 schema+table，SQLite/MySQL 占 table）
      for (let i = 0; i < 5; i++) {
        ns.reserveDerivedName(makeInput(s1, 't1', 'orders', makeUniqueObj(`u1_${i}`, 't1', 'c1'), 'code'));
      }
      recorded.length = 0;

      // 在另一张独立表（PG/MSSQL 在 s2、SQLite/MySQL 在不同 tableId）上用相同表名与列名预占，必须从 pass=0 起步
      const otherSchema = d.capabilities.schemas ? s2 : s1;
      ns.reserveDerivedName(
        makeInput(otherSchema, 't2', 'orders', makeUniqueObj('u2_0', 't2', 'c1'), 'code'),
      );
      addKeySpy.mockRestore();

      expect(recorded).toEqual([derivedCandidate(dialect, 'unique', 'orders', 'code', 0)]);
    });

    test(`${dialect}: 超长表名 / 列名（含多字节 UTF-8 与跨 1/2/3 位后缀截断）与基准一致且端到端粘贴合法`, () => {
      const { m, schemaId } = setupEmpty(dialect);
      // 逼近各方言上限：PG 63 字节（20 个中文字符 = 60 字节）、MySQL 64 字符、SQLite/MSSQL 128 字符
      const longTable =
        dialect === 'pg' ? '表'.repeat(20) : dialect === 'mysql' ? 't'.repeat(60) : 't'.repeat(124);
      const longCol =
        dialect === 'pg' ? '列'.repeat(16) : dialect === 'mysql' ? 'c'.repeat(50) : 'c'.repeat(100);

      // 1. 直接验证 115 次预占（跨 pass 0 / 1..9 / 10..99 / 100..114）与基准 oracle 逐项一致
      const d = getDialect(dialect);
      const ns = d.clipboard.createNamespace(m, new MutableModelIndex(m), d);
      const ci = dialect !== 'pg';
      const norm = (s: string) => (ci ? s.toLowerCase() : s);
      const oracleTaken = new Set<string>();
      const actualChecks: string[] = [];
      const addKeySpy = vi.spyOn(ns, 'addKey').mockImplementation(function (
        this: ClipboardNamespace,
        s,
        t,
        k,
        name,
      ) {
        actualChecks.push(name);
        return Object.getPrototypeOf(ns).addKey.call(this, s, t, k, name);
      });
      const expectedChecks: string[] = [];
      for (let i = 0; i < 115; i++) {
        const exp = oracleChoose(dialect, 'check', longTable, longCol, (n) => oracleTaken.has(norm(n)));
        oracleTaken.add(norm(exp));
        expectedChecks.push(exp);
        ns.reserveDerivedName(
          makeInput(schemaId, 't_long', longTable, makeCheckObj(`ck_${i}`, 't_long', 'x > 0'), longCol),
        );
      }
      addKeySpy.mockRestore();
      expect(actualChecks).toEqual(expectedChecks);

      // 2. 端到端 planPaste + runMutator('paste')：表上同时有 25 个推导 CHECK 与一个撞在截断后第 12 位推导名上的显式 CHECK
      const src = emptyModel(dialect);
      const srcSchema = createSchema(src, d.capabilities.defaultSchema);
      const t = createTable(src, srcSchema, longTable);
      const cA = addColumn(src, t, { name: longCol, type: intTypeOf(dialect), notNull: true });
      addColumn(src, t, { name: 'b', type: intTypeOf(dialect), notNull: true });
      addPrimaryKey(src, t, [cA]);
      for (let i = 0; i < 25; i++) {
        addCheck(src, t, `${d.quoteIdent(longCol)} > ${i} AND b > 0`);
      }
      // 放一个显式 CHECK，故意命名为第 12 位推导名，验证 reserveDerivedName 预占后能触发冲突改名
      const collidingCk = addCheck(src, t, 'b >= 0');
      const targetTableName = longTable;
      const collidingName = derivedCandidate(dialect, 'check', targetTableName, null, 12);
      // 源表上为避免撞上自己的第 12 条推导名，先改名为一个显式碰撞名（粘贴进空目标表时表名仍是 targetTableName）
      const ckChildren = childrenOf(src, t, 'check');
      const existing12 = ckChildren.find((c) => c.name === collidingName);
      if (existing12) renameKey(src, existing12.id, 'ck_other_explicit');
      renameKey(src, collidingCk, collidingName);
      expect(validate(src)).toEqual([]);

      const payload = copyTables(src, [t], { source: SRC });
      const target = emptyModel(dialect);
      createSchema(target, d.capabilities.defaultSchema);
      const plan = planPaste(target, payload);
      runMutator(target, 'paste', { ops: plan.ops });
      expect(validate(target)).toEqual([]);

      // 源表里先出现 24 个推导 check（占掉 0..23 含 12），随后显式 collidingCk 撞上 12，必须被 planPaste 改名
      expect(
        plan.report.renamed.some(
          (r) => r.kind === 'check' && r.from === collidingName && r.to !== collidingName,
        ),
      ).toBe(true);
    });

    test(`${dialect}: 同序列批量预占全部推导类型为严格线性探查次数（均摊 O(1)）且 planPaste 确定性线性`, () => {
      const N = 2_000;
      const K = 50;

      // 1. 确定性探查计数守门（不使用墙钟耗时断言，见 Issue #143）：
      //    覆盖全部推导约束/索引类型（CHECK / FK / UNIQUE / INDEX，以及非 MySQL 的 PK），
      //    有 K 个预置碰撞时每类调用次数 === N、isTaken 探查次数严格 === N + K。
      {
        const { schemaId, ns } = setupEmpty(dialect);
        const kinds: readonly DerivedKind[] =
          dialect === 'mysql'
            ? ['check', 'foreignKey', 'unique', 'index']
            : ['primaryKey', 'check', 'foreignKey', 'unique', 'index'];
        const colOf = (kind: DerivedKind): string | null =>
          kind === 'check' || kind === 'primaryKey' ? null : 'ts';

        // 预置 K 个分散碰撞（覆盖前段与中段，均落在 [0, N + K - 1] 内）
        for (const kind of kinds) {
          const colName = colOf(kind);
          for (let k = 0; k < K; k++) {
            const slot = k * 37;
            const name = derivedCandidate(dialect, kind, 'events', colName, slot);
            if (kind === 'index') ns.addIndex(schemaId, 't_perf', name);
            else ns.addKey(schemaId, 't_perf', kind, name);
          }
        }

        const spy = spyReserveDerived(ns);
        try {
          for (let i = 0; i < N; i++) {
            for (const kind of kinds) {
              const obj =
                kind === 'primaryKey'
                  ? makePkObj(`pk_${i}`, 't_perf', 'c1')
                  : kind === 'check'
                    ? makeCheckObj(`ck_${i}`, 't_perf', `a > ${i} AND b > 0`)
                    : kind === 'foreignKey'
                      ? makeFkObj(`fk_${i}`, 't_perf', 'c1')
                      : kind === 'unique'
                        ? makeUniqueObj(`uq_${i}`, 't_perf', 'c1')
                        : makeIndexObj(`ix_${i}`, 't_perf', 'c1');
              ns.reserveDerivedName(makeInput(schemaId, 't_perf', 'events', obj, colOf(kind)));
            }
          }
        } finally {
          spy.restore();
        }

        for (const kind of kinds) {
          const label = derivedLabel(dialect, kind);
          const stat = spy.stat(label);
          expect(stat.calls).toBe(N);
          expect(stat.probes).toBe(N + K);
          expect(stat.chosen[0]).toBe(derivedCandidate(dialect, kind, 'events', colOf(kind), 1));
          expect(stat.chosen[N - 1]).toBe(derivedCandidate(dialect, kind, 'events', colOf(kind), N + K - 1));
        }
      }

      // 2. 端到端 planPaste 规模测试：单表各 1,500 条同序列推导 CHECK / FK / UNIQUE / INDEX，
      //    并在末尾各挂一条故意撞在第 1,499 号推导名上的显式对象，以确定性探查计数验证准确预占与线性复杂度
      const d = getDialect(dialect);
      const src = emptyModel(dialect);
      const s = createSchema(src, d.capabilities.defaultSchema);
      const t = 't_big';
      src.objects[t] = {
        id: t,
        kind: 'table',
        parent: s,
        name: 'big_events',
        partitionBy: null,
        partitionOf: null,
        comment: null,
      };
      const c1 = 'c_a';
      const c2 = 'c_b';
      for (const [id, name, pos] of [
        [c1, 'a', 'a0'],
        [c2, 'b', 'a1'],
      ] as const) {
        src.objects[id] = {
          id,
          kind: 'column',
          parent: t,
          name,
          pos,
          type: intTypeOf(dialect),
          typeRef: null,
          notNull: true,
          notNullName: null,
          notNullNameMode: 'derived',
          default: null,
          identity: null,
          generated: null,
          collation: null,
          comment: null,
        };
      }
      src.objects.pk_big = {
        ...makePkObj('pk_big', t, c1),
        name:
          dialect === 'mysql' ? 'PRIMARY' : derivedCandidate(dialect, 'primaryKey', 'big_events', null, 0),
      };
      const COUNT = 1_500;
      for (let i = 0; i < COUNT; i++) {
        src.objects[`ck_${i}`] = {
          ...makeCheckObj(`ck_${i}`, t, `a > ${i} AND b > 0`),
          name: derivedCandidate(dialect, 'check', 'big_events', null, i),
        };
        src.objects[`fk_${i}`] = {
          ...makeFkObj(`fk_${i}`, t, c1),
          name: derivedCandidate(dialect, 'foreignKey', 'big_events', 'a', i),
        };
        src.objects[`uq_${i}`] = {
          ...makeUniqueObj(`uq_${i}`, t, c1),
          name: derivedCandidate(dialect, 'unique', 'big_events', 'a', i),
        };
        src.objects[`ix_${i}`] = {
          ...makeIndexObj(`ix_${i}`, t, c1),
          name: derivedCandidate(dialect, 'index', 'big_events', 'a', i),
        };
      }
      const collidingCkName = derivedCandidate(dialect, 'check', 'big_events', null, COUNT - 1);
      const collidingFkName = derivedCandidate(dialect, 'foreignKey', 'big_events', 'a', COUNT - 1);
      const collidingUqName = derivedCandidate(dialect, 'unique', 'big_events', 'a', COUNT - 1);
      const collidingIxName = derivedCandidate(dialect, 'index', 'big_events', 'a', COUNT - 1);
      // 源表上为保持合法，把末尾显式对象设成“与第 COUNT-1 个推导名同名”（先让最后一条推导名避开以便源载荷合法）
      src.objects[`ck_${COUNT - 1}`]!.name = 'ck_src_noncolliding';
      src.objects[`fk_${COUNT - 1}`]!.name = 'fk_src_noncolliding';
      src.objects[`uq_${COUNT - 1}`]!.name = 'uq_src_noncolliding';
      src.objects[`ix_${COUNT - 1}`]!.name = 'ix_src_noncolliding';
      src.objects.ck_explicit_tail = {
        ...makeCheckObj('ck_explicit_tail', t, 'b >= 0'),
        name: collidingCkName,
        nameMode: 'explicit',
      };
      src.objects.fk_explicit_tail = {
        ...makeFkObj('fk_explicit_tail', t, c1),
        name: collidingFkName,
        nameMode: 'explicit',
      };
      src.objects.uq_explicit_tail = {
        ...makeUniqueObj('uq_explicit_tail', t, c2),
        name: collidingUqName,
        nameMode: 'explicit',
      };
      src.objects.ix_explicit_tail = {
        ...makeIndexObj('ix_explicit_tail', t, c2),
        name: collidingIxName,
        nameMode: 'explicit',
      };

      const payload = copyTables(src, [t], { source: SRC });
      const target = emptyModel(dialect);
      createSchema(target, d.capabilities.defaultSchema);

      const pasteSpy = spyReserveDerived(ClipboardNamespace.prototype);
      let plan: ReturnType<typeof planPaste>;
      try {
        plan = planPaste(target, payload);
      } finally {
        pasteSpy.restore();
      }

      expect(plan.newTables).toHaveLength(1);
      for (const kind of ['check', 'foreignKey', 'unique', 'index'] as const) {
        const stat = pasteSpy.stat(derivedLabel(dialect, kind));
        expect(stat.calls).toBe(COUNT);
        expect(stat.probes).toBe(COUNT);
      }
      if (dialect !== 'mysql') {
        const pkStat = pasteSpy.stat(derivedLabel(dialect, 'primaryKey'));
        expect(pkStat.calls).toBe(1);
        expect(pkStat.probes).toBe(1);
      }
      expect(plan.report.renamed).toContainEqual(
        expect.objectContaining({ kind: 'check', from: collidingCkName }),
      );
      expect(plan.report.renamed).toContainEqual(
        expect.objectContaining({ kind: 'foreignKey', from: collidingFkName }),
      );
      expect(plan.report.renamed).toContainEqual(
        expect.objectContaining({ kind: 'unique', from: collidingUqName }),
      );
      expect(plan.report.renamed).toContainEqual(
        expect.objectContaining({ kind: 'index', from: collidingIxName }),
      );
      expect(plan.ops.filter((op) => op.name === 'addCheck')).toHaveLength(COUNT + 1);
      expect(plan.ops.filter((op) => op.name === 'addForeignKey')).toHaveLength(COUNT + 1);
      expect(plan.ops.filter((op) => op.name === 'addUnique')).toHaveLength(COUNT + 1);
      expect(plan.ops.filter((op) => op.name === 'addIndex')).toHaveLength(COUNT + 1);
    });

    test(`${dialect}: 目标模型已有共享命名空间占位（含空洞）时，planPaste 预占跳过既有碰撞且粘贴合法`, () => {
      const d = getDialect(dialect);
      // 目标模型里在共享命名空间（PG/SQLite 索引、MySQL CHECK、MSSQL CHECK/索引）预置 slot 0 与 slot 2 碰撞
      const target = emptyModel(dialect);
      const tgtSchema = createSchema(target, d.capabilities.defaultSchema);
      const existingTbl = createTable(target, tgtSchema, 'existing_holder');
      const eCol = addColumn(target, existingTbl, { name: 'v', type: intTypeOf(dialect), notNull: true });
      const sharedKind: 'index' | 'check' = dialect === 'mysql' || dialect === 'mssql' ? 'check' : 'index';
      for (const slot of [0, 2]) {
        const blockerName = derivedCandidate(
          dialect,
          sharedKind,
          'orders',
          sharedKind === 'index' ? 'v' : null,
          slot,
        );
        if (sharedKind === 'index') {
          const ix = addIndex(target, existingTbl, [{ column: eCol }]);
          renameKey(target, ix, blockerName);
        } else {
          const ck = addCheck(target, existingTbl, `v > ${slot}`);
          renameKey(target, ck, blockerName);
        }
      }
      expect(validate(target)).toEqual([]);

      // 来源表 orders 有 3 条推导对象（将分别落到空洞 1、3、4）+ 1 条故意撞在 slot 3 的显式对象
      const src = emptyModel(dialect);
      const srcSchema = createSchema(src, d.capabilities.defaultSchema);
      const srcTbl = createTable(src, srcSchema, 'orders');
      const sColA = addColumn(src, srcTbl, { name: 'v', type: intTypeOf(dialect), notNull: true });
      const sColB = addColumn(src, srcTbl, { name: 'w', type: intTypeOf(dialect), notNull: true });
      addPrimaryKey(src, srcTbl, [sColA]);
      for (let i = 0; i < 3; i++) {
        if (sharedKind === 'index') addIndex(src, srcTbl, [{ column: sColA }]);
        else addCheck(src, srcTbl, `v > ${i} AND w > 0`);
      }
      const slot3Name = derivedCandidate(
        dialect,
        sharedKind,
        'orders',
        sharedKind === 'index' ? 'v' : null,
        3,
      );
      if (sharedKind === 'index') {
        const expIx = addIndex(src, srcTbl, [{ column: sColB }]);
        renameKey(src, expIx, slot3Name);
      } else {
        const expCk = addCheck(src, srcTbl, 'w >= 0');
        renameKey(src, expCk, slot3Name);
      }
      expect(validate(src)).toEqual([]);

      const plan = planPaste(target, copyTables(src, [srcTbl], { source: SRC }));
      runMutator(target, 'paste', { ops: plan.ops });
      expect(validate(target)).toEqual([]);

      // 3 条推导对象跳过目标已占的 0、2，落到 1、3、4，因此末尾显式 slot3Name 必须被改名
      expect(
        plan.report.renamed.some((r) => r.kind === sharedKind && r.from === slot3Name && r.to !== slot3Name),
      ).toBe(true);
    });
  }

  test('PG & MSSQL: prepareTableColumn 连续预占推导附属名（not_null / seq / DF）跳过既有空洞且探查次数严格线性', () => {
    const N = 200;
    const K = 10;
    const holeSlots = new Set(Array.from({ length: K }, (_, k) => k * 13));

    // PG: 目标命名空间已有分散的 orders_id_seq* / orders_id_not_null* 空洞占位，
    //     连续预占 N 次（交替 identity 与 serial）时跳过全部空洞，且探查次数严格等于 N + K
    {
      const { m, schemaId, ns } = setupEmpty('pg');
      const t = createTable(m, schemaId, 'existing');
      addColumn(m, t, { name: 'x', type: 'integer' });
      const pgCand = (label: 'not_null' | 'seq', pass: number) =>
        makeObjectName('orders', 'id', pass === 0 ? label : `${label}${pass}`);

      for (const slot of holeSlots) {
        ns.addSequence(schemaId, pgCand('seq', slot));
        ns.addKey(schemaId, 't_new', 'check', pgCand('not_null', slot));
      }

      const spy = spyReserveDerived(ns);
      try {
        for (let i = 0; i < N; i++) {
          const useSerial = i % 2 === 1;
          ns.prepareTableColumn(
            {
              schemaId,
              tableId: 't_new',
              tableName: 'orders',
              columnName: 'id',
              type: useSerial ? 'serial' : 'integer',
              ext: undefined,
              hasDefault: false,
              notNull: !useSerial,
              hasIdentity: !useSerial,
            },
            () => {},
          );
        }
      } finally {
        spy.restore();
      }

      const expectedPasses: number[] = [];
      for (let pass = 0; expectedPasses.length < N; pass++) {
        if (!holeSlots.has(pass)) expectedPasses.push(pass);
      }

      const nnStat = spy.stat('not_null');
      expect(nnStat.calls).toBe(N);
      expect(nnStat.probes).toBe(N + K);
      expect(nnStat.chosen).toEqual(expectedPasses.map((p) => pgCand('not_null', p)));
      expect(ns.isKeyTaken(schemaId, 't_new', 'check', pgCand('not_null', 1))).toBe(true);
      expect(ns.isKeyTaken(schemaId, 't_new', 'check', pgCand('not_null', N + K - 1))).toBe(true);

      const seqStat = spy.stat('seq');
      expect(seqStat.calls).toBe(N);
      expect(seqStat.probes).toBe(N + K);
      expect(seqStat.chosen).toEqual(expectedPasses.map((p) => pgCand('seq', p)));
      expect(ns.isSequenceTaken(schemaId, pgCand('seq', 1))).toBe(true);
      expect(ns.isSequenceTaken(schemaId, pgCand('seq', N + K - 1))).toBe(true);
    }

    // MSSQL: 目标 schema 已有分散的 DF_orders_qty* 空洞占位，
    //        连续预占 N 次带推导默认值的列时跳过全部空洞，且探查次数严格等于 N + K
    {
      const { schemaId, ns } = setupEmpty('mssql');
      const dfCand = (pass: number) =>
        mssqlMakeObjectName('DF', 'orders', 'qty', pass === 0 ? null : String(pass));

      for (const slot of holeSlots) {
        ns.addKey(schemaId, 't_other', 'check', dfCand(slot));
      }

      const spy = spyReserveDerived(ns);
      try {
        for (let i = 0; i < N; i++) {
          ns.prepareTableColumn(
            {
              schemaId,
              tableId: 't_new',
              tableName: 'orders',
              columnName: 'qty',
              type: 'int',
              ext: undefined,
              hasDefault: true,
              notNull: false,
              hasIdentity: false,
            },
            () => {},
          );
        }
      } finally {
        spy.restore();
      }

      const expectedPasses: number[] = [];
      for (let pass = 0; expectedPasses.length < N; pass++) {
        if (!holeSlots.has(pass)) expectedPasses.push(pass);
      }

      const dfStat = spy.stat('DF');
      expect(dfStat.calls).toBe(N);
      expect(dfStat.probes).toBe(N + K);
      expect(dfStat.chosen).toEqual(expectedPasses.map((p) => dfCand(p)));
      expect(ns.isKeyTaken(schemaId, 't_new', 'check', dfCand(1))).toBe(true);
      expect(ns.isKeyTaken(schemaId, 't_new', 'check', dfCand(N + K - 1))).toBe(true);
    }
  });
});
