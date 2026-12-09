/**
 * 360 CS 的新對話輪流 Eddie → Wing → Ken。用臨時 SQLite，唔會郁到正式 data/inbox.db。
 *
 * 涵蓋：指定 Reel 編號（包括 fb.me/4qUBixkb2 同 CTWA source_id）、客戶句子、
 * 新派單輪流 Eddie → Wing → Ken、公司輪流游標唔推進、暫停就跳過該位、
 * Benjamin 同 Jason 唔會收到新單、個人 WhatsApp、已派對話唔改負責人、
 * 已完成唔重開、舊 boot key 唔再改派、Ken 只見自己負責的對話。
 */
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { COMPANY_WHATSAPP_PHONE } from "../config";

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

const FB_COMPOSITE = "317388328327472_1645104830962403";
const FB_STORY = "1645104830962403";
const FB_REEL = "1152546584163003";
const IG_MEDIA = "17954673084307814";
const IG_ID = "4036657255367133420";
const SHORTCODE = "DgFFmL6KUjs";
const FB_REEL_URL = "https://www.facebook.com/reel/1152546584163003/";
const IG_REEL_URL = "https://www.instagram.com/reel/DgFFmL6KUjs/";
const OTHER_POST = "1111111111_2222222222";
const OTHER_REEL = "1325272579671228";
const KEN_HASH = "kept-ken-hash";
const SLA_FROM = "2026-11-20 00:00:00";
const SLA_UNTIL_PAST = "2020-01-01 00:00:00";
const SLA_UNTIL = "2999-01-01 00:00:00";
const SLA_UPDATED = "2026-11-20 00:00:00";
const FB_ME_SHORT = "https://fb.me/4qUBixkb2";
const CTWA_SOURCE_ID = "120248960422070289";
const OTHER_AD_ID = "120248861754570289";

interface CursorRow {
  last_staff_id: number | null;
  last_username: string | null;
  version: number;
}

interface SlaRow {
  delay_count: number;
  suspended_from: string | null;
  suspended_until: string | null;
  suspensions_started: number;
  updated_at: string;
}

function usernameOf(appDb: Database.Database, staffId: number | null): string | null {
  if (staffId == null) return null;
  const row = appDb.prepare(`SELECT username FROM staff WHERE id = ?`).get(staffId) as
    | { username: string }
    | undefined;
  return row?.username ?? null;
}

function cursorOf(appDb: Database.Database): CursorRow | undefined {
  return appDb.prepare(`SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1`).get() as
    | CursorRow
    | undefined;
}

function pairCursorOf(appDb: Database.Database): CursorRow | undefined {
  return appDb
    .prepare(`SELECT last_staff_id, last_username, version FROM cs360_assign_state WHERE id = 1`)
    .get() as CursorRow | undefined;
}

function slaOf(appDb: Database.Database, staffId: number): SlaRow | undefined {
  return appDb
    .prepare(
      `SELECT delay_count, suspended_from, suspended_until, suspensions_started, updated_at
       FROM staff_reply_sla WHERE staff_id = ?`
    )
    .get(staffId) as SlaRow | undefined;
}

function stored(appDb: Database.Database, source: string, externalId: string): {
  id: number;
  status: string;
  assignee_staff_id: number | null;
  body: string;
  meta_post_id: string | null;
  meta_post_permalink: string | null;
  meta_post_caption: string | null;
} {
  return appDb
    .prepare(
      `SELECT id, status, assignee_staff_id, body, meta_post_id, meta_post_permalink, meta_post_caption
       FROM comments WHERE source = ? AND external_id = ?`
    )
    .get(source, externalId) as {
    id: number;
    status: string;
    assignee_staff_id: number | null;
    body: string;
    meta_post_id: string | null;
    meta_post_permalink: string | null;
    meta_post_caption: string | null;
  };
}

