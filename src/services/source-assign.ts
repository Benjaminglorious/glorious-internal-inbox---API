import { db, usingPostgres } from "../db";
import { currentAutoAssignInstant } from "./assign";
import { formatUtcTimestamp } from "./reply-sla-clock";

/**
 * 360 CS（Ferrari 360 Challenge Stradale）的新對話輪流派 Eddie → Wing → Ken。
 * 公司輪流唔適用：唔讀、唔寫、唔跳過、唔推進 auto_assign_state。用 cs360_assign_state。
 * 同事個人 WhatsApp 唔經呢度。
 *
 * 算 360 CS 的兩種情況（任一即可）：
 * 1. 來源係 2026-11-23 嗰條 Reel。對照編號同 permalink 入面嘅獨立一段，包括已知嘅 fb.me 短路徑同 WhatsApp CTWA source_id。
 *    唔用 caption。其他帖即使寫「360」或「Rosso」都唔會撞到。
 * 2. 客戶自己嘅句子問 360 CS／360 Challenge Stradale（大小寫同常見空格）。光是「360」唔算。Caption 唔算。
 *
 * 新對話（未有負責人）先至入呢條輪流。次序同公司線一樣：Eddie → Wing → Ken。
 * 游標記低用戶名，唔跟 staff.id，所以 Ken 的 id 點變都唔會插到 Wing 前面。
 * 舊游標如果係 Benjamin（或者任何唔喺呢三位入面的名字），下一則由 Eddie 開始。
 * 而家正式庫的游標多數停喺 Ken（只派 Ken 嗰陣每次都寫 Ken），所以下一則新對話係 Eddie。
 * Benjamin 同 Jason 唔喺池入面。Benjamin 仍然係管理員。Jason 即使重新啟用都唔會收到新的 360 CS。
 * 其中一位暫停未到期就跳過，派畀池入面下一位未暫停的同事。三位在職的都暫停，就當冇暫停，仍然喺呢三位入面輪流，
 * 唔會改派 Benjamin、Jason，亦唔落入公司輪流。唔寫逾時次數、暫停或事件。
 * 已經有負責人的對話保持原負責人，包括 Benjamin、Jason、同跟進或重開。唔會因為換咗輪流而改走。
 * 唔加新的 boot 一次過改派。舊標記 assign_360_cs_benjamin_ken_20261201 寫入之後唔會再掃。
 * 呢個舊掃描仍然只會改派 Ken（歷史行為），唔會用新的三位輪流掃舊對話。
 *
 * 2026-11-23 的舊標記 assign_ferrari_360_cs_reel_ken_20261123 已經跑過（當時全部改派 Ken），唔好再用來掃。
 */
export interface PinnedSourceAssignment {
  /**
   * meta_post_id 可能出現嘅完整值，或者 permalink／複合 id 入面嘅獨立一段。
   * 1645104830962403 係專頁帖文 composite 嘅 story_fbid（後半）。
   * 120248960422070289 係呢條 Reel 的 WhatsApp CTWA source_id（廣告編號），唔係 story_fbid。
   */
  ids: readonly string[];
  /**
   * permalink 路徑一段。Instagram shortcode 同 fb.me 短路徑都區分大小寫。
   * 4qUBixkb2 係 https://fb.me/4qUBixkb2 。呢條短連結會 301 去
   * story.php?story_fbid=1152546584163003，但派單唔可以靠即時網絡解析。
   */
  shortcodes: readonly string[];
}

/** 已經喺正式庫跑過。新的一次過掃要用 CS360_PAIR_ONCE_KEY，唔好再寫呢個 key。 */
export const FERRARI_360_CS_REEL_ONCE_KEY = "assign_ferrari_360_cs_reel_ken_20261123";

/** 未完成、而且符合更闊 360 CS 規則的對話，改入 Benjamin／Ken。已完成唔改、唔重開。 */
export const CS360_PAIR_ONCE_KEY = "assign_360_cs_benjamin_ken_20261201";

/**
 * 舊一次過掃描用來認「已經係 Benjamin 或 Ken 就保持」。
 * 新派單唔再用呢個次序。跟進亦唔會改走任何已經有負責人的對話。
 */
export const CS360_PAIR_USERNAMES = ["benjamin", "ken"] as const;

/**
 * 新的 360 CS 輪流次序。同公司線 Eddie → Wing → Ken 一致，而且寫死用戶名，唔跟 staff.id。
 * Benjamin、Jason 唔好加落去。
 */
