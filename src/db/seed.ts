import "dotenv/config";
import path from "path";
import { looksLikeRenderPostgres, readPostgresUrl } from "./pg-config";
import { db, getDbPath, shutdownDatabase, usingPostgres } from "./index";
import { hashPassword } from "../auth/passwords";
import { autoAssignUnassigned } from "../services/assign";
import { formatUtcTimestamp } from "../services/reply-sla-clock";
import {
  applyPause3MonthlyOnce,
  liftWingReplySlaSuspensionOnce,
  resetBenjaminReplySlaOnce,
  resetKenReplySlaOnce,
  resetStaffReplySlaOnce,
} from "../services/reply-sla";
import { assignPinnedSourceThreadsOnce } from "../services/source-assign";
import { notifyNewComment } from "../services/push";
import { createStaffReply } from "../services/replies";
import { upsertObservedDealerListings } from "../services/twentyeightcar";
import { ensureCompanyWhatsAppLine } from "../services/whatsapp";
import type { CommentSource, EntryPath, IntakeKind, OriginSite } from "../types";

/** Default demo password — MUST be changed in production. */
export const DEMO_PASSWORD = "Glorious2026!";

/**
 * 可登入：五位管理員（eddie、tony、benjamin、vivian、raymond）+ 三位在職同事（wing、jason、ken）。
 * 全新資料庫插入次序係 eddie → wing → jason → tony → benjamin → vivian → ken → raymond，只影響 staff.id。
 * 登入係對住儲低嘅用戶名精確比對。同事用戶名一律儲小寫；已有「Raymond」會對齊做 raymond，同 Benjamin 一樣。
 * 自動派單唔包括 tony、benjamin、vivian、raymond（見 assign.ts 用戶名名單，唔係因為 is_admin）。
 * benjamin 任何時間都唔參與公司輪流，is_admin 維持 1。唔會因為過咗 2026-12-01 再加入。
 * 輪流次序：Eddie → Wing → 其餘在職、未排除同事（按 staff.id，Ken 排喺 Wing 後面）。唔計未完成數。
 * Jason 用用戶名排除，而且第一次啟動會把現有帳號設做收藏、顯示名改成 Jason (ex-staff)。之後重啟唔會再改。
 * 唔好把 Ken 寫入優先名單。已派畀 Benjamin 或 Jason 的留言唔會喺啟動時改負責人。
 * Eddie 都係管理員，但仍然參與自動派單。Raymond Chan 係管理員，唔參與自動派單。Ken 係同事（is_admin=0），會參與自動派單。
 * 舊種子收藏同事（kaixin、ming、mei、ho、yan、chun、sze、kit、yuki）唔再寫入。
 * 已有庫如果呢啲人仲喺 staff.id 5–13，啟動時會刪走（見 removeRetiredStaffById）。
 */
export const SEED_STAFF: Array<{
  username: string;
  display_name: string;
  is_admin: number;
  active: number;
}> = [
  { username: "eddie", display_name: "Eddie Lau", is_admin: 1, active: 1 },
  { username: "wing", display_name: "Wing Cheng", is_admin: 0, active: 1 },
  { username: "jason", display_name: "Jason Cheng", is_admin: 0, active: 1 },
  { username: "tony", display_name: "Tony Chan", is_admin: 1, active: 1 },
  { username: "benjamin", display_name: "Benjamin", is_admin: 1, active: 1 },
  { username: "vivian", display_name: "Vivian", is_admin: 1, active: 1 },
  { username: "ken", display_name: "Ken Kan", is_admin: 0, active: 1 },
  { username: "raymond", display_name: "Raymond Chan", is_admin: 1, active: 1 },
];

/**
 * 正式庫舊種子同事而家嘅 id。只刪呢個範圍。
 * 如果範圍入面有受保護同事（包括 Ken、Raymond），成個範圍唔刪。
 */
export const RETIRED_STAFF_ID_MIN = 5;
export const RETIRED_STAFF_ID_MAX = 13;

/** id 5–13 一旦包含呢啲用戶名，就唔刪任何人。 */
export const STAFF_DELETE_PROTECTED_USERNAMES = [
  "eddie",
  "wing",
  "jason",
  "tony",
  "benjamin",
  "vivian",
  "ken",
  "raymond",
] as const;

export interface RetiredStaffRow {
  id: number;
  username: string;
  display_name: string;
}

export interface RetiredStaffRemoval {
  removed: RetiredStaffRow[];
  skipped: boolean;
  blocked: RetiredStaffRow[];
  /** 因為範圍內有受保護同事而一併留低嘅其他列。 */
  withheld: RetiredStaffRow[];
}

interface DemoComment {
  source: CommentSource;
  external_id: string;
  author_name: string;
  body: string;
  vehicle_ref: string | null;
  status?: "open" | "in_progress" | "done";
  /** 只有 WhatsApp 先至用。網站／IG 留言會強制係 site_comment、origin 空。 */
  origin_site?: OriginSite | null;
  /** 28car 留言板，或留言區入面嘅 WhatsApp 連結。 */
  entry_path?: EntryPath | null;
}

/**
 * 示範留言嘅完整名單。`npm run clear:demo` 只刪呢啲 (source, external_id)，
 * 唔會用前綴掃走真實 28car 留言板，亦唔會刪 Meta `wamid.*`。
 * 種子前綴（只供人讀，程式用下面完整 id）：
 * `28c-`、`gw-`、`fb-3001`–`fb-3006`、`ig-5001`/`ig-5002`、
 * `wa-direct-`、`wa-28car-`、`wa-gw-`、`wa-fb-`、`wa-ig-`、
 * 同埋 `28car:s2806213:demo-buyer`。
 */
