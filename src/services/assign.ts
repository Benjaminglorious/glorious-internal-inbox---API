import { db, usingPostgres } from "../db";
import { formatUtcTimestamp } from "./reply-sla-clock";
import { parseStoredTimestamp } from "../time";

/**
 * 公司自動派單輪流次序：Eddie → Wing → 其餘在職、未排除同事（staff.id 升序）。
 * 唔包括 Tony、Benjamin、Vivian、Raymond、Jason。呢啲人即使 active=1 都唔會被自動派單；管理員可以人手改派。
 * Jason 曾經喺優先名單。而家用用戶名排除，同 Tony 一樣。帳號可以另被設做收藏（active=0），但排除唔靠呢個旗標。
 * Benjamin 曾經由 2026-12-01 00:00:00 Asia/Hong_Kong 起加入輪流。而家恢復任何時間都排除。
 * 唔再設「某段時間先至符合資格」的時間窗。新派單唔會揀 Benjamin 或 Jason。已派出去的留言唔喺呢度改負責人。
 * 唔好把 Ken 寫入優先名單，否則會改咗「新同事按 staff.id」呢條現有次序。
 * Ken 係同事，唔喺排除名單，排喺 Wing 後面（同其他新同事按 staff.id）。
 * 排除係用戶名名單，唔係所有管理員。Eddie（is_admin）仍然喺優先名單。Benjamin 排除都唔改 is_admin。
 * 新同事（唔喺優先名單、亦唔喺排除名單）排喺 Wing 後面，以 staff.id 升序。只計 active = 1。
 * 回覆逾時累積 3 次嘅同事，暫停期間同樣跳過。到期（staff_reply_sla.suspended_until，UTC）
 * 就自動回到呢條輪流，唔使管理員恢復，亦唔使靠進程記憶。伺服器暫停中途重啟都一樣。
 * Benjamin 被排除之後，佢的公司線暫停唔會令佢獲派。360 CS 的新對話輪流 Eddie → Wing → Ken，暫停只會喺呢三位入面跳過。
 * 唔計 open／in_progress 幾多。上一位記喺 auto_assign_state，重啟同多個 instance 共用。
 * 360 CS 唔經呢個游標。
 */
export const AUTO_ASSIGN_PRIORITY_USERNAMES = ["eddie", "wing"] as const;
/** 任何時間都唔參與公司輪流。Jason 即使之後重新啟用都唔會再自動派，除非改呢個名單。 */
export const AUTO_ASSIGN_EXCLUDED_USERNAMES = ["tony", "benjamin", "vivian", "raymond", "jason"] as const;

const PRIORITY_RANK = new Map<string, number>(
  AUTO_ASSIGN_PRIORITY_USERNAMES.map((name, index) => [name, index])
);

/**
 * 示範鎖鐘的固定錨點：2026-12-01 00:00:00 Asia/Hong_Kong。
 * 舊版本曾用呢一刻將 Benjamin 加入公司輪流。而家唔再係資格閘，派單唔會因為過咗呢刻而揀佢。
 */
export function benjaminCompanyLineStart(): Date {
  const instant = parseStoredTimestamp("2026-12-01 00:00:00", "hkt");
  if (!instant) throw new Error("示範鎖鐘錨點無法解析");
  return instant;
}

/** 相對示範鎖鐘錨點的瞬間。正數、零、負數都唔會令 Benjamin 參與公司輪流。 */
export function autoAssignNow(offsetMs: number): Date {
  return new Date(benjaminCompanyLineStart().getTime() + offsetMs);
}

/**
 * 示範可以鎖住「而家」，等輪流同暫停斷言唔跟牆鐘。
 * 正式進程唔好呼叫。傳 null 還原做真正的現在。
 * 已經傳入 now 的呼叫唔睇呢個鎖。
 */
let clockOverride: (() => Date) | null = null;

export function setAutoAssignClock(clock: (() => Date) | null): void {
  clockOverride = clock;
}

function resolveAutoAssignNow(): Date {
  return clockOverride ? clockOverride() : new Date();
}

/** 公司輪流同 360 CS 暫停判斷用同一個「而家」。示範鎖鐘會影響兩邊。 */
export function currentAutoAssignInstant(): Date {
  return resolveAutoAssignNow();
}

/** 優先名單 0、1、2；其餘用 1000 + staff.id，所以一定排喺 Jason 後面。 */
function rotationRank(username: string, id: number): number {
  const priority = PRIORITY_RANK.get(username.toLowerCase());
  if (priority != null) return priority;
  return 1000 + id;
}

interface RotationStaff {
  id: number;
  username: string;
}

interface RotationCursor {
  last_staff_id: number | null;
  last_username: string | null;
  version: number;
}

class AutoAssignConflict extends Error {
  constructor() {
    super("auto-assign rotation conflict");
    this.name = "AutoAssignConflict";
  }
}

function compareRotation(a: RotationStaff, b: RotationStaff): number {
  return rotationRank(a.username, a.id) - rotationRank(b.username, b.id) || a.id - b.id;
}

/**
 * 上一位喺輪流次序嘅位置。冇游標就返回 null（由第一位開始）。
 * 列仲喺就用而家嘅用戶名，即使已停用或被排除。列冇咗就用記低嘅用戶名，先至可以跳去下一位。
 */
function cursorRank(lastStaffId: number | null, lastUsername: string | null): number | null {
  if (lastStaffId == null && (lastUsername == null || lastUsername === "")) return null;
  if (lastStaffId != null) {
    const live = db.prepare(`SELECT id, username FROM staff WHERE id = ?`).get(lastStaffId) as
      | RotationStaff
      | undefined;
    if (live) return rotationRank(live.username, live.id);
  }
  if (lastUsername) return rotationRank(lastUsername, lastStaffId ?? 0);
  return 1000 + (lastStaffId as number);
}

