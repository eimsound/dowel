// 数据库连接串与结构化字段双向同步单测：覆盖 4 种方言、特殊字符密码、IPv6 与半截输入保护。
import { describe, expect, test } from 'vitest';

import { emptyDbUrlFields, formatDbUrl, parseDbUrl } from '../src/db-url.ts';

describe('parseDbUrl 与 formatDbUrl', () => {
  test('PostgreSQL 连接串：postgres://、postgresql://、无端口与查询参数往返无损', () => {
    const standard = 'postgres://app_user:secret@db.example.com:5432/orders?sslmode=require';
    const f1 = parseDbUrl(standard, 'pg');
    expect(f1).toEqual({
      scheme: 'postgres',
      user: 'app_user',
      password: 'secret',
      host: 'db.example.com',
      port: '5432',
      database: 'orders',
      params: 'sslmode=require',
      filePath: '',
    });
    expect(formatDbUrl(f1!, 'pg')).toBe(standard);

    const alt = 'postgresql://readonly@db.internal/analytics';
    const f2 = parseDbUrl(alt, 'pg');
    expect(f2?.scheme).toBe('postgresql');
    expect(f2?.port).toBe('');
    expect(f2?.password).toBe('');
    expect(formatDbUrl(f2!, 'pg')).toBe(alt);
  });

  test('MySQL 连接串：端口与 TLS 参数往返无损', () => {
    const url = 'mysql://root:pass@mysql.local:3306/shop?ssl-mode=REQUIRED';
    const fields = parseDbUrl(url, 'mysql');
    expect(fields).toEqual({
      scheme: 'mysql',
      user: 'root',
      password: 'pass',
      host: 'mysql.local',
      port: '3306',
      database: 'shop',
      params: 'ssl-mode=REQUIRED',
      filePath: '',
    });
    expect(formatDbUrl(fields!, 'mysql')).toBe(url);
  });

  test('SQL Server 连接串：mssql://、sqlserver://、host\\instance 与查询参数保留反斜杠', () => {
    const url =
      'sqlserver://sa:Strong!Pass@win-host\\SQLEXPRESS/ledger?encrypt=true&trustServerCertificate=true';
    const fields = parseDbUrl(url, 'mssql');
    expect(fields).toEqual({
      scheme: 'sqlserver',
      user: 'sa',
      password: 'Strong!Pass',
      host: 'win-host\\SQLEXPRESS',
      port: '',
      database: 'ledger',
      params: 'encrypt=true&trustServerCertificate=true',
      filePath: '',
    });
    expect(formatDbUrl(fields!, 'mssql')).toBe(url);
  });

  test('SQLite 连接串：sqlite:///绝对路径与含空格路径往返无损，缺前导斜杠时自动补齐', () => {
    const url = 'sqlite:///var/lib/dowel/my%20app.db';
    const fields = parseDbUrl(url, 'sqlite');
    expect(fields?.filePath).toBe('/var/lib/dowel/my app.db');
    expect(formatDbUrl(fields!, 'sqlite')).toBe(url);

    const noLeadingSlash = { ...emptyDbUrlFields('sqlite'), filePath: 'data/app.db' };
    expect(formatDbUrl(noLeadingSlash, 'sqlite')).toBe('sqlite:///data/app.db');
  });

  test('密码含 @ : / # ? % 等保留字符时编码与解码往返无损', () => {
    const base = {
      ...emptyDbUrlFields('pg'),
      host: 'localhost',
      port: '5432',
      database: 'my db',
      user: 'u:1@corp',
      password: 'p@ss:1/2?3#4%5',
    };
    const url = formatDbUrl(base, 'pg');
    expect(url).toBe('postgres://u%3A1%40corp:p%40ss%3A1%2F2%3F3%234%255@localhost:5432/my%20db');
    expect(parseDbUrl(url, 'pg')).toEqual(base);
  });

  test('IPv6 主机与端口往返无损', () => {
    const url = 'postgres://user:pw@[::1]:5432/app';
    const fields = parseDbUrl(url, 'pg');
    expect(fields?.host).toBe('::1');
    expect(fields?.port).toBe('5432');
    expect(formatDbUrl(fields!, 'pg')).toBe(url);

    const fullIpv6 = 'postgres://user:pw@[2001:db8::1]/app';
    const f2 = parseDbUrl(fullIpv6, 'pg');
    expect(f2?.host).toBe('2001:db8::1');
    expect(f2?.port).toBe('');
    expect(formatDbUrl(f2!, 'pg')).toBe(fullIpv6);

    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: '2001:db8::1', port: '5433', database: 'app' }, 'pg'),
    ).toBe('postgres://[2001:db8::1]:5433/app');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: '[::1]', port: '5432', database: 'app' }, 'pg'),
    ).toBe('postgres://[::1]:5432/app');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: '[::1]:5433', port: '5432', database: 'app' }, 'pg'),
    ).toBe('postgres://[::1]:5433/app');
  });

  test('PG 多主机列表与 host:port 边界不误包方括号、不重复拼端口', () => {
    const multi = 'postgres://user:pw@h1:5432,h2:5433/app?target_session_attrs=read-write';
    const f1 = parseDbUrl(multi, 'pg');
    expect(f1?.host).toBe('h1:5432,h2:5433');
    expect(f1?.port).toBe('');
    expect(formatDbUrl(f1!, 'pg')).toBe(multi);

    // 只有一个主机带端口的多主机列表也不拆坏端口
    const partialMulti = 'postgres://user:pw@h1:5432,h2/app';
    const f2 = parseDbUrl(partialMulti, 'pg');
    expect(f2?.host).toBe('h1:5432,h2');
    expect(f2?.port).toBe('');
    expect(formatDbUrl(f2!, 'pg')).toBe(partialMulti);

    // IPv6 多主机列表往返无损
    const ipv6Multi = 'postgres://user:pw@[::1]:5432,[::2]:5433/app';
    const f3 = parseDbUrl(ipv6Multi, 'pg');
    expect(f3?.host).toBe('[::1]:5432,[::2]:5433');
    expect(f3?.port).toBe('');
    expect(formatDbUrl(f3!, 'pg')).toBe(ipv6Multi);

    // 多主机列表在表单里自带 port 值时不追加尾部 :port
    expect(
      formatDbUrl(
        { ...emptyDbUrlFields('pg'), host: 'h1:5432,h2:5433', port: '5432', database: 'app' },
        'pg',
      ),
    ).toBe('postgres://h1:5432,h2:5433/app');

    // host 字段直接写了 host:port 时不误判为 IPv6，也不再拼一次 :port
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: 'localhost:5433', port: '5432', database: 'app' }, 'pg'),
    ).toBe('postgres://localhost:5433/app');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: 'localhost:5433', port: '', database: 'app' }, 'pg'),
    ).toBe('postgres://localhost:5433/app');

    // host 尾部仅带空冒号（无数字端口）时不吞掉 port 字段，也不产生 :: 重复冒号，且不破坏以 :: 结尾的裸 IPv6
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: 'localhost:', port: '6543', database: 'a' }, 'pg'),
    ).toBe('postgres://localhost:6543/a');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: 'localhost:', port: '', database: 'a' }, 'pg'),
    ).toBe('postgres://localhost/a');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: '[::1]:', port: '6543', database: 'a' }, 'pg'),
    ).toBe('postgres://[::1]:6543/a');
    expect(
      formatDbUrl({ ...emptyDbUrlFields('pg'), host: '2001:db8::', port: '6543', database: 'a' }, 'pg'),
    ).toBe('postgres://[2001:db8::]:6543/a');

    // 多主机里存在未闭合 IPv6 方括号时返回 null
    expect(parseDbUrl('postgres://h1:5432,[::1/app', 'pg')).toBeNull();
  });

  test('空串清空全部字段，半截或协议不匹配连接串返回 null 且不抛错', () => {
    expect(parseDbUrl('   ', 'pg')).toEqual(emptyDbUrlFields('pg'));
    expect(formatDbUrl(emptyDbUrlFields('pg'), 'pg')).toBe('');
    expect(formatDbUrl(emptyDbUrlFields('sqlite'), 'sqlite')).toBe('');

    expect(parseDbUrl('postgres', 'pg')).toBeNull();
    expect(parseDbUrl('mysql://localhost:3306/db', 'pg')).toBeNull();
    expect(parseDbUrl('postgres://[::1/db', 'pg')).toBeNull();
    expect(parseDbUrl('sqlite:///data/app.db?foo=bar', 'sqlite')).toBeNull();
    expect(parseDbUrl('postgres://%E0%A4%A@localhost/db', 'pg')).not.toBeNull();
  });
});