export const DEMO_COMMENTS: DemoComment[] = [
  {
    source: "28car",
    external_id: "28c-1001",
    author_name: "阿強",
    body: "Alphard 2019 還可以議價嗎？想週末去葵涌陳列室睇車。",
    vehicle_ref: "Alphard 2019",
  },
  {
    source: "28car",
    external_id: "28car:s2806213:demo-buyer",
    author_name: "李先生",
    body: "我想喺 28car 留言板問麥拿倫 720S，星期六下午可唔可以睇車？",
    vehicle_ref: "s2806213 麥拿倫 720S 2017",
    entry_path: "28car_board",
  },
  {
    source: "28car",
    external_id: "28c-1002",
    author_name: "Miss Chan",
    body: "Vellfire 有冇現貨？想了解分期詳情。",
    vehicle_ref: "Vellfire",
  },
  {
    source: "28car",
    external_id: "28c-1003",
    author_name: "David",
    body: "Toyota Noah 里程係咪真？可唔可以安排驗車？",
    vehicle_ref: "Toyota Noah",
  },
  {
    source: "28car",
    external_id: "28c-1004",
    author_name: "阿雯",
    body: "Hiace 客貨車有冇白色？預算 20 萬左右。",
    vehicle_ref: "Hiace",
    status: "in_progress",
  },
  {
    source: "28car",
    external_id: "28c-1005",
    author_name: "Ken",
    body: "想問 Prius 混能稅同保險大概幾多？",
    vehicle_ref: "Prius",
  },
  {
    source: "28car",
    external_id: "28c-1006",
    author_name: "Mrs. Wong",
    body: "Lexus NX 有冇低里數貨？謝謝。",
    vehicle_ref: "Lexus NX",
    status: "done",
  },
  {
    source: "glorious_web",
    external_id: "gw-2001",
    author_name: "訪客",
    body: "想預約星期六參觀葵涌陳列室睇 Alphard。",
    vehicle_ref: "Alphard",
  },
  {
    source: "glorious_web",
    external_id: "gw-2002",
    author_name: "陳先生",
    body: "請問日本拍賣代購流程同時間大概幾耐？",
    vehicle_ref: null,
  },
  {
    source: "glorious_web",
    external_id: "gw-2003",
    author_name: "Tracy",
    body: "官網有寫保養計劃，想了解詳情同價錢。",
    vehicle_ref: null,
    status: "in_progress",
  },
  {
    source: "glorious_web",
    external_id: "gw-2004",
    author_name: "Jason",
    body: "有冇 RAV4 混合動力？想 mid-size SUV。",
    vehicle_ref: "RAV4",
  },
  {
    source: "glorious_web",
    external_id: "gw-2005",
    author_name: "小美",
    body: "聯絡表格已填，請回電 9xxx-xxxx，方便下午。",
    vehicle_ref: null,
  },
  {
    source: "glorious_web",
    external_id: "gw-2006",
    author_name: "Andy",
    body: "想換車：現有 Camry 2016 可唔可以 trade-in？",
    vehicle_ref: "Camry 2016",
  },
  {
    source: "facebook",
    external_id: "fb-3001",
    author_name: "FB用戶·阿華",
    body: "帖文入面架黑色 Alphard 仲喺度嗎？PM 請回。",
    vehicle_ref: "Alphard 黑色",
  },
  {
    source: "facebook",
    external_id: "fb-3002",
    author_name: "FB用戶·Cindy",
    body: "幾時有下一次新車到港？想跟進。",
    vehicle_ref: null,
  },
  {
    source: "facebook",
    external_id: "fb-3003",
    author_name: "FB用戶·Louis",
    body: "可以 WhatsApp 聯絡嗎？留言好耐未見回覆。",
    vehicle_ref: null,
    status: "in_progress",
  },
  {
    source: "facebook",
    external_id: "fb-3004",
    author_name: "FB用戶·May",
    body: "廣告入面 Voxy 價錢包唔包稅？",
    vehicle_ref: "Voxy",
  },
  {
    source: "facebook",
    external_id: "fb-3005",
    author_name: "FB用戶·Tommy",
    body: "讚好咗專頁，想問有冇員工優惠？朋友介紹。",
    vehicle_ref: null,
  },
  {
    source: "facebook",
    external_id: "fb-3006",
    author_name: "FB用戶·Grace",
    body: "想睇下二手 MPV 清單，有連結嗎？",
    vehicle_ref: "MPV",
  },
  {
    source: "28car",
    external_id: "28c-1007",
    author_name: "Peter",
    body: "Esquire 七人車有冇自動泊車版本？",
    vehicle_ref: "Esquire",
  },
  {
    source: "glorious_web",
    external_id: "gw-2007",
    author_name: "梁小姐",
    body: "想約平日晚上去陳列室，可以嗎？",
    vehicle_ref: null,
  },
  {
    source: "whatsapp",
    external_id: "wa-direct-4001",
    author_name: "周先生",
    body: "我直接打去公司 WhatsApp 總機，冇經過 28car、官網、Facebook 或者 Instagram。想約星期六睇 Alphard。",
    vehicle_ref: "Alphard",
  },
  {
    source: "whatsapp",
    external_id: "wa-28car-4002",
    author_name: "陳生",
    body: "我喺 28car 留言區入面撳咗 WhatsApp 連結（api.whatsapp.com/send?phone=85221740001）先至聯絡你哋，想問 Vellfire 有冇現貨。呢則唔係留言板文字。",
    vehicle_ref: "Vellfire",
    origin_site: "28car",
    entry_path: "28car_wa_link",
  },
  {
    source: "whatsapp",
    external_id: "wa-gw-4003",
    author_name: "何太",
    body: "我喺東榮官網撳咗 WhatsApp 連結。想問日本拍賣代購，唔係官網表格留言。",
    vehicle_ref: null,
    origin_site: "glorious_web",
  },
  {
    source: "whatsapp",
    external_id: "wa-fb-4004",
    author_name: "Lucy",
    body: "Facebook 廣告入面撳咗 WhatsApp。想問 Voxy 包唔包稅。唔係專頁留言。",
    vehicle_ref: "Voxy",
    origin_site: "facebook",
  },
  {
    source: "instagram",
    external_id: "ig-5001",
    author_name: "IG用戶·阿偉",
    body: "我喺東榮 Instagram 帖文下面留言，想問黑色 Alphard 仲喺唔喺度。呢則唔係官網表格，亦唔係 WhatsApp。",
    vehicle_ref: "Alphard 黑色",
  },
  {
    source: "instagram",
    external_id: "ig-5002",
    author_name: "IG用戶·Ken",
    body: "Instagram 私訊：想約睇 Vellfire，請直接喺 IG 回覆我。",
    vehicle_ref: "Vellfire",
  },
  {
    source: "whatsapp",
    external_id: "wa-ig-5003",
    author_name: "Mandy",
    body: "我喺 Instagram 簡介撳咗連結（去 glorious.hk，utm_source=ig，link in bio），再經 WhatsApp 聯絡。想問星期六可唔可以睇 Alphard。",
    vehicle_ref: "Alphard",
    origin_site: "instagram",
  },
  {
    source: "whatsapp",
    external_id: "wa-ig-5004",
    author_name: "IG · Jason",
    body: "我喺 Instagram 撳咗 WhatsApp，唔係喺帖文留言。想問 Hiace 有冇白色。",
    vehicle_ref: "Hiace",
    origin_site: "instagram",
  },
];