export const CS360_ROTATION_USERNAMES = ["eddie", "wing", "ken"] as const;

/** WhatsApp click 只存到呢條短連結時都要認得。 */
export const FERRARI_360_CS_FB_ME_PATH = "4qUBixkb2";

/** 正式庫留言 #140 帖文編號。CTWA 把廣告 source_id 寫入 meta_post_id，而唔係 Reel id。 */
export const FERRARI_360_CS_CTWA_SOURCE_ID = "120248960422070289";

export const PINNED_SOURCE_ASSIGNMENTS: readonly PinnedSourceAssignment[] = [
  {
    ids: [
      "317388328327472_1645104830962403",
      "1645104830962403",
      "1152546584163003",
      "17954673084307814",
      "4036657255367133420",
      FERRARI_360_CS_CTWA_SOURCE_ID,
    ],
    shortcodes: ["DgFFmL6KUjs", FERRARI_360_CS_FB_ME_PATH],
  },
];

const META_HOSTS = [
  "instagram.com",
  "instagr.am",
  "facebook.com",
  "fb.com",
  "fb.me",
  "fb.watch",
  "m.facebook.com",
  "mbasic.facebook.com",
];

const PERMALINK_QUERY_KEYS = ["story_fbid", "fbid", "v", "post_id", "media_id"];

const CS360_TEXT_PATTERNS = [
  /\b360[\s-]*c[\s-]*s\b/i,
  /\b360[\s-]*challenge[\s-]*stradale\b/i,
];

export interface PinnedSourceAssignOnceResult {
  /** 今次有沒有寫入 boot 標記。已經跑過，或者 Benjamin／Ken 有人未在職，就係 false。 */
  applied: boolean;
  /** 今次由配對以外的同事改入 Benjamin／Ken 的未完成對話數。 */
  reassigned: number;
  /** 符合規則、未完成、而且本來已經係 Benjamin 或 Ken。 */
  already: number;
}

interface PairStaff {
  id: number;
  username: string;
}

interface PairCursor {
  last_staff_id: number | null;
  last_username: string | null;
  version: number;
}

class PairAssignConflict extends Error {
  constructor() {
    super("360-cs pair rotation conflict");
    this.name = "PairAssignConflict";
  }
}

function knownToken(rule: PinnedSourceAssignment, token: string): boolean {
  if (!token) return false;
  return rule.ids.includes(token) || rule.shortcodes.includes(token);
}

function isMetaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  if (META_HOSTS.includes(host)) return true;
  return (
    host.endsWith(".instagram.com") ||
    host.endsWith(".facebook.com") ||
    host.endsWith(".fb.com") ||
    host.endsWith(".fb.me")
  );
}

function idMatches(rule: PinnedSourceAssignment, raw: string): boolean {
  const id = raw.trim();
  if (!id) return false;
  if (knownToken(rule, id)) return true;
  const parts = id.split("_");
  if (parts.length < 2) return false;
  if (!parts.every((part) => /^[0-9A-Za-z]{1,32}$/.test(part))) return false;
  return parts.some((part) => knownToken(rule, part));
}

function permalinkMatches(rule: PinnedSourceAssignment, raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (!isMetaHost(url.hostname)) return false;
  const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  if (segments.some((segment) => knownToken(rule, segment))) return true;
  for (const key of PERMALINK_QUERY_KEYS) {
    const value = (url.searchParams.get(key) ?? "").trim();
    if (value && knownToken(rule, value)) return true;
  }
  return false;
}

function fieldMatches(rule: PinnedSourceAssignment, value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text) return false;
  if (idMatches(rule, text)) return true;
  if (/^https?:\/\//i.test(text)) return permalinkMatches(rule, text);
  return false;
}

function ruleMatches(
  rule: PinnedSourceAssignment,
  metaPostId: string | null | undefined,
  metaPostPermalink: string | null | undefined
): boolean {
  return fieldMatches(rule, metaPostId) || fieldMatches(rule, metaPostPermalink);
}

/** 呢個 post id 或 permalink 係不是指定 Reel。唔睇 caption。 */
export function matchesPinnedSourcePost(
  metaPostId: string | null | undefined,
  metaPostPermalink: string | null | undefined
): boolean {
  return PINNED_SOURCE_ASSIGNMENTS.some((rule) => ruleMatches(rule, metaPostId, metaPostPermalink));
}

/**
 * 客戶句子係咪喺問 360 CS／360 Challenge Stradale。
 * 接受 360CS、360 CS、360-CS、360 Challenge Stradale，以及大小寫同中間空白。
 * 光是「360」、或者「360 Rosso」，唔算。
 */