function nextInRotation(eligible: RotationStaff[], lastRank: number | null): RotationStaff {
  const ordered = [...eligible].sort(compareRotation);
  if (lastRank == null) return ordered[0];
  return ordered.find((person) => rotationRank(person.username, person.id) > lastRank) ?? ordered[0];
}

function excludedUsernames(): string[] {
  return AUTO_ASSIGN_EXCLUDED_USERNAMES.map((name) => name.toLowerCase());
}

/**
 * 公司輪流排除。now 仍然接受，等舊呼叫可以傳檢查時刻，但名單唔再隨時間增減。
 * Benjamin 喺任何時刻都排除。
 */
export function isAutoAssignExcluded(username: string, now = resolveAutoAssignNow()): boolean {
  void now;
  return excludedUsernames().includes(username.toLowerCase());
}

/** 暫停未到期先至跳過。到期或未暫停都留喺輪流。 */
function suspensionSkipSql(): string {
  return `NOT EXISTS (
    SELECT 1 FROM staff_reply_sla sla
    WHERE sla.staff_id = staff.id
      AND sla.suspended_until IS NOT NULL
      AND sla.suspended_until > ?
  )`;
}

/** 有冇至少一位可以自動派單嘅在職同事。唔推進游標。 */
export function hasEligibleAutoAssignStaff(now = resolveAutoAssignNow()): boolean {
  const excluded = excludedUsernames();
  const excludedSql = excluded.map(() => "?").join(", ");
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM staff
       WHERE active = 1 AND lower(username) NOT IN (${excludedSql})
         AND ${suspensionSkipSql()}
       LIMIT 1`
    )
    .get(...excluded, formatUtcTimestamp(now)) as { ok: number } | undefined;
  return row != null;
}

function chooseNextStaffId(now: Date): number | null {
  db.prepare(
    `INSERT INTO auto_assign_state (id, last_staff_id, last_username, version)
     VALUES (1, NULL, NULL, 0)
     ON CONFLICT (id) DO NOTHING`
  ).run();

  const stateSql = usingPostgres
    ? `SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1 FOR UPDATE`
    : `SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1`;
  const state = db.prepare(stateSql).get() as RotationCursor | undefined;
  if (!state) throw new Error("auto_assign_state 缺少游標列");

  const excluded = excludedUsernames();
  const excludedSql = excluded.map(() => "?").join(", ");
  const eligible = db
    .prepare(
      `SELECT id, username FROM staff
       WHERE active = 1 AND lower(username) NOT IN (${excludedSql})
         AND ${suspensionSkipSql()}`
    )
    .all(...excluded, formatUtcTimestamp(now)) as RotationStaff[];
  if (eligible.length === 0) return null;

  const chosen = nextInRotation(eligible, cursorRank(state.last_staff_id, state.last_username));
  const updated = db
    .prepare(
      `UPDATE auto_assign_state
       SET last_staff_id = ?,
           last_username = ?,
           version = version + 1,
           updated_at = datetime('now')
       WHERE id = 1 AND version = ?`
    )
    .run(chosen.id, chosen.username.toLowerCase(), Number(state.version));
  if (updated.changes !== 1) throw new AutoAssignConflict();
  return chosen.id;
}

/**
 * 下一位自動派單同事。唔睇 open／in_progress。
 * 次序：Eddie → Wing → 其他 active、未排除同事（staff.id 升序，正式庫下一位通常係 Ken）。
 * Tony、Benjamin、Vivian、Raymond、Jason、active = 0，同暫停未到期嘅同事唔參與。
 * Benjamin 任何時間都唔參與，而且仍然係管理員。Jason 任何時間都唔參與。已派出去的留言唔會喺呢度改走。
 * Ken 會參與。暫停到期自動再參與。Eddie 雖然係管理員都參與。
 * 公司 WhatsApp 總機入站、網站留言 ingest、同未派留言補派都用呢條。
 * 360 CS（見 source-assign.ts）唔經呢度：新對話輪流 Eddie → Wing → Ken，用另一個游標，唔推進呢個游標。
 * 同事個人 WhatsApp 唔經呢度。
 * 游標同今次選擇一齊提交；呼叫方如果包住 transaction，失敗會一齊回滾。
 * 冇游標時由第一位符合資格嘅同事開始（通常係 Eddie）。
 * 上一位已停用、被排除或帳號冇咗，就由佢個位之後下一位仍然符合資格嘅同事接。
 */
export function pickNextAutoAssignStaffId(now = resolveAutoAssignNow()): number | null {
  const wrapped = db.transaction(() => chooseNextStaffId(now));
  const run = usingPostgres ? wrapped : () => wrapped.immediate();
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      return run();
    } catch (err) {
      if (!(err instanceof AutoAssignConflict) || attempt === 8) throw err;
    }
  }
  throw new AutoAssignConflict();
}

export function autoAssignUnassigned(now = resolveAutoAssignNow()): number {
  const unassigned = db
    .prepare(`SELECT id FROM comments WHERE assignee_staff_id IS NULL ORDER BY id ASC`)
    .all() as { id: number }[];
  const update = db.prepare(
    `UPDATE comments SET assignee_staff_id = ?, updated_at = datetime('now') WHERE id = ?`
  );
  let n = 0;
  for (const c of unassigned) {
    const staffId = pickNextAutoAssignStaffId(now);
    if (staffId == null) break;
    update.run(staffId, c.id);
    n += 1;
  }
  return n;
}