const DEMO_REPLIES: Array<{ source: CommentSource; external_id: string; username: string; body: string }> = [
  {
    source: "28car",
    external_id: "28c-1001",
    username: "wing",
    body: "阿強你好，Alphard 2019 週末可以嚟葵涌陳列室睇。價錢可以再傾，我哋會預留架車。",
  },
  {
    source: "28car",
    external_id: "28c-1001",
    username: "tony",
    body: "我補充：星期六下午兩點陳列室有同事。",
  },
  {
    source: "glorious_web",
    external_id: "gw-2001",
    username: "wing",
    body: "已收到星期六參觀預約。請回覆方便時間，我哋會喺呢條官網留言跟進。",
  },
  {
    source: "facebook",
    external_id: "fb-3001",
    username: "jason",
    body: "黑色 Alphard 仲喺度。詳細規格我留喺呢條 Facebook 留言。",
  },
  {
    source: "instagram",
    external_id: "ig-5001",
    username: "wing",
    body: "阿偉你好，黑色 Alphard 仲喺度。呢則係 Instagram 留言，我喺收件箱回覆，唔使轉去 WhatsApp。",
  },
  {
    source: "whatsapp",
    external_id: "wa-28car-4002",
    username: "tony",
    body: "陳生你好，Vellfire 有現貨。你呢則係由 28car 撳 WhatsApp 入嚟，我喺系統內回覆。",
  },
  {
    source: "whatsapp",
    external_id: "wa-ig-5003",
    username: "wing",
    body: "Mandy 你好，星期六可以睇車。你呢則係由 Instagram 簡介連結（utm_source=ig）入嚟嘅 WhatsApp，唔係官網留言。",
  },
  {
    source: "whatsapp",
    external_id: "wa-direct-4001",
    username: "tony",
    body: "周先生你好，星期六可以睇 Alphard。呢則係直接打嚟公司 WhatsApp。",
  },
  {
    source: "whatsapp",
    external_id: "wa-direct-4001",
    username: "wing",
    body: "葵涌陳列室星期六 11:00–18:00，到時報我個名就得。",
  },
];

const UPSERT_STAFF_SQL = `
  INSERT INTO staff (username, display_name, password_hash, is_admin, active)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(username) DO UPDATE SET
    display_name = excluded.display_name,
    is_admin = excluded.is_admin,
    active = excluded.active
`;

/**
 * 已有「Benjamin」但用戶名唔係小寫 benjamin（例如 Benjamin），或者顯示名係 Benjamin／Benjamin …，
 * 而標準帳號未存在：改成 username=benjamin，之後 upsert 升做管理員。唔會另開一列，亦唔改密碼。
 * 標準帳號已經存在就唔改其他列。
 */
function adoptBenjaminUsername(): void {
  const row = db
    .prepare(
      `
      SELECT id
      FROM staff
      WHERE username != 'benjamin'
        AND NOT EXISTS (SELECT 1 FROM staff WHERE username = 'benjamin')
        AND (
          lower(username) = 'benjamin'
          OR lower(trim(display_name)) = 'benjamin'
          OR lower(trim(display_name)) LIKE 'benjamin %'
        )
      ORDER BY CASE WHEN lower(username) = 'benjamin' THEN 0 ELSE 1 END, id ASC
      LIMIT 1
      `
    )
    .get() as { id: number } | undefined;
  if (!row) return;
  db.prepare(`UPDATE staff SET username = 'benjamin' WHERE id = ?`).run(row.id);
}

/**
 * 已有「Vivian」但用戶名唔係小寫 vivian（例如 Vivian），或者顯示名係 Vivian／Vivian …，
 * 而標準帳號未存在：改成 username=vivian，之後 upsert 升做管理員。唔會另開一列，亦唔改密碼。
 * 標準帳號已經存在就唔改其他列。同 Benjamin 一樣。
 */
