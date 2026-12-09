/**
 * Benjamin 任何時間都唔參與公司線自動派單，而且仍然係管理員。
 * 2026-12-01 00:00:00 Asia/Hong_Kong 曾經係佢加入輪流的開始。而家呢個時刻只係示範鎖鐘錨點。
 * 360 CS 的新對話輪流 Eddie → Wing → Ken，用 cs360_assign_state，唔郁 auto_assign_state。
 * 已經派咗給 Benjamin 的未完成對話保持。其中一位暫停就跳過；唔會改派 Benjamin 或 Jason。
 * 已派出去的未完成同已完成對話唔會改負責人、唔會重開。
 *
 * 用臨時 SQLite。牆鐘過咗舊截止都要用顯式時間，唔好靠「而家」先至證明排除。
 *
 * 正式庫形狀（staff-visibility 同一套 id）：Eddie 1、Wing 2、Jason 3、Tony 4、
 * Benjamin 14、Vivian 23、Ken 24、Raymond 25。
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
  now: Date | undefined,
  count: number
): string[] {
  resetCursor(appDb);
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = now ? assign.pickNextAutoAssignStaffId(now) : assign.pickNextAutoAssignStaffId();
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

function mainCursor(
  appDb: Database.Database
): { last_staff_id: number | null; last_username: string | null; version: number } | undefined {
  return appDb
    .prepare(`SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1`)
    .get() as { last_staff_id: number | null; last_username: string | null; version: number } | undefined;
}

function pairCursor(appDb: Database.Database): { last_username: string | null; version: number } | undefined {
  return appDb.prepare(`SELECT last_username, version FROM cs360_assign_state WHERE id = 1`).get() as
    | { last_username: string | null; version: number }
    | undefined;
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

function commentOf(
  appDb: Database.Database,
  externalId: string
): { assignee_staff_id: number | null; status: string } | undefined {
  return appDb
    .prepare(`SELECT assignee_staff_id, status FROM comments WHERE external_id = ?`)
    .get(externalId) as { assignee_staff_id: number | null; status: string } | undefined;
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
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const source = require("../services/source-assign") as typeof import("../services/source-assign");
    assign.setAutoAssignClock(null);
    sla.setReplySlaPush(() => {});
    appDb = dbMod.db;

    const before = assign.autoAssignNow(-1);
    const at = assign.autoAssignNow(0);
    const after = assign.autoAssignNow(1000);
    const later = assign.autoAssignNow(40 * 24 * 60 * 60 * 1000);
    const companyOrder = "eddie,wing,ken";
    check(
      "鎖鐘錨點仍然係 2026-12-01 00:00 香港時間，但唔再係 Benjamin 的資格閘",
      assign.benjaminCompanyLineStart().toISOString() === "2026-11-30T16:00:00.000Z" &&
        before.getTime() === at.getTime() - 1 &&
        at.toISOString() === "2026-11-30T16:00:00.000Z" &&
        later.getTime() > at.getTime()
    );
    check(
      "優先名單只係 Eddie、Wing；Jason 同 Tony、Benjamin、Vivian、Raymond 一齊永久排除",
      assign.AUTO_ASSIGN_PRIORITY_USERNAMES.join(",") === "eddie,wing" &&
        assign.AUTO_ASSIGN_EXCLUDED_USERNAMES.join(",") === "tony,benjamin,vivian,raymond,jason"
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
      "Benjamin 的 id 即使晚過 Ken，任何時刻都唔會排入公司輪流",
      cycle(appDb, assign, before, 4).join(",") === "eddie,wing,ken,eddie" &&
        cycle(appDb, assign, at, 4).join(",") === "eddie,wing,ken,eddie" &&
        cycle(appDb, assign, later, 4).join(",") === "eddie,wing,ken,eddie"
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

    const excludedAt = (stamp: Date): boolean =>
      assign.isAutoAssignExcluded("benjamin", stamp) &&
      assign.isAutoAssignExcluded("Benjamin", stamp) &&
      assign.isAutoAssignExcluded("tony", stamp) &&
      assign.isAutoAssignExcluded("vivian", stamp) &&
      assign.isAutoAssignExcluded("raymond", stamp) &&
      assign.isAutoAssignExcluded("Raymond", stamp) &&
      assign.isAutoAssignExcluded("eddie", stamp) === false &&
      assign.isAutoAssignExcluded("ken", stamp) === false &&
      assign.isAutoAssignExcluded("wing", stamp) === false;
    check(
      "舊截止前、正正截止、截止後同再後四十日，Benjamin 都排除；Eddie、Ken 唔排除",
      excludedAt(before) && excludedAt(at) && excludedAt(after) && excludedAt(later)
    );
    assign.setAutoAssignClock(() => at);
    const lockedOut =
      assign.isAutoAssignExcluded("benjamin") &&
      assign.isAutoAssignExcluded("jason") &&
      cycle(appDb, assign, undefined, 4).join(",") === "eddie,wing,ken,eddie";
    assign.setAutoAssignClock(null);
    check(
      "鎖喺舊截止一刻，或者用真正牆鐘，預設而家都唔會派 Benjamin",
      lockedOut && assign.isAutoAssignExcluded("benjamin") === true
    );

    check(
      "公司輪流係 Eddie → Wing → Ken，唔計 Eddie 手上未完成，亦唔再插入 Benjamin 或 Jason",
      (() => {
        appDb!
          .prepare(
            `INSERT INTO comments (
               source, external_id, author_name, body, status, assignee_staff_id, intake_kind
             ) VALUES ('28car', 'open-eddie', '客', '未完成', 'open', 1, 'site_comment')`
          )
          .run();
        return (
          cycle(appDb!, assign, before, 6).join(",") === "eddie,wing,ken,eddie,wing,ken" &&
          cycle(appDb!, assign, at, 5).join(",") === `${companyOrder},eddie,wing` &&
          cycle(appDb!, assign, after, 5).join(",") === `${companyOrder},eddie,wing` &&
          cycle(appDb!, assign, later, 4).join(",") === `${companyOrder},eddie`
        );
      })()
    );

    const cursorSkipsToKen = (stamp: Date): boolean => {
      resetCursor(appDb!);
      appDb!
        .prepare(
          `INSERT INTO auto_assign_state (id, last_staff_id, last_username, version) VALUES (1, 14, 'benjamin', 0)`
        )
        .run();
      const picked = assign.pickNextAutoAssignStaffId(stamp);
      const name = appDb!.prepare(`SELECT username FROM staff WHERE id = ?`).get(picked) as { username: string } | undefined;
      return name?.username === "ken";
    };
    check(
      "游標停喺 Benjamin 就跳去下一個仍然符合資格的 Ken，舊截止前後都一樣",
      cursorSkipsToKen(before) && cursorSkipsToKen(at) && cursorSkipsToKen(later)
    );

    const newbieId = 20;
    insertStaff.run(newbieId, "newbie", "新同事", 0);
    check(
      "新同事仍然按 staff.id 排喺 Jason 同 Ken 之間，Benjamin 唔會插隊",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,newbie,ken,eddie" &&
        !cycle(appDb, assign, after, 8).includes("jason")
    );
    appDb.prepare(`UPDATE staff SET active = 0 WHERE username = 'newbie'`).run();

    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (24, 0, '2026-11-01 00:00:00', '2999-01-01 00:00:00', 1, '2026-11-01 00:00:00')`
      )
      .run();
    check(
      "Ken 暫停時跳過佢，而且仍然唔派 Benjamin",
      cycle(appDb, assign, before, 4).join(",") === "eddie,wing,eddie,wing" &&
        cycle(appDb, assign, after, 4).join(",") === "eddie,wing,eddie,wing"
    );
    appDb.prepare(`DELETE FROM staff_reply_sla`).run();
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (14, 0, '2026-11-01 00:00:00', '2999-01-01 00:00:00', 1, '2026-11-01 00:00:00')`
      )
      .run();
    const benPausedOverview = sla.loadStaffSlaOverview(after).get(14);
    const benPausedOwn = sla.ownSlaStatus(14, after);
    check(
      "Benjamin 公司線暫停未到期都唔會獲派；名單顯示不參與，唔當輪候中的暫停",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,ken,eddie,wing" &&
        benPausedOverview?.poolExcluded === true &&
        benPausedOverview.suspendedUntil != null &&
        benPausedOwn.suspended === false &&
        benPausedOwn.banner == null &&
        roleOf(appDb, "benjamin").is_admin === 1
    );
    appDb.prepare(`UPDATE staff SET active = 0 WHERE username = 'benjamin'`).run();
    check(
      "Benjamin 停用都唔會獲派",
      cycle(appDb, assign, after, 5).join(",") === "eddie,wing,ken,eddie,wing" &&
        !cycle(appDb, assign, later, 8).includes("benjamin") &&
        !cycle(appDb, assign, later, 8).includes("jason")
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
      "公司總機喺舊截止前、截止一刻同之後都係 Eddie → Wing → Ken",
      companyNames(before, "100", 5).join(",") === "eddie,wing,ken,eddie,wing" &&
        companyNames(at, "200", 5).join(",") === "eddie,wing,ken,eddie,wing" &&
        companyNames(later, "300", 4).join(",") === `${companyOrder},eddie`
    );

    appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind
         ) VALUES ('28car', 'kept-open-145', '客', '公司線已派', 'open', 14, 'site_comment')`
      )
      .run();
    appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind
         ) VALUES ('28car', 'kept-done-145', '客', '已完成', 'done', 14, 'site_comment')`
      )
      .run();
    const blank = appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind
         ) VALUES ('28car', 'still-blank', '客', '未派', 'open', NULL, 'site_comment')`
      )
      .run();
    const filled = assign.autoAssignUnassigned(after);
    const blankRow = appDb.prepare(`SELECT assignee_staff_id FROM comments WHERE id = ?`).get(Number(blank.lastInsertRowid)) as {
      assignee_staff_id: number | null;
    };
    check(
      "已派給 Benjamin 的未完成同已完成維持原負責人，未派的先至入公司輪流而且唔係 Benjamin",
      filled === 1 &&
        commentOf(appDb, "kept-open-145")?.assignee_staff_id === 14 &&
        commentOf(appDb, "kept-open-145")?.status === "open" &&
        commentOf(appDb, "kept-done-145")?.assignee_staff_id === 14 &&
        commentOf(appDb, "kept-done-145")?.status === "done" &&
        blankRow.assignee_staff_id != null &&
        blankRow.assignee_staff_id !== 14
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
      "舊截止前 Benjamin 逾時 3 次只記次數，唔暫停",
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
    const benOverview = sla.loadStaffSlaOverview(at).get(benjaminId);
    check(
      "過咗舊截止，Benjamin 同 Tony 一樣只記次數，唔暫停；Wing 仍然 3 次就暫停 3 日。換月會先把進行中次數歸零",
      afterScan.delays === 9 &&
        benAfter?.delay_count === 3 &&
        benAfter.suspended_until == null &&
        Number(benAfter.n) === 0 &&
        benOverview?.poolExcluded === true &&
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
      "Wing 暫停期間公司輪流跳過佢，Benjamin 同 Jason 都唔會補上",
      pausedCycle.join(",") === "eddie,ken,eddie,ken" && !pausedCycle.includes("benjamin") && !pausedCycle.includes("jason"),
      pausedCycle.join(",")
    );
    appDb.prepare(`DELETE FROM staff_reply_sla`).run();
    check(
      "暫停清走之後公司輪流返回 Eddie → Wing → Ken",
      cycle(appDb, assign, later, 4).join(",") === `${companyOrder},eddie`
    );

    appDb.prepare(`DELETE FROM cs360_assign_state`).run();
    appDb.prepare(`DELETE FROM auto_assign_state`).run();
    const keptOpen = source.resolve360CsAssignee({
      currentAssignee: benjaminId,
      status: "open",
      customerTexts: ["360 CS 幾多錢"],
      now: after,
    });
    const keptDone = source.resolve360CsAssignee({
      currentAssignee: benjaminId,
      status: "done",
      customerTexts: ["360 Challenge Stradale"],
      now: after,
    });
    check(
      "已是 Benjamin 的未完成 360 CS 保持，已完成唔當配對；新派單輪流 Eddie → Wing → Ken",
      source.CS360_PAIR_USERNAMES.join(",") === "benjamin,ken" &&
        source.CS360_ROTATION_USERNAMES.join(",") === "eddie,wing,ken" &&
        keptOpen.matched === true &&
        keptOpen.staffId === benjaminId &&
        keptDone.matched === false &&
        pairCursor(appDb) == null &&
        mainCursor(appDb) == null
    );

    const routeName = (input: Parameters<typeof wa.routeWhatsAppInbound>[0]): string => {
      const routed = wa.routeWhatsAppInbound(input);
      if (!routed.ok || routed.assigneeStaffId == null) return routed.ok ? "unassigned" : routed.error;
      const row = appDb!.prepare(`SELECT username FROM staff WHERE id = ?`).get(routed.assigneeStaffId) as
        | { username: string }
        | undefined;
      return row?.username ?? "missing";
    };
    const pairNames = [
      routeName({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85295550001",
        body: "360 CS 幾多錢",
        externalId: "wamid.cs-text-1",
      }),
      routeName({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85295550002",
        body: "短連結入嚟",
        externalId: "wamid.cs-fbme",
        metaPostPermalink: `https://fb.me/${source.FERRARI_360_CS_FB_ME_PATH}`,
        originSite: "facebook",
      }),
      routeName({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85295550003",
        body: "只有廣告編號",
        externalId: "wamid.cs-ctwa",
        metaPostId: source.FERRARI_360_CS_CTWA_SOURCE_ID,
        originSite: "facebook",
      }),
    ];
    const pairAfterThree = pairCursor(appDb);
    const mainAfterPair = mainCursor(appDb);
    check(
      "新的 360 CS 三則輪流 Eddie → Wing → Ken，而且唔寫公司輪流游標",
      pairNames.join(",") === "eddie,wing,ken" &&
        pairAfterThree?.last_username === "ken" &&
        pairAfterThree.version === 3 &&
        mainAfterPair == null,
      pairNames.join(",")
    );

    const bare = routeName({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85295550004",
      body: "想問 360",
      externalId: "wamid.cs-bare",
    });
    const caption = routeName({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85295550005",
      body: "普通查詢",
      externalId: "wamid.cs-caption",
      metaPostCaption: "Ferrari 360 Challenge Stradale Rosso",
    });
    const mainAfterCompany = mainCursor(appDb);
    const pairAfterCompany = pairCursor(appDb);
    check(
      "光是 360 同 caption 仍然走公司輪流，由 Eddie 開始，配對游標唔推進",
      bare === "eddie" &&
        caption === "wing" &&
        mainAfterCompany?.last_username === "wing" &&
        mainAfterCompany.version === 2 &&
        pairAfterCompany?.last_username === "ken" &&
        pairAfterCompany.version === 3
    );

    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (14, 2, '2026-12-02 00:00:00', '2999-01-01 00:00:00', 1, '2026-12-02 00:00:00')`
      )
      .run();
    const preferKen = routeName({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85295550006",
      body: "360-CS",
      externalId: "wamid.cs-prefer-ken",
    });
    const preferCursor = pairCursor(appDb);
    const preferMain = mainCursor(appDb);
    check(
      "Benjamin 暫停時新的 360 CS 輪到 Eddie，唔派 Benjamin，唔改逾時次數，亦唔推進公司游標",
      preferKen === "eddie" &&
        preferCursor?.last_username === "eddie" &&
        preferCursor.version === 4 &&
        preferMain?.version === 2 &&
        preferMain.last_username === "wing" &&
        slaOf(appDb, "benjamin")?.delay_count === 2 &&
        slaOf(appDb, "benjamin")?.suspended_until === "2999-01-01 00:00:00"
    );

    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (24, 4, '2026-12-02 00:00:00', '2999-01-01 00:00:00', 1, '2026-12-02 00:00:00')`
      )
      .run();
    const bothNames = [
      routeName({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85295550007",
        body: "想問 360 challenge stradale",
        externalId: "wamid.cs-both-1",
      }),
      routeName({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85295550008",
        body: "360CS",
        externalId: "wamid.cs-both-2",
      }),
    ];
    const bothCursor = pairCursor(appDb);
    const bothMain = mainCursor(appDb);
    check(
      "Ken 暫停就跳過佢，派 Wing 然後 Eddie，公司游標同逾時次數都唔變",
      bothNames.join(",") === "wing,eddie" &&
        !bothNames.includes("benjamin") &&
        !bothNames.includes("jason") &&
        bothCursor?.last_username === "eddie" &&
        bothCursor.version === 6 &&
        bothMain?.version === 2 &&
        bothMain.last_username === "wing" &&
        slaOf(appDb, "benjamin")?.delay_count === 2 &&
        slaOf(appDb, "ken")?.delay_count === 4,
      bothNames.join(",")
    );
    check(
      "Ken 暫停時公司輪流跳過佢，Benjamin 的暫停唔會令佢回到公司線",
      cycle(appDb, assign, after, 4).join(",") === "eddie,wing,eddie,wing"
    );

    appDb
      .prepare(
        `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
         VALUES ('85262220002', 'Wing 私人', 'staff', 2, 1)`
      )
      .run();
    const personalBeforePair = pairCursor(appDb);
    const personalBeforeMain = mainCursor(appDb);
    const personal = routeName({
      toPhone: "85262220002",
      fromPhone: "85295550009",
      body: "360 Challenge Stradale 價錢",
      externalId: "wamid.cs-personal",
      metaPostPermalink: `https://fb.me/${source.FERRARI_360_CS_FB_ME_PATH}`,
      metaPostId: source.FERRARI_360_CS_CTWA_SOURCE_ID,
    });
    const personalPair = pairCursor(appDb);
    const personalMain = mainCursor(appDb);
    check(
      "個人 WhatsApp 的 360 CS 留喺綁定同事，兩個游標都唔推進",
      personal === "wing" &&
        personalPair?.last_username === personalBeforePair?.last_username &&
        personalPair?.version === personalBeforePair?.version &&
        personalMain?.last_username === personalBeforeMain?.last_username &&
        personalMain?.version === personalBeforeMain?.version
    );

    appDb.prepare(`DELETE FROM staff_reply_sla`).run();
    appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind
         ) VALUES
           ('whatsapp', 'kept-after-open', '客', '12 月公司線已派', 'open', 14, 'whatsapp_click'),
           ('whatsapp', 'kept-360-open', '客', '360 CS 已派', 'open', 14, 'whatsapp_click'),
           ('whatsapp', 'kept-after-done', '客', '已完成唔重開', 'done', 14, 'whatsapp_click')`
      )
      .run();
    const reshuffleBoot = appDb
      .prepare(`SELECT key FROM app_boot_once WHERE key = ?`)
      .get(source.CS360_PAIR_ONCE_KEY) as { key: string } | undefined;
    const filledAgain = assign.autoAssignUnassigned(later);
    check(
      "360 CS 同公司輪流之後，已派給 Benjamin 的對話仍然唔改、已完成唔重開，亦冇新的一次過改派",
      reshuffleBoot == null &&
        filledAgain === 0 &&
        commentOf(appDb, "kept-after-open")?.assignee_staff_id === 14 &&
        commentOf(appDb, "kept-after-open")?.status === "open" &&
        commentOf(appDb, "kept-360-open")?.assignee_staff_id === 14 &&
        commentOf(appDb, "kept-360-open")?.status === "open" &&
        commentOf(appDb, "kept-after-done")?.assignee_staff_id === 14 &&
        commentOf(appDb, "kept-after-done")?.status === "done" &&
        commentOf(appDb, "wamid.cs-text-1")?.assignee_staff_id === 1 &&
        commentOf(appDb, "wamid.cs-bare")?.assignee_staff_id === 1
    );
    check(
      "清走暫停之後公司輪流仍然係 Eddie → Wing → Ken",
      cycle(appDb, assign, later, 6).join(",") === "eddie,wing,ken,eddie,wing,ken"
    );

    resetCursor(appDb);
    appDb
      .prepare(
        `INSERT INTO auto_assign_state (id, last_staff_id, last_username, version) VALUES (1, 3, 'jason', 0)`
      )
      .run();
    const afterJasonCursor = assign.pickNextAutoAssignStaffId(later);
    const afterJasonName = appDb.prepare(`SELECT username FROM staff WHERE id = ?`).get(afterJasonCursor) as
      | { username: string }
      | undefined;
    const jasonTicket = appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind
         ) VALUES ('28car', 'kept-jason-open', '客', 'Jason 已派', 'open', 3, 'site_comment')`
      )
      .run();
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at)
         VALUES (3, 2, '2026-12-01 00:00:00', '2999-03-01 00:00:00', 1, '2026-12-01 00:00:00')`
      )
      .run();
    const jasonBefore = appDb
      .prepare(`SELECT username, display_name, is_admin, active, password_hash FROM staff WHERE id = 3`)
      .get() as { username: string; display_name: string; is_admin: number; active: number; password_hash: string };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const seedMod = require("../db/seed") as typeof import("../db/seed");
    const pausedJason = seedMod.markJasonExStaffOnce();
    const jasonAfter = appDb
      .prepare(`SELECT username, display_name, is_admin, active, password_hash FROM staff WHERE id = 3`)
      .get() as { username: string; display_name: string; is_admin: number; active: number; password_hash: string };
    const jasonSla = slaOf(appDb, "jason");
    check(
      "游標停喺 Jason 就跳去 Ken；第一次啟動把顯示名改成 Jason (ex-staff) 並收藏，唔改用戶名、角色、密碼、已派留言或逾時",
      afterJasonName?.username === "ken" &&
        pausedJason.applied === true &&
        pausedJason.updated === true &&
        jasonBefore.username === "jason" &&
        jasonAfter.username === "jason" &&
        jasonAfter.display_name === "Jason (ex-staff)" &&
        jasonAfter.active === 0 &&
        jasonAfter.is_admin === jasonBefore.is_admin &&
        jasonAfter.is_admin === 0 &&
        jasonAfter.password_hash === jasonBefore.password_hash &&
        commentOf(appDb, "kept-jason-open")?.assignee_staff_id === 3 &&
        commentOf(appDb, "kept-jason-open")?.status === "open" &&
        jasonSla?.delay_count === 2 &&
        jasonSla.suspended_until === "2999-03-01 00:00:00" &&
        Number(jasonTicket.lastInsertRowid) > 0,
      JSON.stringify({ afterJasonName, pausedJason, jasonAfter, jasonSla })
    );
    appDb.prepare(`UPDATE staff SET display_name = 'Jason Restored', active = 1 WHERE username = 'jason'`).run();
    const pausedAgain = seedMod.markJasonExStaffOnce();
    const jasonKeptEdit = appDb
      .prepare(`SELECT display_name, active, is_admin FROM staff WHERE username = 'jason'`)
      .get() as { display_name: string; active: number; is_admin: number };
    check(
      "Jason 的收藏同顯示名只寫一次，管理員之後重新啟用或改名，再跑都唔會覆蓋",
      pausedAgain.applied === false &&
        jasonKeptEdit.display_name === "Jason Restored" &&
        jasonKeptEdit.active === 1 &&
        jasonKeptEdit.is_admin === 0 &&
        assign.isAutoAssignExcluded("jason") === true &&
        !cycle(appDb, assign, later, 6).includes("jason")
    );

    check(
      "成個過程冇改角色",
      roleOf(appDb, "benjamin").is_admin === adminBefore.benjamin &&
        roleOf(appDb, "tony").is_admin === adminBefore.tony &&
        roleOf(appDb, "eddie").is_admin === adminBefore.eddie &&
        roleOf(appDb, "vivian").is_admin === 1 &&
        roleOf(appDb, "raymond").is_admin === 1 &&
        roleOf(appDb, "ken").is_admin === 0 &&
        roleOf(appDb, "wing").is_admin === 0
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
  console.log("\nBenjamin 不再參與公司線同新的 360 CS，已派對話維持通過");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
