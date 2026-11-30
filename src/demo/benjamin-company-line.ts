/**
 * Benjamin 由 2026-12-01 00:00:00 Asia/Hong_Kong 起加入公司線輪流。
 * 用臨時 SQLite。牆鐘過咗截止都要用顯式時間，唔好靠「而家」。
 *
 * 正式庫形狀（staff-visibility 同一套 id）：Eddie 1、Wing 2、Jason 3、Tony 4、
 * Benjamin 14、Vivian 23、Ken 24、Raymond 25。
 * 其餘同事按 staff.id，所以 Benjamin 排喺 Jason 之後、Ken 之前。唔改 Eddie → Wing → Jason → Ken 的相對次序。
 */
import fs from "fs";
import os from "os";
import path from "path";
import type Database from "better-sqlite3";
import { COMPANY_WHATSAPP_PHONE } from "../config";
import { REPLY_SLA_STRIKES, REPLY_SLA_SUSPEND_DAYS, REPLY_SLA_SUSPEND_MS } from "../reply-sla-config";
import { formatUtcTimestamp } from "../services/reply-sla-clock";

const failures: string[] = [];

function check(name: string, cond: boolean, detail?: string): void {
  if (!cond) {
    const line = detail ? `${name} — ${detail}` : name;
    failures.push(line);
    console.error(`FAIL ${line}`);
    return;
  }
  console.log(`OK   ${name}`);
}

function resetCursor(appDb: Database.Database): void {
  appDb.prepare(`DELETE FROM auto_assign_state`).run();
}

function cycle(
  appDb: Database.Database,
  assign: typeof import("../services/assign"),
  now: Date,
  count: number
): string[] {
  resetCursor(appDb);
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = assign.pickNextAutoAssignStaffId(now);
    if (id == null) {
      names.push("none");
      continue;
    }
    const row = appDb.prepare(`SELECT username FROM staff WHERE id = ?`).get(id) as { username: string } | undefined;
    names.push(row?.username ?? "missing");
  }
  return names;
}

function roleOf(appDb: Database.Database, username: string): { is_admin: number; active: number } {
  return appDb.prepare(`SELECT is_admin, active FROM staff WHERE username = ?`).get(username) as {
    is_admin: number;
    active: number;
  };
}

function slaOf(
  appDb: Database.Database,
  username: string
): { delay_count: number; suspended_until: string | null; n: number } | undefined {
  return appDb
    .prepare(
      `SELECT sla.delay_count AS delay_count, sla.suspended_until AS suspended_until, sla.suspensions_started AS n
       FROM staff_reply_sla sla JOIN staff s ON s.id = sla.staff_id WHERE s.username = ?`
    )
    .get(username) as { delay_count: number; suspended_until: string | null; n: number } | undefined;
}

function insertDue(appDb: Database.Database, staffId: number, externalId: string, dueAt: string): void {
  const comment = appDb
    .prepare(
      `INSERT INTO comments (
         source, external_id, author_name, body, status, assignee_staff_id, intake_kind, created_at, updated_at
       ) VALUES ('28car', ?, '客', '逾時', 'open', ?, 'site_comment', '2026-11-30 08:00:00', '2026-11-30 08:00:00')`
    )
    .run(externalId, staffId);
  appDb
    .prepare(
      `INSERT INTO reply_sla (comment_id, inbound_reply_id, inbound_at, count_start_at, due_at, limit_seconds)
       VALUES (?, NULL, '2026-11-30 08:00:00', '2026-11-30 08:00:00', ?, 7200)`
    )
    .run(Number(comment.lastInsertRowid), dueAt);
}