function adoptVivianUsername(): void {
  const row = db
    .prepare(
      `
      SELECT id
      FROM staff
      WHERE username != 'vivian'
        AND NOT EXISTS (SELECT 1 FROM staff WHERE username = 'vivian')
        AND (
          lower(username) = 'vivian'
          OR lower(trim(display_name)) = 'vivian'
          OR lower(trim(display_name)) LIKE 'vivian %'
        )
      ORDER BY CASE WHEN lower(username) = 'vivian' THEN 0 ELSE 1 END, id ASC
      LIMIT 1
      `
    )
    .get() as { id: number } | undefined;
  if (!row) return;
  db.prepare(`UPDATE staff SET username = 'vivian' WHERE id = ?`).run(row.id);
}

/**
 * 已有「Raymond Chan」但用戶名唔係小寫 raymond（例如 Raymond），或者顯示名係 Raymond／Raymond …，
 * 而標準帳號未存在：改成 username=raymond，之後 upsert 升做管理員。唔會另開一列，亦唔改密碼。
 * 標準帳號已經存在就唔改其他列。同 Benjamin 一樣。
 */
function adoptRaymondUsername(): void {
  const row = db
    .prepare(
      `
      SELECT id
      FROM staff
      WHERE username != 'raymond'
        AND NOT EXISTS (SELECT 1 FROM staff WHERE username = 'raymond')
        AND (
          lower(username) = 'raymond'
          OR lower(trim(display_name)) = 'raymond'
          OR lower(trim(display_name)) LIKE 'raymond %'
        )
      ORDER BY CASE WHEN lower(username) = 'raymond' THEN 0 ELSE 1 END, id ASC
      LIMIT 1
      `
    )
    .get() as { id: number } | undefined;
  if (!row) return;
  db.prepare(`UPDATE staff SET username = 'raymond' WHERE id = ?`).run(row.id);
}

/**
 * 已有「Ken Kan」但用戶名唔係小寫 ken，或者顯示名係 Ken Kan／Ken Kan …，
 * 而標準帳號未存在：改成 username=ken，之後 upsert 做成在職同事。唔會另開一列，亦唔改密碼。
 * 標準帳號已經存在就唔改其他列。
 */
function adoptKenUsername(): void {
  const row = db
    .prepare(
      `
      SELECT id
      FROM staff
      WHERE username != 'ken'
        AND NOT EXISTS (SELECT 1 FROM staff WHERE username = 'ken')
        AND (
          lower(username) = 'ken'
          OR lower(trim(display_name)) = 'ken kan'
          OR lower(trim(display_name)) LIKE 'ken kan %'
        )
      ORDER BY CASE WHEN lower(username) = 'ken' THEN 0 ELSE 1 END, id ASC
      LIMIT 1
      `
    )
    .get() as { id: number } | undefined;
  if (!row) return;
  db.prepare(`UPDATE staff SET username = 'ken' WHERE id = ?`).run(row.id);
}

/**
 * 以 username 做 upsert：衝突時更新 display_name、is_admin、active。
 * 密碼只喺新插入嗰陣寫入示範密碼；已存在嘅 password_hash 唔覆寫，
 * 避免同事改咗密碼之後再跑 seed 被重設。
 * 如果 Benjamin、Vivian、Raymond Chan 或 Ken Kan 已經存在（用戶名大小寫唔同，或顯示名對得上），對齊同一列，唔會重複。
 * Ken 會寫成在職同事（is_admin=0）。Benjamin、Vivian、Raymond 仍然係管理員。
 * 跟住嘗試刪走 staff.id 5–13。範圍入面有受保護同事就唔刪。
 */
export function applySeedStaff(): void {
  const insertStaff = db.prepare(UPSERT_STAFF_SQL);

  const passwordHash = hashPassword(DEMO_PASSWORD);
  const staffTx = db.transaction(() => {
    adoptBenjaminUsername();
    adoptVivianUsername();
    adoptRaymondUsername();
    adoptKenUsername();
    for (const s of SEED_STAFF) {
      insertStaff.run(s.username, s.display_name, passwordHash, s.is_admin, s.active);
    }
  });
  staffTx();
  removeRetiredStaffById();
}

/**
 * 已有同事嘅庫用：只補或者升級 Benjamin 做在職管理員（同 Tony 一樣 is_admin=1、active=1）。
 * 唔改其他同事，唔覆寫已有密碼，唔降 Tony。
 */
export function ensureBenjaminAdmin(): void {
  const seed = SEED_STAFF.find((s) => s.username === "benjamin");
  if (!seed) return;
  const insertStaff = db.prepare(UPSERT_STAFF_SQL);
  const passwordHash = hashPassword(DEMO_PASSWORD);
  const tx = db.transaction(() => {
    adoptBenjaminUsername();
    insertStaff.run(seed.username, seed.display_name, passwordHash, seed.is_admin, seed.active);
  });
  tx();
}

/**
 * 已有同事嘅庫用：只補或者升級 Vivian 做在職管理員（同 Benjamin 一樣 is_admin=1、active=1）。
 * 唔改其他同事，唔覆寫已有密碼，唔降 Tony、Benjamin、Eddie。
 */
export function ensureVivianAdmin(): void {
  const seed = SEED_STAFF.find((s) => s.username === "vivian");
  if (!seed) return;
  const insertStaff = db.prepare(UPSERT_STAFF_SQL);
  const passwordHash = hashPassword(DEMO_PASSWORD);
  const tx = db.transaction(() => {
    adoptVivianUsername();
    insertStaff.run(seed.username, seed.display_name, passwordHash, seed.is_admin, seed.active);
  });
  tx();
}

/**
 * 已有同事嘅庫用：只補或者升級 Raymond Chan 做在職管理員（同 Benjamin 一樣 is_admin=1、active=1）。
 * 唔改其他同事，唔覆寫已有密碼，唔降 Tony、Benjamin、Vivian、Eddie，亦唔改 Ken。
 */
