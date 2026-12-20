/**
 * 읽음 상태 모델 비교 벤치마크
 *
 * 예전 모델: 읽을 때마다 (message_id, reader_id) 행을 쌓는 구조 (fb54169 이전)
 * 지금 모델: (room_id, reader_id)당 마지막 읽은 메시지 1행 (fb54169 이후)
 *
 * 로컬 임시 PostgreSQL(embedded-postgres)을 띄워서 측정하므로 팀 DB나 .env는 건드리지 않는다.
 * 실행: npx ts-node --transpile-only scripts/bench/read-status/read-status-bench.ts
 */
import type EmbeddedPostgresType from 'embedded-postgres';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';

// embedded-postgres는 ESM 전용이라 CommonJS(ts-node)에서 require할 수 없다.
// TS가 import()를 require()로 바꾸지 않도록 Function으로 감싸서 진짜 동적 import를 쓴다.
const importEsm = new Function('s', 'return import(s)') as <T>(s: string) => Promise<T>;

// ── 측정 조건 ───────────────────────────────────────────────
const ROOM_COUNT = 100; // DB 전체 채팅방 수
const MY_ROOM_COUNT = 10; // 내가 참여한 방 수 (채팅방 목록 조회 대상)
const UNREAD_PER_ROOM = 20; // 내가 안 읽은 메시지 수 (방마다)
const TOTAL_MESSAGES = [10_000, 100_000, 1_000_000]; // DB 전체 메시지 수
const WARMUP = 5;
const RUNS = 50;
const ME = 1; // 측정 대상 사용자
const TARGET_ROOM = 1; // 단건 조회 대상 방

type Stat = { median: number; p95: number };

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];

/** EXPLAIN ANALYZE의 Execution Time을 여러 번 재서 중앙값과 p95를 낸다. */
async function measure(
  db: Client,
  sql: string,
  params: unknown[] = [],
  rollback = false
): Promise<Stat> {
  const times: number[] = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    if (rollback) await db.query('BEGIN');
    const res = await db.query(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
      params
    );
    if (rollback) await db.query('ROLLBACK');
    if (i >= WARMUP) times.push(res.rows[0]['QUERY PLAN'][0]['Execution Time']);
  }
  times.sort((a, b) => a - b);
  return { median: percentile(times, 0.5), p95: percentile(times, 0.95) };
}

async function seed(db: Client, totalMessages: number) {
  await db.query(`
    DROP TABLE IF EXISTS read_old, read_new, chat_messages;

    CREATE TABLE chat_messages (
      id         SERIAL PRIMARY KEY,
      room_id    INT NOT NULL,
      sender_id  INT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- 메시지 인덱스는 두 모델에 똑같이 둔다 (지금 스키마의 @@index([roomId, id]))
    CREATE INDEX chat_messages_room_id_id_idx ON chat_messages (room_id, id);

    -- 예전 모델: 읽음 이벤트마다 1행, 유니크 키는 (message_id, reader_id)
    CREATE TABLE read_old (
      id         SERIAL PRIMARY KEY,
      message_id INT NOT NULL REFERENCES chat_messages(id),
      reader_id  INT NOT NULL,
      read_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX read_old_message_id_reader_id_key ON read_old (message_id, reader_id);

    -- 지금 모델: (room_id, reader_id)당 1행
    CREATE TABLE read_new (
      id                   SERIAL PRIMARY KEY,
      room_id              INT NOT NULL,
      reader_id            INT NOT NULL,
      last_read_message_id INT NOT NULL REFERENCES chat_messages(id),
      read_at              TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX read_new_room_id_reader_id_key ON read_new (room_id, reader_id);
  `);

  // 방마다 참여자 2명(1:1 채팅). 내 방(1~10)은 a = ME, 나머지 방은 다른 사용자.
  // 메시지는 여러 방에 섞여서 들어오고, 보낸 사람은 번갈아 바뀐다.
  await db.query(
    `
    INSERT INTO chat_messages (room_id, sender_id)
    SELECT r, CASE WHEN (k / $2) % 2 = 0
                   THEN (CASE WHEN r <= $3 THEN $4 ELSE 1000 + r END)
                   ELSE 2000 + r END
    FROM generate_series(0, $1 - 1) AS k,
         LATERAL (SELECT (k % $2) + 1 AS r) x
    `,
    [totalMessages, ROOM_COUNT, MY_ROOM_COUNT, ME]
  );

  // 예전 모델(최악): 실시간으로 대화하며 메시지가 올 때마다 두 참여자 모두 읽음이 기록된 경우
  // 단, 나는 방마다 마지막 UNREAD_PER_ROOM개는 아직 안 읽음
  await db.query(
    `
    WITH ranked AS (
      SELECT id, room_id, sender_id,
             row_number() OVER (PARTITION BY room_id ORDER BY id DESC) AS rn
      FROM chat_messages
    )
    INSERT INTO read_old (message_id, reader_id)
    SELECT id, CASE WHEN room_id <= $1 THEN $2 ELSE 1000 + room_id END
    FROM ranked
    WHERE NOT (room_id <= $1 AND rn <= $3)
    UNION ALL
    SELECT id, 2000 + room_id FROM ranked
    `,
    [MY_ROOM_COUNT, ME, UNREAD_PER_ROOM]
  );

  // 지금 모델: 같은 상태를 (방, 참여자)당 마지막 읽은 메시지 1행으로 표현
  await db.query(`
    INSERT INTO read_new (room_id, reader_id, last_read_message_id)
    SELECT m.room_id, r.reader_id, max(r.message_id)
    FROM read_old r JOIN chat_messages m ON m.id = r.message_id
    GROUP BY m.room_id, r.reader_id
  `);

  await db.query('VACUUM ANALYZE');
}

