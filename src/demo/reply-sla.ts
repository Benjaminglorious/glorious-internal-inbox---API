/**
 * 回覆時限：香港星期同夜晚窗、逾時只記一次、三次暫停三日、
 * 暫停結束次數歸零、再犯都係三日、每月 1 日歸零同月報。
 * 三日後自動回到公司線輪流（包括暫停中途重啟），管理員只通知一次。
 * 用臨時 SQLite，唔會郁到正式 data/inbox.db。
 */
import { spawnSync } from "child_process";
import fs from "fs";
import type { Server } from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { REPLY_SLA_SUSPEND_MS } from "../reply-sla-config";
import { insertReturningId, translateSql } from "../db/sql-compat";
import { computeReplyDeadline, formatUtcTimestamp, hktMonthRangeUtc } from "../services/reply-sla-clock";
import { hktYearMonth, parseStoredTimestamp } from "../time";

const failures: string[] = [];
const DEMO_PASSWORD = "Glorious2026!";
const GO_LIVE = "2026-11-17 03:30:00";
const OLD_DUE = "2026-11-17 05:30:00";
const T_IN = "2026-11-17 04:00:00";
const T_DUE = "2026-11-17 06:00:00";
const T_LATE = "2026-11-17 07:00:00";
const T_ON_TIME = "2026-11-17 05:00:00";
const PAST = "2000-01-01 00:00:00";
const FUTURE = "2999-01-01 00:00:00";

function check(name: string, cond: boolean, detail?: string): void {
  if (!cond) {
    const line = detail ? `${name} — ${detail}` : name;
    failures.push(line);
    console.error(`FAIL ${line}`);
    return;
  }
  console.log(`OK   ${name}`);
}

function atHkt(wall: string): Date {
  const instant = parseStoredTimestamp(wall, "hkt");
  if (!instant) throw new Error(wall);
  return instant;
}

function deadlineOf(wall: string, notBefore?: string): { due: string; start: string; limit: number } {
  const deadline = computeReplyDeadline(atHkt(wall), notBefore ? atHkt(notBefore) : undefined);
  return {
    due: formatUtcTimestamp(deadline.due),
    start: formatUtcTimestamp(deadline.countStart),
    limit: deadline.limitSeconds,
  };
}

function clockCases(): void {
  const staffStateInsert =
    "INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(staff_id) DO UPDATE SET delay_count = excluded.delay_count";
  const wrapped = translateSql(insertReturningId(staffStateInsert));
  check(
    "同事逾時狀態的表冇 id 欄，Postgres 包裝唔會再補 RETURNING id",
    insertReturningId(staffStateInsert) === staffStateInsert &&
      wrapped.includes("$1") &&
      wrapped.includes("staff_reply_sla") &&
      !/\breturning\s+id\b/i.test(wrapped) &&
      insertReturningId("INSERT INTO reply_sla (comment_id) VALUES (?)").endsWith("RETURNING id"),
    wrapped
  );

  const backlog = deadlineOf("2026-11-01 10:00:00", "2026-11-17 11:30:00");
  check(
    "舊訊息由上線一刻重新計，唔用已經等咗的日子",
    backlog.limit === 7200 && backlog.start === GO_LIVE && backlog.due === OLD_DUE,
    JSON.stringify(backlog)
  );
  const nightLive = deadlineOf("2026-11-01 10:00:00", "2026-11-14 23:30:00");
  check(
    "上線如果落在夜晚窗，舊訊息由下一刻 09:00 先計",
    nightLive.limit === 10800 && nightLive.start === "2026-11-15 01:00:00" && nightLive.due === "2026-11-15 04:00:00",
    JSON.stringify(nightLive)
  );
  const earlyMorning = deadlineOf("2026-11-01 10:00:00", "2026-11-15 08:00:00");
  check(
    "上線在 09:00 前，舊訊息由當日 09:00 先計",
    earlyMorning.limit === 10800 && earlyMorning.start === "2026-11-15 01:00:00" && earlyMorning.due === "2026-11-15 04:00:00"
  );
  const fresh = deadlineOf("2026-11-17 12:00:00", "2026-11-17 11:30:00");
  check(
    "上線之後的新訊息由送到開始計",
    fresh.limit === 7200 && fresh.start === T_IN && fresh.due === T_DUE,
    JSON.stringify(fresh)
  );

  const satEarly = deadlineOf("2026-11-14 22:00:00");
  check(
    "星期六 22:00 用 2 小時，23:00 暫停，星期日 10:00 到期",
    satEarly.limit === 7200 &&
      satEarly.start === "2026-11-14 14:00:00" &&
      satEarly.due === "2026-11-15 02:00:00",
    JSON.stringify(satEarly)
  );

  const satNight = deadlineOf("2026-11-14 23:30:00");
  check(
    "星期六 23:30 由星期日 09:00 先計，用星期日 3 小時，12:00 到期",
    satNight.limit === 10800 &&
      satNight.start === "2026-11-15 01:00:00" &&
      satNight.due === "2026-11-15 04:00:00",
    JSON.stringify(satNight)
  );

  const sunNight = deadlineOf("2026-11-15 23:30:00");
  check(
    "星期日 23:30 由星期一 09:00 先計，用星期一 2 小時，11:00 到期",
    sunNight.limit === 7200 &&
      sunNight.start === "2026-11-16 01:00:00" &&
      sunNight.due === "2026-11-16 03:00:00",
    JSON.stringify(sunNight)
  );

  const sat2300 = deadlineOf("2026-11-14 23:00:00");
  check(
    "正正 23:00 已經係夜晚窗，星期六 23:00 當星期日 3 小時",
    sat2300.limit === 10800 && sat2300.start === "2026-11-15 01:00:00" && sat2300.due === "2026-11-15 04:00:00"
  );

  const sun0900 = deadlineOf("2026-11-15 09:00:00");
  check(
    "正正 09:00 開始計，星期日 09:00 用 3 小時",
    sun0900.limit === 10800 && sun0900.start === "2026-11-15 01:00:00" && sun0900.due === "2026-11-15 04:00:00"
  );

  const sun0859 = deadlineOf("2026-11-15 08:59:59");
  check(
    "09:00 之前仍係夜晚窗",
    sun0859.start === "2026-11-15 01:00:00" && sun0859.limit === 10800
  );

  const fri = deadlineOf("2026-11-13 22:30:00");
  check(
    "星期五 22:30 用星期五 2 小時，跨到星期六 10:30",
    fri.limit === 7200 && fri.start === "2026-11-13 14:30:00" && fri.due === "2026-11-14 02:30:00",
    JSON.stringify(fri)
  );

  const sun2200 = deadlineOf("2026-11-15 22:00:00");
  check(
    "星期日 22:00 用 3 小時，跨到星期一 11:00",
    sun2200.limit === 10800 && sun2200.due === "2026-11-16 03:00:00",
    JSON.stringify(sun2200)
  );

  const mon = deadlineOf("2026-11-16 10:00:00");
  check("星期一 10:00 兩小時後到期", mon.limit === 7200 && mon.due === "2026-11-16 04:00:00");

  const yearEnd = deadlineOf("2026-12-31 23:30:00");
  check(
    "跨年夜晚窗由下一日 09:00 再計",
    yearEnd.start === "2027-01-01 01:00:00" && yearEnd.limit === 7200 && yearEnd.due === "2027-01-01 03:00:00",
    JSON.stringify(yearEnd)
  );
  check(
    "香港時間每月1日 00:00 先至進入新曆月，前一秒仍屬上個月",
    hktYearMonth(atHkt("2026-12-01 00:00:00")) === "2026-12" &&
      hktYearMonth(atHkt("2026-11-30 23:59:59")) === "2026-11"
  );
  const november = hktMonthRangeUtc("2026-11");
  check(
    "逾時月報的香港曆月由當月1日 00:00 起，到下月1日 00:00 止",
    november.start === "2026-10-31 16:00:00" && november.end === "2026-11-30 16:00:00",
    JSON.stringify(november)
  );
  check(
    "正正 23:00 到翌日 09:00 之前都係夜晚窗，09:00 先開始計",
    deadlineOf("2026-11-18 23:00:00").start === "2026-11-19 01:00:00" &&
      deadlineOf("2026-11-19 08:59:00").start === "2026-11-19 01:00:00" &&
      deadlineOf("2026-11-19 09:00:00").start === "2026-11-19 01:00:00"
  );
}

function cookieHeader(res: Response): string {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return raw
    .map((item) => item.split(";")[0])
    .filter((item) => item.startsWith("connect.sid="))
    .join("; ");
}