export function ensureRaymondAdmin(): void {
  const seed = SEED_STAFF.find((s) => s.username === "raymond");
  if (!seed) return;
  const insertStaff = db.prepare(UPSERT_STAFF_SQL);
  const passwordHash = hashPassword(DEMO_PASSWORD);
  const tx = db.transaction(() => {
    adoptRaymondUsername();
    insertStaff.run(seed.username, seed.display_name, passwordHash, seed.is_admin, seed.active);
  });
  tx();
}

/**
 * 已有同事嘅庫用：只補或者將 Ken Kan 對齊做在職同事（is_admin=0、active=1，參與自動派單）。
 * 唔改其他同事，唔覆寫已有密碼，唔降 Tony、Benjamin、Vivian、Eddie。
 * 已有 is_admin=1 會改成 0。新帳號先用示範密碼。
 */
export function ensureKenColleague(): void {
  const seed = SEED_STAFF.find((s) => s.username === "ken");
  if (!seed) return;
  const insertStaff = db.prepare(UPSERT_STAFF_SQL);
  const passwordHash = hashPassword(DEMO_PASSWORD);
  const tx = db.transaction(() => {
    adoptKenUsername();
    insertStaff.run(seed.username, seed.display_name, passwordHash, seed.is_admin, seed.active);
  });
  tx();
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/**
 * 已有庫（包括 Render Postgres）用：刪走 staff.id 5–13，令同事名單唔再顯示呢啲列，亦唔可以登入或被自動派單。
 * 刪之前先解開留言負責人、回覆、推送同個人 WhatsApp。留言本身留低，負責人改做未派。
 * 如果範圍入面有 Eddie、Wing、Jason、Tony、Benjamin、Vivian、Ken 或 Raymond，成個範圍唔刪。
 * 範圍入面同時有其他人先至寫錯誤日誌。全新 seed 嘅 id 5–8 係 Benjamin、Vivian、Ken、Raymond，所以會靜靜跳過。
 * 舊正式庫呢個範圍係收藏種子同事，先至會刪。
 * 重複呼叫係安全嘅：範圍空咗就唔做。
 */
export function removeRetiredStaffById(): RetiredStaffRemoval {
  const run = db.transaction((): RetiredStaffRemoval => {
    const rows = db
      .prepare(
        `SELECT id, username, display_name
         FROM staff
         WHERE id BETWEEN ? AND ?
         ORDER BY id ASC`
      )
      .all(RETIRED_STAFF_ID_MIN, RETIRED_STAFF_ID_MAX) as RetiredStaffRow[];
    if (rows.length === 0) return { removed: [], skipped: false, blocked: [], withheld: [] };

    const protectedNames = new Set<string>(STAFF_DELETE_PROTECTED_USERNAMES.map((name) => name.toLowerCase()));
    const blocked = rows.filter((row) => protectedNames.has(row.username.toLowerCase()));
    if (blocked.length > 0) {
      const withheld = rows.filter((row) => !protectedNames.has(row.username.toLowerCase()));
      return { removed: [], skipped: true, blocked, withheld };
    }

    const ids = rows.map((row) => row.id);
    const marks = placeholders(ids.length);
    db.prepare(
      `UPDATE comments
       SET assignee_staff_id = NULL, updated_at = datetime('now')
       WHERE assignee_staff_id IN (${marks})`
    ).run(...ids);
    db.prepare(
      `DELETE FROM message_media
       WHERE reply_id IN (SELECT id FROM comment_replies WHERE staff_id IN (${marks}))`
    ).run(...ids);
    db.prepare(
      `UPDATE comment_message_keys
       SET reply_id = NULL
       WHERE reply_id IN (SELECT id FROM comment_replies WHERE staff_id IN (${marks}))`
    ).run(...ids);
    db.prepare(`DELETE FROM comment_replies WHERE staff_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM push_subscriptions WHERE staff_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM whatsapp_lines WHERE staff_id IN (${marks})`).run(...ids);
    db.prepare(`DELETE FROM staff WHERE id IN (${marks})`).run(...ids);
    return { removed: rows, skipped: false, blocked: [], withheld: [] };
  });

  const result = run();
  if (result.skipped && result.withheld.length > 0) {
    const who = result.blocked.map((row) => `#${row.id} ${row.username} ${row.display_name}`).join("、");
    const left = result.withheld.map((row) => `#${row.id} ${row.username} ${row.display_name}`).join("、");
    console.error(
      `[staff] 拒絕刪除 staff id ${RETIRED_STAFF_ID_MIN}–${RETIRED_STAFF_ID_MAX}：範圍內有受保護同事（${who}）。呢個範圍全部保留，包括 ${left}。`
    );
    return result;
  }
  if (result.removed.length > 0) {
    const who = result.removed.map((row) => `#${row.id} ${row.username} ${row.display_name}`).join("、");
    console.log(`[staff] 已從同事名單移除 id ${RETIRED_STAFF_ID_MIN}–${RETIRED_STAFF_ID_MAX}：${who}`);
  }
  return result;
}

/**
 * 2026-11-20 一次過：清走暫停同本輪逾時次數，並把 suspensions_started 未滿 1 的人設成 1。
 * 標記寫入 app_boot_once 之後，重啟唔會再清。唔會重開舊訊息時限。
 * 必須喺同事名單對齊之後先跑，先至包括今次先補上嘅 Ken 同 Raymond。
 * 跟住先至跑 Ken 的一次過歸零。暫停長度而家一律 3 日，唔再睇 suspensions_started。
 */
function resetReplySlaOnceOnBoot(): void {
  const result = resetStaffReplySlaOnce();
  if (result.applied) {
    console.log(
      `[boot] 已一次過清除 ${result.staff} 位同事嘅回覆逾時暫停同本輪次數。suspensions_started 未滿 1 的人設成 1（呢個舊標記保留，唔會再跑）。每次累積 3 次逾時都暫停 3 日。唔會重開舊訊息的時限，亦唔會補記逾時。`
    );
  }
  resetKenReplySlaOnceOnBoot();
  resetBenjaminReplySlaOnceOnBoot();
  liftWingReplySlaSuspensionOnceOnBoot();
}

/**
 * 一次過：未完成、而且係 360 CS 的對話改入 Benjamin／Ken。
 * 標記 assign_360_cs_benjamin_ken_20261201 寫入之後，重啟唔會再改派。
 * 新的 Eddie → Wing → Ken 輪流唔經呢度，亦唔好另開新 key 去改已派對話。
 * 舊標記 assign_ferrari_360_cs_reel_ken_20261123 已經跑過，唔會再寫。
 * 已完成唔會改，亦唔會重開。唔改回覆逾時次數或暫停。
 * Benjamin 或 Ken 未在職就唔寫標記，下次啟動再試。
 */
function assignPinnedSourcesOnceOnBoot(): void {
  const result = assignPinnedSourceThreadsOnce();
  if (!result.applied) return;
  console.log(
    `[boot] 已一次過將 ${result.reassigned} 則未完成、尚未係 Benjamin 或 Ken 的 360 CS 改派 Ken。${result.already} 則本來已經係其中一位，保持原負責人。已完成的對話唔會改派，亦唔會重開。唔會改回覆逾時次數或暫停，亦唔會推進公司輪流游標。呢次改派唔會再跑。`
  );
}

/**
 * 2026-11-23 一次過：只清 Ken Kan 的逾時次數、自動派單暫停同暫停輪次。
 * 標記寫入 app_boot_once 之後，重啟唔會再清。其他同事唔會改。
 * 未記結果的未覆留言由之後第一次檢查重新計，唔會喺啟動時改 reply_sla。
 */
function resetKenReplySlaOnceOnBoot(): void {
  const result = resetKenReplySlaOnce();
  if (!result.applied) return;
  if (result.staff === 0) {
    console.log("[boot] Ken Kan 的逾時歸零已標記，但搵唔到 username=ken，未改任何同事。");
    return;
  }
  console.log(
    "[boot] 已一次過清走 Ken Kan 的回覆逾時次數、自動派單暫停同暫停輪次。同事名單會顯示逾時次數 0、自動派單輪候中。下一次累積 3 次先暫停 3 日，再犯同樣係 3 日。佢而家未記結果的未覆留言，會由之後第一次檢查重新計時，唔會即時補記逾時。其他同事唔會改。呢次歸零唔會再跑。"
  );
}

/** 第一次啟動先把現有 Jason 設做收藏，並把顯示名改成 Jason (ex-staff)。唔好改呢個 key。 */
export const JASON_EX_STAFF_ONCE_KEY = "staff_jason_ex_staff_20261206";

/** 同事名單同帳號畫面顯示嘅名稱。登入用戶名仍然係 jason。 */
export const JASON_EX_STAFF_DISPLAY_NAME = "Jason (ex-staff)";

export interface JasonExStaffOnceResult {
  applied: boolean;
  /** 今次有沒有改到 jason 呢一列。帳號未存在就係 false，但標記仍然寫入。 */
  updated: boolean;
}

/**
 * 只改 username=jason 的 display_name 同 active。
 * display_name 設成 Jason (ex-staff)。active 設 0（同事名單顯示收藏；收件箱要求在職，所以登入之後開唔到）。
 * 唔改 username、is_admin、password_hash、留言負責人、已完成狀態或逾時紀錄。
 * 標記寫入之後，重啟唔會再停用或再改顯示名，管理員之後重新啟用或改名會留低。
 */
export function markJasonExStaffOnce(): JasonExStaffOnceResult {
  return db.transaction((): JasonExStaffOnceResult => {
    const stamp = formatUtcTimestamp(new Date());
    const claim = db
      .prepare(`INSERT INTO app_boot_once (key, applied_at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`)
      .run(JASON_EX_STAFF_ONCE_KEY, stamp);
    if (claim.changes !== 1) return { applied: false, updated: false };
    const jason = db.prepare(`SELECT id FROM staff WHERE lower(username) = 'jason'`).get() as { id: number } | undefined;
    if (!jason) return { applied: true, updated: false };
    const result = db
      .prepare(`UPDATE staff SET display_name = ?, active = 0 WHERE id = ?`)
      .run(JASON_EX_STAFF_DISPLAY_NAME, jason.id);
    return { applied: true, updated: result.changes === 1 };
  })();
}

function markJasonExStaffOnceOnBoot(): void {
  const result = markJasonExStaffOnce();
  if (!result.applied) return;
  if (!result.updated) {
    console.log("[boot] Jason 帳號暫停已標記，但搵唔到 username=jason，未改任何同事。");
    return;
  }
  console.log(
    "[boot] 已一次過把 Jason（username=jason）設做收藏，顯示名改成 Jason (ex-staff)。登入用戶名、角色、密碼、已派留言同逾時紀錄唔會改。呢次唔會再跑；之後管理員重新啟用或改名，重啟都唔會覆蓋。"
  );
}

/**
 * 2026-12-06 一次過：只清 Benjamin 的逾時次數、暫停、暫停輪次，同逾時月報事件。
 * 標記寫入 app_boot_once 之後，重啟唔會再清。其他同事唔會改。
 * 未記結果的未覆留言由之後第一次檢查重新計，唔會喺啟動時改 reply_sla 的已記逾時。
 * 唔改留言負責人，亦唔重開已完成。
 */
function resetBenjaminReplySlaOnceOnBoot(): void {
  const result = resetBenjaminReplySlaOnce();
  if (!result.applied) return;
  if (result.staff === 0) {
    console.log("[boot] Benjamin 的逾時歸零已標記，但搵唔到 username=benjamin，未改任何同事。");
    return;
  }
  console.log(
    "[boot] 已一次過清走 Benjamin 的回覆逾時次數、自動派單暫停、暫停輪次，以及逾時月報入面屬於佢的事件。其他同事唔會改。佢而家未記結果的未覆留言，會由之後第一次檢查重新計時，唔會即時補記逾時。已完成唔會重開，負責人唔會改。呢次歸零唔會再跑。"
  );
}

/**
 * 2026-12-23 一次過：只提早結束 Wing Cheng 而家的自動派單暫停。
 * 保留進行中逾時次數同逾時月報事件。標記寫入 app_boot_once 之後，重啟唔會再解除。
 * 之後再累積 3 次逾時，仍然暫停公司線自動派單 3 日。其他同事唔會改。
 * 唔改留言負責人，亦唔重開已完成。
 */
function liftWingReplySlaSuspensionOnceOnBoot(): void {
  const result = liftWingReplySlaSuspensionOnce();
  if (!result.applied) return;
  const wing = db.prepare(`SELECT id FROM staff WHERE lower(username) = 'wing'`).get() as { id: number } | undefined;
  if (!wing) {
    console.log("[boot] Wing Cheng 的暫停解除已標記，但搵唔到 username=wing，未改任何同事。");
    return;
  }
  if (result.staff === 0) {
    console.log(
      "[boot] Wing Cheng 的暫停解除已標記。佢而家冇生效中的自動派單暫停，次數同逾時月報事件冇改。之後再累積 3 次逾時仍然暫停 3 日。呢次唔會再跑。"
    );
    return;
  }
  console.log(
    "[boot] 已一次過結束 Wing Cheng 而家的自動派單暫停，公司線同新的 360 CS 可以再派畀佢。進行中逾時次數同逾時月報事件保留，唔會歸零亦唔會刪。之後再累積 3 次逾時仍然暫停 3 日。其他同事的次數、暫停同月報事件唔會改。已派對話唔會改派。呢次唔會再跑。"
  );
}

/**
 * 2026-11-23 一次過：仍在生效的 7 日暫停改為由原開始起計 3 日。
 * 已經過咗 3 日或以上就結束暫停並把該同事的 delay_count 歸零。
 * 標記寫入之後唔會再縮短。唔改密碼、角色或派單次序，亦唔改 reply_sla。
 */
function shortenSevenDayPausesOnceOnBoot(): void {
  const result = applyPause3MonthlyOnce();
  if (!result.applied) return;
  console.log(
    `[boot] 已核對 7 日暫停：縮短 ${result.shortened} 位到由原開始起計 3 日，${result.ended} 位已滿 3 日所以結束暫停並把逾時次數歸零。之後每次累積 3 次都暫停 3 日。呢次唔會再跑。`
  );
}

/**
 * npm start 用。空庫寫入全部同事；已有同事（Render Postgres）確保 Benjamin、Vivian、Raymond Chan 係管理員，Ken 係同事。
 * 兩種情況都唔寫示範留言。新帳號用示範密碼；已有 password_hash 唔覆寫。
 * 已有庫會再嘗試刪走 staff.id 5–13（受保護同事喺範圍內就唔刪）。
 * 同事對齊之後跑一次 SLA 重置（已跑過就跳過），再一次過結束 Wing 而家的暫停但保留次數（已跑過就跳過），
 * 再把仍在生效的 7 日暫停改為 3 日（已跑過就跳過），
 * 然後一次過把未完成的 360 CS 對話改入 Benjamin／Ken（已跑過就跳過）。
 */
export function syncStaffOnBoot(): void {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM staff`).get() as { n: number };
  if (Number(row.n) === 0) {
    console.log("[boot] staff 表係空，寫入同事同公司 WhatsApp 總機（唔寫示範留言）");
    seedStaff();
    markJasonExStaffOnceOnBoot();
    resetReplySlaOnceOnBoot();
    shortenSevenDayPausesOnceOnBoot();
    assignPinnedSourcesOnceOnBoot();
    return;
  }
  console.log(
    "[boot] 確保 Benjamin、Vivian、Raymond Chan 係在職管理員，Ken Kan 係在職同事（新帳號用示範密碼；已有密碼唔改；唔寫示範留言）"
  );
  ensureBenjaminAdmin();
  ensureVivianAdmin();
  ensureRaymondAdmin();
  ensureKenColleague();
  ensureCompanyWhatsAppLine();
  removeRetiredStaffById();
  markJasonExStaffOnceOnBoot();
  resetReplySlaOnceOnBoot();
  shortenSevenDayPausesOnceOnBoot();
  assignPinnedSourcesOnceOnBoot();
}

function logStaffRoster(companyLine: { phone_e164: string; display_label: string; kind: string; is_active: number | boolean }): void {
  const activeCount = SEED_STAFF.filter((s) => s.active === 1).length;
  console.log(
    `已寫入 ${SEED_STAFF.length} 位同事（${activeCount} 位可登入）。新帳號預設密碼：${DEMO_PASSWORD}；已存在嘅密碼唔會改。`
  );
  const active = companyLine.is_active === true || companyLine.is_active === 1;
  console.log(
    `公司 WhatsApp 線路：${companyLine.phone_e164} ${companyLine.display_label}（${companyLine.kind}${active ? "" : "，已停用"}）`
  );
}

/** 正式環境同 Render Postgres 唔寫示範留言。本地要強制先至設 ALLOW_DEMO_SEED=1。 */
export function demoSeedRefusal(): string | null {
  if (process.env.ALLOW_DEMO_SEED === "1") return null;
  if (process.env.NODE_ENV === "production") {
    return "NODE_ENV=production 拒絕寫入示範留言。啟動請只用 npm start（空庫會自動寫同事）。清除舊示範資料用 npm run clear:demo。";
  }
  const url = usingPostgres ? readPostgresUrl() : null;
  if (url && looksLikeRenderPostgres(url)) {
    return "已連接 Render Postgres，拒絕寫入示範留言。請用 npm run seed:staff 或 npm run clear:demo，啟動命令只用 npm start。";
  }
  return null;
}

/** 同事名單 + 公司 WhatsApp 總機。唔寫示範留言、回覆、觀察車盤。已有密碼唔覆寫。 */
export function seedStaff(): void {
  console.log(`資料庫：${getDbPath()}`);
  applySeedStaff();
  const companyLine = ensureCompanyWhatsAppLine();
  logStaffRoster(companyLine);
  console.log("Staff seed 完成（冇示範留言、冇示範回覆、冇觀察車盤）。");
}

export async function seed(): Promise<void> {
  const refusal = demoSeedRefusal();
  if (refusal) throw new Error(refusal);
  console.log(`資料庫：${getDbPath()}`);
  applySeedStaff();
  const companyLine = ensureCompanyWhatsAppLine();
  logStaffRoster(companyLine);

  const insertComment = db.prepare(`
    INSERT INTO comments (
      source, external_id, author_name, body, vehicle_ref, status, assignee_staff_id,
      intake_kind, origin_site, entry_path
    )
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    ON CONFLICT(source, external_id) DO UPDATE SET
      author_name = excluded.author_name,
      body = excluded.body,
      vehicle_ref = excluded.vehicle_ref,
      status = excluded.status,
      intake_kind = excluded.intake_kind,
      origin_site = excluded.origin_site,
      entry_path = COALESCE(excluded.entry_path, comments.entry_path),
      updated_at = datetime('now')
  `);

  const findExisting = db.prepare(
    `SELECT id FROM comments WHERE source = ? AND external_id = ?`
  );
  const insertedKeys: Array<{ source: CommentSource; external_id: string }> = [];
  const commentTx = db.transaction(() => {
    for (const c of DEMO_COMMENTS) {
      const existing = findExisting.get(c.source, c.external_id);
      const intakeKind: IntakeKind = c.source === "whatsapp" ? "whatsapp_click" : "site_comment";
      const originSite: OriginSite | null = c.source === "whatsapp" ? c.origin_site ?? null : null;
      insertComment.run(
        c.source,
        c.external_id,
        c.author_name,
        c.body,
        c.vehicle_ref,
        c.status ?? "open",
        intakeKind,
        originSite,
        c.entry_path ?? null
      );
      if (!existing) insertedKeys.push({ source: c.source, external_id: c.external_id });
    }
  });
  commentTx();
  console.log(`已寫入 ${DEMO_COMMENTS.length} 條示範留言`);
  const listingCount = upsertObservedDealerListings();
  console.log(`已寫入 ${listingCount} 個 28car 觀察車盤（未含未確認 vid）`);

  // 清走負責人同輪流游標，再由 Eddie 開始逐條派，示範資料每次 seed 都一樣。
  db.prepare(`UPDATE comments SET assignee_staff_id = NULL`).run();
  db.prepare(`DELETE FROM auto_assign_state`).run();
  const n = autoAssignUnassigned();
  console.log(`已自動派單 ${n} 條`);

  const loadInserted = db.prepare(
    `SELECT id, source, author_name, body, intake_kind, origin_site, entry_path
     FROM comments WHERE source = ? AND external_id = ?`
  );
  for (const item of insertedKeys) {
    const row = loadInserted.get(item.source, item.external_id) as
      | {
          id: number;
          source: string;
          author_name: string;
          body: string;
          intake_kind: string;
          origin_site: string | null;
          entry_path: string | null;
        }
      | undefined;
    if (!row) continue;
    try {
      notifyNewComment(row);
    } catch (err) {
      console.error("[push] seed 推送未排程", err);
    }
  }

  const findComment = db.prepare(
    `SELECT id FROM comments WHERE source = ? AND external_id = ?`
  );
  const findStaff = db.prepare(`SELECT id FROM staff WHERE username = ? AND active = 1`);
  const deleteReplies = db.prepare(`DELETE FROM comment_replies WHERE comment_id = ?`);
  const replyTargets = new Set<string>();
  for (const reply of DEMO_REPLIES) replyTargets.add(`${reply.source}:${reply.external_id}`);
  for (const key of replyTargets) {
    const [source, externalId] = key.split(":");
    const row = findComment.get(source, externalId) as { id: number } | undefined;
    if (row) deleteReplies.run(row.id);
  }
  let replyCount = 0;
  for (const reply of DEMO_REPLIES) {
    const comment = findComment.get(reply.source, reply.external_id) as { id: number } | undefined;
    const staff = findStaff.get(reply.username) as { id: number } | undefined;
    if (!comment || !staff) {
      throw new Error(`示範回覆找不到留言或同事：${reply.source} ${reply.external_id} ${reply.username}`);
    }
    const saved = await createStaffReply({ commentId: comment.id, staffId: staff.id, body: reply.body });
    if (!saved.ok) throw new Error(saved.error);
    replyCount += 1;
  }
  console.log(
    `已寫入 ${replyCount} 則示範回覆（未設定 Page token 時 Facebook／Instagram 標 failed；官網同未代發 28car 仍然係 stub）`
  );

  const counts = db
    .prepare(`SELECT source, intake_kind, origin_site, COUNT(*) AS n FROM comments GROUP BY source, intake_kind, origin_site ORDER BY source`)
    .all();
  console.log("來源統計：", counts);
  console.log("Seed 完成。");
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(__filename);
}

if (isDirectRun()) {
  seed()
    .then(() => shutdownDatabase())
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      shutdownDatabase();
      process.exit(1);
    });
}