async function main(): Promise<number> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glorious-source-assign-"));
  const dbFile = path.join(tmp, "inbox.db");
  let appDb: Database.Database | undefined;

  try {
    process.env.INBOX_DB = "sqlite";
    process.env.DATABASE_PATH = dbFile;
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.META_APP_SECRET;
    delete process.env.META_PAGE_ACCESS_TOKEN;
    delete process.env.WHATSAPP_ACCESS_TOKEN;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dbMod = require("../db") as typeof import("../db");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const site = require("../services/site-comments") as typeof import("../services/site-comments");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const meta = require("../services/meta-webhook") as typeof import("../services/meta-webhook");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wa = require("../services/whatsapp") as typeof import("../services/whatsapp");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sourceAssign = require("../services/source-assign") as typeof import("../services/source-assign");
    const assignApi = require("../services/assign") as typeof import("../services/assign");
    // 鎖鐘只係令公司輪流唔跟牆鐘。Benjamin 同 Jason 任何時間都唔參與，所以仍然係 Eddie → Wing → Ken。360 CS 用另一個游標。
    assignApi.setAutoAssignClock(() => assignApi.autoAssignNow(-1000));
    appDb = dbMod.db;

    appDb
      .prepare(
        `INSERT INTO staff (username, display_name, password_hash, is_admin, active) VALUES
           ('eddie', 'Eddie Lau', 'x', 1, 1),
           ('wing', 'Wing Cheng', 'x', 0, 1),
           ('jason', 'Jason Cheng', 'x', 0, 1),
           ('tony', 'Tony Chan', 'x', 1, 1),
           ('benjamin', 'Benjamin', 'x', 1, 1),
           ('vivian', 'Vivian', 'x', 1, 1),
           ('ken', 'Ken Kan', ?, 0, 1),
           ('raymond', 'Raymond Chan', 'x', 1, 1)`
      )
      .run(KEN_HASH);
    const idOf = (username: string) =>
      (appDb!.prepare(`SELECT id FROM staff WHERE username = ?`).get(username) as { id: number }).id;
    const eddieId = idOf("eddie");
    const wingId = idOf("wing");
    const jasonId = idOf("jason");
    const benjaminId = idOf("benjamin");
    const kenId = idOf("ken");

    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (
           staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at
         ) VALUES (?, 2, ?, ?, 1, ?)`
      )
      .run(kenId, SLA_FROM, SLA_UNTIL_PAST, SLA_UPDATED);
    const slaBefore = slaOf(appDb, kenId);

    const insert = appDb.prepare(
      `INSERT INTO comments (
         source, external_id, author_name, body, status, assignee_staff_id,
         intake_kind, origin_site, meta_surface, meta_post_id, meta_post_permalink, meta_post_caption
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(
      "facebook",
      "hist-open-composite",
      "歷史甲",
      "歷史留言",
      "open",
      eddieId,
      "site_comment",
      null,
      "comment",
      FB_COMPOSITE,
      FB_REEL_URL,
      "已核對，唔好改"
    );
    insert.run(
      "instagram",
      "hist-ig-link",
      "歷史乙",
      "歷史 IG",
      "in_progress",
      wingId,
      "site_comment",
      null,
      "comment",
      null,
      `${IG_REEL_URL}?igsh=tracking`,
      "IG caption"
    );
    insert.run(
      "facebook",
      "hist-done",
      "歷史丙",
      "已完成",
      "done",
      jasonId,
      "site_comment",
      null,
      "comment",
      FB_REEL,
      FB_REEL_URL,
      "done caption"
    );
    insert.run(
      "facebook",
      "hist-other",
      "歷史丁",
      "其他帖",
      "open",
      eddieId,
      "site_comment",
      null,
      "comment",
      OTHER_POST,
      "https://www.facebook.com/GloriousMotors/posts/2222222222",
      "Ferrari 360 Challenge Stradale Rosso"
    );
    insert.run(
      "whatsapp",
      "hist-wa",
      "歷史戊",
      "歷史 WA",
      "open",
      jasonId,
      "whatsapp_click",
      "instagram",
      null,
      IG_MEDIA,
      IG_REEL_URL,
      "WA caption"
    );
    insert.run(
      "facebook",
      "hist-done-same",
      "歷史完成甲",
      "幾多錢",
      "done",
      eddieId,
      "site_comment",
      null,
      "comment",
      FB_COMPOSITE,
      FB_REEL_URL,
      "完成 caption"
    );
    insert.run(
      "facebook",
      "hist-done-reopen",
      "歷史完成乙",
      "幾多錢",
      "done",
      eddieId,
      "site_comment",
      null,
      "comment",
      FB_COMPOSITE,
      null,
      "重開 caption"
    );
    insert.run(
      "facebook",
      "hist-text-cs",
      "歷史句子",
      "你好",
      "in_progress",
      jasonId,
      "site_comment",
      null,
      "comment",
      OTHER_POST,
      "https://www.facebook.com/GloriousMotors/posts/2222222222",
      "公司介紹，caption 唔應該觸發"
    );
    insert.run(
      "facebook",
      "hist-outbound-mention",
      "歷史同事提過",
      "普通查詢",
      "open",
      eddieId,
      "site_comment",
      null,
      "comment",
      OTHER_REEL,
      `https://www.facebook.com/reel/${OTHER_REEL}/`,
      "同事回覆先至提到車"
    );
    insert.run(
      "instagram",
      "hist-keep-benjamin",
      "歷史 Benjamin",
      "360 challenge stradale 價錢",
      "open",
      benjaminId,
      "site_comment",
      null,
      "comment",
      OTHER_POST,
      "https://www.instagram.com/p/NotThisReel/",
      "公司介紹帖"
    );
    insert.run(
      "facebook",
      "hist-bare-360",
      "歷史光是 360",
      "只有 360 同 Rosso",
      "open",
      eddieId,
      "site_comment",
      null,
      "comment",
      OTHER_POST,
      "https://www.facebook.com/GloriousMotors/posts/2222222222",
      "360 Rosso"
    );
    insert.run(
      "whatsapp",
      "hist-keep-ken",
      "歷史 Ken",
      "已經係 Ken",
      "in_progress",
      kenId,
      "whatsapp_click",
      "facebook",
      null,
      FB_REEL,
      FB_REEL_URL,
      "保持 Ken"
    );
    insert.run(
      "facebook",
      "hist-done-text",
      "歷史完成句子",
      "360CS 已完成",
      "done",
      jasonId,
      "site_comment",
      null,
      "comment",
      OTHER_POST,
      null,
      "完成唔好重開"
    );
    const textCsId = (
      appDb.prepare(`SELECT id FROM comments WHERE external_id = 'hist-text-cs'`).get() as { id: number }
    ).id;
    const outboundId = (
      appDb.prepare(`SELECT id FROM comments WHERE external_id = 'hist-outbound-mention'`).get() as { id: number }
    ).id;
    appDb
      .prepare(
        `INSERT INTO comment_replies (comment_id, direction, body, delivery_status)
         VALUES (?, 'inbound', '想問 360CS 價錢', 'stored')`
      )
      .run(textCsId);
    appDb
      .prepare(
        `INSERT INTO comment_replies (comment_id, staff_id, direction, body, delivery_status)
         VALUES (?, ?, 'outbound', '360 Challenge Stradale 可以睇', 'stub')`
      )
      .run(outboundId, eddieId);

    appDb.prepare(`UPDATE staff SET active = 0 WHERE username = 'ken'`).run();
    const skippedOnce = sourceAssign.assignPinnedSourceThreadsOnce();
    const skippedComposite = stored(appDb, "facebook", "hist-open-composite");
    const skippedMarker = appDb
      .prepare(`SELECT key FROM app_boot_once WHERE key IN (?, ?)`)
      .all(sourceAssign.FERRARI_360_CS_REEL_ONCE_KEY, sourceAssign.CS360_PAIR_ONCE_KEY) as Array<{ key: string }>;
    check(
      "Ken 未在職就唔寫 360 CS boot 標記，亦唔改派",
      skippedOnce.applied === false &&
        skippedOnce.reassigned === 0 &&
        skippedComposite.assignee_staff_id === eddieId &&
        skippedMarker.length === 0
    );
    appDb.prepare(`UPDATE staff SET active = 1 WHERE username = 'ken'`).run();

    const once = sourceAssign.assignPinnedSourceThreadsOnce();
    const openComposite = stored(appDb, "facebook", "hist-open-composite");
    const igLink = stored(appDb, "instagram", "hist-ig-link");
    const doneRow = stored(appDb, "facebook", "hist-done");
    const otherRow = stored(appDb, "facebook", "hist-other");
    const waHist = stored(appDb, "whatsapp", "hist-wa");
    const textCs = stored(appDb, "facebook", "hist-text-cs");
    const outboundMention = stored(appDb, "facebook", "hist-outbound-mention");
    const keepBenjamin = stored(appDb, "instagram", "hist-keep-benjamin");
    const bare360 = stored(appDb, "facebook", "hist-bare-360");
    const keepKen = stored(appDb, "whatsapp", "hist-keep-ken");
    const doneText = stored(appDb, "facebook", "hist-done-text");
    const newMarker = appDb
      .prepare(`SELECT key FROM app_boot_once WHERE key = ?`)
      .get(sourceAssign.CS360_PAIR_ONCE_KEY) as { key: string } | undefined;
    const oldMarker = appDb
      .prepare(`SELECT key FROM app_boot_once WHERE key = ?`)
      .get(sourceAssign.FERRARI_360_CS_REEL_ONCE_KEY) as { key: string } | undefined;
    check(
      "一次過用舊 key，未完成而又未派給 Benjamin／Ken 的 360 CS 改派 Ken，已經係佢哋的保持",
      once.applied === true &&
        once.reassigned === 4 &&
        once.already === 2 &&
        sourceAssign.CS360_ROTATION_USERNAMES.join(",") === "eddie,wing,ken" &&
        newMarker?.key === sourceAssign.CS360_PAIR_ONCE_KEY &&
        oldMarker == null &&
        openComposite.assignee_staff_id === kenId &&
        openComposite.status === "open" &&
        openComposite.body === "歷史留言" &&
        openComposite.meta_post_caption === "已核對，唔好改" &&
        igLink.assignee_staff_id === kenId &&
        igLink.status === "in_progress" &&
        igLink.body === "歷史 IG" &&
        igLink.meta_post_caption === "IG caption" &&
        waHist.assignee_staff_id === kenId &&
        waHist.body === "歷史 WA" &&
        waHist.meta_post_caption === "WA caption" &&
        textCs.assignee_staff_id === kenId &&
        textCs.body === "你好" &&
        textCs.meta_post_caption === "公司介紹，caption 唔應該觸發" &&
        keepBenjamin.assignee_staff_id === benjaminId &&
        keepBenjamin.body === "360 challenge stradale 價錢" &&
        keepKen.assignee_staff_id === kenId &&
        keepKen.body === "已經係 Ken"
    );
    check(
      "一次過唔改已完成，唔改光是 360，唔改 caption 或同事回覆先提到的帖",
      doneRow.status === "done" &&
        doneRow.assignee_staff_id === jasonId &&
        doneRow.body === "已完成" &&
        doneRow.meta_post_caption === "done caption" &&
        doneText.status === "done" &&
        doneText.assignee_staff_id === jasonId &&
        doneText.body === "360CS 已完成" &&
        otherRow.status === "open" &&
        otherRow.assignee_staff_id === eddieId &&
        otherRow.body === "其他帖" &&
        otherRow.meta_post_caption === "Ferrari 360 Challenge Stradale Rosso" &&
        bare360.assignee_staff_id === eddieId &&
        bare360.body === "只有 360 同 Rosso" &&
        outboundMention.assignee_staff_id === eddieId &&
        outboundMention.body === "普通查詢" &&
        pairCursorOf(appDb)?.last_username === "ken" &&
        cursorOf(appDb) == null
    );
    check(
      "一次過唔改 Ken 的逾時暫停",
      slaOf(appDb, kenId)?.delay_count === slaBefore?.delay_count &&
        slaOf(appDb, kenId)?.suspended_until === SLA_UNTIL_PAST &&
        slaOf(appDb, kenId)?.suspensions_started === 1 &&
        slaOf(appDb, kenId)?.updated_at === SLA_UPDATED
    );

    wa.ensureCompanyWhatsAppLine();
    appDb.prepare(`DELETE FROM auto_assign_state`).run();

    const unrelated = meta.parseMetaWebhookPayload({
      object: "page",
      entry: [
        {
          changes: [
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "other-post-1",
                post_id: OTHER_POST,
                message: "呢部又有 360 字",
                from: { id: "cust-other", name: "其他客" },
                post: {
                  id: OTHER_POST,
                  permalink_url: "https://www.facebook.com/GloriousMotors/posts/2222222222",
                  message: "Ferrari 360 Challenge Stradale Rosso 另一條帖",
                },
              },
            },
          ],
        },
      ],
    });
    const storedOther = site.upsertSiteComment(unrelated.items[0]!);
    const afterOther = cursorOf(appDb);
    check(
      "另一條帖文仍然公司輪流，第一位係 Eddie，唔係 Ken 或管理員",
      storedOther.ok &&
        storedOther.assigneeStaffId === eddieId &&
        usernameOf(appDb, storedOther.assigneeStaffId) === "eddie" &&
        afterOther?.last_username === "eddie" &&
        afterOther.version === 1 &&
        storedOther.comment.meta_post_caption === "Ferrari 360 Challenge Stradale Rosso 另一條帖"
    );

    const fbComposite = meta.parseMetaWebhookPayload({
      object: "page",
      entry: [
        {
          changes: [
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "fb-composite-1",
                post_id: FB_COMPOSITE,
                message: "想問 Ferrari",
                from: { id: "cust-fb-1", name: "FB 留言客" },
                post: {
                  id: FB_COMPOSITE,
                  permalink_url: FB_REEL_URL,
                  message: "唔好用 caption 做規則",
                },
              },
            },
          ],
        },
      ],
    });
    const storedFb = site.upsertSiteComment(fbComposite.items[0]!);
    check(
      "Facebook 留言 composite post id 派畀 Eddie（Ken 之後），公司游標唔推進",
      fbComposite.items[0]?.meta_post_id === FB_COMPOSITE &&
        storedFb.ok &&
        storedFb.created === true &&
        storedFb.assigneeStaffId === eddieId &&
        storedFb.comment.meta_surface === "comment" &&
        storedFb.comment.body === "想問 Ferrari" &&
        cursorOf(appDb)?.version === 1 &&
        cursorOf(appDb)?.last_username === "eddie"
    );

    const fbReel = meta.parseMetaWebhookPayload({
      object: "page",
      entry: [
        {
          changes: [
            {
              field: "feed",
              value: {
                item: "comment",
                verb: "add",
                comment_id: "fb-reel-id-1",
                post_id: FB_REEL,
                message: "Reel 留言",
                from: { id: "cust-fb-reel", name: "Reel 留言客" },
                post: { permalink_url: FB_REEL_URL },
              },
            },
          ],
        },
      ],
    });
    const storedFbReel = site.upsertSiteComment(fbReel.items[0]!);
    check(
      "Facebook 留言用 Reel／video id 而唔係 composite，輪到 Wing",
      fbReel.items[0]?.meta_post_id === FB_REEL &&
        storedFbReel.ok &&
        storedFbReel.assigneeStaffId === wingId &&
        cursorOf(appDb)?.version === 1
    );

    const igMedia = meta.parseMetaWebhookPayload({
      object: "instagram",
      entry: [
        {
          changes: [
            {
              field: "comments",
              value: {
                id: "ig-media-1",
                text: "IG 留言",
                from: { id: "cust-ig-1", username: "ig_buyer" },
                media: {
                  id: IG_MEDIA,
                  media_product_type: "REELS",
                  media_type: "VIDEO",
                  permalink: IG_REEL_URL,
                },
              },
            },
          ],
        },
      ],
    });
    const storedIg = site.upsertSiteComment(igMedia.items[0]!);
    check(
      "Instagram 留言 media id 輪到 Ken",
      igMedia.items[0]?.meta_post_id === IG_MEDIA &&
        storedIg.ok &&
        storedIg.comment.source === "instagram" &&
        storedIg.comment.meta_surface === "comment" &&
        storedIg.assigneeStaffId === kenId &&
        cursorOf(appDb)?.version === 1
    );

    const igShort = meta.parseMetaWebhookPayload({
      object: "instagram",
      entry: [
        {
          changes: [
            {
              field: "comments",
              value: {
                id: "ig-shortcode-1",
                text: "只有 shortcode",
                from: { id: "cust-ig-short", username: "short_buyer" },
                media: {
                  media_product_type: "REELS",
                  permalink: IG_REEL_URL,
                },
              },
            },
          ],
        },
      ],
    });
    const storedShort = site.upsertSiteComment(igShort.items[0]!);
    check(
      "Instagram 留言只有 Reel shortcode permalink 都仍然入 360 CS 輪流，呢則係 Eddie",
      igShort.items[0]?.meta_post_id == null &&
        igShort.items[0]?.meta_post_permalink === IG_REEL_URL &&
        storedShort.ok &&
        storedShort.assigneeStaffId === eddieId &&
        cursorOf(appDb)?.version === 1
    );

    const igDm = meta.parseMetaWebhookPayload({
      object: "instagram",
      entry: [
        {
          messaging: [
            {
              sender: { id: "cust-ig-dm" },
              recipient: { id: "17841400000000001" },
              timestamp: 1731600001000,
              message: {
                mid: "ig-dm-ferrari",
                text: "幾多錢",
                referral: {
                  source: "REEL",
                  type: "OPEN_THREAD",
                  post_id: IG_ID,
                },
              },
            },
          ],
        },
      ],
    });
    const storedIgDm = site.upsertSiteComment(igDm.items[0]!);
    check(
      "Instagram 私訊用 ig_id 輪到 Wing，客戶句子保留",
      igDm.items[0]?.meta_surface === "message" &&
        igDm.items[0]?.meta_post_id === IG_ID &&
        igDm.items[0]?.body === "幾多錢" &&
        storedIgDm.ok &&
        storedIgDm.assigneeStaffId === wingId &&
        storedIgDm.comment.body === "幾多錢" &&
        cursorOf(appDb)?.version === 1
    );

    const fbDm = meta.parseMetaWebhookPayload({
      object: "page",
      entry: [
        {
          messaging: [
            {
              sender: { id: "cust-fb-dm", name: "Messenger 客" },
              recipient: { id: "317388328327472" },
              message: {
                mid: "fb-dm-ferrari",
                text: "這架怎樣？",
                referral: {
                  source: "REEL",
                  type: "OPEN_THREAD",
                  post_id: FB_REEL,
                  source_url: FB_REEL_URL,
                },
              },
            },
          ],
        },
      ],
    });
    const storedFbDm = site.upsertSiteComment(fbDm.items[0]!);
    check(
      "Facebook Messenger 由呢條 Reel 私訊輪到 Ken",
      fbDm.items[0]?.meta_surface === "message" &&
        fbDm.items[0]?.meta_post_id === FB_REEL &&
        fbDm.items[0]?.meta_post_permalink === FB_REEL_URL &&
        fbDm.items[0]?.body === "這架怎樣？" &&
        storedFbDm.ok &&
        storedFbDm.assigneeStaffId === kenId &&
        cursorOf(appDb)?.version === 1
    );

    const waFb = wa.parseWhatsAppWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { display_phone_number: COMPANY_WHATSAPP_PHONE },
                contacts: [{ profile: { name: "WA FB" }, wa_id: "85293330001" }],
                messages: [
                  {
                    from: "85293330001",
                    id: "wamid.FERRARI-FB",
                    timestamp: "1749416383",
                    type: "text",
                    text: { body: "想問呢條 FB Reel" },
                    referral: {
                      source_type: "post",
                      source_id: FB_COMPOSITE,
                      source_url: FB_REEL_URL,
                      headline: "Ferrari 360",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const routedWaFb = waFb.messages[0] ? wa.routeWhatsAppInbound(waFb.messages[0]) : null;
    const waFbRow = stored(appDb, "whatsapp", "wamid.FERRARI-FB");
    check(
      "WhatsApp click 帶 Facebook Reel composite 輪到 Eddie，句子唔係 headline",
      !!routedWaFb?.ok &&
        routedWaFb.created === true &&
        routedWaFb.assigneeStaffId === eddieId &&
        waFbRow?.body === "想問呢條 FB Reel" &&
        waFbRow.meta_post_id === FB_COMPOSITE &&
        waFbRow.meta_post_permalink === FB_REEL_URL &&
        waFbRow.meta_post_caption === "Ferrari 360" &&
        cursorOf(appDb)?.version === 1
    );

    const waIg = wa.parseWhatsAppWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { display_phone_number: COMPANY_WHATSAPP_PHONE },
                contacts: [{ profile: { name: "WA IG" }, wa_id: "85293330002" }],
                messages: [
                  {
                    from: "85293330002",
                    id: "wamid.FERRARI-IG",
                    timestamp: "1749416383",
                    type: "text",
                    text: { body: "想問呢條 IG Reel" },
                    referral: {
                      source_type: "ad",
                      source_id: IG_MEDIA,
                      source_url: IG_REEL_URL,
                      headline: "360",
                      body: "Rosso",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const routedWaIg = waIg.messages[0] ? wa.routeWhatsAppInbound(waIg.messages[0]) : null;
    const waIgRow = stored(appDb, "whatsapp", "wamid.FERRARI-IG");
    check(
      "WhatsApp click 帶 Instagram media id 輪到 Wing",
      !!routedWaIg?.ok &&
        routedWaIg.assigneeStaffId === wingId &&
        waIgRow?.meta_post_id === IG_MEDIA &&
        waIgRow.meta_post_permalink === IG_REEL_URL &&
        waIgRow.body === "想問呢條 IG Reel" &&
        cursorOf(appDb)?.version === 1
    );

    const pageVideo = site.upsertSiteComment({
      source: "facebook",
      external_id: "fb-page-video",
      author_name: "頁加影片 id",
      body: "page_video",
      meta_sender_id: "cust-page-video",
      meta_surface: "comment",
      meta_post_id: `317388328327472_${FB_REEL}`,
      meta_post_permalink: `https://www.facebook.com/videos/${FB_REEL}/`,
    });
    const storyLink = site.upsertSiteComment({
      source: "facebook",
      external_id: "fb-story-fbid",
      author_name: "story fbid",
      body: "story",
      meta_sender_id: "cust-story",
      meta_surface: "message",
      meta_post_permalink: `https://www.facebook.com/permalink.php?story_fbid=${FB_STORY}&id=317388328327472`,
    });
    check(
      "專頁 id 加 Reel id 輪到 Ken，story_fbid permalink 輪到 Eddie",
      pageVideo.ok &&
        pageVideo.assigneeStaffId === kenId &&
        storyLink.ok &&
        storyLink.assigneeStaffId === eddieId &&
        cursorOf(appDb)?.version === 1
    );

    const secondOther = site.upsertSiteComment({
      source: "facebook",
      external_id: "other-post-2",
      author_name: "下一輪",
      body: "普通帖",
      meta_sender_id: "cust-other-2",
      meta_surface: "comment",
      meta_post_id: OTHER_REEL,
      meta_post_permalink: `https://www.facebook.com/reel/${OTHER_REEL}/`,
      meta_post_caption: "360 Rosso",
    });
    check(
      "指定來源之後，下一則其他帖文接 Eddie 的下一位 Wing",
      secondOther.ok &&
        secondOther.assigneeStaffId === wingId &&
        cursorOf(appDb)?.last_username === "wing" &&
        cursorOf(appDb)?.version === 2 &&
        pairCursorOf(appDb)?.last_username === "eddie"
    );
    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(SLA_UNTIL, kenId);
    const thirdOther = site.upsertSiteComment({
      source: "instagram",
      external_id: "other-post-3",
      author_name: "再下一輪",
      body: "普通 IG",
      meta_sender_id: "cust-other-3",
      meta_surface: "comment",
      meta_post_id: "178900000000099",
      meta_post_permalink: "https://www.instagram.com/p/NotThisReel/",
    });
    const fourthOther = site.upsertSiteComment({
      source: "facebook",
      external_id: "other-post-4",
      author_name: "跳過 Ken",
      body: "Ken 暫停所以輪到 Eddie",
      meta_sender_id: "cust-other-4",
      meta_surface: "comment",
      meta_post_id: "5555555555_6666666666",
    });
    check(
      "Ken 暫停自動派單時，輪流跳過佢同 Jason，但唔清暫停",
      thirdOther.ok &&
        thirdOther.assigneeStaffId === eddieId &&
        fourthOther.ok &&
        fourthOther.assigneeStaffId === wingId &&
        usernameOf(appDb, fourthOther.assigneeStaffId) !== "tony" &&
        usernameOf(appDb, fourthOther.assigneeStaffId) !== "ken" &&
        slaOf(appDb, kenId)?.delay_count === 2 &&
        slaOf(appDb, kenId)?.suspended_from === SLA_FROM &&
        slaOf(appDb, kenId)?.suspended_until === SLA_UNTIL &&
        slaOf(appDb, kenId)?.suspensions_started === 1 &&
        slaOf(appDb, kenId)?.updated_at === SLA_UPDATED
    );

    const duringPause = site.upsertSiteComment({
      source: "instagram",
      external_id: "ig-during-pause",
      author_name: "暫停期間",
      body: "仍然 Ken",
      meta_sender_id: "cust-pause",
      meta_surface: "comment",
      meta_post_id: IG_MEDIA,
      meta_post_permalink: `https://www.instagram.com/p/${SHORTCODE}/`,
    });
    check(
      "Ken 暫停期間，輪到 Wing 就仍然派 Wing，唔改派 Benjamin，暫停紀錄同公司游標都唔變",
      duringPause.ok &&
        duringPause.assigneeStaffId === wingId &&
        duringPause.assigneeStaffId !== benjaminId &&
        duringPause.assigneeStaffId !== jasonId &&
        cursorOf(appDb)?.last_username === "wing" &&
        cursorOf(appDb)?.version === 4 &&
        pairCursorOf(appDb)?.last_username === "wing" &&
        slaOf(appDb, kenId)?.suspended_until === SLA_UNTIL &&
        slaOf(appDb, kenId)?.delay_count === 2 &&
        slaOf(appDb, kenId)?.updated_at === SLA_UPDATED
    );

    appDb
      .prepare(
        `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
         VALUES ('85261110001', 'Wing 私人', 'staff', ?, 1)`
      )
      .run(wingId);
    const personal = wa.routeWhatsAppInbound({
      toPhone: "85261110001",
      fromPhone: "85294440009",
      body: "打去同事私人號",
      externalId: "wamid.PERSONAL-REEL",
      authorName: "私人客",
      originSite: "facebook",
      metaPostId: FB_REEL,
      metaPostPermalink: FB_REEL_URL,
      metaPostCaption: "Ferrari 360",
    });
    check(
      "同事個人 WhatsApp 即使帶呢條 Reel，仍然派畀該同事",
      personal.ok &&
        personal.assigneeStaffId === wingId &&
        cursorOf(appDb)?.version === 4 &&
        pairCursorOf(appDb)?.last_username === "wing"
    );
    const personalText = wa.routeWhatsAppInbound({
      toPhone: "85261110001",
      fromPhone: "85294440010",
      body: "360 Challenge Stradale 幾多錢",
      externalId: "wamid.PERSONAL-TEXT",
      authorName: "私人客二",
      metaPostPermalink: FB_ME_SHORT,
      metaPostId: CTWA_SOURCE_ID,
    });
    check(
      "同事個人 WhatsApp 即使句子問 360 CS，仍然派畀該同事，兩個游標都唔郁",
      personalText.ok &&
        personalText.assigneeStaffId === wingId &&
        cursorOf(appDb)?.version === 4 &&
        pairCursorOf(appDb)?.last_username === "wing"
    );

    const sameDone = site.upsertSiteComment({
      source: "facebook",
      external_id: "hist-done-same",
      author_name: "歷史完成甲",
      body: "幾多錢",
      meta_post_id: FB_COMPOSITE,
      meta_post_permalink: FB_REEL_URL,
      meta_surface: "comment",
    });
    const sameDoneRow = stored(appDb, "facebook", "hist-done-same");
    check(
      "已完成跟進如果內容冇變，保持已完成同原負責人",
      sameDone.ok &&
        sameDone.created === false &&
        sameDoneRow.status === "done" &&
        sameDoneRow.assignee_staff_id === eddieId &&
        sameDoneRow.body === "幾多錢" &&
        sameDoneRow.meta_post_caption === "完成 caption"
    );

    const reopened = site.upsertSiteComment({
      source: "facebook",
      external_id: "hist-done-reopen",
      author_name: "歷史完成乙",
      body: "幾多錢，可唔可以睇車",
      meta_post_id: FB_COMPOSITE,
      meta_surface: "comment",
      meta_sender_id: "cust-reopen",
    });
    const reopenedRow = stored(appDb, "facebook", "hist-done-reopen");
    check(
      "已完成跟進如果產品本身會重開，重開之後保持原負責人 Eddie，唔進入 360 CS 輪流，caption 保留",
      reopened.ok &&
        reopenedRow.status === "open" &&
        reopenedRow.assignee_staff_id === eddieId &&
        pairCursorOf(appDb)?.last_username === "wing" &&
        cursorOf(appDb)?.version === 4 &&
        reopenedRow.body === "幾多錢，可唔可以睇車" &&
        reopenedRow.meta_post_caption === "重開 caption"
    );

    appDb.prepare(`UPDATE comments SET assignee_staff_id = ? WHERE external_id = 'hist-open-composite'`).run(eddieId);
    const secondOnce = sourceAssign.assignPinnedSourceThreadsOnce();
    const movedBack = stored(appDb, "facebook", "hist-open-composite");
    check(
      "boot 標記寫入之後唔會再改派",
      secondOnce.applied === false &&
        secondOnce.reassigned === 0 &&
        movedBack.assignee_staff_id === eddieId &&
        movedBack.status === "open"
    );

    const kenRow = appDb.prepare(`SELECT is_admin, active, password_hash FROM staff WHERE username = 'ken'`).get() as {
      is_admin: number;
      active: number;
      password_hash: string;
    };
    check(
      "Ken 仍然係在職同事，密碼同角色冇改",
      kenRow.is_admin === 0 && kenRow.active === 1 && kenRow.password_hash === KEN_HASH
    );

    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(SLA_UNTIL_PAST, kenId);
    appDb
      .prepare(
        `INSERT INTO staff_reply_sla (
           staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at
         ) VALUES (?, 1, ?, ?, 1, ?)`
      )
      .run(benjaminId, SLA_FROM, SLA_UNTIL, SLA_UPDATED);
    const preferKen = site.upsertSiteComment({
      source: "facebook",
      external_id: "text-prefer-ken",
      author_name: "句子客",
      body: "360 CS 幾多錢",
      meta_sender_id: "cust-text-ken",
      meta_surface: "comment",
      meta_post_id: OTHER_POST,
      meta_post_permalink: "https://www.facebook.com/GloriousMotors/posts/2222222222",
      meta_post_caption: "Ferrari 360 Challenge Stradale Rosso",
    });
    check(
      "輪到 Ken 的新 360 CS 派 Ken；Benjamin 暫停都唔會派畀佢，caption 唔算，公司游標唔推進",
      preferKen.ok &&
        preferKen.assigneeStaffId === kenId &&
        preferKen.comment.body === "360 CS 幾多錢" &&
        preferKen.comment.meta_post_caption === "Ferrari 360 Challenge Stradale Rosso" &&
        cursorOf(appDb)?.version === 4 &&
        pairCursorOf(appDb)?.last_username === "ken" &&
        slaOf(appDb, benjaminId)?.delay_count === 1 &&
        slaOf(appDb, kenId)?.delay_count === 2
    );

    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(SLA_UNTIL, kenId);
    const bothFirst = site.upsertSiteComment({
      source: "instagram",
      external_id: "text-both-paused-1",
      author_name: "兩位都暫停",
      body: "360-CS",
      meta_sender_id: "cust-both-1",
      meta_surface: "comment",
      meta_post_id: "178900000000111",
    });
    const bothSecond = site.upsertSiteComment({
      source: "glorious_web",
      external_id: "text-both-paused-2",
      author_name: "官網客",
      body: "想問 360 challenge stradale",
    });
    check(
      "Ken 暫停就跳過佢，派 Eddie 然後 Wing，唔派 Benjamin，唔改逾時次數",
      bothFirst.ok &&
        bothFirst.assigneeStaffId === eddieId &&
        bothFirst.assigneeStaffId !== benjaminId &&
        bothFirst.assigneeStaffId !== jasonId &&
        bothSecond.ok &&
        bothSecond.assigneeStaffId === wingId &&
        bothSecond.assigneeStaffId !== benjaminId &&
        bothSecond.assigneeStaffId !== jasonId &&
        cursorOf(appDb)?.version === 4 &&
        slaOf(appDb, benjaminId)?.delay_count === 1 &&
        slaOf(appDb, benjaminId)?.suspended_until === SLA_UNTIL &&
        slaOf(appDb, kenId)?.delay_count === 2 &&
        slaOf(appDb, kenId)?.suspended_until === SLA_UNTIL
    );

    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(SLA_UNTIL_PAST, benjaminId);
    appDb.prepare(`UPDATE staff_reply_sla SET suspended_until = ? WHERE staff_id = ?`).run(SLA_UNTIL_PAST, kenId);
    const shortOnly = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85293330011",
      body: "短連結入嚟",
      externalId: "wamid.FBME-ONLY",
      authorName: "短連結客",
      originSite: "facebook",
      metaPostPermalink: FB_ME_SHORT,
    });
    const adOnly = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85293330012",
      body: "只有廣告編號",
      externalId: "wamid.CTWA-ONLY",
      authorName: "廣告編號客",
      originSite: "facebook",
      metaPostId: CTWA_SOURCE_ID,
    });
    const otherShort = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85293330013",
      body: "另一條 fb.me",
      externalId: "wamid.FBME-OTHER",
      authorName: "其他短連結",
      originSite: "facebook",
      metaPostId: "1111111111_2222222222",
      metaPostPermalink: "https://fb.me/glorious-alphard",
      metaPostCaption: "360 Rosso",
    });
    const bareCompany = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85293330014",
      body: "想問 360",
      externalId: "wamid.BARE-360",
      authorName: "光是 360",
      metaPostId: OTHER_AD_ID,
    });
    check(
      "fb.me/4qUBixkb2 輪到 Ken、CTWA source_id 輪到 Eddie，其他短連結同光是 360 仍然公司輪流",
      shortOnly.ok &&
        shortOnly.assigneeStaffId === kenId &&
        shortOnly.comment.meta_post_permalink === FB_ME_SHORT &&
        adOnly.ok &&
        adOnly.assigneeStaffId === eddieId &&
        adOnly.comment.meta_post_id === CTWA_SOURCE_ID &&
        otherShort.ok &&
        otherShort.assigneeStaffId === kenId &&
        bareCompany.ok &&
        bareCompany.assigneeStaffId === eddieId &&
        cursorOf(appDb)?.last_username === "eddie" &&
        cursorOf(appDb)?.version === 6 &&
        pairCursorOf(appDb)?.last_username === "eddie" &&
        slaOf(appDb, kenId)?.delay_count === 2 &&
        slaOf(appDb, benjaminId)?.delay_count === 1
    );

    const ask = sourceAssign.customerMessageAsks360Cs;
    check(
      "客戶句子接受 360CS、360 CS、360-CS 同 Challenge Stradale 的大小寫",
      ask("360CS") &&
        ask("360 CS") &&
        ask("360  cs") &&
        ask("360-CS") &&
        ask("想問360CS價錢") &&
        ask("360 Challenge Stradale") &&
        ask("360 challenge stradale") &&
        ask("Ferrari 360  Challenge   Stradale 幾多")
    );
    check(
      "光是 360、Rosso、1360 CS、360 cars 唔算",
      !ask("360") &&
        !ask("想問 360") &&
        !ask("360 Rosso") &&
        !ask("Challenge Stradale") &&
        !ask("1360 CS") &&
        !ask("360 cars") &&
        !ask("360csv") &&
        !ask("") &&
        !ask(null)
    );

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const commentsApi = require("../services/comments") as typeof import("../services/comments");
    const benComment = commentsApi.getComment(keepBenjamin.id);
    const kenComment = commentsApi.getComment(keepKen.id);
    const kenView = { staffId: kenId, isAdmin: false };
    const wingView = { staffId: wingId, isAdmin: false };
    const benView = { staffId: benjaminId, isAdmin: true };
    const kenList = commentsApi.listComments({ viewer: kenView });
    check(
      "Ken 只見同只可以回自己負責的 360 CS，睇唔到 Benjamin 的",
      !!benComment &&
        !!kenComment &&
        !commentsApi.canViewComment(benComment, kenView) &&
        !commentsApi.canSendReply(benComment, kenView) &&
        commentsApi.canViewComment(kenComment, kenView) &&
        commentsApi.canSendReply(kenComment, kenView) &&
        kenList.every((row) => row.assignee_staff_id === kenId) &&
        kenList.some((row) => row.id === keepKen.id) &&
        !kenList.some((row) => row.id === keepBenjamin.id)
    );
    check(
      "Wing 睇唔到配對兩邊；Benjamin 係管理員所以睇到 Ken 的",
      !commentsApi.canViewComment(benComment!, wingView) &&
        !commentsApi.canViewComment(kenComment!, wingView) &&
        !commentsApi.canSendReply(kenComment!, wingView) &&
        commentsApi.canViewComment(kenComment!, benView) &&
        commentsApi.canSendReply(kenComment!, benView)
    );

    const match = sourceAssign.matchesPinnedSourcePost;
    check(
      "編號對照涵蓋 composite、story_fbid、Reel id、IG media、ig_id、shortcode",
      match(FB_COMPOSITE, null) &&
        match(FB_STORY, null) &&
        match(FB_REEL, null) &&
        match(IG_MEDIA, null) &&
        match(IG_ID, null) &&
        match(SHORTCODE, null) &&
        match(`317388328327472_${FB_REEL}`, null) &&
        match(null, FB_REEL_URL) &&
        match(null, `${IG_REEL_URL}?igsh=1`) &&
        match(null, `https://www.instagram.com/p/${SHORTCODE}/`) &&
        match(null, `https://www.instagram.com/reels/${SHORTCODE}`) &&
        match(null, `https://m.facebook.com/reel/${FB_REEL}`) &&
        match(null, `https://www.facebook.com/watch/?v=${FB_REEL}`) &&
        match(null, `https://www.facebook.com/permalink.php?story_fbid=${FB_STORY}&id=317388328327472`) &&
        match(null, `https://www.facebook.com/317388328327472/posts/${FB_STORY}`) &&
        match(null, FB_ME_SHORT) &&
        match(null, `${FB_ME_SHORT}/`) &&
        match(CTWA_SOURCE_ID, null) &&
        match(null, "https://www.facebook.com/story.php?story_fbid=1152546584163003&id=100063887056328")
    );
    check(
      "其他帖文、專頁 id、近似編號、其他 fb.me 同其他廣告編號唔當係呢條 Reel",
      !match(OTHER_POST, null) &&
        !match(OTHER_REEL, `https://www.facebook.com/reel/${OTHER_REEL}/`) &&
        !match("317388328327472", null) &&
        !match(`${FB_REEL}0`, null) &&
        !match(`${SHORTCODE}x`, null) &&
        !match(null, "https://example.com/reel/DgFFmL6KUjs/") &&
        !match(null, "https://fb.me/glorious-alphard") &&
        !match(OTHER_AD_ID, null) &&
        !match("100063887056328", null) &&
        !match(null, "javascript:alert(1)") &&
        !match(null, null)
    );

    const pinnedNames = appDb
      .prepare(
        `SELECT s.username AS username
         FROM comments c
         JOIN staff s ON s.id = c.assignee_staff_id
         WHERE c.external_id IN (
           'fb-composite-1', 'fb-reel-id-1', 'ig-media-1', 'ig-shortcode-1',
           'ig-dm-ferrari', 'fb-dm-ferrari', 'wamid.FERRARI-FB', 'wamid.FERRARI-IG',
           'fb-page-video', 'fb-story-fbid', 'ig-during-pause'
         )
         ORDER BY c.id ASC`
      )
      .all() as Array<{ username: string }>;
    check(
      "新入站的呢條 Reel 按 Eddie → Wing → Ken 輪流，Ken 暫停嗰則派 Wing，唔派 Benjamin",
      pinnedNames.map((row) => row.username).join(",") ===
        "eddie,wing,ken,eddie,wing,ken,eddie,wing,ken,eddie,wing"
    );

    const companyBeforeRotation = cursorOf(appDb);
    appDb.prepare(`DELETE FROM cs360_assign_state`).run();
    appDb.prepare(`DELETE FROM staff_reply_sla WHERE staff_id IN (?, ?, ?)`).run(eddieId, wingId, kenId);
    const fresh360 = (externalId: string) =>
      site.upsertSiteComment({
        source: "facebook",
        external_id: externalId,
        author_name: externalId,
        body: "360 CS 幾多錢",
        meta_sender_id: externalId,
        meta_surface: "comment",
        meta_post_id: OTHER_POST,
      });
    const rotated = [fresh360("rot-1"), fresh360("rot-2"), fresh360("rot-3"), fresh360("rot-4")];
    const rotatedNames = rotated.map((row) => (row.ok ? usernameOf(appDb!, row.assigneeStaffId) : "fail"));
    check(
      "清走游標之後，連續新 360 CS 係 Eddie → Wing → Ken → Eddie，Benjamin 同 Jason 唔會收到，公司游標唔前進",
      rotated.every((row) => row.ok) &&
        rotatedNames.join(",") === "eddie,wing,ken,eddie" &&
        !rotatedNames.includes("benjamin") &&
        !rotatedNames.includes("jason") &&
        cursorOf(appDb)?.last_username === companyBeforeRotation?.last_username &&
        cursorOf(appDb)?.version === companyBeforeRotation?.version &&
        cursorOf(appDb)?.last_staff_id === companyBeforeRotation?.last_staff_id &&
        pairCursorOf(appDb)?.last_username === "eddie" &&
        pairCursorOf(appDb)?.version === 4,
      rotatedNames.join(",")
    );
    const companyAfterPool = site.upsertSiteComment({
      source: "facebook",
      external_id: "rot-company-next",
      author_name: "公司線下一則",
      body: "普通查詢，另一條帖",
      meta_sender_id: "rot-company",
      meta_surface: "comment",
      meta_post_id: "7777777777_8888888888",
    });
    check(
      "360 CS 輪流之後公司線只前進一格到 Wing，360 CS 游標唔被公司線推進",
      companyAfterPool.ok &&
        companyAfterPool.assigneeStaffId === wingId &&
        cursorOf(appDb)?.version === (companyBeforeRotation?.version ?? 0) + 1 &&
        cursorOf(appDb)?.last_username === "wing" &&
        pairCursorOf(appDb)?.last_username === "eddie" &&
        pairCursorOf(appDb)?.version === 4
    );

    const pauseStaff = appDb.prepare(
      `INSERT INTO staff_reply_sla (
         staff_id, delay_count, suspended_from, suspended_until, suspensions_started, updated_at
       ) VALUES (?, 3, ?, ?, 1, ?)`
    );
    pauseStaff.run(eddieId, SLA_FROM, SLA_UNTIL, SLA_UPDATED);
    const skipEddie = [fresh360("rot-5"), fresh360("rot-6")];
    const skipNames = skipEddie.map((row) => (row.ok ? usernameOf(appDb!, row.assigneeStaffId) : "fail"));
    check(
      "Eddie 暫停就跳過，下一則 Wing 然後 Ken，唔派 Benjamin 或 Jason，公司游標唔前進",
      skipEddie.every((row) => row.ok) &&
        skipNames.join(",") === "wing,ken" &&
        !skipNames.includes("benjamin") &&
        !skipNames.includes("jason") &&
        cursorOf(appDb)?.version === (companyBeforeRotation?.version ?? 0) + 1 &&
        slaOf(appDb, eddieId)?.delay_count === 3 &&
        slaOf(appDb, eddieId)?.suspended_until === SLA_UNTIL,
      skipNames.join(",")
    );
    pauseStaff.run(wingId, SLA_FROM, SLA_UNTIL, SLA_UPDATED);
    pauseStaff.run(kenId, SLA_FROM, SLA_UNTIL, SLA_UPDATED);
    const allPaused = fresh360("rot-7");
    const allPausedName = allPaused.ok ? usernameOf(appDb!, allPaused.assigneeStaffId) : "fail";
    check(
      "Eddie、Wing、Ken 都暫停，新的 360 CS 仍然喺呢三位入面輪流，呢則係 Eddie，唔派 Benjamin 或 Jason，逾時次數唔改",
      allPaused.ok &&
        allPausedName === "eddie" &&
        pairCursorOf(appDb)?.last_username === "eddie" &&
        slaOf(appDb, eddieId)?.delay_count === 3 &&
        slaOf(appDb, wingId)?.delay_count === 3 &&
        slaOf(appDb, kenId)?.delay_count === 3 &&
        cursorOf(appDb)?.version === (companyBeforeRotation?.version ?? 0) + 1,
      allPausedName ?? "missing"
    );

    const keptBefore = {
      benjamin: stored(appDb, "instagram", "hist-keep-benjamin").assignee_staff_id,
      ken: stored(appDb, "whatsapp", "hist-keep-ken").assignee_staff_id,
      pair: pairCursorOf(appDb)?.version,
      company: cursorOf(appDb)?.version,
    };
    const benFollow = site.upsertSiteComment({
      source: "instagram",
      external_id: "hist-keep-benjamin",
      author_name: "歷史 Benjamin",
      body: "360 challenge stradale 價錢，再問一次",
      meta_surface: "comment",
      meta_sender_id: "ben-follow",
    });
    const kenFollow = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85290001111",
      body: "360 CS 再問",
      externalId: "hist-keep-ken",
      authorName: "歷史 Ken",
    });
    appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, status, assignee_staff_id, intake_kind, meta_surface
         ) VALUES ('facebook', 'hist-keep-jason', 'Jason 已派', '360 CS 已派', 'open', ?, 'site_comment', 'comment')`
      )
      .run(jasonId);
    const jasonFollow = site.upsertSiteComment({
      source: "facebook",
      external_id: "hist-keep-jason",
      author_name: "Jason 已派",
      body: "360 CS 再問多句",
      meta_surface: "comment",
      meta_sender_id: "jason-keep",
    });
    check(
      "已派給 Benjamin、Ken、Jason 的 360 CS 跟進都唔改負責人，兩個游標都唔前進",
      benFollow.ok &&
        stored(appDb, "instagram", "hist-keep-benjamin").assignee_staff_id === benjaminId &&
        stored(appDb, "instagram", "hist-keep-benjamin").assignee_staff_id === keptBefore.benjamin &&
        kenFollow.ok &&
        stored(appDb, "whatsapp", "hist-keep-ken").assignee_staff_id === kenId &&
        stored(appDb, "whatsapp", "hist-keep-ken").assignee_staff_id === keptBefore.ken &&
        jasonFollow.ok &&
        jasonFollow.assigneeStaffId === jasonId &&
        stored(appDb, "facebook", "hist-keep-jason").assignee_staff_id === jasonId &&
        pairCursorOf(appDb)?.version === keptBefore.pair &&
        cursorOf(appDb)?.version === keptBefore.company
    );

    if (failures.length) {
      console.error(`\n${failures.length} 項失敗`);
      return 1;
    }
    console.log("\n指定帖文派單示範通過");
    return 0;
  } finally {
    appDb?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