async function main(): Promise<number> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glorious-benjamin-line-"));
  const dbFile = path.join(tmp, "inbox.db");
  let appDb: Database.Database | undefined;

  try {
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
    const assign = require("../services/assign") as typeof import("../services/assign");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sla = require("../services/reply-sla") as typeof import("../services/reply-sla");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wa = require("../services/whatsapp") as typeof import("../services/whatsapp");
    assign.setAutoAssignClock(null);
    sla.setReplySlaPush(() => {});
    appDb = dbMod.db;

    const before = assign.autoAssignNow(-1);
    const at = assign.autoAssignNow(0);
    const after = assign.autoAssignNow(1000);
    check(
      "開始時間係 2026-12-01 00:00 香港時間",
      assign.benjaminCompanyLineStart().toISOString() === "2026-11-30T16:00:00.000Z" &&
        before.getTime() === at.getTime() - 1 &&
        at.toISOString() === "2026-11-30T16:00:00.000Z"
    );
    check(
      "優先名單仍然只係 Eddie、Wing、Jason",
      assign.AUTO_ASSIGN_PRIORITY_USERNAMES.join(",") === "eddie,wing,jason" &&
        assign.AUTO_ASSIGN_EXCLUDED_USERNAMES.join(",") === "tony,vivian,raymond"
    );

    const insertStaff = appDb.prepare(
      `INSERT INTO staff (id, username, display_name, password_hash, is_admin, active) VALUES (?, ?, ?, 'x', ?, 1)`
    );
    const roster: Array<[number, string, string, number]> = [
      [1, "eddie", "Eddie Lau", 1],
      [2, "wing", "Wing Cheng", 0],
      [3, "jason", "Jason Cheng", 0],
      [4, "tony", "Tony Chan", 1],
      [40, "benjamin", "Benjamin", 1],
      [23, "vivian", "Vivian", 1],
      [24, "ken", "Ken Kan", 0],
      [25, "raymond", "Raymond Chan", 1],
    ];
    for (const row of roster) insertStaff.run(...row);

    check(
      "Benjamin 的 id 如果晚過 Ken，截止後就排喺 Ken 後面，唔會調亂前四位",
      cycle(appDb, assign, after, 6).join(",") === "eddie,wing,jason,ken,benjamin,eddie" &&
        cycle(appDb, assign, before, 5).join(",") === "eddie,wing,jason,ken,eddie"
    );

    appDb.prepare(`DELETE FROM staff WHERE username = 'benjamin'`).run();
    insertStaff.run(14, "benjamin", "Benjamin", 1);
    check("正式庫形狀：Benjamin 係 id 14 的管理員", roleOf(appDb, "benjamin").is_admin === 1 && roleOf(appDb, "benjamin").active === 1);

    const adminBefore = {
      benjamin: roleOf(appDb, "benjamin").is_admin,
      tony: roleOf(appDb, "tony").is_admin,
      eddie: roleOf(appDb, "eddie").is_admin,
      ken: roleOf(appDb, "ken").is_admin,
    };

    check(
      "截止前一秒 Benjamin 排除；Tony、Vivian、Raymond 一直排除；Eddie、Ken 唔排除",
      assign.isAutoAssignExcluded("benjamin", before) === true &&
        assign.isAutoAssignExcluded("Benjamin", before) === true &&
        assign.isBenjaminInCompanyLinePool(before) === false &&
        assign.isAutoAssignExcluded("tony", before) === true &&
        assign.isAutoAssignExcluded("vivian", before) === true &&
        assign.isAutoAssignExcluded("raymond", before) === true &&
        assign.isAutoAssignExcluded("Raymond", before) === true &&
        assign.isAutoAssignExcluded("eddie", before) === false &&
        assign.isAutoAssignExcluded("ken", before) === false
    );
    check(
      "正正截止同之後 Benjamin 納入輪流，其他管理員排除不變",
      assign.isAutoAssignExcluded("benjamin", at) === false &&
        assign.isAutoAssignExcluded("benjamin", after) === false &&
        assign.isBenjaminInCompanyLinePool(at) === true &&
        assign.isAutoAssignExcluded("tony", at) === true &&
        assign.isAutoAssignExcluded("vivian", after) === true &&
        assign.isAutoAssignExcluded("raymond", after) === true &&
        assign.isAutoAssignExcluded("eddie", after) === false
    );

    check(
      "截止前輪流仍係 Eddie → Wing → Jason → Ken，唔計 Eddie 手上未完成",
      (() => {
        appDb!
          .prepare(
            `INSERT INTO comments (
               source, external_id, author_name, body, status, assignee_staff_id, intake_kind
             ) VALUES ('28car', 'open-eddie', '客', '未完成', 'open', 1, 'site_comment')`
          )
          .run();
        return cycle(appDb!, assign, before, 8).join(",") === "eddie,wing,jason,ken,eddie,wing,jason,ken";
      })()
    );

    resetCursor(appDb);
    appDb
      .prepare(
        `INSERT INTO auto_assign_state (id, last_staff_id, last_username, version) VALUES (1, 14, 'benjamin', 0)`
      )
      .run();
    const afterBenCursor = assign.pickNextAutoAssignStaffId(before);
    const afterBenName = appDb.prepare(`SELECT username FROM staff WHERE id = ?`).get(afterBenCursor) as
      | { username: string }
      | undefined;
    check(
      "截止前游標停喺 Benjamin 就跳去下一個仍然符合資格的 Ken",
      afterBenName?.username === "ken",
      afterBenName?.username ?? String(afterBenCursor)
    );

    check(
      "截止一刻同之後，正式庫 id 係 Eddie → Wing → Jason → Benjamin → Ken",
      cycle(appDb, assign, at, 10).join(",") === "eddie,wing,jason,benjamin,ken,eddie,wing,jason,benjamin,ken" &&
        cycle(appDb, assign, after, 5).join(",") === "eddie,wing,jason,benjamin,ken"
    );

    const newbieId = 20;
    insertStaff.run(newbieId, "newbie", "新同事", 0);
    check(
      "新同事仍然按 staff.id 插喺 Benjamin 同 Ken 之間",
      cycle(appDb, assign, after, 6).join(",") === "eddie,wing,jason,benjamin,newbie,ken"
    );
    appDb.prepare(`UPDATE staff SET active = 0 WHERE username = 'newbie'`).run();

    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (24, 0, '2026-11-01 00:00:00', '2999-01-01 00:00:00', 1, '2026-11-01 00:00:00')`
      )
      .run();
    check(
      "Ken 暫停時，截止前跳過佢並且仍然唔派 Benjamin",
      cycle(appDb, assign, before, 4).join(",") === "eddie,wing,jason,eddie"
    );
    check(
      "Ken 暫停時，截止後 Benjamin 補上，然後返 Eddie",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,jason,benjamin,eddie"
    );
    appDb.prepare(`DELETE FROM staff_reply_sla`).run();
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (14, 0, '2026-11-01 00:00:00', '2999-01-01 00:00:00', 1, '2026-11-01 00:00:00')`
      )
      .run();
    check(
      "Benjamin 暫停未到期就跳過，Ken 照接 Jason 後面",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,jason,ken,eddie"
    );
    appDb.prepare(`UPDATE staff SET active = 0 WHERE username = 'benjamin'`).run();
    check(
      "Benjamin 停用就唔會因為過咗截止而獲派",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,jason,ken,eddie" &&
        !cycle(appDb, assign, after, 8).includes("benjamin")
    );
    appDb.prepare(`UPDATE staff SET active = 1 WHERE username = 'benjamin'`).run();
    appDb.prepare(`DELETE FROM staff_reply_sla`).run();

    wa.ensureCompanyWhatsAppLine();
    const companyNames = (stamp: Date, prefix: string, count: number): string[] => {
      assign.setAutoAssignClock(() => stamp);
      resetCursor(appDb!);
      const names: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const routed = wa.routeWhatsAppInbound({
          toPhone: COMPANY_WHATSAPP_PHONE,
          fromPhone: `8529${prefix}${String(i).padStart(4, "0")}`,
          body: "公司總機",
          externalId: `wamid.${prefix}-${i}`,
        });
        if (!routed.ok || routed.assigneeStaffId == null) {
          names.push(routed.ok ? "unassigned" : routed.error);
          continue;
        }
        const row = appDb!.prepare(`SELECT username FROM staff WHERE id = ?`).get(routed.assigneeStaffId) as
          | { username: string }
          | undefined;
        names.push(row?.username ?? "missing");
      }
      assign.setAutoAssignClock(null);
      return names;
    };
    check(
      "公司總機截止前仍係 Eddie → Wing → Jason → Ken",
      companyNames(before, "100", 5).join(",") === "eddie,wing,jason,ken,eddie"
    );
    check(
      "公司總機截止後係 Eddie → Wing → Jason → Benjamin → Ken",
      companyNames(at, "200", 5).join(",") === "eddie,wing,jason,benjamin,ken"
    );

    appDb.prepare(`DELETE FROM comment_replies`).run();
    appDb.prepare(`DELETE FROM reply_sla`).run();
    appDb.prepare(`DELETE FROM comments`).run();
    appDb.prepare(`DELETE FROM staff_reply_sla`).run();
    appDb.prepare(`DELETE FROM auto_assign_state`).run();
    appDb
      .prepare(`INSERT INTO reply_sla_epoch (id, effective_at, settlement_live_at) VALUES (1, ?, ?)`)
      .run("2026-11-01 00:00:00", "2026-11-01 00:00:00");

    const monthFirst = sla.applyMonthlyLateCountReset(before);
    const monthAgain = sla.applyMonthlyLateCountReset(before);
    check(
      "每月逾時次數仍然係第一次只記低月份，同一個香港月唔歸零",
      monthFirst.reset === false && monthFirst.finalizedMonth == null && monthAgain.reset === false
    );
    check(
      "逾時仍然係 3 次暫停 3 日",
      REPLY_SLA_STRIKES === 3 && REPLY_SLA_SUSPEND_DAYS === 3 && REPLY_SLA_SUSPEND_MS === 3 * 24 * 60 * 60 * 1000
    );

    const benjaminId = 14;
    const tonyId = 4;
    const wingId = 2;
    for (let i = 0; i < 3; i += 1) insertDue(appDb, benjaminId, `ben-before-${i}`, "2026-11-30 15:00:00");
    const beforeScan = sla.scanReplySla(before);
    const benBeforeSla = slaOf(appDb, "benjamin");
    check(
      "截止前 Benjamin 逾時 3 次只記次數，唔暫停公司輪流",
      beforeScan.delays === 3 &&
        benBeforeSla?.delay_count === 3 &&
        benBeforeSla.suspended_until == null &&
        Number(benBeforeSla.n) === 0 &&
        roleOf(appDb, "benjamin").is_admin === 1,
      JSON.stringify(benBeforeSla)
    );

    for (let i = 0; i < 3; i += 1) {
      insertDue(appDb, benjaminId, `ben-after-${i}`, "2026-11-30 16:00:00");
      insertDue(appDb, tonyId, `tony-after-${i}`, "2026-11-30 16:00:00");
      insertDue(appDb, wingId, `wing-after-${i}`, "2026-11-30 16:00:00");
    }
    const afterScan = sla.scanReplySla(at);
    const benAfter = slaOf(appDb, "benjamin");
    const tonyAfter = slaOf(appDb, "tony");
    const wingAfter = slaOf(appDb, "wing");
    const pauseUntil = formatUtcTimestamp(new Date(at.getTime() + REPLY_SLA_SUSPEND_MS));
    check(
      "截止後 Benjamin 同 Wing 一樣累積 3 次就暫停 3 日，Tony 仍然只記次數",
      afterScan.delays === 9 &&
        benAfter?.delay_count === 0 &&
        benAfter.suspended_until === pauseUntil &&
        Number(benAfter.n) === 1 &&
        wingAfter?.delay_count === 0 &&
        wingAfter.suspended_until === pauseUntil &&
        Number(wingAfter.n) === 1 &&
        tonyAfter?.delay_count === 3 &&
        tonyAfter.suspended_until == null &&
        roleOf(appDb, "benjamin").is_admin === 1 &&
        roleOf(appDb, "tony").is_admin === 1 &&
        roleOf(appDb, "eddie").is_admin === 1 &&
        roleOf(appDb, "ken").is_admin === adminBefore.ken,
      JSON.stringify({ benAfter, tonyAfter, wingAfter, pauseUntil, delays: afterScan.delays })
    );

    const pausedCycle = cycle(appDb, assign, at, 4);
    check(
      "Benjamin 暫停期間公司輪流跳過佢，Ken 仍接住 Jason",
      pausedCycle.join(",") === "eddie,jason,ken,eddie",
      pausedCycle.join(",")
    );

    check(
      "成個過程冇改角色",
      roleOf(appDb, "benjamin").is_admin === adminBefore.benjamin &&
        roleOf(appDb, "tony").is_admin === adminBefore.tony &&
        roleOf(appDb, "eddie").is_admin === adminBefore.eddie &&
        roleOf(appDb, "vivian").is_admin === 1 &&
        roleOf(appDb, "raymond").is_admin === 1 &&
        roleOf(appDb, "ken").is_admin === 0
    );
  } finally {
    try {
      const assign = require("../services/assign") as typeof import("../services/assign");
      assign.setAutoAssignClock(null);
    } catch {
      // 未載入就失敗時唔再打開庫。
    }
    try {
      appDb?.close();
    } catch {
      // 檔案清理失敗唔影響斷言。
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`\n${failures.length} 項失敗`);
    return 1;
  }
  console.log("\nBenjamin 公司線輪流時間閘通過");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