export function customerMessageAsks360Cs(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  const flat = text.replace(/\u0000/g, "");
  if (!flat.trim()) return false;
  return CS360_TEXT_PATTERNS.some((pattern) => pattern.test(flat));
}

/** 來源係指定 Reel，或者客戶句子問 360 CS。Caption 唔好傳入嚟。 */
export function is360CsInquiry(input: {
  metaPostId?: string | null;
  metaPostPermalink?: string | null;
  customerTexts?: ReadonlyArray<string | null | undefined>;
}): boolean {
  if (matchesPinnedSourcePost(input.metaPostId, input.metaPostPermalink)) return true;
  return (input.customerTexts ?? []).some((text) => customerMessageAsks360Cs(text));
}

function activePair(): PairStaff[] {
  const names = CS360_PAIR_USERNAMES.map((name) => name.toLowerCase());
  const rows = db
    .prepare(
      `SELECT id, username FROM staff
       WHERE active = 1 AND lower(username) IN (${names.map(() => "?").join(", ")})`
    )
    .all(...names) as PairStaff[];
  return rows.map((row) => ({ id: Number(row.id), username: row.username.toLowerCase() }));
}

/** 負責人係咪 Benjamin 或 Ken（唔使在職）。用嚟保持原負責人，唔推進配對游標。 */
export function is360CsPairAssignee(staffId: number | null | undefined): boolean {
  if (staffId == null || !Number.isInteger(Number(staffId))) return false;
  const row = db.prepare(`SELECT username FROM staff WHERE id = ?`).get(Number(staffId)) as
    | { username: string }
    | undefined;
  if (!row) return false;
  return (CS360_PAIR_USERNAMES as readonly string[]).includes(row.username.toLowerCase());
}

/** 暫停未到期先至跳過。到期或未暫停都留喺 360 CS 輪流。唔寫 staff_reply_sla。 */
function rotationPauseSql(): string {
  return `NOT EXISTS (
    SELECT 1 FROM staff_reply_sla sla
    WHERE sla.staff_id = staff.id
      AND sla.suspended_until IS NOT NULL
      AND sla.suspended_until > ?
  )`;
}

/** 在職、而且用戶名喺 Eddie → Wing → Ken。回傳次序固定，唔跟 staff.id。 */
function rotationMembers(now: Date, skipPaused: boolean): PairStaff[] {
  const names = CS360_ROTATION_USERNAMES.map((name) => name.toLowerCase());
  const pauseSql = skipPaused ? `AND ${rotationPauseSql()}` : "";
  const args: Array<string | number> = [...names];
  if (skipPaused) args.push(formatUtcTimestamp(now));
  const rows = db
    .prepare(
      `SELECT id, username FROM staff
       WHERE active = 1 AND lower(username) IN (${names.map(() => "?").join(", ")})
       ${pauseSql}`
    )
    .all(...args) as PairStaff[];
  const byName = new Map(
    rows.map((row) => [row.username.toLowerCase(), { id: Number(row.id), username: row.username.toLowerCase() }])
  );
  return names.flatMap((name) => {
    const row = byName.get(name);
    return row ? [row] : [];
  });
}

/**
 * 下一位。冇游標、或者上一位唔喺呢三位（例如舊的 Benjamin），就由 Eddie 開始。
 * 上一位係 Ken 就返去 Eddie。
 */
function nextInRotation(pool: PairStaff[], lastUsername: string | null): PairStaff {
  const rank = new Map<string, number>(CS360_ROTATION_USERNAMES.map((name, index) => [name, index]));
  const ordered = [...pool].sort((a, b) => (rank.get(a.username) ?? 0) - (rank.get(b.username) ?? 0));
  const last = lastUsername ? rank.get(lastUsername.toLowerCase()) : undefined;
  if (last == null) return ordered[0];
  return ordered.find((person) => (rank.get(person.username) ?? 0) > last) ?? ordered[0];
}

/**
 * 新的 360 CS 負責人。有未暫停的在職同事就跳過暫停的；三位在職的都暫停就照輪流。
 * 三位都未在職就回 null，唔推進游標。
 */
function nextRotationStaff(now: Date, lastUsername: string | null): PairStaff | null {
  const active = rotationMembers(now, false);
  if (active.length === 0) return null;
  const unpaused = rotationMembers(now, true);
  return nextInRotation(unpaused.length > 0 ? unpaused : active, lastUsername);
}