async function sizes(db: Client) {
  const res = await db.query(`
    SELECT relname AS table,
           (SELECT count(*) FROM read_old)  AS old_rows,
           (SELECT count(*) FROM read_new)  AS new_rows,
           pg_total_relation_size('read_old') AS old_bytes,
           pg_total_relation_size('read_new') AS new_bytes
    FROM pg_class WHERE relname = 'read_old'
  `);
  const r = res.rows[0];
  return {
    oldRows: Number(r.old_rows),
    newRows: Number(r.new_rows),
    oldBytes: Number(r.old_bytes),
    newBytes: Number(r.new_bytes),
  };
}

async function run(db: Client, totalMessages: number) {
  await seed(db, totalMessages);
  const myRooms = Array.from({ length: MY_ROOM_COUNT }, (_, i) => i + 1);

  const { rows } = await db.query(
    'SELECT max(id) AS max_id FROM chat_messages WHERE room_id = $1',
    [TARGET_ROOM]
  );
  const latest = Number(rows[0].max_id);
  const { rows: lr } = await db.query(
    'SELECT last_read_message_id FROM read_new WHERE room_id = $1 AND reader_id = $2',
    [TARGET_ROOM, ME]
  );
  const lastRead = Number(lr[0].last_read_message_id);

  const result = {
    totalMessages,
    messagesPerRoom: totalMessages / ROOM_COUNT,
    ...(await sizes(db)),

    // ① 한 방의 마지막 읽음 위치 조회 (읽음 처리·메시지 조회 때마다 실행)
    lastReadOld: await measure(
      db,
      `SELECT r.message_id FROM read_old r
       JOIN chat_messages m ON m.id = r.message_id
       WHERE r.reader_id = $1 AND m.room_id = $2
       ORDER BY r.message_id DESC LIMIT 1`,
      [ME, TARGET_ROOM]
    ),
    lastReadNew: await measure(
      db,
      `SELECT last_read_message_id FROM read_new
       WHERE room_id = $2 AND reader_id = $1`,
      [ME, TARGET_ROOM]
    ),

    // ② 채팅방 목록: 내 방들의 마지막 읽음 위치 (예전 코드는 내 읽음 행을 전부 가져와 방별 첫 행만 사용)
    roomListOld: await measure(
      db,
      `SELECT r.message_id, m.room_id FROM read_old r
       JOIN chat_messages m ON m.id = r.message_id
       WHERE r.reader_id = $1 AND m.room_id = ANY($2)
       ORDER BY r.message_id DESC`,
      [ME, myRooms]
    ),
    roomListNew: await measure(
      db,
      `SELECT room_id, last_read_message_id FROM read_new
       WHERE reader_id = $1 AND room_id = ANY($2)`,
      [ME, myRooms]
    ),

    // ③ 읽음 처리 쓰기 (측정 후 롤백해서 상태를 유지)
    writeOld: await measure(
      db,
      `INSERT INTO read_old (message_id, reader_id) VALUES ($1, $2)
       ON CONFLICT (message_id, reader_id) DO UPDATE SET read_at = now()`,
      [latest, ME],
      true
    ),
    writeNew: await measure(
      db,
      `UPDATE read_new SET last_read_message_id = $1
       WHERE room_id = $3 AND reader_id = $2 AND last_read_message_id < $1`,
      [latest, ME, TARGET_ROOM],
      true
    ),

    // ④ 안 읽은 개수 (두 모델 공통 쿼리: 마지막 읽음 위치보다 큰 메시지 수)
    unreadTypical: await measure(
      db,
      `SELECT count(*) FROM chat_messages
       WHERE room_id = $1 AND sender_id <> $2 AND id > $3`,
      [TARGET_ROOM, ME, lastRead]
    ),
    // 한 번도 안 읽은 방(방 전체 메시지를 세는 최악의 경우)
    unreadWorst: await measure(
      db,
      `SELECT count(*) FROM chat_messages
       WHERE room_id = $1 AND sender_id <> $2 AND id > $3`,
      [TARGET_ROOM, ME, 0]
    ),
  };
  return result;
}