async function dbCases(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glorious-sla-"));
  const dbFile = path.join(tmp, "inbox.db");
  process.env.INBOX_DB = "sqlite";
  process.env.DATABASE_PATH = dbFile;
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const dbMod = require("../db") as typeof import("../db");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const passwords = require("../auth/passwords") as typeof import("../auth/passwords");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const assignMod = require("../services/assign") as typeof import("../services/assign");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sourceAssignMod = require("../services/source-assign") as typeof import("../services/source-assign");
  // 公司輪流同暫停斷言唔跟牆鐘。Benjamin 任何時間都唔參與公司線；見 demo:benjamin-company-line。
  assignMod.setAutoAssignClock(() => assignMod.autoAssignNow(-1000));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const slaMod = require("../services/reply-sla") as typeof import("../services/reply-sla");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const repliesMod = require("../services/replies") as typeof import("../services/replies");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const express = require("express") as typeof import("express");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const session = require("express-session") as typeof import("express-session");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const apiRoutes = require("../routes/api") as typeof import("../routes/api");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pageRoutes = require("../routes/pages") as typeof import("../routes/pages");

  const appDb = dbMod.db;
  const pushes: Array<{ staffIds: number[]; body: string; url: string }> = [];
  slaMod.setReplySlaPush((input) => {
    pushes.push({ staffIds: [...input.staffIds], body: input.body, url: input.url });
  });

  const hash = passwords.hashPassword(DEMO_PASSWORD);
  const ids = new Map<string, number>();
  const people: Array<[string, string, number]> = [
    ["eddie", "Eddie Lau", 1],
    ["wing", "Wing Cheng", 0],
    ["jason", "Jason Cheng", 0],
    ["sam", "Sam Ho", 0],
    ["tony", "Tony Chan", 1],
    ["benjamin", "Benjamin", 1],
    ["vivian", "Vivian", 1],
    ["ken", "Ken Kan", 0],
  ];
  for (const [username, displayName, isAdmin] of people) {
    const info = appDb
      .prepare(
        `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
         VALUES (?, ?, ?, ?, 1)`
      )
      .run(username, displayName, hash, isAdmin);
    ids.set(username, Number(info.lastInsertRowid));
  }
  const idOf = (name: string) => {
    const id = ids.get(name);
    if (!id) throw new Error(name);
    return id;
  };

  let seq = 0;
  const addComment = (assignee: number | null, createdAt: string) => {
    seq += 1;
    const info = appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind, created_at, updated_at
         ) VALUES ('28car', ?, '陳先生', '想問價', 'open', ?, 'site_comment', ?, ?)`
      )
      .run(`sla-${seq}`, assignee, createdAt, createdAt);
    return Number(info.lastInsertRowid);
  };
  const addOutbound = (commentId: number, staffId: number, createdAt: string) => {
    const info = appDb
      .prepare(
        `INSERT INTO comment_replies (comment_id, staff_id, direction, body, delivery_status, created_at)
         VALUES (?, ?, 'outbound', '已回覆', 'stored', ?)`
      )
      .run(commentId, staffId, createdAt);
    return Number(info.lastInsertRowid);
  };
  const addInbound = (commentId: number, createdAt: string) => {
    const info = appDb
      .prepare(
        `INSERT INTO comment_replies (comment_id, staff_id, direction, body, delivery_status, created_at)
         VALUES (?, NULL, 'inbound', '再問多句', 'stored', ?)`
      )
      .run(commentId, createdAt);
    return Number(info.lastInsertRowid);
  };
  const stateOf = (staffId: number) => {
    const staff = appDb.prepare(`SELECT active FROM staff WHERE id = ?`).get(staffId) as { active: number };
    const row = appDb
      .prepare(`SELECT delay_count, suspended_until FROM staff_reply_sla WHERE staff_id = ?`)
      .get(staffId) as { delay_count: number; suspended_until: string | null } | undefined;
    return {
      delay_count: row ? Number(row.delay_count) : 0,
      suspended_until: row?.suspended_until ?? null,
      active: Number(staff.active),
    };
  };
  const opening = (commentId: number) =>
    appDb
      .prepare(
        `SELECT due_at, count_start_at, limit_seconds, met_at, delay_staff_id, delay_recorded_at
         FROM reply_sla WHERE comment_id = ? AND inbound_reply_id IS NULL`
      )
      .get(commentId) as
      | {
          due_at: string;
          count_start_at: string;
          limit_seconds: number;
          met_at: string | null;
          delay_staff_id: number | null;
          delay_recorded_at: string | null;
        }
      | undefined;
  const noticeBodies = (commentId: number) =>
    (
      appDb.prepare(`SELECT body FROM staff_notices WHERE comment_id = ? ORDER BY id ASC`).all(commentId) as Array<{
        body: string;
      }>
    ).map((row) => row.body);
  const setCursor = (staffId: number, username: string) => {
    appDb
      .prepare(
        `INSERT INTO auto_assign_state (id, last_staff_id, last_username, version)
         VALUES (1, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           last_staff_id = excluded.last_staff_id,
           last_username = excluded.last_username`
      )
      .run(staffId, username);
  };
  const setSuspension = (staffId: number, until: string | null, count = 0) => {
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(staff_id) DO UPDATE SET
           delay_count = excluded.delay_count,
           suspended_from = excluded.suspended_from,
           suspended_until = excluded.suspended_until,
           updated_at = excluded.updated_at`
      )
      .run(staffId, count, until ? PAST : null, until, PAST);
  };
  const slaRow = (staffId: number) =>
    appDb
      .prepare(
        `SELECT delay_count, suspended_until, suspensions_started AS n
         FROM staff_reply_sla WHERE staff_id = ?`
      )
      .get(staffId) as { delay_count: number; suspended_until: string | null; n: number } | undefined;

  const patId = Number(
    appDb
      .prepare(
        `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
         VALUES ('pat', 'Pat Ho', ?, 0, 1)`
      )
      .run(hash).lastInsertRowid
  );
  const untouched = addComment(idOf("eddie"), "2026-10-01 01:00:00");
  const untouchedBody = (appDb.prepare(`SELECT body FROM comments WHERE id = ?`).get(untouched) as { body: string }).body;
  appDb
    .prepare(
      `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
       VALUES (?, NULL, '2026-10-01 01:00:00', ?, ?, 7200)`
    )
    .run(untouched, GO_LIVE, OLD_DUE);
  appDb
    .prepare(
      `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
       VALUES (?, 2, ?, ?, 0, ?)`
    )
    .run(idOf("wing"), PAST, FUTURE, PAST);
  appDb
    .prepare(
      `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
       VALUES (?, 1, NULL, NULL, 0, ?)`
    )
    .run(idOf("sam"), PAST);
  appDb
    .prepare(
      `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
       VALUES (?, 4, ?, ?, 3, ?)`
    )
    .run(idOf("jason"), PAST, FUTURE, PAST);
  const commentsBeforeReset = (appDb.prepare(`SELECT COUNT(*) AS n FROM comments`).get() as { n: number }).n;
  const firstReset = slaMod.resetStaffReplySlaOnce(parseStoredTimestamp("2026-11-20 01:00:00", "utc") as Date);
  const wingCleared = slaRow(idOf("wing"));
  const samCleared = slaRow(idOf("sam"));
  const jasonKept = slaRow(idOf("jason"));
  const patMarked = slaRow(patId);
  const heldCase = appDb
    .prepare(`SELECT due_at, delay_recorded_at, met_at FROM reply_sla WHERE comment_id = ?`)
    .get(untouched) as { due_at: string; delay_recorded_at: string | null; met_at: string | null };
  const epochAfterReset = (appDb.prepare(`SELECT COUNT(*) AS n FROM reply_sla_epoch`).get() as { n: number }).n;
  check(
    "一次過重置清走暫停同本輪次數，未滿一輪的人 suspensions_started 設成 1，已有輪次保留",
    firstReset.applied === true &&
      firstReset.staff === 9 &&
      wingCleared?.delay_count === 0 &&
      wingCleared.suspended_until == null &&
      Number(wingCleared.n) === 1 &&
      samCleared?.delay_count === 0 &&
      samCleared.suspended_until == null &&
      Number(samCleared.n) === 1 &&
      jasonKept?.delay_count === 0 &&
      jasonKept.suspended_until == null &&
      Number(jasonKept.n) === 3 &&
      patMarked?.delay_count === 0 &&
      Number(patMarked.n) === 1,
    JSON.stringify({ firstReset, wing: wingCleared, sam: samCleared, jason: jasonKept, pat: patMarked })
  );
  check(
    "重置唔會重開舊訊息時限，亦唔改留言",
    heldCase.due_at === OLD_DUE &&
      heldCase.delay_recorded_at == null &&
      heldCase.met_at == null &&
      epochAfterReset === 0 &&
      commentsBeforeReset === (appDb.prepare(`SELECT COUNT(*) AS n FROM comments`).get() as { n: number }).n &&
      (appDb.prepare(`SELECT body FROM comments WHERE id = ?`).get(untouched) as { body: string }).body === untouchedBody
  );
  appDb.prepare(`DELETE FROM comments WHERE id = ?`).run(untouched);
  appDb.prepare(`INSERT INTO reply_sla_epoch (id, effective_at, settlement_live_at) VALUES (1, ?, ?)`).run(GO_LIVE, GO_LIVE);
  const patCases: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const commentId = addComment(patId, T_IN);
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, ?, ?, ?, 7200)`
      )
      .run(commentId, T_IN, T_IN, T_DUE);
    patCases.push(commentId);
  }
  const strikeNow = parseStoredTimestamp(T_LATE, "utc") as Date;
  const strike = slaMod.scanReplySla(strikeNow);
  const patAfter = slaRow(patId);
  const threeUntil = formatUtcTimestamp(new Date(strikeNow.getTime() + REPLY_SLA_SUSPEND_MS));
  const patThird = noticeBodies(patCases[2]);
  const epochAfterStrike = appDb.prepare(`SELECT effective_at FROM reply_sla_epoch WHERE id = 1`).get() as {
    effective_at: string;
  };
  check(
    "重置之後再累積三次仍然暫停 3 日，唔會因為舊輪次用 7 日",
    strike.delays === 3 &&
      patAfter?.delay_count === 0 &&
      patAfter.suspended_until === threeUntil &&
      Number(patAfter.n) === 2 &&
      patThird.some((body) => body.includes("暫停自動派單三日")) &&
      !patThird.some((body) => body.includes("七日")) &&
      epochAfterStrike.effective_at === GO_LIVE,
    JSON.stringify({ strike, pat: patAfter, notice: patThird[0] })
  );
  const secondReset = slaMod.resetStaffReplySlaOnce(strikeNow);
  const patStill = slaRow(patId);
  check(
    "重置只跑一次，之後嘅暫停同次數唔會被再清走",
    secondReset.applied === false &&
      secondReset.staff === 0 &&
      patStill?.suspended_until === threeUntil &&
      patStill.delay_count === 0 &&
      Number(patStill.n) === 2
  );
  appDb.exec(
    `DELETE FROM staff_notices;
     DELETE FROM reply_sla;
     DELETE FROM reply_sla_epoch;
     DELETE FROM comment_replies;
     DELETE FROM comments;
     DELETE FROM staff_reply_sla;
     DELETE FROM app_boot_once;
     DELETE FROM staff WHERE username = 'pat';`
  );

  try {
  const recoveryNow = parseStoredTimestamp("2026-11-19 02:00:00", "utc") as Date;
  const recoveryMid = parseStoredTimestamp("2026-11-19 03:30:00", "utc") as Date;
  const recoveryLate = parseStoredTimestamp("2026-11-19 04:30:00", "utc") as Date;
  const crashedDue = "2026-11-17 05:30:00";
  appDb.prepare(`INSERT INTO reply_sla_epoch (id, effective_at) VALUES (1, ?)`).run(GO_LIVE);
  const insertOpened = (commentId: number, inboundAt: string, countStart: string, dueAt: string, limit = 7200) => {
    appDb
      .prepare(
        `INSERT INTO reply_sla (
           comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds
         ) VALUES (?, NULL, ?, ?, ?, ?)`
      )
      .run(commentId, inboundAt, countStart, dueAt, limit);
  };
  const missed = [
    addComment(idOf("wing"), "2026-10-01 01:00:00"),
    addComment(idOf("wing"), "2026-10-01 02:00:00"),
    addComment(idOf("wing"), "2026-10-01 03:00:00"),
  ];
  for (const commentId of missed) insertOpened(commentId, "2026-10-01 01:00:00", GO_LIVE, crashedDue);
  const repliedLate = addComment(idOf("wing"), "2026-10-02 01:00:00");
  insertOpened(repliedLate, "2026-10-02 01:00:00", GO_LIVE, crashedDue);
  addOutbound(repliedLate, idOf("wing"), "2026-11-17 08:00:00");
  const stillOpen = addComment(idOf("jason"), "2026-11-19 00:00:00");
  insertOpened(stillOpen, "2026-11-19 00:00:00", "2026-11-19 00:00:00", "2026-11-19 06:00:00");
  const wrappedUpsert = translateSql(insertReturningId(slaMod.STAFF_REPLY_SLA_UPSERT_SQL));
  check(
    "檢查器寫同事逾時狀態的 SQL，Postgres 唔會再查 id 欄",
    wrappedUpsert.includes("INSERT INTO staff_reply_sla") &&
      wrappedUpsert.includes("ON CONFLICT(staff_id)") &&
      wrappedUpsert.includes("$6") &&
      !/\breturning\b/i.test(wrappedUpsert),
    wrappedUpsert
  );
  let firstRecovery: ReturnType<typeof slaMod.scanReplySla> | null = null;
  let recoveryError = "";
  try {
    firstRecovery = slaMod.scanReplySla(recoveryNow);
  } catch (err) {
    recoveryError = err instanceof Error ? err.message : String(err);
  }
  const restarted = computeReplyDeadline(
    parseStoredTimestamp("2026-10-01 01:00:00", "utc") as Date,
    recoveryNow
  );
  const restartedStart = formatUtcTimestamp(restarted.countStart);
  const restartedDue = formatUtcTimestamp(restarted.due);
  const epochDuringRecovery = appDb.prepare(`SELECT effective_at FROM reply_sla_epoch WHERE id = 1`).get() as {
    effective_at: string;
  };
  const liveRow = appDb.prepare(`SELECT settlement_live_at AS at FROM reply_sla_epoch WHERE id = 1`).get() as {
    at: string | null;
  };
  check(
    "檢查失敗期間已開期限，第一次成功檢查唔再因為缺少 id 欄而中斷",
    firstRecovery != null && firstRecovery.delays === 0 && recoveryError === "",
    recoveryError || JSON.stringify(firstRecovery)
  );
  check(
    "失敗期間仍未回覆、期限已過的舊訊息，按上線規則由呢次重新計，未即時逾時或暫停",
    missed.every((commentId) => {
      const row = opening(commentId);
      return (
        row != null &&
        row.delay_recorded_at == null &&
        row.met_at == null &&
        row.count_start_at === restartedStart &&
        row.due_at === restartedDue &&
        Number(row.limit_seconds) === restarted.limitSeconds
      );
    }) &&
      restartedStart === "2026-11-19 02:00:00" &&
      restartedDue === "2026-11-19 04:00:00" &&
      restarted.limitSeconds === 7200 &&
      stateOf(idOf("wing")).delay_count === 0 &&
      stateOf(idOf("wing")).suspended_until == null &&
      noticeBodies(missed[0]).length === 0 &&
      epochDuringRecovery.effective_at === GO_LIVE &&
      liveRow.at === "2026-11-19 02:00:00",
    JSON.stringify({ opening: opening(missed[0]), wing: stateOf(idOf("wing")), epoch: epochDuringRecovery, live: liveRow.at })
  );
  check(
    "失敗期間已經遲咗先回覆的，補跑唔會當逾時，亦唔會計入次數",
    opening(repliedLate)?.met_at === "2026-11-17 08:00:00" &&
      opening(repliedLate)?.delay_recorded_at == null &&
      noticeBodies(repliedLate).length === 0 &&
      stateOf(idOf("wing")).delay_count === 0
  );
  check(
    "失敗期間尚未到期的期限唔會被改寫",
    opening(stillOpen)?.due_at === "2026-11-19 06:00:00" &&
      opening(stillOpen)?.count_start_at === "2026-11-19 00:00:00" &&
      opening(stillOpen)?.delay_recorded_at == null
  );
  const heldDue = opening(missed[0])?.due_at;
  slaMod.scanReplySla(recoveryMid);
  check(
    "重新計之後、新期限未到之前再檢查，仍然未逾時，亦唔會再改期限",
    opening(missed[0])?.due_at === heldDue &&
      opening(missed[0])?.delay_recorded_at == null &&
      stateOf(idOf("wing")).delay_count === 0 &&
      stateOf(idOf("wing")).suspended_until == null
  );
  const marked = slaMod.scanReplySla(recoveryLate);
  const wingAfter = stateOf(idOf("wing"));
  const wingStarted = appDb
    .prepare(`SELECT suspensions_started AS n FROM staff_reply_sla WHERE staff_id = ?`)
    .get(idOf("wing")) as { n: number };
  const pauseUntil = formatUtcTimestamp(new Date(recoveryLate.getTime() + REPLY_SLA_SUSPEND_MS));
  const thirdBodies = noticeBodies(missed[2]);
  const thirdOwn = thirdBodies.find((body) => body.includes("你的回覆已逾時")) || "";
  check(
    "重新計的期限過咗先算逾時，三次就暫停公司線自動派單三日",
    marked.delays === 3 &&
      missed.every((commentId) => opening(commentId)?.delay_recorded_at === "2026-11-19 04:30:00") &&
      wingAfter.delay_count === 0 &&
      wingAfter.suspended_until === pauseUntil &&
      wingAfter.active === 1 &&
      Number(wingStarted.n) === 1 &&
      thirdBodies.some((body) => body.includes("暫停自動派單三日")) &&
      thirdOwn.includes("你的回覆已逾時") &&
      thirdOwn.includes("暫停三日") &&
      opening(stillOpen)?.delay_recorded_at == null,
    JSON.stringify({ wing: wingAfter, started: wingStarted.n, own: thirdOwn, delays: marked.delays })
  );
  } finally {
    pushes.length = 0;
    appDb.exec(
      `DELETE FROM staff_notices;
       DELETE FROM staff_reply_sla;
       DELETE FROM reply_sla;
       DELETE FROM reply_sla_epoch;
       DELETE FROM comment_replies;
       DELETE FROM comments;`
    );
  }

  const kenHashBefore = (
    appDb.prepare(`SELECT password_hash AS hash, is_admin, active FROM staff WHERE username = 'ken'`).get() as {
      hash: string;
      is_admin: number;
      active: number;
    }
  ).hash;
  try {
    appDb.prepare(`UPDATE staff SET password_hash = 'kept-ken-sla-hash' WHERE username = 'ken'`).run();
    appDb.prepare(`INSERT INTO app_boot_once (key, applied_at) VALUES (?, ?)`).run(slaMod.STAFF_SLA_RESET_ONCE_KEY, PAST);
    appDb.prepare(`INSERT INTO reply_sla_epoch (id, effective_at, settlement_live_at) VALUES (1, ?, ?)`).run(GO_LIVE, GO_LIVE);
    const suspensionOf = (staffId: number) =>
      appDb
        .prepare(
          `SELECT delay_count, suspended_from, suspended_until, suspensions_started AS n
           FROM staff_reply_sla WHERE staff_id = ?`
        )
        .get(staffId) as {
        delay_count: number;
        suspended_from: string | null;
        suspended_until: string | null;
        n: number;
      };
    const restoreSuspension = (
      staffId: number,
      row: { delay_count: number; suspended_from: string | null; suspended_until: string | null; n: number }
    ) => {
      appDb
        .prepare(
          `UPDATE staff_reply_sla
           SET delay_count = ?, suspended_from = ?, suspended_until = ?, suspensions_started = ?, updated_at = ?
           WHERE staff_id = ?`
        )
        .run(row.delay_count, row.suspended_from, row.suspended_until, row.n, PAST, staffId);
    };
    const kenPausedUntil = "2999-06-01 00:00:00";
    const eddiePausedUntil = "2999-07-01 00:00:00";
    const insertState = appDb.prepare(
      `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    insertState.run(idOf("ken"), 2, PAST, kenPausedUntil, 4, PAST);
    insertState.run(idOf("eddie"), 1, PAST, eddiePausedUntil, 2, PAST);
    insertState.run(idOf("wing"), 3, null, null, 1, PAST);
    const insertOpened = (
      commentId: number,
      inboundAt: string,
      countStart: string,
      dueAt: string,
      inboundReplyId: number | null = null
    ) => {
      appDb
        .prepare(
          `INSERT INTO reply_sla (
             comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds
           ) VALUES (?, ?, ?, ?, ?, 7200)`
        )
        .run(commentId, inboundReplyId, inboundAt, countStart, dueAt);
    };
    const kenOverdue = addComment(idOf("ken"), "2026-11-01 02:00:00");
    const kenFollow = addInbound(kenOverdue, "2026-11-02 02:00:00");
    const kenStillOpen = addComment(idOf("ken"), "2026-11-23 01:00:00");
    const kenBare = addComment(idOf("ken"), "2026-11-01 02:00:00");
    const kenAnswered = addComment(idOf("ken"), "2026-11-01 02:00:00");
    addOutbound(kenAnswered, idOf("ken"), "2026-11-01 08:00:00");
    const kenDone = addComment(idOf("ken"), "2026-11-01 02:00:00");
    appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(kenDone);
    const kenAlreadyLate = addComment(idOf("ken"), "2026-11-01 02:00:00");
    const eddieOverdue = addComment(idOf("eddie"), "2026-11-20 02:00:00");
    const eddieFuture = addComment(idOf("eddie"), "2026-11-23 04:00:00");
    const keptBody = (appDb.prepare(`SELECT body FROM comments WHERE id = ?`).get(kenOverdue) as { body: string }).body;
    insertOpened(kenOverdue, "2026-11-01 02:00:00", "2026-11-01 02:00:00", "2026-11-01 04:00:00");
    insertOpened(kenOverdue, "2026-11-02 02:00:00", "2026-11-02 02:00:00", "2026-11-02 04:00:00", kenFollow);
    insertOpened(kenStillOpen, "2026-11-23 01:00:00", "2026-11-23 01:00:00", "2026-11-23 03:00:00");
    insertOpened(kenAnswered, "2026-11-01 02:00:00", "2026-11-01 02:00:00", "2026-11-01 04:00:00");
    insertOpened(kenDone, "2026-11-01 02:00:00", "2026-11-01 02:00:00", "2026-11-01 04:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (
           comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds, delay_staff_id, delay_recorded_at
         ) VALUES (?, NULL, '2026-11-01 02:00:00', '2026-11-01 02:00:00', '2026-11-01 04:00:00', 7200, ?, '2026-11-01 05:00:00')`
      )
      .run(kenAlreadyLate, idOf("ken"));
    insertOpened(eddieOverdue, "2026-11-20 02:00:00", "2026-11-20 02:00:00", "2026-11-20 04:00:00");
    insertOpened(eddieFuture, "2026-11-23 04:00:00", "2026-11-23 04:00:00", "2026-11-23 06:00:00");
    const followRow = (replyId: number) =>
      appDb
        .prepare(
          `SELECT due_at, count_start_at, delay_recorded_at, met_at
           FROM reply_sla WHERE inbound_reply_id = ?`
        )
        .get(replyId) as {
        due_at: string;
        count_start_at: string;
        delay_recorded_at: string | null;
        met_at: string | null;
      };
    const resetAt = parseStoredTimestamp("2026-11-23 01:00:00", "utc") as Date;
    const globalAgain = slaMod.resetStaffReplySlaOnce(resetAt);
    const firstReset = slaMod.resetKenReplySlaOnce(resetAt);
    const kenCleared = slaRow(idOf("ken"));
    const eddieHeld = slaRow(idOf("eddie"));
    const wingHeld = slaRow(idOf("wing"));
    const kenStaff = appDb.prepare(`SELECT is_admin, active, password_hash FROM staff WHERE username = 'ken'`).get() as {
      is_admin: number;
      active: number;
      password_hash: string;
    };
    const kenOverview = slaMod.loadStaffSlaOverview(resetAt).get(idOf("ken"));
    const pool =
      kenOverview?.poolExcluded ? "不參與自動派單" : kenOverview?.suspendedUntil ? "暫停" : "輪候中";
    check(
      "11 月 20 日重置已跑過就唔再清其他人；Ken 的次數、暫停同輪次歸零，下次先至再係 3 日",
      slaMod.STAFF_SLA_RESET_ONCE_KEY === "staff_reply_sla_clear_20261120" &&
        globalAgain.applied === false &&
        globalAgain.staff === 0 &&
        firstReset.applied === true &&
        firstReset.staff === 1 &&
        kenCleared?.delay_count === 0 &&
        kenCleared.suspended_until == null &&
        Number(kenCleared.n) === 0 &&
        eddieHeld?.delay_count === 1 &&
        eddieHeld.suspended_until === eddiePausedUntil &&
        Number(eddieHeld.n) === 2 &&
        wingHeld?.delay_count === 3 &&
        wingHeld.suspended_until == null &&
        Number(wingHeld.n) === 1 &&
        kenStaff.is_admin === 0 &&
        kenStaff.active === 1 &&
        kenStaff.password_hash === "kept-ken-sla-hash" &&
        kenOverview?.delayCount === 0 &&
        kenOverview.suspendedUntil == null &&
        kenOverview.suspendDays == null &&
        kenOverview.poolExcluded === false &&
        pool === "輪候中" &&
        opening(kenOverdue)?.due_at === "2026-11-01 04:00:00" &&
        opening(eddieFuture)?.due_at === "2026-11-23 06:00:00" &&
        (appDb.prepare(`SELECT body FROM comments WHERE id = ?`).get(kenOverdue) as { body: string }).body === keptBody,
      JSON.stringify({
        globalAgain,
        firstReset,
        ken: kenCleared,
        eddie: eddieHeld,
        wing: wingHeld,
        role: { is_admin: kenStaff.is_admin, active: kenStaff.active },
        pool,
      })
    );
    const heldEddie = suspensionOf(idOf("eddie"));
    const heldWing = suspensionOf(idOf("wing"));
    for (const name of ["eddie", "wing", "jason", "sam"]) setSuspension(idOf(name), FUTURE, 0);
    setCursor(idOf("jason"), "jason");
    const picked = assignMod.pickNextAutoAssignStaffId();
    check(
      "Ken 只因逾時暫停時，歸零之後可以再入公司線輪流",
      picked === idOf("ken"),
      String(picked)
    );
    restoreSuspension(idOf("eddie"), heldEddie);
    restoreSuspension(idOf("wing"), heldWing);
    const scanAt = parseStoredTimestamp("2026-11-23 02:00:00", "utc") as Date;
    const restarted = computeReplyDeadline(parseStoredTimestamp("2026-11-01 02:00:00", "utc") as Date, scanAt);
    const restartedStart = formatUtcTimestamp(restarted.countStart);
    const restartedDue = formatUtcTimestamp(restarted.due);
    const pushesBefore = pushes.length;
    const scan = slaMod.scanReplySla(scanAt);
    const kenUrls = new Set([kenOverdue, kenStillOpen, kenBare, kenAnswered, kenDone, kenAlreadyLate].map((id) => `/comments/${id}`));
    const epochAfter = appDb.prepare(`SELECT effective_at, settlement_live_at FROM reply_sla_epoch WHERE id = 1`).get() as {
      effective_at: string;
      settlement_live_at: string;
    };
    check(
      "第一次檢查由呢刻重計 Ken 未覆個案，唔即時逾時；其他同事照記，已記低的逾時唔會重開",
      scan.delays === 1 &&
        restarted.limitSeconds === 7200 &&
        restartedStart === "2026-11-23 02:00:00" &&
        restartedDue === "2026-11-23 04:00:00" &&
        opening(kenOverdue)?.count_start_at === restartedStart &&
        opening(kenOverdue)?.due_at === restartedDue &&
        opening(kenOverdue)?.delay_recorded_at == null &&
        followRow(kenFollow).count_start_at === restartedStart &&
        followRow(kenFollow).due_at === restartedDue &&
        followRow(kenFollow).delay_recorded_at == null &&
        opening(kenStillOpen)?.due_at === restartedDue &&
        opening(kenStillOpen)?.delay_recorded_at == null &&
        opening(kenBare)?.count_start_at === restartedStart &&
        opening(kenBare)?.due_at === restartedDue &&
        opening(kenBare)?.delay_recorded_at == null &&
        opening(kenAnswered)?.met_at === "2026-11-01 08:00:00" &&
        opening(kenAnswered)?.delay_recorded_at == null &&
        opening(kenDone)?.delay_recorded_at == null &&
        opening(kenAlreadyLate)?.delay_recorded_at === "2026-11-01 05:00:00" &&
        opening(kenAlreadyLate)?.due_at === "2026-11-01 04:00:00" &&
        opening(eddieOverdue)?.delay_recorded_at === "2026-11-23 02:00:00" &&
        opening(eddieOverdue)?.delay_staff_id === idOf("eddie") &&
        opening(eddieFuture)?.due_at === "2026-11-23 06:00:00" &&
        opening(eddieFuture)?.count_start_at === "2026-11-23 04:00:00" &&
        slaRow(idOf("ken"))?.delay_count === 0 &&
        slaRow(idOf("ken"))?.suspended_until == null &&
        Number(slaRow(idOf("ken"))?.n) === 0 &&
        slaRow(idOf("eddie"))?.delay_count === 2 &&
        slaRow(idOf("eddie"))?.suspended_until === eddiePausedUntil &&
        Number(slaRow(idOf("eddie"))?.n) === 2 &&
        slaRow(idOf("wing"))?.delay_count === 3 &&
        Number(slaRow(idOf("wing"))?.n) === 1 &&
        noticeBodies(kenOverdue).length === 0 &&
        noticeBodies(kenBare).length === 0 &&
        noticeBodies(kenAnswered).length === 0 &&
        !pushes.slice(pushesBefore).some((item) => kenUrls.has(item.url)) &&
        epochAfter.effective_at === GO_LIVE &&
        epochAfter.settlement_live_at === GO_LIVE,
      JSON.stringify({
        scan,
        ken: opening(kenOverdue),
        bare: opening(kenBare),
        eddie: { row: opening(eddieOverdue), state: slaRow(idOf("eddie")) },
        kenState: slaRow(idOf("ken")),
      })
    );
    const heldDue = opening(kenOverdue)?.due_at;
    slaMod.scanReplySla(parseStoredTimestamp("2026-11-23 02:30:00", "utc") as Date);
    check(
      "重計之後、新期限未到之前再檢查，Ken 的期限唔會再推前，亦未逾時",
      opening(kenOverdue)?.due_at === heldDue &&
        opening(kenOverdue)?.delay_recorded_at == null &&
        slaRow(idOf("ken"))?.delay_count === 0 &&
        slaRow(idOf("ken"))?.suspended_until == null
    );
    const cycle = [addComment(idOf("ken"), T_IN), addComment(idOf("ken"), T_IN), addComment(idOf("ken"), T_IN)];
    for (const commentId of cycle) insertOpened(commentId, T_IN, T_IN, "2026-11-23 03:00:00");
    const cycleAt = parseStoredTimestamp("2026-11-23 03:30:00", "utc") as Date;
    const cycleScan = slaMod.scanReplySla(cycleAt);
    const pauseUntil = formatUtcTimestamp(new Date(cycleAt.getTime() + REPLY_SLA_SUSPEND_MS));
    const kenPaused = slaRow(idOf("ken"));
    const thirdBodies = noticeBodies(cycle[2]);
    check(
      "歸零之後再累積三次，暫停公司線自動派單三日，唔會直接用七日",
      cycleScan.delays === 3 &&
        kenPaused?.delay_count === 0 &&
        kenPaused.suspended_until === pauseUntil &&
        Number(kenPaused.n) === 1 &&
        thirdBodies.some((body) => body.includes("暫停自動派單三日")) &&
        !thirdBodies.some((body) => body.includes("七日")) &&
        opening(eddieFuture)?.due_at === "2026-11-23 06:00:00" &&
        slaRow(idOf("eddie"))?.delay_count === 2 &&
        slaRow(idOf("wing"))?.delay_count === 3,
      JSON.stringify({ cycleScan, ken: kenPaused, notice: thirdBodies[0] })
    );
    const secondReset = slaMod.resetKenReplySlaOnce(cycleAt);
    const kenStill = slaRow(idOf("ken"));
    const eddieStill = slaRow(idOf("eddie"));
    check(
      "Ken 的歸零只跑一次，之後的暫停同次數唔會被再清走",
      secondReset.applied === false &&
        secondReset.staff === 0 &&
        kenStill?.delay_count === 0 &&
        kenStill.suspended_until === pauseUntil &&
        Number(kenStill.n) === 1 &&
        eddieStill?.delay_count === 2 &&
        eddieStill.suspended_until === eddiePausedUntil &&
        Number(eddieStill.n) === 2 &&
        (appDb.prepare(`SELECT 1 AS ok FROM app_boot_once WHERE key = ?`).get(slaMod.KEN_SLA_RESET_ONCE_KEY) as
          | { ok: number }
          | undefined) != null &&
        (appDb.prepare(`SELECT 1 AS ok FROM app_boot_once WHERE key = ?`).get(slaMod.KEN_SLA_REBASELINE_ONCE_KEY) as
          | { ok: number }
          | undefined) != null
    );
  } finally {
    appDb.prepare(`UPDATE staff SET password_hash = ? WHERE username = 'ken'`).run(kenHashBefore);
    pushes.length = 0;
    appDb.exec(
      `DELETE FROM staff_notices;
       DELETE FROM staff_reply_sla;
       DELETE FROM reply_sla;
       DELETE FROM reply_sla_epoch;
       DELETE FROM comment_replies;
       DELETE FROM comments;
       DELETE FROM app_boot_once;`
    );
  }

  const oldUnanswered = addComment(idOf("eddie"), "2026-11-01 02:00:00");
  const oldAnswered = addComment(idOf("eddie"), "2026-11-02 03:00:00");
  addOutbound(oldAnswered, idOf("eddie"), "2026-11-02 05:00:00");
  const oldDone = addComment(idOf("jason"), "2026-11-03 02:00:00");
  appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(oldDone);
  const finishedLater = addComment(idOf("jason"), "2026-11-01 08:00:00");
  const goLive = parseStoredTimestamp(GO_LIVE, "utc") as Date;
  let result = slaMod.scanReplySla(goLive);
  const epochRow = () =>
    appDb.prepare(`SELECT effective_at FROM reply_sla_epoch WHERE id = 1`).get() as { effective_at: string };
  const backlog = opening(oldUnanswered);
  check(
    "第一次檢查記下生效時間，舊的未覆訊息由呢刻重新計而且未即時逾時",
    epochRow().effective_at === GO_LIVE &&
      backlog != null &&
      backlog.count_start_at === GO_LIVE &&
      backlog.due_at === OLD_DUE &&
      Number(backlog.limit_seconds) === 7200 &&
      backlog.delay_recorded_at == null &&
      result.delays === 0 &&
      pushes.length === 0,
    JSON.stringify(backlog)
  );
  check(
    "已經有同事回覆的舊訊息維持達標",
    opening(oldAnswered)?.met_at === "2026-11-02 05:00:00" && noticeBodies(oldAnswered).length === 0
  );
  check("已完成的對話唔開期限", opening(oldDone) == null);
  appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(finishedLater);
  slaMod.scanReplySla(parseStoredTimestamp("2026-11-17 04:00:00", "utc") as Date);
  const backlogAgain = opening(oldUnanswered);
  check(
    "再檢查唔會改生效時間，亦唔會重開已有期限",
    epochRow().effective_at === GO_LIVE &&
      backlogAgain?.due_at === OLD_DUE &&
      backlogAgain.delay_recorded_at == null &&
      backlogAgain.count_start_at === GO_LIVE
  );
  check(
    "期限前改做已完成就唔當逾時",
    opening(finishedLater)?.delay_recorded_at == null && noticeBodies(finishedLater).length === 0
  );
  slaMod.scanReplySla(parseStoredTimestamp("2026-11-17 05:45:00", "utc") as Date);
  check(
    "舊訊息等到新期限過咗先算逾時",
    opening(oldUnanswered)?.delay_staff_id === idOf("eddie") &&
      opening(oldUnanswered)?.delay_recorded_at === "2026-11-17 05:45:00" &&
      stateOf(idOf("eddie")).delay_count === 1 &&
      noticeBodies(oldUnanswered).length === 3 &&
      noticeBodies(finishedLater).length === 0
  );

  const onTime = addComment(idOf("eddie"), T_IN);
  addOutbound(onTime, idOf("eddie"), T_ON_TIME);
  const exact = addComment(idOf("jason"), T_IN);
  addOutbound(exact, idOf("jason"), T_DUE);
  const lateReply = addComment(idOf("jason"), T_IN);
  addOutbound(lateReply, idOf("jason"), "2026-11-17 06:30:00");
  const late = addComment(idOf("eddie"), T_IN);
  const oldThread = addComment(idOf("sam"), "2026-11-01 00:00:00");
  addOutbound(oldThread, idOf("sam"), "2026-11-10 02:00:00");
  const follow = addInbound(oldThread, T_IN);

  const lateNow = parseStoredTimestamp(T_LATE, "utc") as Date;
  const beforePushes = pushes.length;
  result = slaMod.scanReplySla(lateNow);
  check(
    "準時回覆（包括剛好到期）唔計逾時，新訊息由送到開始計",
    opening(onTime)?.met_at === T_ON_TIME &&
      opening(exact)?.met_at === T_DUE &&
      opening(onTime)?.count_start_at === T_IN &&
      opening(onTime)?.due_at === T_DUE
  );
  check("舊訊息加一則新的逾時，Eddie 累積兩次", stateOf(idOf("eddie")).delay_count === 2);
  const lateCase = opening(late);
  check(
    "期限後先回覆仍然逾時，計喺當時負責人",
    lateCase?.delay_staff_id === idOf("eddie") &&
      lateCase.delay_recorded_at === T_LATE &&
      opening(lateReply)?.delay_staff_id === idOf("jason"),
    JSON.stringify({ late: lateCase, lateReply: opening(lateReply) })
  );
  const lateNotices = noticeBodies(late);
  const latePushes = pushes.filter((item) => item.url === `/comments/${late}`);
  check(
    "逾時通知 Tony、Eddie、Benjamin 一次，內容有姓名、留言 id、客戶訊息同逾時",
    lateNotices.length === 3 &&
      lateNotices.every((body) => body === lateNotices[0]) &&
      lateNotices[0].includes("Eddie Lau") &&
      lateNotices[0].includes(`留言 #${late}`) &&
      lateNotices[0].includes("客戶首則") &&
      lateNotices[0].includes("逾時") &&
      !lateNotices[0].includes("暫停") &&
      latePushes.length === 1 &&
      latePushes[0].staffIds.join(",") === [idOf("tony"), idOf("eddie"), idOf("benjamin")].join(",") &&
      latePushes.length === 1 &&
      pushes.filter((item) => item.url === `/comments/${lateReply}`).some((item) => item.body.includes("你的回覆已逾時")) &&
      pushes.length === beforePushes + 5,
    lateNotices[0]
  );
  const pushesAfterLate = pushes.length;
  slaMod.scanReplySla(lateNow);
  check(
    "同一則入站再檢查唔會再通知或再加次數",
    pushes.length === pushesAfterLate && noticeBodies(late).length === 3 && stateOf(idOf("eddie")).delay_count === 2
  );

  const followCase = appDb
    .prepare(`SELECT delay_staff_id, met_at FROM reply_sla WHERE inbound_reply_id = ?`)
    .get(follow) as { delay_staff_id: number | null; met_at: string | null } | undefined;
  check(
    "舊對話的新再留言先計，之前的同事回覆唔算覆到這則",
    followCase?.delay_staff_id === idOf("sam") && followCase.met_at == null
  );
  check(
    "舊首則已經有同事回覆就維持達標",
    opening(oldThread)?.met_at === "2026-11-10 02:00:00" && opening(oldThread)?.delay_recorded_at == null
  );
  check("客戶再留言唔當同事回覆", stateOf(idOf("sam")).delay_count === 1);

  const moved = addComment(idOf("jason"), T_IN);
  appDb.prepare(`UPDATE comments SET assignee_staff_id = ? WHERE id = ?`).run(idOf("sam"), moved);
  slaMod.scanReplySla(lateNow);
  check(
    "到期時的負責人才計逾時",
    opening(moved)?.delay_staff_id === idOf("sam") && stateOf(idOf("jason")).delay_count === 1
  );
  appDb.prepare(`UPDATE comments SET assignee_staff_id = ? WHERE id = ?`).run(idOf("eddie"), moved);
  slaMod.scanReplySla(lateNow);
  check(
    "改派之後唔會再計一次",
    stateOf(idOf("sam")).delay_count === 2 && stateOf(idOf("eddie")).delay_count === 2 && noticeBodies(moved).length === 4
  );

  const orphan = addComment(null, T_IN);
  slaMod.scanReplySla(lateNow);
  const orphanCase = opening(orphan);
  const orphanText = noticeBodies(orphan)[0] || "";
  check(
    "未有負責人不計入同事，仍然通知",
    orphanCase?.delay_staff_id == null &&
      orphanCase?.delay_recorded_at === T_LATE &&
      orphanText.includes("未有負責人") &&
      orphanText.includes(`留言 #${orphan}`) &&
      orphanText.includes("逾時") &&
      orphanText.includes("沒有計入") &&
      stateOf(idOf("sam")).delay_count === 2,
    orphanText
  );

  const wingComments = [
    addComment(idOf("wing"), "2026-11-01 01:00:00"),
    addComment(idOf("wing"), "2026-11-01 02:00:00"),
    addComment(idOf("wing"), "2026-11-01 03:00:00"),
  ];
  const pushesBeforeStrikes = pushes.length;
  slaMod.scanReplySla(lateNow);
  const until = formatUtcTimestamp(new Date(lateNow.getTime() + REPLY_SLA_SUSPEND_MS));
  const wing = stateOf(idOf("wing"));
  const wingStarted = appDb
    .prepare(`SELECT suspensions_started AS n FROM staff_reply_sla WHERE staff_id = ?`)
    .get(idOf("wing")) as { n: number };
  check(
    "第一次累積三次暫停 3 日、次數歸零、帳號仍然可以登入",
    wing.delay_count === 0 && wing.suspended_until === until && wing.active === 1 && Number(wingStarted.n) === 1,
    JSON.stringify({ wing, started: wingStarted.n })
  );
  check("頭兩次通知唔講暫停", !noticeBodies(wingComments[0])[0].includes("暫停") && !noticeBodies(wingComments[1])[0].includes("暫停"));
  const third = noticeBodies(wingComments[2])[0] || "";
  const thirdBodies = noticeBodies(wingComments[2]);
  const thirdOwn = thirdBodies.find((body) => body.includes("你的回覆已逾時")) || "";
  check(
    "第三次通知管理員係暫停三日，同時通知負責人自己",
    third.includes("Wing Cheng") &&
      third.includes(`留言 #${wingComments[2]}`) &&
      third.includes("逾時") &&
      third.includes("暫停自動派單三日") &&
      third.includes("3 次") &&
      thirdOwn.includes("你的回覆已逾時") &&
      thirdOwn.includes(`留言 #${wingComments[2]}`) &&
      thirdOwn.includes("客戶首則") &&
      thirdOwn.includes("暫停三日") &&
      thirdBodies.length === 4,
    thirdOwn || third
  );
  const firstOwn = noticeBodies(wingComments[0]).find((body) => body.includes("你而家累積")) || "";
  check("第一次逾時通知負責人自己係 1/3", firstOwn.includes("1/3") && firstOwn.includes(`留言 #${wingComments[0]}`));
  slaMod.scanReplySla(lateNow);
  check("三次暫停的通知唔會重覆", pushes.length === pushesBeforeStrikes + 6 && noticeBodies(wingComments[2]).length === 4);

  setCursor(idOf("eddie"), "eddie");
  appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(FUTURE, idOf("wing"));
  const skipped = [
    assignMod.pickNextAutoAssignStaffId(),
    assignMod.pickNextAutoAssignStaffId(),
    assignMod.pickNextAutoAssignStaffId(),
    assignMod.pickNextAutoAssignStaffId(),
  ];
  check(
    "暫停中的同事會跳過，Jason 唔再參與，Ken 排喺 Sam 後面",
    skipped.join(",") === [idOf("sam"), idOf("ken"), idOf("eddie"), idOf("sam")].join(","),
    skipped.join(",")
  );
  appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(until, idOf("wing"));

  const during = addComment(idOf("wing"), T_IN);
  check(
    "幾則未覆舊訊息的鐘一齊由上線一刻開始",
    wingComments.every((commentId) => {
      const row = opening(commentId);
      return row?.count_start_at === GO_LIVE && row.due_at === OLD_DUE;
    })
  );
  const duringNow = parseStoredTimestamp("2026-11-17 08:00:00", "utc") as Date;
  slaMod.scanReplySla(duringNow);
  const duringState = stateOf(idOf("wing"));
  const duringText = noticeBodies(during)[0] || "";
  check(
    "暫停期間的新逾時仍然通知，並計入下一輪，唔會提早解封",
    duringState.delay_count === 1 &&
      duringState.suspended_until === until &&
      duringText.includes("逾時") &&
      !duringText.includes("暫停") &&
      duringState.active === 1,
    JSON.stringify(duringState)
  );
  const cycle = [addComment(idOf("wing"), T_IN), addComment(idOf("wing"), T_IN)];
  slaMod.scanReplySla(duringNow);
  const renewedUntil = formatUtcTimestamp(new Date(duringNow.getTime() + REPLY_SLA_SUSPEND_MS));
  const renewed = stateOf(idOf("wing"));
  const renewedStarted = appDb
    .prepare(`SELECT suspensions_started AS n FROM staff_reply_sla WHERE staff_id = ?`)
    .get(idOf("wing")) as { n: number };
  const renewedOwn = noticeBodies(cycle[1]).find((body) => body.includes("你的回覆已逾時")) || "";
  check(
    "之後再累積三次同樣暫停三日，唔會變七日，次數再歸零",
    renewed.delay_count === 0 &&
      renewed.suspended_until === renewedUntil &&
      renewed.active === 1 &&
      Number(renewedStarted.n) === 2 &&
      !noticeBodies(cycle[0])[0].includes("暫停") &&
      noticeBodies(cycle[1])[0].includes("暫停自動派單三日") &&
      !noticeBodies(cycle[1])[0].includes("七日") &&
      renewedOwn.includes("暫停三日") &&
      !renewedOwn.includes("七日"),
    JSON.stringify(renewed)
  );

  const pool = [idOf("eddie"), idOf("wing"), idOf("jason"), idOf("sam"), idOf("ken")];
  for (const staffId of pool) setSuspension(staffId, FUTURE, 0);
  setCursor(idOf("eddie"), "eddie");
  const versionBefore = (
    appDb.prepare(`SELECT version, last_staff_id FROM auto_assign_state WHERE id = 1`).get() as {
      version: number;
      last_staff_id: number;
    }
  );
  check("全部暫停時沒有人可派", assignMod.pickNextAutoAssignStaffId() == null && assignMod.hasEligibleAutoAssignStaff() === false);
  const versionAfter = appDb.prepare(`SELECT version, last_staff_id FROM auto_assign_state WHERE id = 1`).get() as {
    version: number;
    last_staff_id: number;
  };
  check(
    "沒有人可派時不推進游標",
    versionAfter.version === versionBefore.version && versionAfter.last_staff_id === versionBefore.last_staff_id
  );

  appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(PAST, idOf("wing"));
  const stillStored = stateOf(idOf("wing")).suspended_until;
  check("到期後欄位可以仍未清理，派單不靠人手清旗標", stillStored === PAST);
  check(
    "到期那刻（suspended_until 不大於而家）已經可以再派",
    assignMod.hasEligibleAutoAssignStaff(parseStoredTimestamp(PAST, "utc") as Date) === true
  );
  const edge = "2026-11-24 06:00:00";
  for (const staffId of pool) setSuspension(staffId, edge, 1);
  check(
    "正正到期已回到輪候，早一秒仍然暫停",
    assignMod.hasEligibleAutoAssignStaff(parseStoredTimestamp(edge, "utc") as Date) === true &&
      assignMod.hasEligibleAutoAssignStaff(parseStoredTimestamp("2026-11-24 05:59:59", "utc") as Date) === false
  );
  for (const staffId of pool) setSuspension(staffId, FUTURE, 1);
  appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ?, delay_count = 1 WHERE staff_id = ?`).run(PAST, idOf("wing"));
  const restoredPick = assignMod.pickNextAutoAssignStaffId();
  check(
    "三日到期自動回到輪流，清理函數未跑都派得中",
    restoredPick === idOf("wing") && stateOf(idOf("wing")).suspended_until === PAST && stateOf(idOf("wing")).active === 1,
    `pick=${restoredPick}`
  );

  const restored = slaMod.scanReplySla(parseStoredTimestamp("2026-11-17 09:00:00", "utc") as Date);
  check(
    "檢查器清走到期暫停，並把本輪次數歸零",
    restored.restored >= 1 && stateOf(idOf("wing")).suspended_until == null && stateOf(idOf("wing")).delay_count === 0,
    JSON.stringify(stateOf(idOf("wing")))
  );

  appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ?, delay_count = 1 WHERE staff_id = ?`).run(PAST, idOf("wing"));
  appDb.pragma("wal_checkpoint(PASSIVE)");
  const outFile = path.join(tmp, "pick.json");
  const child = spawnSync(
    path.join(process.cwd(), "node_modules", ".bin", "tsx"),
    [
      "-e",
      `const fs = require("fs");
       const { pickNextAutoAssignStaffId, autoAssignNow } = require("./src/services/assign.ts");
       const { db } = require("./src/db/index.ts");
       const id = pickNextAutoAssignStaffId(autoAssignNow(-1000));
       const row = id ? db.prepare("SELECT username FROM staff WHERE id = ?").get(id) : null;
       const epoch = db.prepare("SELECT effective_at FROM reply_sla_epoch WHERE id = 1").get();
       const wingState = db.prepare("SELECT suspensions_started AS n FROM staff_reply_sla sla JOIN staff s ON s.id = sla.staff_id WHERE s.username = 'wing'").get();
       fs.writeFileSync(process.env.SLA_PICK_OUT, JSON.stringify({ id: id, username: row && row.username, effective_at: epoch && epoch.effective_at, suspensions_started: wingState && wingState.n }));`,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        INBOX_DB: "sqlite",
        DATABASE_PATH: dbFile,
        SLA_PICK_OUT: outFile,
      },
    }
  );
  const fresh = fs.existsSync(outFile)
    ? (JSON.parse(fs.readFileSync(outFile, "utf8")) as {
        id: number;
        username: string;
        effective_at?: string;
        suspensions_started?: number;
      })
    : null;
  check(
    "伺服器喺暫停中途重啟，到期後新進程不用管理員就再派給他，生效時間同暫停輪次都唔會重設",
    child.status === 0 &&
      fresh?.username === "wing" &&
      fresh.id === idOf("wing") &&
      fresh.effective_at === GO_LIVE &&
      Number(fresh.suspensions_started) === 2,
    child.stderr?.slice(-400) || JSON.stringify(fresh)
  );

  for (const staffId of [idOf("eddie"), idOf("jason"), idOf("sam"), idOf("ken")]) setSuspension(staffId, null, 0);
  const tonyComments = [addComment(idOf("tony"), T_IN), addComment(idOf("tony"), T_IN), addComment(idOf("tony"), T_IN)];
  slaMod.scanReplySla(lateNow);
  const tonyState = stateOf(idOf("tony"));
  const tonyAdmin = appDb.prepare(`SELECT is_admin FROM staff WHERE username = 'tony'`).get() as { is_admin: number };
  const kenRole = appDb.prepare(`SELECT is_admin FROM staff WHERE username = 'ken'`).get() as { is_admin: number };
  check(
    "已排除的管理員逾時會通知，但不會暫停派單",
    tonyState.delay_count === 3 &&
      tonyState.suspended_until == null &&
      tonyAdmin.is_admin === 1 &&
      !noticeBodies(tonyComments[2])[0].includes("暫停") &&
      noticeBodies(tonyComments[2])[0].includes("Tony Chan"),
    JSON.stringify(tonyState)
  );
  setCursor(idOf("sam"), "sam");
  const afterSam = assignMod.pickNextAutoAssignStaffId();
  check(
    "Tony、Benjamin、Vivian、Raymond 仍然不在自動派單，Ken 會接到",
    afterSam === idOf("ken") &&
      kenRole.is_admin === 0 &&
      assignMod.isAutoAssignExcluded("ken") === false &&
      assignMod.isAutoAssignExcluded("tony") === true &&
      assignMod.isAutoAssignExcluded("benjamin") === true &&
      assignMod.isAutoAssignExcluded("vivian") === true &&
      assignMod.isAutoAssignExcluded("raymond") === true,
    String(afterSam)
  );

  appDb.prepare(`UPDATE staff SET username = ? WHERE id = ?`).run("lau.eddie", idOf("eddie"));
  const lookedUp = addComment(idOf("eddie"), T_IN);
  const pushesBeforeLookup = pushes.length;
  slaMod.scanReplySla(lateNow);
  const lookupPush = pushes.slice(pushesBeforeLookup).find((item) => item.url === `/comments/${lookedUp}`);
  check(
    "Eddie Lau 用員工表的顯示名對上，不靠估 id",
    lookupPush != null && lookupPush.staffIds.includes(idOf("eddie")) && lookupPush.body.includes("Eddie Lau"),
    lookupPush?.body
  );
  appDb.prepare(`UPDATE staff SET username = 'eddie' WHERE id = ?`).run(idOf("eddie"));

  const stale = addComment(idOf("eddie"), "2026-11-01 02:00:00");
  const denied = await repliesMod.createStaffReply({
    commentId: stale,
    staffId: idOf("wing"),
    body: "我已經不是負責人",
    viewer: { staffId: idOf("wing"), isAdmin: false },
  });
  const assigneeStill = appDb.prepare(`SELECT assignee_staff_id AS id FROM comments WHERE id = ?`).get(stale) as {
    id: number;
  };
  check(
    "舊負責人回覆仍然 403",
    !denied.ok && denied.ok === false && denied.status === 403 && denied.error.includes("請刷新頁面") && assigneeStill.id === idOf("eddie"),
    denied.ok ? "sent" : denied.error
  );
  appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(stale);

  setSuspension(idOf("wing"), FUTURE, 2);
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(session({ secret: "sla-demo", resave: false, saveUninitialized: false }));
  app.use("/api", apiRoutes.apiRouter);
  app.use(pageRoutes.pagesRouter);
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const login = async (username: string) => {
      const res = await fetch(`${base}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username, password: DEMO_PASSWORD }),
      });
      return cookieHeader(res);
    };
    const tonyCookie = await login("tony");
    const wingCookie = await login("wing");
    check("管理員同同事都可以登入", tonyCookie.includes("connect.sid=") && wingCookie.includes("connect.sid="));

    const tonyPage = await fetch(`${base}/staff`, { headers: { cookie: tonyCookie } });
    const tonyHtml = await tonyPage.text();
    check(
      "管理員看到逾時次數、暫停到期同自動恢復",
      tonyPage.status === 200 &&
        tonyHtml.includes("<th>逾時次數</th>") &&
        tonyHtml.includes("重要資訊") &&
        tonyHtml.includes("早上9時到晚上10:59") &&
        tonyHtml.includes("會暫停公司線自動派單3天") &&
        tonyHtml.includes("不會暫停7天") &&
        tonyHtml.includes("每月1日凌晨0時") &&
        tonyHtml.includes("管理員可以查看") &&
        tonyHtml.includes("所有已完成的留言不會計算在內") &&
        tonyHtml.includes("逾時月報") &&
        !tonyHtml.includes("第二次便會暫停派單7天") &&
        !tonyHtml.includes("未覆的舊訊息由第一次檢查重新計時") &&
        !tonyHtml.includes("2026-11-20") &&
        !tonyHtml.includes("你係管理員，可以睇全部留言") &&
        tonyHtml.includes("暫停至 2999-01-01 08:00:00 HKT（到期自動恢復輪候，今次 3 日）") &&
        tonyHtml.includes(">2</td>") &&
        tonyHtml.includes("不參與自動派單") &&
        !tonyHtml.includes("手動恢復"),
      String(tonyPage.status)
    );
    const wingPage = await fetch(`${base}/staff`, { headers: { cookie: wingCookie } });
    const wingHtml = await wingPage.text();
    check(
      "同事名單的逾時狀態只給管理員看",
      wingPage.status === 200 &&
        wingHtml.includes("重要資訊") &&
        wingHtml.includes("每日晚上11點到翌日早上9點") &&
        wingHtml.includes("不會暫停7天") &&
        wingHtml.includes("管理員可以查看") &&
        !wingHtml.includes("<th>逾時次數</th>") &&
        !wingHtml.includes("<th>自動派單</th>") &&
        !wingHtml.includes("逾時月報") &&
        !wingHtml.includes("暫停至") &&
        !wingHtml.includes("你只可以處理派咗畀你嘅留言")
    );

    const visibleLate = addComment(idOf("wing"), "2026-11-01 04:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (
           comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds,
           delay_recorded_at, delay_staff_id
         ) VALUES (?, NULL, ?, ?, ?, 7200, ?, ?)`
      )
      .run(visibleLate, "2026-11-01 04:00:00", GO_LIVE, OLD_DUE, T_LATE, idOf("wing"));
    const overdueForWing = slaMod.overdueUnansweredCommentIds(idOf("wing"));
    check("負責人有未覆的逾時留言", overdueForWing.has(visibleLate), String(overdueForWing.size));
    const wingInbox = await fetch(`${base}/`, { headers: { cookie: wingCookie } });
    const wingInboxHtml = await wingInbox.text();
    const wingLive = await fetch(`${base}/api/comments/updates?since_id=0`, {
      headers: { cookie: wingCookie, accept: "application/json" },
    });
    const wingLiveJson = (await wingLive.json()) as {
      sla_self?: { suspended?: boolean; suspend_days?: number; banner?: string | null };
    };
    check(
      "負責人留言箱標示已逾時，並且見到自己的暫停橫額",
      wingInbox.status === 200 &&
        wingInboxHtml.includes("已逾時") &&
        wingInboxHtml.includes("你已累積 3 次逾時回覆") &&
        wingInboxHtml.includes("自動派單已暫停三日") &&
        wingInboxHtml.includes("到期自動恢復") &&
        wingLiveJson.sla_self?.suspended === true &&
        wingLiveJson.sla_self.suspend_days === 3 &&
        (wingLiveJson.sla_self.banner || "").includes("暫停三日"),
      wingLiveJson.sla_self?.banner || String(wingInbox.status)
    );

    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(PAST, idOf("wing"));
    // 牆鐘過咗 2026-12-01 之後，唔好用真正的現在，否則月份會先被推進，後面的換月斷言會失敗。
    slaMod.scanReplySla(atHkt("2026-11-30 12:00:00"));
    const afterPage = await fetch(`${base}/staff`, { headers: { cookie: tonyCookie } });
    const afterHtml = await afterPage.text();
    check(
      "頁面用到期時間判斷已恢復，不用管理員按鈕",
      afterHtml.includes("輪候中") && !afterHtml.includes("暫停至") && !afterHtml.includes("恢復派單")
    );
    const clearedInbox = await fetch(`${base}/`, { headers: { cookie: wingCookie } });
    const clearedHtml = await clearedInbox.text();
    const clearedLive = await fetch(`${base}/api/comments/updates?since_id=0`, {
      headers: { cookie: wingCookie, accept: "application/json" },
    });
    const clearedJson = (await clearedLive.json()) as {
      sla_self?: { suspended?: boolean; banner?: string | null };
    };
    check(
      "暫停到期後橫額自己消失，未覆的留言仍標已逾時",
      clearedHtml.includes("已逾時") &&
        !clearedHtml.includes("自動派單已暫停") &&
        clearedJson.sla_self?.suspended === false &&
        !clearedJson.sla_self?.banner
    );

    const latestNotice = slaMod.latestSlaNoticeId(idOf("tony"));
    const newest = addComment(idOf("jason"), T_IN);
    slaMod.scanReplySla(lateNow);
    const updates = await fetch(
      `${base}/api/comments/updates?since_id=${newest}&since_notice_id=${latestNotice}`,
      { headers: { cookie: tonyCookie, accept: "application/json" } }
    );
    const updatesJson = (await updates.json()) as {
      sla_notices?: Array<{ body: string; url: string; title: string }>;
      latest_notice_id?: number;
    };
    const again = await fetch(
      `${base}/api/comments/updates?since_id=${newest}&since_notice_id=${updatesJson.latest_notice_id ?? latestNotice}`,
      { headers: { cookie: tonyCookie, accept: "application/json" } }
    );
    const againJson = (await again.json()) as { sla_notices?: unknown[] };
    const wingUpdates = await fetch(`${base}/api/comments/updates?since_id=${newest}&since_notice_id=0`, {
      headers: { cookie: wingCookie, accept: "application/json" },
    });
    const wingJson = (await wingUpdates.json()) as { sla_notices?: unknown[] };
    const bad = await fetch(`${base}/api/comments/updates?since_id=0&since_notice_id=nope`, {
      headers: { cookie: tonyCookie, accept: "application/json" },
    });
    check(
      "頁內通知只送一次給指定管理員",
      updates.status === 200 &&
        updatesJson.sla_notices?.length === 1 &&
        updatesJson.sla_notices[0].title === "回覆逾時" &&
        updatesJson.sla_notices[0].url === `/comments/${newest}` &&
        updatesJson.sla_notices[0].body.includes("Jason Cheng") &&
        againJson.sla_notices?.length === 0 &&
        (wingJson.sla_notices || []).every((item) => {
          const notice = item as { url?: string };
          return notice.url !== `/comments/${newest}`;
        }) &&
        bad.status === 400,
      JSON.stringify(updatesJson.sla_notices)
    );

    const ruleNow = parseStoredTimestamp("2026-11-23 04:00:00", "utc") as Date;
    const setFullSuspension = (
      staffId: number,
      from: string | null,
      until: string | null,
      count: number,
      started: number
    ) => {
      appDb.prepare(slaMod.STAFF_REPLY_SLA_UPSERT_SQL).run(staffId, count, from, until, started, ruleNow.toISOString());
    };
    setFullSuspension(idOf("jason"), "2026-11-22 00:00:00", "2026-11-29 00:00:00", 2, 2);
    setFullSuspension(idOf("sam"), "2026-11-18 00:00:00", "2026-11-25 00:00:00", 1, 4);
    setFullSuspension(idOf("eddie"), "2026-11-22 00:00:00", "2026-11-25 00:00:00", 1, 1);
    setFullSuspension(idOf("ken"), "2000-01-01 00:00:00", PAST, 4, 3);
    const firstShorten = slaMod.applyPause3MonthlyOnce(ruleNow);
    const jasonShort = slaRow(idOf("jason"));
    const samShort = slaRow(idOf("sam"));
    const eddieShort = slaRow(idOf("eddie"));
    const kenExpired = slaRow(idOf("ken"));
    check(
      "仍在生效的 7 日暫停改為由開始起計 3 日；已滿 3 日就結束並歸零；3 日暫停同已到期的唔郁",
      firstShorten.applied === true &&
        firstShorten.shortened === 1 &&
        firstShorten.ended === 1 &&
        slaMod.STAFF_SLA_PAUSE3_MONTHLY_ONCE_KEY === "staff_reply_sla_pause3_monthly_20261123" &&
        jasonShort?.suspended_until === "2026-11-25 00:00:00" &&
        jasonShort.delay_count === 2 &&
        Number(jasonShort.n) === 2 &&
        samShort?.suspended_until == null &&
        samShort?.delay_count === 0 &&
        Number(samShort.n) === 4 &&
        eddieShort?.suspended_until === "2026-11-25 00:00:00" &&
        eddieShort.delay_count === 1 &&
        Number(eddieShort.n) === 1 &&
        kenExpired?.suspended_until === PAST &&
        kenExpired.delay_count === 4,
      JSON.stringify({ firstShorten, jason: jasonShort, sam: samShort, eddie: eddieShort, ken: kenExpired })
    );
    const secondShorten = slaMod.applyPause3MonthlyOnce(ruleNow);
    check(
      "7 日改 3 日的標記只跑一次",
      secondShorten.applied === false &&
        secondShorten.shortened === 0 &&
        secondShorten.ended === 0 &&
        slaRow(idOf("jason"))?.suspended_until === "2026-11-25 00:00:00" &&
        slaRow(idOf("jason"))?.delay_count === 2
    );

    const caughtUp = addComment(idOf("wing"), "2026-11-20 02:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-11-20 02:00:00', '2026-11-20 02:00:00', '2026-11-20 04:00:00', 7200)`
      )
      .run(caughtUp);
    const notYet = addComment(idOf("wing"), "2026-11-23 05:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-11-23 05:00:00', '2026-11-23 05:00:00', '2026-11-23 07:00:00', 7200)`
      )
      .run(notYet);
    const doneLate = addComment(idOf("wing"), "2026-11-20 03:00:00");
    appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(doneLate);
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-11-20 03:00:00', '2026-11-20 03:00:00', '2026-11-20 05:00:00', 7200)`
      )
      .run(doneLate);
    const wingBeforeGoLive = stateOf(idOf("wing")).delay_count;
    const goLiveScan = slaMod.scanReplySla(ruleNow);
    const restarted = computeReplyDeadline(parseStoredTimestamp("2026-11-20 02:00:00", "utc") as Date, ruleNow);
    const caughtRow = opening(caughtUp);
    check(
      "規則上線第一次檢查唔會把已到期未覆個案補記逾時，已完成亦唔計",
      goLiveScan.delays === 0 &&
        caughtRow?.delay_recorded_at == null &&
        caughtRow?.count_start_at === formatUtcTimestamp(restarted.countStart) &&
        caughtRow?.due_at === formatUtcTimestamp(restarted.due) &&
        opening(notYet)?.due_at === "2026-11-23 07:00:00" &&
        opening(notYet)?.delay_recorded_at == null &&
        opening(doneLate)?.delay_recorded_at == null &&
        stateOf(idOf("wing")).delay_count === wingBeforeGoLive &&
        noticeBodies(caughtUp).length === 0 &&
        (
          appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events WHERE comment_id = ?`).get(caughtUp) as {
            n: number;
          }
        ).n === 0 &&
        (
          appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events WHERE comment_id = ?`).get(doneLate) as {
            n: number;
          }
        ).n === 0,
      JSON.stringify({ goLiveScan, caught: caughtRow, notYet: opening(notYet), done: opening(doneLate) })
    );
    const heldGoLiveDue = opening(caughtUp)?.due_at;
    slaMod.scanReplySla(parseStoredTimestamp("2026-11-23 04:30:00", "utc") as Date);
    check(
      "上線重計之後再檢查，未到新期限就唔會再推前，亦未補記逾時",
      opening(caughtUp)?.due_at === heldGoLiveDue && opening(caughtUp)?.delay_recorded_at == null
    );

    appDb
      .prepare(
        `UPDATE reply_sla
         SET due_at = '2999-01-01 00:00:00'
         WHERE met_at IS NULL AND delay_recorded_at IS NULL AND skipped_at IS NULL`
      )
      .run();
    appDb.prepare(`DELETE FROM staff_reply_sla_events`).run();
    const novemberEvent = "2026-11-20 04:00:00";
    const stillNovember = "2026-11-30 15:59:59";
    const decemberStart = "2026-11-30 16:00:00";
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla_events (staff_id, comment_id, reply_sla_id, recorded_at)
         VALUES (?, ?, NULL, ?)`
      )
      .run(idOf("wing"), caughtUp, novemberEvent);
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla_events (staff_id, comment_id, reply_sla_id, recorded_at)
         VALUES (?, ?, NULL, ?)`
      )
      .run(idOf("eddie"), notYet, stillNovember);
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla_events (staff_id, comment_id, reply_sla_id, recorded_at)
         VALUES (?, ?, NULL, ?)`
      )
      .run(idOf("wing"), notYet, decemberStart);
    const monthBefore = (
      appDb.prepare(`SELECT open_month FROM staff_reply_sla_month WHERE id = 1`).get() as { open_month: string }
    ).open_month;
    setFullSuspension(idOf("sam"), "2026-11-28 00:00:00", "2026-12-05 00:00:00", 2, 1);
    const decNow = atHkt("2026-12-01 00:00:00");
    const decReset = slaMod.scanReplySla(decNow);
    const samAfterMonth = slaRow(idOf("sam"));
    const monthAfter = (
      appDb.prepare(`SELECT open_month, report_from_month FROM staff_reply_sla_month WHERE id = 1`).get() as {
        open_month: string;
        report_from_month: string;
      }
    );
    check(
      "香港時間 12 月 1 日 00:00 先歸零進行中次數，進行中的暫停繼續，上線月份唔會被改寫",
      monthBefore === "2026-11" &&
        decReset.delays === 0 &&
        samAfterMonth?.delay_count === 0 &&
        samAfterMonth.suspended_until === "2026-12-05 00:00:00" &&
        monthAfter.open_month === "2026-12" &&
        monthAfter.report_from_month === "2026-11",
      JSON.stringify({ monthBefore, decReset, sam: samAfterMonth, monthAfter })
    );
    const justBefore = slaMod.scanReplySla(atHkt("2026-11-30 23:59:59"));
    check(
      "時鐘倒退返 11 月唔會再歸零，亦唔會把月份倒退",
      justBefore.delays === 0 &&
        (
          appDb.prepare(`SELECT open_month FROM staff_reply_sla_month WHERE id = 1`).get() as { open_month: string }
        ).open_month === "2026-12" &&
        slaRow(idOf("sam"))?.delay_count === 0 &&
        slaRow(idOf("sam"))?.suspended_until === "2026-12-05 00:00:00"
    );
    const decLate = addComment(idOf("jason"), "2026-11-30 02:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-11-30 02:00:00', '2026-11-30 02:00:00', '2026-11-30 04:00:00', 7200)`
      )
      .run(decLate);
    const decLateScan = slaMod.scanReplySla(decNow);
    const decReport = slaMod.lateReplyMonthReport("2026-12", decNow);
    const novReport = slaMod.lateReplyMonthReport("2026-11", decNow);
    const countOf = (report: typeof decReport, username: string) =>
      report.rows.find((row) => row.username === username)?.lateCount;
    check(
      "12 月 1 日先記低的逾時只計入 12 月，11 月的事件唔會混入，冇逾時的同事係 0",
      decLateScan.delays === 1 &&
        opening(decLate)?.delay_recorded_at === formatUtcTimestamp(decNow) &&
        slaRow(idOf("jason"))?.delay_count === 1 &&
        decReport.finalized === false &&
        decReport.month === "2026-12" &&
        countOf(decReport, "jason") === 1 &&
        countOf(decReport, "wing") === 1 &&
        countOf(decReport, "eddie") === 0 &&
        countOf(decReport, "tony") === 0 &&
        novReport.finalized === true &&
        countOf(novReport, "wing") === 1 &&
        countOf(novReport, "eddie") === 1 &&
        countOf(novReport, "jason") === 0 &&
        decReport.rows.length === novReport.rows.length &&
        decReport.rows.every((row) => novReport.rows.some((other) => other.username === row.username)) &&
        decReport.months.join(",") === "2026-11,2026-12",
      JSON.stringify({
        dec: decReport.rows.map((row) => [row.username, row.lateCount]),
        nov: novReport.rows.map((row) => [row.username, row.lateCount]),
      })
    );
    const earlyDecember = slaMod.lateReplyMonthReport("2026-10", decNow);
    check("上線前的月份唔會出現喺月報", earlyDecember.month === "2026-12" && !earlyDecember.months.includes("2026-10"));

    const duringPauseAt = parseStoredTimestamp("2026-12-02 04:00:00", "utc") as Date;
    const duringLate = addComment(idOf("sam"), "2026-12-02 01:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-02 01:00:00', '2026-12-02 01:00:00', '2026-12-02 03:00:00', 7200)`
      )
      .run(duringLate);
    slaMod.scanReplySla(duringPauseAt);
    check(
      "換月之後暫停仍然生效，期間的新逾時會計入，但未夠 3 次唔會再開暫停",
      slaRow(idOf("sam"))?.delay_count === 1 && slaRow(idOf("sam"))?.suspended_until === "2026-12-05 00:00:00"
    );
    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run("2026-12-02 04:00:00", idOf("sam"));
    slaMod.scanReplySla(parseStoredTimestamp("2026-12-02 04:01:00", "utc") as Date);
    check(
      "暫停完結後進行中次數歸零，換月之前的次數唔會返嚟",
      slaRow(idOf("sam"))?.suspended_until == null && slaRow(idOf("sam"))?.delay_count === 0
    );

    const doneAgain = addComment(idOf("eddie"), "2026-12-02 01:00:00");
    appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(doneAgain);
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-02 01:00:00', '2026-12-02 01:00:00', '2026-12-02 02:00:00', 7200)`
      )
      .run(doneAgain);
    const eventsBeforeDone = (
      appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events`).get() as { n: number }
    ).n;
    slaMod.scanReplySla(parseStoredTimestamp("2026-12-02 05:00:00", "utc") as Date);
    check(
      "已完成的對話到期唔會寫入月報，亦唔加逾時次數",
      opening(doneAgain)?.delay_recorded_at == null &&
        (
          appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events WHERE comment_id = ?`).get(doneAgain) as {
            n: number;
          }
        ).n === 0 &&
        (appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events`).get() as { n: number }).n === eventsBeforeDone &&
        slaRow(idOf("eddie"))?.delay_count === 0
    );

    const eventCount = (staffId: number) =>
      (
        appDb.prepare(`SELECT COUNT(*) AS n FROM staff_reply_sla_events WHERE staff_id = ?`).get(staffId) as {
          n: number;
        }
      ).n;
    const eddieEventsBefore = eventCount(idOf("eddie"));
    const kenEventsBefore = eventCount(idOf("ken"));
    const wingEventsBefore = eventCount(idOf("wing"));
    const eddieSlaBefore = slaRow(idOf("eddie"));
    const kenSlaBefore = slaRow(idOf("ken"));
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (?, 2, '2026-12-01 00:00:00', '2999-01-01 00:00:00', 3, '2026-12-01 00:00:00')
         ON CONFLICT(staff_id) DO UPDATE SET
           delay_count = 2,
           suspended_from = '2026-12-01 00:00:00',
           suspended_until = '2999-01-01 00:00:00',
           suspensions_started = 3,
           updated_at = '2026-12-01 00:00:00'`
      )
      .run(idOf("benjamin"));
    const benLate = addComment(idOf("benjamin"), "2026-11-01 02:00:00");
    appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(benLate);
    const benLateSla = appDb
      .prepare(
        `INSERT INTO reply_sla (
           comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds, delay_staff_id, delay_recorded_at
         ) VALUES (?, NULL, '2026-11-01 02:00:00', '2026-11-01 02:00:00', '2026-11-01 04:00:00', 7200, ?, '2026-11-20 04:00:00')`
      )
      .run(benLate, idOf("benjamin"));
    const benOpen = addComment(idOf("benjamin"), "2026-12-01 02:00:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-01 02:00:00', '2026-12-01 02:00:00', '2026-12-01 04:00:00', 7200)`
      )
      .run(benOpen);
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla_events (staff_id, comment_id, reply_sla_id, recorded_at)
         VALUES (?, ?, ?, '2026-11-20 04:00:00'), (?, ?, NULL, '2026-11-30 16:00:00')`
      )
      .run(idOf("benjamin"), benLate, Number(benLateSla.lastInsertRowid), idOf("benjamin"), benOpen);
    const benAssigneeBefore = (
      appDb.prepare(`SELECT assignee_staff_id, status FROM comments WHERE id = ?`).get(benOpen) as {
        assignee_staff_id: number;
        status: string;
      }
    );
    const benDoneBefore = (
      appDb.prepare(`SELECT assignee_staff_id, status FROM comments WHERE id = ?`).get(benLate) as {
        assignee_staff_id: number;
        status: string;
      }
    );
    const clearAt = parseStoredTimestamp("2026-12-06 02:00:00", "utc") as Date;
    const cleared = slaMod.resetBenjaminReplySlaOnce(clearAt);
    const benCleared = slaRow(idOf("benjamin"));
    const novAfterClear = slaMod.lateReplyMonthReport("2026-11", clearAt);
    const decAfterClear = slaMod.lateReplyMonthReport("2026-12", clearAt);
    const countOfName = (report: typeof novAfterClear, username: string) =>
      report.rows.find((row) => row.username === username)?.lateCount;
    check(
      "Benjamin 的逾時次數、暫停同月報事件一次過清走，其他同事唔會郁，已派對話唔改",
      slaMod.BENJAMIN_SLA_RESET_ONCE_KEY === "staff_reply_sla_clear_benjamin_20261206" &&
        slaMod.BENJAMIN_SLA_REBASELINE_ONCE_KEY === "staff_reply_sla_rebaseline_benjamin_20261206" &&
        cleared.applied === true &&
        cleared.staff === 1 &&
        benCleared?.delay_count === 0 &&
        benCleared.suspended_until == null &&
        Number(benCleared.n) === 0 &&
        eventCount(idOf("benjamin")) === 0 &&
        eventCount(idOf("eddie")) === eddieEventsBefore &&
        eventCount(idOf("ken")) === kenEventsBefore &&
        eventCount(idOf("wing")) === wingEventsBefore &&
        slaRow(idOf("eddie"))?.delay_count === eddieSlaBefore?.delay_count &&
        slaRow(idOf("eddie"))?.suspended_until === eddieSlaBefore?.suspended_until &&
        Number(slaRow(idOf("eddie"))?.n) === Number(eddieSlaBefore?.n) &&
        slaRow(idOf("ken"))?.delay_count === kenSlaBefore?.delay_count &&
        slaRow(idOf("ken"))?.suspended_until === kenSlaBefore?.suspended_until &&
        countOfName(novAfterClear, "benjamin") === 0 &&
        countOfName(decAfterClear, "benjamin") === 0 &&
        countOfName(novAfterClear, "eddie") === countOfName(slaMod.lateReplyMonthReport("2026-11", clearAt), "eddie") &&
        benAssigneeBefore.assignee_staff_id === idOf("benjamin") &&
        benAssigneeBefore.status === "open" &&
        benDoneBefore.status === "done" &&
        benDoneBefore.assignee_staff_id === idOf("benjamin") &&
        opening(benLate)?.delay_recorded_at === "2026-11-20 04:00:00" &&
        (appDb.prepare(`SELECT is_admin FROM staff WHERE username = 'benjamin'`).get() as { is_admin: number }).is_admin === 1,
      JSON.stringify({ cleared, ben: benCleared, eddie: slaRow(idOf("eddie")), ken: slaRow(idOf("ken")) })
    );
    appDb
      .prepare(`UPDATE staff_reply_sla SET delay_count = 4, suspended_until = '2999-02-01 00:00:00' WHERE staff_id = ?`)
      .run(idOf("benjamin"));
    const secondClear = slaMod.resetBenjaminReplySlaOnce(clearAt);
    check(
      "Benjamin 的歸零只跑一次，之後新的次數同暫停唔會被再清走",
      secondClear.applied === false &&
        secondClear.staff === 0 &&
        slaRow(idOf("benjamin"))?.delay_count === 4 &&
        slaRow(idOf("benjamin"))?.suspended_until === "2999-02-01 00:00:00"
    );
    appDb
      .prepare(
        `UPDATE staff_reply_sla
         SET delay_count = 0, suspended_from = NULL, suspended_until = NULL, suspensions_started = 0
         WHERE staff_id = ?`
      )
      .run(idOf("benjamin"));
    appDb
      .prepare(
        `UPDATE reply_sla
         SET due_at = '2999-01-01 00:00:00'
         WHERE met_at IS NULL AND delay_recorded_at IS NULL AND skipped_at IS NULL AND comment_id != ?`
      )
      .run(benOpen);
    const rebaseScan = slaMod.scanReplySla(clearAt);
    const restartedBen = computeReplyDeadline(parseStoredTimestamp("2026-12-01 02:00:00", "utc") as Date, clearAt);
    const restartedBenDue = formatUtcTimestamp(restartedBen.due);
    check(
      "歸零之後第一次檢查重計 Benjamin 未覆個案，唔即時逾時，已記低的逾時唔重開",
      rebaseScan.delays === 0 &&
        opening(benOpen)?.delay_recorded_at == null &&
        opening(benOpen)?.due_at === restartedBenDue &&
        opening(benLate)?.delay_recorded_at === "2026-11-20 04:00:00" &&
        opening(benLate)?.due_at === "2026-11-01 04:00:00" &&
        eventCount(idOf("benjamin")) === 0 &&
        slaRow(idOf("benjamin"))?.delay_count === 0 &&
        slaRow(idOf("benjamin"))?.suspended_until == null &&
        (
          appDb.prepare(`SELECT status, assignee_staff_id FROM comments WHERE id = ?`).get(benLate) as {
            status: string;
            assignee_staff_id: number;
          }
        ).status === "done" &&
        eventCount(idOf("eddie")) === eddieEventsBefore &&
        eventCount(idOf("ken")) === kenEventsBefore,
      JSON.stringify({ rebaseScan, open: opening(benOpen), late: opening(benLate), ben: slaRow(idOf("benjamin")) })
    );
    const heldBenDue = opening(benOpen)?.due_at;
    slaMod.scanReplySla(parseStoredTimestamp("2026-12-06 02:30:00", "utc") as Date);
    check(
      "Benjamin 重計之後、新期限未到之前再檢查，期限唔會再推前，亦未逾時",
      opening(benOpen)?.due_at === heldBenDue &&
        opening(benOpen)?.delay_recorded_at == null &&
        slaRow(idOf("benjamin"))?.delay_count === 0 &&
        eventCount(idOf("benjamin")) === 0 &&
        (
          appDb.prepare(`SELECT 1 AS ok FROM app_boot_once WHERE key = ?`).get(slaMod.BENJAMIN_SLA_REBASELINE_ONCE_KEY) as
            | { ok: number }
            | undefined
        ) != null
    );

    const wingLiftAt = parseStoredTimestamp("2026-12-23 04:44:00", "utc") as Date;
    const wingPauseUntil = "2026-12-26 03:59:40";
    const wingSlaFull = () =>
      appDb
        .prepare(
          `SELECT delay_count, suspended_from, suspended_until, suspensions_started AS n
           FROM staff_reply_sla WHERE staff_id = ?`
        )
        .get(idOf("wing")) as {
        delay_count: number;
        suspended_from: string | null;
        suspended_until: string | null;
        n: number;
      };
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (?, 1, '2026-12-23 03:59:40', ?, 2, '2026-12-23 03:59:40')
         ON CONFLICT(staff_id) DO UPDATE SET
           delay_count = 1,
           suspended_from = '2026-12-23 03:59:40',
           suspended_until = excluded.suspended_until,
           suspensions_started = 2,
           updated_at = '2026-12-23 03:59:40'`
      )
      .run(idOf("wing"), wingPauseUntil);
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (?, 1, '2026-12-20 00:00:00', '2999-01-01 00:00:00', 1, '2026-12-20 00:00:00')
         ON CONFLICT(staff_id) DO UPDATE SET
           delay_count = 1,
           suspended_from = '2026-12-20 00:00:00',
           suspended_until = '2999-01-01 00:00:00',
           suspensions_started = 1,
           updated_at = '2026-12-20 00:00:00'`
      )
      .run(idOf("eddie"));
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (?, 2, NULL, NULL, 2, '2026-12-20 00:00:00')
         ON CONFLICT(staff_id) DO UPDATE SET
           delay_count = 2,
           suspended_from = NULL,
           suspended_until = NULL,
           suspensions_started = 2,
           updated_at = '2026-12-20 00:00:00'`
      )
      .run(idOf("ken"));
    const wingHeldOpen = addComment(idOf("wing"), "2026-12-22 02:00:00");
    const wingHeldDone = addComment(idOf("wing"), "2026-12-21 02:00:00");
    appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(wingHeldDone);
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-22 02:00:00', '2026-12-22 02:00:00', '2999-01-01 00:00:00', 7200)`
      )
      .run(wingHeldOpen);
    const wingMonthEventsBefore = eventCount(idOf("wing"));
    for (let i = 0; i < 6; i += 1) {
      const eventComment = addComment(idOf("wing"), "2026-12-10 02:00:00");
      appDb.prepare(`UPDATE comments SET status = 'done' WHERE id = ?`).run(eventComment);
      appDb
        .prepare(
          `INSERT INTO staff_reply_sla_events (staff_id, comment_id, reply_sla_id, recorded_at)
           VALUES (?, ?, NULL, ?)`
        )
        .run(idOf("wing"), eventComment, `2026-12-1${i} 04:00:00`);
    }
    const eddieEventsHeld = eventCount(idOf("eddie"));
    const kenEventsHeld = eventCount(idOf("ken"));
    const eddieSlaHeld = slaRow(idOf("eddie"));
    const kenSlaHeld = slaRow(idOf("ken"));
    const jasonSlaHeld = slaRow(idOf("jason"));
    const wingOpenAssigneeBefore = (
      appDb.prepare(`SELECT assignee_staff_id, status FROM comments WHERE id = ?`).get(wingHeldOpen) as {
        assignee_staff_id: number;
        status: string;
      }
    );
    setCursor(idOf("eddie"), "eddie");
    appDb
      .prepare(
        `INSERT INTO cs360_assign_state (id, last_staff_id, last_username, version)
         VALUES (1, ?, 'eddie', 0)
         ON CONFLICT(id) DO UPDATE SET
           last_staff_id = excluded.last_staff_id,
           last_username = excluded.last_username,
           version = 0`
      )
      .run(idOf("eddie"));
    const skippedWhilePaused = assignMod.pickNextAutoAssignStaffId(wingLiftAt);
    appDb
      .prepare(
        `INSERT INTO cs360_assign_state (id, last_staff_id, last_username, version)
         VALUES (1, ?, 'eddie', 0)
         ON CONFLICT(id) DO UPDATE SET
           last_staff_id = excluded.last_staff_id,
           last_username = excluded.last_username,
           version = 0`
      )
      .run(idOf("eddie"));
    const csSkippedWhilePaused = sourceAssignMod.pick360CsPairStaffId(wingLiftAt);
    check(
      "Wing 暫停未到期時，公司線同新的 360 CS 都跳過佢",
      skippedWhilePaused !== idOf("wing") && csSkippedWhilePaused !== idOf("wing"),
      JSON.stringify({ skippedWhilePaused, csSkippedWhilePaused })
    );
    const lifted = slaMod.liftWingReplySlaSuspensionOnce(wingLiftAt);
    const wingLifted = wingSlaFull();
    const decAfterLift = slaMod.lateReplyMonthReport("2026-12", wingLiftAt);
    setCursor(idOf("eddie"), "eddie");
    const companyAfterLift = assignMod.pickNextAutoAssignStaffId(wingLiftAt);
    appDb
      .prepare(
        `INSERT INTO cs360_assign_state (id, last_staff_id, last_username, version)
         VALUES (1, ?, 'eddie', 0)
         ON CONFLICT(id) DO UPDATE SET
           last_staff_id = excluded.last_staff_id,
           last_username = excluded.last_username,
           version = 0`
      )
      .run(idOf("eddie"));
    const csAfterLift = sourceAssignMod.pick360CsPairStaffId(wingLiftAt);
    check(
      "Wing 的暫停一次過解除，進行中次數同月報事件保留，其他同事同已派對話唔改",
      slaMod.WING_SLA_LIFT_ONCE_KEY === "staff_reply_sla_lift_wing_20261223" &&
        lifted.applied === true &&
        lifted.staff === 1 &&
        wingLifted.delay_count === 1 &&
        wingLifted.suspended_from == null &&
        wingLifted.suspended_until == null &&
        Number(wingLifted.n) === 2 &&
        eventCount(idOf("wing")) === wingMonthEventsBefore + 6 &&
        (countOfName(decAfterLift, "wing") ?? 0) >= 6 &&
        eventCount(idOf("eddie")) === eddieEventsHeld &&
        eventCount(idOf("ken")) === kenEventsHeld &&
        slaRow(idOf("eddie"))?.delay_count === eddieSlaHeld?.delay_count &&
        slaRow(idOf("eddie"))?.suspended_until === eddieSlaHeld?.suspended_until &&
        Number(slaRow(idOf("eddie"))?.n) === Number(eddieSlaHeld?.n) &&
        slaRow(idOf("ken"))?.delay_count === kenSlaHeld?.delay_count &&
        slaRow(idOf("ken"))?.suspended_until === kenSlaHeld?.suspended_until &&
        Number(slaRow(idOf("ken"))?.n) === Number(kenSlaHeld?.n) &&
        slaRow(idOf("jason"))?.delay_count === jasonSlaHeld?.delay_count &&
        slaRow(idOf("jason"))?.suspended_until === jasonSlaHeld?.suspended_until &&
        wingOpenAssigneeBefore.assignee_staff_id === idOf("wing") &&
        wingOpenAssigneeBefore.status === "open" &&
        (
          appDb.prepare(`SELECT assignee_staff_id, status FROM comments WHERE id = ?`).get(wingHeldOpen) as {
            assignee_staff_id: number;
            status: string;
          }
        ).assignee_staff_id === idOf("wing") &&
        (
          appDb.prepare(`SELECT status FROM comments WHERE id = ?`).get(wingHeldDone) as { status: string }
        ).status === "done" &&
        companyAfterLift === idOf("wing") &&
        csAfterLift === idOf("wing") &&
        assignMod.isAutoAssignExcluded("tony") &&
        assignMod.isAutoAssignExcluded("benjamin") &&
        assignMod.isAutoAssignExcluded("vivian") &&
        assignMod.isAutoAssignExcluded("raymond") &&
        assignMod.isAutoAssignExcluded("jason"),
      JSON.stringify({
        lifted,
        wing: wingLifted,
        eddie: slaRow(idOf("eddie")),
        ken: slaRow(idOf("ken")),
        companyAfterLift,
        csAfterLift,
        wingMonth: countOfName(decAfterLift, "wing"),
      })
    );
    appDb
      .prepare(
        `UPDATE reply_sla
         SET due_at = '2999-01-01 00:00:00'
         WHERE met_at IS NULL AND delay_recorded_at IS NULL AND skipped_at IS NULL`
      )
      .run();
    const scanAfterLift = slaMod.scanReplySla(wingLiftAt);
    check(
      "解除之後檢查器唔會把 Wing 保留低的進行中次數歸零",
      wingSlaFull().delay_count === 1 &&
        wingSlaFull().suspended_until == null &&
        eventCount(idOf("wing")) === wingMonthEventsBefore + 6,
      JSON.stringify({ scanAfterLift, wing: wingSlaFull() })
    );
    appDb
      .prepare(
        `UPDATE staff_reply_sla
         SET delay_count = 1, suspended_from = '2026-12-24 00:00:00', suspended_until = '2999-02-01 00:00:00'
         WHERE staff_id = ?`
      )
      .run(idOf("wing"));
    const secondLift = slaMod.liftWingReplySlaSuspensionOnce(wingLiftAt);
    check(
      "Wing 的暫停解除只跑一次，之後新的暫停唔會被重啟再清走",
      secondLift.applied === false &&
        secondLift.staff === 0 &&
        wingSlaFull().delay_count === 1 &&
        wingSlaFull().suspended_until === "2999-02-01 00:00:00"
    );
    appDb
      .prepare(
        `UPDATE staff_reply_sla
         SET delay_count = 1, suspended_from = NULL, suspended_until = NULL
         WHERE staff_id = ?`
      )
      .run(idOf("wing"));
    appDb
      .prepare(
        `UPDATE reply_sla
         SET due_at = '2999-01-01 00:00:00'
         WHERE met_at IS NULL AND delay_recorded_at IS NULL AND skipped_at IS NULL`
      )
      .run();
    const laterLateA = addComment(idOf("wing"), "2026-12-23 02:00:00");
    const laterLateB = addComment(idOf("wing"), "2026-12-23 02:10:00");
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-23 02:00:00', '2026-12-23 02:00:00', '2026-12-23 04:00:00', 7200)`
      )
      .run(laterLateA);
    appDb
      .prepare(
        `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
         VALUES (?, NULL, '2026-12-23 02:10:00', '2026-12-23 02:10:00', '2026-12-23 04:10:00', 7200)`
      )
      .run(laterLateB);
    const laterScanAt = parseStoredTimestamp("2026-12-23 05:00:00", "utc") as Date;
    const laterScan = slaMod.scanReplySla(laterScanAt);
    const laterUntil = formatUtcTimestamp(new Date(laterScanAt.getTime() + REPLY_SLA_SUSPEND_MS));
    const wingAfterLater = wingSlaFull();
    check(
      "恢復之後新的逾時仍然計入，保留的 1 次加兩次就再暫停 3 日，次數歸零",
      laterScan.delays === 2 &&
        opening(laterLateA)?.delay_recorded_at === formatUtcTimestamp(laterScanAt) &&
        opening(laterLateB)?.delay_recorded_at === formatUtcTimestamp(laterScanAt) &&
        wingAfterLater.delay_count === 0 &&
        wingAfterLater.suspended_until === laterUntil &&
        Number(wingAfterLater.n) === 3 &&
        eventCount(idOf("wing")) === wingMonthEventsBefore + 8 &&
        slaRow(idOf("eddie"))?.delay_count === eddieSlaHeld?.delay_count &&
        slaRow(idOf("eddie"))?.suspended_until === eddieSlaHeld?.suspended_until &&
        slaRow(idOf("ken"))?.delay_count === kenSlaHeld?.delay_count &&
        slaRow(idOf("ken"))?.suspended_until === kenSlaHeld?.suspended_until,
      JSON.stringify({ laterScan, wing: wingAfterLater, laterUntil })
    );
    const thirdLift = slaMod.liftWingReplySlaSuspensionOnce(laterScanAt);
    check(
      "之後再暫停都唔會被一次過標記解除",
      thirdLift.applied === false && wingSlaFull().suspended_until === laterUntil && wingSlaFull().delay_count === 0
    );

    const wingReport = await fetch(`${base}/staff/late-report`, { headers: { cookie: wingCookie } });
    const wingReportHtml = await wingReport.text();
    const liveReport = slaMod.lateReplyMonthReport(null, new Date());
    const [liveYear, liveMonth] = liveReport.month.split("-");
    const liveLabel = `${liveYear}年${Number(liveMonth)}月`;
    const tonyReport = await fetch(`${base}/staff/late-report?month=${liveReport.month}`, {
      headers: { cookie: tonyCookie },
    });
    const tonyReportHtml = await tonyReport.text();
    const eddieCookie = await login("eddie");
    const eddieReport = await fetch(`${base}/staff/late-report?month=${liveReport.month}`, {
      headers: { cookie: eddieCookie },
    });
    const eddieReportHtml = await eddieReport.text();
    const wingCount = liveReport.rows.find((row) => row.username === "wing")?.lateCount ?? -1;
    check(
      "逾時月報只限管理員，同事睇唔到其他人的次數",
      wingReport.status === 403 &&
        wingReportHtml.includes("逾時月報只限管理員查看") &&
        !wingReportHtml.includes("<th>該月逾時次數</th>") &&
        tonyReport.status === 200 &&
        tonyReportHtml.includes("該月逾時次數") &&
        tonyReportHtml.includes("不會補回舊數") &&
        tonyReportHtml.includes(liveLabel) &&
        tonyReportHtml.includes("Wing Cheng") &&
        tonyReportHtml.includes("Eddie Lau") &&
        tonyReportHtml.includes("Ken Kan") &&
        tonyReportHtml.includes(`>${wingCount}</td>`) &&
        (liveReport.finalized ? tonyReportHtml.includes("已結算") : tonyReportHtml.includes("進行中")) &&
        eddieReport.status === 200 &&
        eddieReportHtml.includes("Jason Cheng") &&
        !eddieReportHtml.includes("逾時月報只限管理員查看"),
      `wing=${wingReport.status} tony=${tonyReport.status} eddie=${eddieReport.status} month=${liveReport.month} count=${wingCount}`
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      appDb.close();
    } catch {
      // 檔案清理失敗唔影響斷言。
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  clockCases();
  await dbCases();
  if (failures.length) {
    console.error(`\n${failures.length} 項失敗`);
    return 1;
  }
  console.log("\n回覆時限通過");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