/** 舊一次過掃描仍然只揀在職的 Ken，唔睇暫停，亦唔改用三位輪流。 */
function activeKen(): PairStaff | null {
  const row = db
    .prepare(`SELECT id, username FROM staff WHERE active = 1 AND lower(username) = ?`)
    .get("ken") as PairStaff | undefined;
  if (!row) return null;
  return { id: Number(row.id), username: row.username.toLowerCase() };
}

function chooseCs360StaffId(now: Date, mode: "rotation" | "historical-ken"): number | null {
  db.prepare(
    `INSERT INTO cs360_assign_state (id, last_staff_id, last_username, version)
     VALUES (1, NULL, NULL, 0)
     ON CONFLICT (id) DO NOTHING`
  ).run();

  const stateSql = usingPostgres
    ? `SELECT last_staff_id, last_username, version FROM cs360_assign_state WHERE id = 1 FOR UPDATE`
    : `SELECT last_staff_id, last_username, version FROM cs360_assign_state WHERE id = 1`;
  const state = db.prepare(stateSql).get() as PairCursor | undefined;
  if (!state) throw new Error("cs360_assign_state 缺少游標列");

  const chosen =
    mode === "historical-ken" ? activeKen() : nextRotationStaff(now, state.last_username);
  if (!chosen) return null;

  const updated = db
    .prepare(
      `UPDATE cs360_assign_state
       SET last_staff_id = ?,
           last_username = ?,
           version = version + 1,
           updated_at = datetime('now')
       WHERE id = 1 AND version = ?`
    )
    .run(chosen.id, chosen.username, Number(state.version));
  if (updated.changes !== 1) throw new PairAssignConflict();
  return chosen.id;
}

function pickCs360StaffId(now: Date, mode: "rotation" | "historical-ken"): number | null {
  const wrapped = db.transaction(() => chooseCs360StaffId(now, mode));
  const run = usingPostgres ? wrapped : () => wrapped.immediate();
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      return run();
    } catch (err) {
      if (!(err instanceof PairAssignConflict) || attempt === 8) throw err;
    }
  }
  throw new PairAssignConflict();
}

/**
 * 360 CS 的新負責人。在職的 Eddie、Wing、Ken 輪流。
 * 其中一位暫停就跳過；三位都暫停就仍然喺呢三位入面輪流，唔會改派 Benjamin 或 Jason。
 * 唔會讀寫 auto_assign_state，亦唔會寫 staff_reply_sla。
 * 三位都未在職就回 null，呼叫方唔好改用公司輪流、Benjamin 或 Jason。
 */
export function pick360CsPairStaffId(now = currentAutoAssignInstant()): number | null {
  return pickCs360StaffId(now, "rotation");
}

export type Resolved360CsAssignee =
  | { matched: false }
  | { matched: true; staffId: number | null };

function inquiryMatches(input: {
  metaPostId?: string | null;
  metaPostPermalink?: string | null;
  customerTexts?: ReadonlyArray<string | null | undefined>;
}): boolean {
  return is360CsInquiry({
    metaPostId: input.metaPostId,
    metaPostPermalink: input.metaPostPermalink,
    customerTexts: input.customerTexts,
  });
}