const fmt = (s: Stat) => `${s.median.toFixed(3)} ms (p95 ${s.p95.toFixed(3)})`;
const ratio = (a: Stat, b: Stat) => `${(a.median / b.median).toFixed(1)}배`;
const kb = (b: number) => `${(b / 1024).toFixed(0)} KB`;

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'read-bench-'));
  chmodSync(dir, 0o777); // root로 실행하면 embedded-postgres가 별도 사용자로 initdb를 돌린다
  const { default: EmbeddedPostgres } = await importEsm<{
    default: typeof EmbeddedPostgresType;
  }>('embedded-postgres');
  const pg = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'),
    user: 'bench',
    password: 'bench',
    port: 54329,
    persistent: false,
    // Windows 한국어 로캘(Korean_Korea.949)이면 initdb가 실패하므로 로캘과 인코딩을 고정한다
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    onLog: () => {},
  });
  await pg.initialise();
  await pg.start();
  const db = new Client({
    host: 'localhost',
    port: 54329,
    user: 'bench',
    password: 'bench',
    database: 'postgres',
  });
  await db.connect();
  const { rows } = await db.query('SHOW server_version');

  const results = [];
  try {
    for (const n of TOTAL_MESSAGES) {
      process.stdout.write(`메시지 ${n.toLocaleString()}건 측정 중...\n`);
      results.push(await run(db, n));
    }
  } finally {
    await db.end();
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  const lines = [
    `# 읽음 상태 모델 비교 (PostgreSQL ${rows[0].server_version}, ${new Date().toISOString().slice(0, 10)})`,
    '',
    `조건: 방 ${ROOM_COUNT}개(1:1), 내가 참여한 방 ${MY_ROOM_COUNT}개, 방마다 안 읽은 메시지 ${UNREAD_PER_ROOM}개, ` +
      `각 쿼리 워밍업 ${WARMUP}회 후 ${RUNS}회 실행의 EXPLAIN ANALYZE 실행 시간 중앙값`,
    '예전 모델은 메시지마다 두 참여자 모두 읽음이 기록된 최악의 경우를 가정',
    '',
  ];
  for (const r of results) {
    lines.push(
      `## 전체 메시지 ${r.totalMessages.toLocaleString()}건 (방당 ${r.messagesPerRoom.toLocaleString()}건)`,
      '',
      '| 항목 | 예전 모델 | 지금 모델 | 차이 |',
      '|---|---|---|---|',
      `| 읽음 행 수 | ${r.oldRows.toLocaleString()} | ${r.newRows.toLocaleString()} | |`,
      `| 읽음 테이블 크기(인덱스 포함) | ${kb(r.oldBytes)} | ${kb(r.newBytes)} | |`,
      `| ① 마지막 읽음 위치 조회 | ${fmt(r.lastReadOld)} | ${fmt(r.lastReadNew)} | ${ratio(r.lastReadOld, r.lastReadNew)} |`,
      `| ② 채팅방 목록 읽음 위치(${MY_ROOM_COUNT}개 방) | ${fmt(r.roomListOld)} | ${fmt(r.roomListNew)} | ${ratio(r.roomListOld, r.roomListNew)} |`,
      `| ③ 읽음 처리 쓰기 | ${fmt(r.writeOld)} | ${fmt(r.writeNew)} | ${ratio(r.writeOld, r.writeNew)} |`,
      `| ④ 안 읽은 개수(공통, ${UNREAD_PER_ROOM}개) | ${fmt(r.unreadTypical)} | | |`,
      `| ④ 안 읽은 개수(공통, 방 전체 미읽음) | ${fmt(r.unreadWorst)} | | |`,
      ''
    );
  }
  const md = lines.join('\n');
  console.log('\n' + md);
  writeFileSync(join(__dirname, 'result.md'), md + '\n');
  writeFileSync(join(__dirname, 'result.json'), JSON.stringify(results, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
