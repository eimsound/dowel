import { createSchema, emptyModel, type Model, type Opaque } from '@dowel/core';
import { describe, expect, test } from 'vitest';

import { reconcileIds } from '../src/reconcile.ts';

const pgModelWithRoutines = (routines: Omit<Opaque, 'kind' | 'parent' | 'comment'>[]): Model => {
  const m = emptyModel('pg');
  createSchema(m, 'public', 'pub');
  for (const r of routines) {
    m.objects[r.id] = { ...r, kind: 'opaque', parent: 'pub', comment: null };
  }
  return m;
};

describe('reconcileIds：PG 例程按规范参数类型身份对齐 ID（#191）', () => {
  test('参数名变更、IN / OUT / INOUT / VARIADIC 组合下沿用原 ID，重载函数保持各自独立 ID', () => {
    const prev = pgModelWithRoutines([
      {
        id: 'fn_int',
        objType: 'function',
        name: 'f(a integer)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
      {
        id: 'fn_text',
        objType: 'function',
        name: 'f(a text)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a text) RETURNS text LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a text)',
        deps: [],
        order: 2,
      },
      {
        id: 'fn_pair',
        objType: 'function',
        name: 'f(a integer, b text)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer, b text) RETURNS text LANGUAGE sql AS $$select b$$',
        ],
        drop: 'DROP FUNCTION public.f(a integer, b text)',
        deps: [],
        order: 3,
      },
      {
        id: 'fn_var',
        objType: 'function',
        name: 'g(IN a integer, OUT b text, VARIADIC c integer[])',
        ddl: [
          "CREATE OR REPLACE FUNCTION public.g(IN a integer, OUT b text, VARIADIC c integer[]) RETURNS text LANGUAGE sql AS $$select ''::text$$",
        ],
        drop: 'DROP FUNCTION public.g(a integer, OUT b text, VARIADIC c integer[])',
        deps: [],
        order: 4,
      },
      {
        id: 'proc_io',
        objType: 'procedure',
        name: 'p(IN a integer, OUT b text, INOUT c numeric)',
        ddl: [
          'CREATE OR REPLACE PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric) LANGUAGE plpgsql AS $$BEGIN END$$',
        ],
        drop: 'DROP PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric)',
        deps: [],
        order: 5,
      },
      {
        id: 'agg_one',
        objType: 'aggregate',
        name: 'my_agg(x integer)',
        ddl: ['CREATE OR REPLACE AGGREGATE public.my_agg(x integer) (SFUNC = int4pl, STYPE = integer)'],
        drop: 'DROP AGGREGATE public.my_agg(x integer)',
        deps: [],
        order: 6,
      },
    ]);

    const next = pgModelWithRoutines([
      {
        id: 'new_fn_int',
        objType: 'function',
        name: 'f(b integer)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(b integer) RETURNS integer LANGUAGE sql AS $$select b$$'],
        drop: 'DROP FUNCTION public.f(b integer)',
        deps: [],
        order: 1,
      },
      {
        id: 'new_fn_text',
        objType: 'function',
        name: 'f(s text)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(s text) RETURNS text LANGUAGE sql AS $$select s$$'],
        drop: 'DROP FUNCTION public.f(s text)',
        deps: [],
        order: 2,
      },
      {
        id: 'new_fn_pair',
        objType: 'function',
        name: 'f(x integer, y text)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(x integer, y text) RETURNS text LANGUAGE sql AS $$select y$$',
        ],
        drop: 'DROP FUNCTION public.f(x integer, y text)',
        deps: [],
        order: 3,
      },
      {
        id: 'new_fn_var',
        objType: 'function',
        name: 'g(x integer, OUT y boolean, VARIADIC z integer[])',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.g(x integer, OUT y boolean, VARIADIC z integer[]) RETURNS boolean LANGUAGE sql AS $$select true$$',
        ],
        drop: 'DROP FUNCTION public.g(x integer, OUT y boolean, VARIADIC z integer[])',
        deps: [],
        order: 4,
      },
      {
        id: 'new_proc_io',
        objType: 'procedure',
        name: 'p(IN x integer, OUT y boolean, INOUT z numeric)',
        ddl: [
          'CREATE OR REPLACE PROCEDURE public.p(IN x integer, OUT y boolean, INOUT z numeric) LANGUAGE plpgsql AS $$BEGIN END$$',
        ],
        drop: 'DROP PROCEDURE public.p(IN x integer, OUT y boolean, INOUT z numeric)',
        deps: [],
        order: 5,
      },
      {
        id: 'new_agg_one',
        objType: 'aggregate',
        name: 'my_agg(integer)',
        ddl: ['CREATE OR REPLACE AGGREGATE public.my_agg(integer) (SFUNC = int4pl, STYPE = integer)'],
        drop: 'DROP AGGREGATE public.my_agg(integer)',
        deps: [],
        order: 6,
      },
    ]);

    const reconciled = reconcileIds(prev, next);
    expect(Object.keys(reconciled.objects).sort()).toEqual([
      'agg_one',
      'fn_int',
      'fn_pair',
      'fn_text',
      'fn_var',
      'proc_io',
      'pub',
    ]);
    expect((reconciled.objects.fn_int as Opaque).name).toBe('f(b integer)');
    expect((reconciled.objects.fn_text as Opaque).name).toBe('f(s text)');
    expect((reconciled.objects.fn_pair as Opaque).name).toBe('f(x integer, y text)');
    expect((reconciled.objects.fn_var as Opaque).name).toBe(
      'g(x integer, OUT y boolean, VARIADIC z integer[])',
    );
    expect((reconciled.objects.proc_io as Opaque).name).toBe(
      'p(IN x integer, OUT y boolean, INOUT z numeric)',
    );
    expect((reconciled.objects.agg_one as Opaque).name).toBe('my_agg(integer)');
  });
});
