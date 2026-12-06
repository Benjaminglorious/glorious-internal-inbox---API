import { db, usingPostgres } from "../db";
import { currentAutoAssignInstant } from "./assign";
import { formatUtcTimestamp } from "./reply-sla-clock";

/**
 * 360 CS（Ferrari 360 Challenge Stradale）的新對話只派 Ken。
 * 公司輪流唔適用：唔讀、唔寫、唔跳過、唔推進 auto_assign_state。用 cs360_assign_state。
 * 同事個人 WhatsApp 唔經呢度。
 *
 * 算 360 CS 的兩種情況（任一即可）：
 * 1. 來源係 2026-11-23 嗰條 Reel。對照編號同 permalink 入面嘅獨立一段，包括已知嘅 fb.me 短路徑同 WhatsApp CTWA source_id。
 *    唔用 caption。其他帖即使寫「360」或「Rosso」都唔會撞到。
 * 2. 客戶自己嘅句子問 360 CS／360 Challenge Stradale（大小寫同常見空格）。光是「360」唔算。Caption 唔算。
 *
 * 新對話只派在職的 Ken。Ken 的公司線暫停未到期都仍然派 Ken，唔會改派 Benjamin，亦唔落入公司輪流。
 * 唔寫逾時次數、暫停或事件。
 * 已經係 Benjamin 或 Ken 的未完成對話保持原負責人，唔會因為跟進再轉去另一位。
 * 唔加新的 boot 一次過改派。舊標記 assign_360_cs_benjamin_ken_20261201 寫入之後唔會再掃。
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
 * 已派給呢兩位的未完成 360 CS 保持原負責人。
 * 新派單唔再用呢個次序輪流，只會係 CS360_ASSIGN_USERNAME。
 */
export const CS360_PAIR_USERNAMES = ["benjamin", "ken"] as const;

/** 新的 360 CS 只派呢位。唔好改做 Benjamin，亦唔好因為暫停而跳過。 */
export const CS360_ASSIGN_USERNAME = "ken";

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

function activeKen(): PairStaff | null {
  const row = db
    .prepare(`SELECT id, username FROM staff WHERE active = 1 AND lower(username) = ?`)
    .get(CS360_ASSIGN_USERNAME) as PairStaff | undefined;
  if (!row) return null;
  return { id: Number(row.id), username: row.username.toLowerCase() };
}

function choosePairStaffId(now: Date): number | null {
  void now;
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

  const chosen = activeKen();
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

/**
 * 360 CS 的新負責人。只會係在職的 Ken。
 * Ken 公司線暫停未到期都仍然派 Ken，唔會改派 Benjamin。
 * 唔會讀寫 auto_assign_state，亦唔會寫 staff_reply_sla。
 * Ken 未在職就回 null，呼叫方唔好改用公司輪流或 Benjamin。
 */
export function pick360CsPairStaffId(now = currentAutoAssignInstant()): number | null {
  const wrapped = db.transaction(() => choosePairStaffId(now));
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

export type Resolved360CsAssignee =
  | { matched: false }
  | { matched: true; staffId: number | null };

/**
 * 未完成而且係 360 CS：已經係 Benjamin／Ken 就保持，否則只派 Ken。
 * 已完成回 matched:false，呼叫方唔好為咗呢條規則重開或改派。
 * staffId 係 null 代表配對而家冇在職同事，呼叫方唔好落入公司輪流。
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
  if (
    !is360CsInquiry({
      metaPostId: input.metaPostId,
      metaPostPermalink: input.metaPostPermalink,
      customerTexts: input.customerTexts,
    })
  ) {
    return { matched: false };
  }
  const current = input.currentAssignee ?? null;
  if (current != null && is360CsPairAssignee(current)) return { matched: true, staffId: current };
  return { matched: true, staffId: pick360CsPairStaffId(input.now) };
}

/**
 * 啟動時一次過：未完成（未處理／處理中）而且係 360 CS、又未派給 Benjamin／Ken 的對話，改派 Ken。
 * 已經係其中一位就保持，唔推進配對游標。唔會因為 Ken 暫停而改派 Benjamin。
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
      const placed = resolve360CsAssignee({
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