/** 已經有負責人（包括已停用）就保持，唔推進 360 CS 游標。 */
function existingStaffId(staffId: number | null | undefined): number | null {
  if (staffId == null || !Number.isInteger(Number(staffId))) return null;
  const row = db.prepare(`SELECT id FROM staff WHERE id = ?`).get(Number(staffId)) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

/**
 * 未完成而且係 360 CS：已經有負責人就保持，否則輪流 Eddie → Wing → Ken。
 * 已完成回 matched:false，呼叫方唔好為咗呢條規則重開或改派。
 * staffId 係 null 代表輪流而家冇在職同事，呼叫方唔好落入公司輪流。
 */
export function resolve360CsAssignee(input: {
  currentAssignee?: number | null;
  status?: string | null;
  metaPostId?: string | null;
  metaPostPermalink?: string | null;
  customerTexts?: ReadonlyArray<string | null | undefined>;
  now?: Date;
}): Resolved360CsAssignee {
  if (input.status === "done") return { matched: false };
  if (!inquiryMatches(input)) return { matched: false };
  const kept = existingStaffId(input.currentAssignee);
  if (kept != null) return { matched: true, staffId: kept };
  return { matched: true, staffId: pick360CsPairStaffId(input.now) };
}

/**
 * 舊一次過掃描專用。已經係 Benjamin 或 Ken 就保持，否則只派 Ken。
 * 唔好改做三位輪流，否則未跑過呢個 key 的庫會把舊對話散去 Eddie／Wing。
 */
function resolveHistorical360CsAssignee(input: {
  currentAssignee?: number | null;
  status?: string | null;
  metaPostId?: string | null;
  metaPostPermalink?: string | null;
  customerTexts?: ReadonlyArray<string | null | undefined>;
  now?: Date;
}): Resolved360CsAssignee {
  if (input.status === "done") return { matched: false };
  if (!inquiryMatches(input)) return { matched: false };
  const current = input.currentAssignee ?? null;
  if (current != null && is360CsPairAssignee(current)) return { matched: true, staffId: current };
  return { matched: true, staffId: pickCs360StaffId(input.now ?? currentAutoAssignInstant(), "historical-ken") };
}

/**
 * 啟動時一次過：未完成（未處理／處理中）而且係 360 CS、又未派給 Benjamin／Ken 的對話，改派 Ken。
 * 已經係其中一位就保持，唔推進配對游標。唔會因為 Ken 暫停而改派 Benjamin。
 * 呢次仍然只派 Ken，唔用 Eddie → Wing → Ken。新的輪流只適用於之後未有負責人的新對話。
 * 已完成唔會改派，亦唔會改狀態。唔改正文、caption、回覆逾時次數或暫停。
 * 客戶句子包括 comments.body 同 inbound 再留言。同事回覆同 caption 唔計。
 * Benjamin 或 Ken 有人未在職就唔寫標記，下次啟動再試。標記寫入之後唔會再掃，所以唔會改走已經派咗的對話。
 * 舊 key assign_ferrari_360_cs_reel_ken_20261123 唔會再寫。唔好另開新 key。
 */
export function assignPinnedSourceThreadsOnce(now = currentAutoAssignInstant()): PinnedSourceAssignOnceResult {
  const stamp = formatUtcTimestamp(now);
  return db.transaction((): PinnedSourceAssignOnceResult => {
    const active = activePair();
    const present = new Set(active.map((person) => person.username));
    if (!CS360_PAIR_USERNAMES.every((name) => present.has(name))) {
      console.warn(
        `[boot] 360 CS 改派未跑（${CS360_PAIR_ONCE_KEY}）：Benjamin 同 Ken 必須同時在職。下次啟動再試。逾時紀錄唔會改。`
      );
      return { applied: false, reassigned: 0, already: 0 };
    }

    const claim = db
      .prepare(`INSERT INTO app_boot_once (key, applied_at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`)
      .run(CS360_PAIR_ONCE_KEY, stamp);
    if (claim.changes !== 1) return { applied: false, reassigned: 0, already: 0 };

    const rows = db
      .prepare(
        `SELECT id, meta_post_id, meta_post_permalink, body, assignee_staff_id, status
         FROM comments
         WHERE status <> 'done'
         ORDER BY id ASC`
      )
      .all() as Array<{
      id: number;
      meta_post_id: string | null;
      meta_post_permalink: string | null;
      body: string;
      assignee_staff_id: number | null;
      status: string;
    }>;
    const inbound = db
      .prepare(
        `SELECT comment_id, body FROM comment_replies
         WHERE direction = 'inbound'
         ORDER BY id ASC`
      )
      .all() as Array<{ comment_id: number; body: string }>;
    const extraText = new Map<number, string[]>();
    for (const reply of inbound) {
      const list = extraText.get(Number(reply.comment_id)) ?? [];
      list.push(reply.body);
      extraText.set(Number(reply.comment_id), list);
    }
    const update = db.prepare(
      `UPDATE comments
       SET assignee_staff_id = ?, updated_at = datetime('now')
       WHERE id = ? AND status <> 'done'`
    );

    let reassigned = 0;
    let already = 0;
    for (const row of rows) {
      const texts = [row.body, ...(extraText.get(row.id) ?? [])];
      const placed = resolveHistorical360CsAssignee({
        currentAssignee: row.assignee_staff_id,
        status: row.status,
        metaPostId: row.meta_post_id,
        metaPostPermalink: row.meta_post_permalink,
        customerTexts: texts,
        now,
      });
      if (!placed.matched || placed.staffId == null) continue;
      if (row.assignee_staff_id != null && Number(row.assignee_staff_id) === placed.staffId) {
        already += 1;
        continue;
      }
      const result = update.run(placed.staffId, row.id);
      if (result.changes === 1) reassigned += 1;
    }
    return { applied: true, reassigned, already };
  })();
}
