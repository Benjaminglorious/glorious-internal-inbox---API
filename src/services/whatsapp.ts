import { COMPANY_WHATSAPP_LABEL, COMPANY_WHATSAPP_PHONE } from "../config";
import { db } from "../db";
import { placeholderFor, type MediaKind } from "./media";
import {
  infer28carWaLink,
  normalizeOriginSite,
  originSiteFromReferralSignals,
  resolveEntryPath,
  resolveOriginSite,
} from "../intake";
import type {
  CommentStatus,
  CommentWithAssignee,
  EntryPath,
  OriginSite,
  WhatsAppLine,
  WhatsAppLineKind,
} from "../types";
import { hasEligibleAutoAssignStaff, pickNextAutoAssignStaffId } from "./assign";
import {
  appendInboundMessage,
  commenterKey,
  findOpenThread,
  isOpenCommenterConflict,
  keySafeToStore,
  replayFoldedMessage,
} from "./commenter-thread";
import { findStaffById, getComment } from "./comments";
import { notifyNewComment } from "./push";
import { cleanMetaPostCaption, cleanMetaPostId, cleanMetaPostPermalink } from "./site-comments";
import { resolve360CsAssignee } from "./source-assign";

const MIN_PHONE_DIGITS = 8;
const MAX_PHONE_DIGITS = 15;
const MAX_BODY = 8000;
const MAX_STORED_BODY = 20000;
const MAX_EXTERNAL_ID = 200;
const MAX_LABEL = 80;

export interface InboundWhatsAppMedia {
  kind: MediaKind;
  graphMediaId: string;
  mimeType: string;
  isVoice: boolean;
  sha256: string | null;
}

export interface RouteWhatsAppInboundInput {
  toPhone: string;
  fromPhone: string;
  body: string;
  externalId?: string | null;
  authorName?: string | null;
  /** Cloud API 媒體 id。入庫之後先下載，派單唔靠呢個欄。 */
  media?: InboundWhatsAppMedia | null;
  /**
   * 客戶係由邊個網站撳 WhatsApp 或簡介連結。
   * 可傳 `instagram` 或別名 `ig`。空則當直接 WhatsApp。
   */
  originSite?: string | null;
  /** 留言區入面嗰條 WhatsApp 連結。網頁留言板唔經呢度。 */
  entryPath?: EntryPath | null;
  /**
   * Facebook／Instagram 帖文或廣告 click-to-WhatsApp 嘅 referral。
   * 冇帖文訊號就留空。入庫之後 Graph 先補缺嘅 permalink／caption。
   */
  metaPostId?: string | null;
  metaPostPermalink?: string | null;
  metaPostCaption?: string | null;
}

export type WhatsAppRouteOutcome =
  | "staff"
  | "company"
  | "unassigned_unknown_line"
  | "unassigned_no_staff"
  | "unassigned_inactive_staff";

export interface RouteWhatsAppInboundSuccess {
  ok: true;
  outcome: WhatsAppRouteOutcome;
  line: WhatsAppLine | null;
  /** 寫入留言後嘅實際負責人（已存在對話會維持原負責人）。 */
  assigneeStaffId: number | null;
  comment: CommentWithAssignee;
  created: boolean;
  /** 新訊息併入未完成對話，冇開新 ID。 */
  appended: boolean;
  /** 併入嘅客戶再留言。新開或更新原帖時係 null。 */
  inboundReplyId: number | null;
}

export interface RouteWhatsAppInboundFailure {
  ok: false;
  error: string;
}

export type RouteWhatsAppInboundResult = RouteWhatsAppInboundSuccess | RouteWhatsAppInboundFailure;

export type WhatsAppLineMutation = { ok: true; line: WhatsAppLine } | { ok: false; error: string };

export interface ParsedWhatsAppWebhook {
  messages: RouteWhatsAppInboundInput[];
  /** Meta 狀態回呼等：認得格式但冇文字要入庫。 */
  ignored: boolean;
  error?: string;
}

interface LineRow {
  id: number;
  phone_e164: string;
  display_label: string;
  kind: string;
  staff_id: number | null;
  is_active: number;
  created_at: string;
  staff_display_name: string | null;
  staff_username: string | null;
}

interface ExistingCommentRow {
  id: number;
  body: string;
  assignee_staff_id: number | null;
  status: CommentStatus;
  author_name: string;
}

const LINE_SELECT = `
  SELECT l.id, l.phone_e164, l.display_label, l.kind, l.staff_id, l.is_active, l.created_at,
         s.display_name AS staff_display_name,
         s.username AS staff_username
  FROM whatsapp_lines l
  LEFT JOIN staff s ON s.id = l.staff_id
`;

/** 去掉空白、+、橫線，只留數字。開頭 00 國際冠碼會去掉。 */
export function normalizePhone(input: string | null | undefined): string {
  if (!input) return "";
  let digits = String(input).replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return digits;
}

export function formatPhoneE164(digits: string): string {
  if (digits.startsWith("852") && digits.length === 11) {
    return `+852 ${digits.slice(3, 7)} ${digits.slice(7)}`;
  }
  return digits ? `+${digits}` : "";
}

function mapLine(row: LineRow): WhatsAppLine {
  const kind: WhatsAppLineKind = row.kind === "company" ? "company" : "staff";
  return {
    id: row.id,
    phone_e164: row.phone_e164,
    display_label: row.display_label,
    kind,
    staff_id: row.staff_id,
    is_active: row.is_active === 1,
    created_at: row.created_at,
    staff_display_name: row.staff_display_name,
    staff_username: row.staff_username,
  };
}

function getLineRow(id: number): LineRow | undefined {
  return db.prepare(`${LINE_SELECT} WHERE l.id = ?`).get(id) as LineRow | undefined;
}

export function listWhatsAppLines(): WhatsAppLine[] {
  const rows = db
    .prepare(
      `${LINE_SELECT}
       ORDER BY l.is_active DESC,
                CASE l.kind WHEN 'company' THEN 0 ELSE 1 END,
                l.id ASC`
    )
    .all() as LineRow[];
  return rows.map(mapLine);
}

export function activeStaffLinesByStaffId(): Map<number, WhatsAppLine> {
  const map = new Map<number, WhatsAppLine>();
  for (const line of listWhatsAppLines()) {
    if (line.is_active && line.kind === "staff" && line.staff_id != null) {
      map.set(line.staff_id, line);
    }
  }
  return map;
}

const THREAD_PHONES = /^wa:(\d{8,15}):(\d{8,15})$/;
/** WhatsApp `text=` 預填。中文 percent-encoding 會拉長 URL，所以收短過收件箱回覆。 */
const STAFF_WA_PREFILL_MAX = 500;

function acceptableCustomerPhone(digits: string, linePhone: string): string {
  if (!digits || digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) return "";
  if (digits === COMPANY_WHATSAPP_PHONE) return "";
  if (linePhone && digits === linePhone) return "";
  return digits;
}

/**
 * WhatsApp 對話入面嘅客戶號碼（只留數字）。
 * 優先 `wa_from_phone`，否則 `external_id` 嘅 `wa:{收件}:{寄件}`。
 * 公司總機、收件線路本身、以及唔係 WhatsApp 嘅留言都唔當客戶。
 * 只係讀號碼，唔會打去 Cloud API。
 */
export function resolveWhatsAppCustomerPhone(input: {
  source: string;
  externalId?: string | null;
  waFromPhone?: string | null;
  waToPhone?: string | null;
}): string | null {
  if (input.source !== "whatsapp") return null;
  const thread = THREAD_PHONES.exec((input.externalId ?? "").trim());
  const linePhone = normalizePhone(input.waToPhone) || thread?.[1] || "";
  const stored = acceptableCustomerPhone(normalizePhone(input.waFromPhone), linePhone);
  if (stored) return stored;
  const fromThread = acceptableCustomerPhone(thread?.[2] ?? "", linePhone);
  return fromThread || null;
}

/**
 * 打開同事而家登入嘅 WhatsApp，同客戶開對話。
 * `phone` 係客戶號碼，唔係同事號碼，亦唔係公司總機。
 * 有 `text` 先至加預填。空字串唔加 `text=`。公司總機號碼會拒絕。
 */
export function staffToCustomerWhatsAppUrl(customerDigits: string, text?: string | null): string | null {
  const phone = acceptableCustomerPhone(normalizePhone(customerDigits), "");
  if (!phone) return null;
  const base = `https://api.whatsapp.com/send?phone=${phone}`;
  const trimmed = (text ?? "").replace(/\u0000/g, "").trim();
  if (!trimmed) return base;
  return `${base}&text=${encodeURIComponent(trimmed.slice(0, STAFF_WA_PREFILL_MAX))}`;
}

export interface StaffWhatsAppReplyLink {
  available: boolean;
  customer_phone: string | null;
  /** 冇預填。頁面表格可以另加 `text`。 */
  url: string | null;
  viewer_phone: string | null;
  viewer_label: string | null;
  contacted_phone: string | null;
  /** 客戶打去邊條線路。可直接顯示。 */
  contacted_label: string | null;
  reason: string | null;
}

function contactedLineCopy(phone: string, lines: WhatsAppLine[]): { phone: string | null; label: string | null } {
  if (!phone) return { phone: null, label: null };
  if (phone === COMPANY_WHATSAPP_PHONE) {
    return {
      phone,
      label: `客戶打去公司總機 ${formatPhoneE164(phone)}。系統內「發送回覆」仍然用呢個公司號碼。你亦可以用自己嘅 WhatsApp 直接回覆客戶。`,
    };
  }
  const line = lines.find((item) => item.phone_e164 === phone);
  if (line?.kind === "staff") {
    const who = line.staff_display_name || line.display_label || "同事";
    return {
      phone,
      label: `客戶用 WhatsApp 搵${who}（${formatPhoneE164(phone)}）。`,
    };
  }
  return { phone, label: `客戶打去 ${formatPhoneE164(phone)}。` };
}

/**
 * 登入同事可唔可以用自己嘅 WhatsApp 開呢則客戶對話。
 * 可見範圍由呼叫方先檢查。呢度唔會因為同事未綁定號碼而收起連結：
 * 連結打開嘅係裝置上而家登入嘅 WhatsApp，綁定號碼只係提示同事用邊個號。
 */
export function staffWhatsAppReplyForViewer(
  comment: {
    source: string;
    external_id: string;
    wa_from_phone: string | null;
    wa_to_phone: string | null;
  },
  viewerStaffId: number
): StaffWhatsAppReplyLink {
  const lines = listWhatsAppLines();
  const viewerLine = lines.find(
    (line) => line.is_active && line.kind === "staff" && line.staff_id === viewerStaffId
  );
  const thread = THREAD_PHONES.exec((comment.external_id ?? "").trim());
  const contactedPhone = normalizePhone(comment.wa_to_phone) || thread?.[1] || "";
  const contacted = contactedLineCopy(contactedPhone, lines);
  const base = {
    viewer_phone: viewerLine?.phone_e164 ?? null,
    viewer_label: viewerLine?.display_label ?? null,
    contacted_phone: contacted.phone,
    contacted_label: contacted.label,
  };
  if (comment.source !== "whatsapp") {
    return {
      ...base,
      available: false,
      customer_phone: null,
      url: null,
      reason: "呢則唔係 WhatsApp 聯絡",
    };
  }
  const customer = resolveWhatsAppCustomerPhone({
    source: comment.source,
    externalId: comment.external_id,
    waFromPhone: comment.wa_from_phone,
    waToPhone: comment.wa_to_phone,
  });
  if (!customer) {
    return {
      ...base,
      available: false,
      customer_phone: null,
      url: null,
      reason: "未有客戶 WhatsApp 號碼，開唔到同事 WhatsApp",
    };
  }
  return {
    ...base,
    available: true,
    customer_phone: customer,
    url: staffToCustomerWhatsAppUrl(customer),
    reason: null,
  };
}

function findLineByPhone(phone: string, activeOnly: boolean): LineRow | undefined {
  const sql = activeOnly
    ? `${LINE_SELECT} WHERE l.phone_e164 = ? AND l.is_active = 1`
    : `${LINE_SELECT} WHERE l.phone_e164 = ?`;
  return db.prepare(sql).get(phone) as LineRow | undefined;
}

/** 確保公司總機存在。已存在（包括已停用或改過名稱）就唔覆蓋。 */
export function ensureCompanyWhatsAppLine(): WhatsAppLine {
  db.prepare(
    `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
     VALUES (?, ?, 'company', NULL, 1)
     ON CONFLICT(phone_e164) DO NOTHING`
  ).run(COMPANY_WHATSAPP_PHONE, COMPANY_WHATSAPP_LABEL);
  const row = findLineByPhone(COMPANY_WHATSAPP_PHONE, false);
  if (!row) {
    throw new Error("無法建立公司 WhatsApp 線路");
  }
  return mapLine(row);
}

function phoneError(digits: string, label: string): string | null {
  if (!digits) return `請填寫${label}`;
  if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) {
    return `${label}格式不正確（只保留數字，${MIN_PHONE_DIGITS}–${MAX_PHONE_DIGITS} 位）`;
  }
  return null;
}

function constraintMessage(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code: unknown }).code);
    if (code.includes("CONSTRAINT") || code === "23505" || code === "23514" || code === "23503") {
      return "線路資料衝突（號碼或同事已綁定）";
    }
  }
  return null;
}

export function addStaffWhatsAppLine(input: {
  staffId: number;
  phone: string;
  displayLabel?: string | null;
}): WhatsAppLineMutation {
  if (!Number.isInteger(input.staffId)) {
    return { ok: false, error: "請選擇同事" };
  }
  const digits = normalizePhone(input.phone);
  const invalid = phoneError(digits, "WhatsApp 號碼");
  if (invalid) return { ok: false, error: invalid };
  if (digits === COMPANY_WHATSAPP_PHONE) {
    return { ok: false, error: "85221740001 係公司總機，不能綁做同事個人線路" };
  }

  const staff = findStaffById(input.staffId);
  if (!staff || !staff.active) {
    return { ok: false, error: "找不到這位在職同事" };
  }

  const label = (input.displayLabel ?? "").trim() || `${staff.display_name} WhatsApp`;
  if (label.length > MAX_LABEL) {
    return { ok: false, error: `顯示名稱不可長過 ${MAX_LABEL} 字` };
  }

  const activeForStaff = db
    .prepare(
      `SELECT id FROM whatsapp_lines
       WHERE kind = 'staff' AND staff_id = ? AND is_active = 1`
    )
    .get(input.staffId) as { id: number } | undefined;

  const existingPhone = findLineByPhone(digits, false);
  if (existingPhone?.kind === "company") {
    return { ok: false, error: "呢個係公司總機號碼，不能綁做同事個人線路" };
  }
  if (existingPhone && existingPhone.is_active === 1) {
    return { ok: false, error: "呢個號碼已經綁定" };
  }
  if (activeForStaff && activeForStaff.id !== existingPhone?.id) {
    return { ok: false, error: "呢位同事已經有啟用中嘅 WhatsApp 線路" };
  }

  try {
    if (existingPhone) {
      db.prepare(
        `UPDATE whatsapp_lines
         SET staff_id = ?, display_label = ?, kind = 'staff', is_active = 1
         WHERE id = ?`
      ).run(input.staffId, label, existingPhone.id);
      const line = getLineRow(existingPhone.id);
      if (!line) return { ok: false, error: "更新線路後讀唔返資料" };
      return { ok: true, line: mapLine(line) };
    }

    const info = db
      .prepare(
        `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
         VALUES (?, ?, 'staff', ?, 1)`
      )
      .run(digits, label, input.staffId);
    const line = getLineRow(Number(info.lastInsertRowid));
    if (!line) return { ok: false, error: "新增線路後讀唔返資料" };
    return { ok: true, line: mapLine(line) };
  } catch (err) {
    const message = constraintMessage(err);
    if (message) return { ok: false, error: message };
    throw err;
  }
}

export function deactivateWhatsAppLine(id: number): WhatsAppLineMutation {
  if (!Number.isInteger(id)) return { ok: false, error: "無效線路 id" };
  const existing = getLineRow(id);
  if (!existing) return { ok: false, error: "找不到線路" };
  if (existing.is_active === 1) {
    db.prepare(`UPDATE whatsapp_lines SET is_active = 0 WHERE id = ?`).run(id);
  }
  const line = getLineRow(id);
  if (!line) return { ok: false, error: "找不到線路" };
  return { ok: true, line: mapLine(line) };
}

function cleanExternalId(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_EXTERNAL_ID);
}

function mergeBody(previous: string, incoming: string, append: boolean): string {
  if (!append) return incoming;
  if (previous === incoming || previous.endsWith(`\n---\n${incoming}`)) return previous;
  const merged = `${previous}\n---\n${incoming}`;
  if (merged.length <= MAX_STORED_BODY) return merged;
  return merged.slice(merged.length - MAX_STORED_BODY);
}

function resolveAssignment(
  to: string,
  from: string,
  externalId: string,
  existing: ExistingCommentRow | undefined,
  claimAutoAssign = true,
  inquiry: {
    metaPostId: string | null;
    metaPostPermalink: string | null;
    customerText: string | null;
  } | null = null,
  nextStatus: CommentStatus | null = null
): { outcome: WhatsAppRouteOutcome; assigneeStaffId: number | null; line: WhatsAppLine | null } {
  const row = findLineByPhone(to, true);
  const line = row ? mapLine(row) : null;

  if (!line) {
    if (!existing) {
      console.warn(
        `[whatsapp] 未知或未啟用線路 to=${to} from=${from} external_id=${externalId}，留言已入庫但未派單`
      );
    }
    return {
      outcome: "unassigned_unknown_line",
      assigneeStaffId: existing?.assignee_staff_id ?? null,
      line: null,
    };
  }

  if (line.kind === "staff") {
    const staff = line.staff_id != null ? findStaffById(line.staff_id) : undefined;
    if (!staff || !staff.active) {
      if (!existing || existing.assignee_staff_id == null) {
        console.warn(
          `[whatsapp] 同事線路 ${line.phone_e164} 綁定嘅同事已停用或不存在，留言未派單 external_id=${externalId}`
        );
      }
      return {
        outcome: "unassigned_inactive_staff",
        assigneeStaffId: existing?.assignee_staff_id ?? null,
        line,
      };
    }
    return { outcome: "staff", assigneeStaffId: staff.id, line };
  }

  // 公司總機：360 CS 的新對話輪流 Eddie → Wing → Ken，唔推進公司輪流。同事個人線路唔經呢度。
  // 已完成保持原負責人。呼叫方如果已經決定重開，nextStatus 會係 open，但已經有負責人就保持，唔會再入輪流。
  // 輪流冇在職同事時，新對話留未派，已有負責人就保持，唔落入公司輪流。
  const status = nextStatus ?? existing?.status ?? "open";
  if (inquiry) {
    const placed = resolve360CsAssignee({
      currentAssignee: existing?.assignee_staff_id ?? null,
      status,
      metaPostId: inquiry.metaPostId,
      metaPostPermalink: inquiry.metaPostPermalink,
      customerTexts: [inquiry.customerText],
    });
    if (placed.matched) {
      if (placed.staffId == null) {
        return {
          outcome: existing?.assignee_staff_id != null ? "company" : "unassigned_no_staff",
          assigneeStaffId: existing?.assignee_staff_id ?? null,
          line,
        };
      }
      return { outcome: "company", assigneeStaffId: placed.staffId, line };
    }
  }

  if (existing?.assignee_staff_id != null) {
    return { outcome: "company", assigneeStaffId: existing.assignee_staff_id, line };
  }

  // 跟進併入已有對話時唔好推進輪流，即使舊對話未派。
  if (!claimAutoAssign) {
    if (!hasEligibleAutoAssignStaff()) {
      return { outcome: "unassigned_no_staff", assigneeStaffId: null, line };
    }
    return { outcome: "company", assigneeStaffId: null, line };
  }

  const staffId = pickNextAutoAssignStaffId();
  if (staffId == null) {
    console.warn(`[whatsapp] 公司總機 ${line.phone_e164} 沒有在職同事可派 external_id=${externalId}`);
    return { outcome: "unassigned_no_staff", assigneeStaffId: null, line };
  }
  return { outcome: "company", assigneeStaffId: staffId, line };
}

/** 公司總機上，未完成而且未有負責人的 360 CS 輪流 Eddie → Wing → Ken。已經有負責人就保持。已完成唔郁。 */
function storePinnedAssignee(commentId: number, staffId: number): void {
  db.prepare(
    `UPDATE comments
     SET assignee_staff_id = ?, updated_at = datetime('now')
     WHERE id = ? AND status <> 'done'`
  ).run(staffId, commentId);
}

/** 只填空白帖文欄。重試已經併入嘅訊息時用，唔改正文。指定來源先至可能改派未完成對話。 */
function rememberReferralPost(
  commentId: number,
  metaPostId: string | null,
  metaPostPermalink: string | null,
  metaPostCaption: string | null
): void {
  if (!metaPostId && !metaPostPermalink && !metaPostCaption) return;
  db.prepare(
    `UPDATE comments SET
       meta_post_id = COALESCE(meta_post_id, ?),
       meta_post_permalink = COALESCE(meta_post_permalink, ?),
       meta_post_caption = COALESCE(meta_post_caption, ?)
     WHERE id = ?`
  ).run(metaPostId, metaPostPermalink, metaPostCaption, commentId);
}

/**
 * 將一則打去某條 WhatsApp 線路嘅訊息入庫並派單。
 *
 * - 同事個人線路 → 派畀綁定同事
 * - 公司總機 → pickNextAutoAssignStaffId（輪流：Eddie → Wing → 其餘按 staff id；唔計未完成數。Tony、Benjamin、Vivian、Raymond、Jason 唔參與。Ken 會參與）
 * - 公司總機如果係 360 CS（指定 Reel，包括 fb.me 短路徑同 CTWA source_id，或者客戶句子問 360 CS），新對話輪流 Eddie → Wing → Ken，唔經公司輪流。其中一位暫停就跳過；三位都暫停就仍然喺呢三位入面輪流，唔會改派 Benjamin 或 Jason。同事個人線路仍然派畀綁定同事。
 * - 未知／已停用線路 → 入庫為未派，並寫 log
 *
 * 有 externalId 時以佢做冪等鍵。冇則用 wa:{to}:{from} 合成一條對話，新內容會附加，
 * 公司總機一般唔會因為後續訊息而改派。新的 360 CS（來源或客戶句子）只會派未有負責人的對話，輪流 Eddie → Wing → Ken。已經有負責人就保持。
 * 同事線路每次都會對齊綁定同事。
 * 另外把寄件 wa_id 同收件線路寫入 wa_from_phone／wa_to_phone，畀公司線出站用。
 * 同一個客戶電話如果已經有未完成對話，新嘅 wamid 會併入嗰個 ID。
 * 狀態係已完成先至開新 ID。已完成唔會為咗指定來源而重開；跟進如果產品本身會重開，重開之後先至改派。
 * 帖文或廣告 referral 會寫入 meta_post_*（只填空白）。冇 referral 就留空，訊息仍然入庫。
 */
export function routeWhatsAppInbound(input: RouteWhatsAppInboundInput): RouteWhatsAppInboundResult {
  const to = normalizePhone(input.toPhone);
  const from = normalizePhone(input.fromPhone);
  const body = (input.body ?? "").replace(/\u0000/g, "").trim();
  const toError = phoneError(to, "收件號碼");
  if (toError) return { ok: false, error: toError };
  const fromError = phoneError(from, "寄件號碼");
  if (fromError) return { ok: false, error: fromError };
  if (!body) return { ok: false, error: "缺少訊息內容" };
  if (body.length > MAX_BODY) return { ok: false, error: "訊息內容太長" };

  const explicitExternalId = cleanExternalId(input.externalId);
  const externalId = explicitExternalId ?? `wa:${to}:${from}`;
  const authorName = (input.authorName ?? "").trim() || formatPhoneE164(from);
  const origin = normalizeOriginSite(input.originSite ?? null);
  if (origin === "invalid") {
    return { ok: false, error: "origin_site 必須係 28car、glorious_web、facebook 或 instagram" };
  }
  let originSite: OriginSite | null = origin;
  const entryResolved = resolveEntryPath({
    explicit: input.entryPath,
    inferred: infer28carWaLink(originSite, null),
    channel: "whatsapp",
  });
  if (!entryResolved.ok) return { ok: false, error: entryResolved.error };
  let entryPath = entryResolved.entryPath;
  if (entryPath === "28car_wa_link") {
    if (originSite && originSite !== "28car") {
      return { ok: false, error: "28car_wa_link 只可以配 origin_site=28car" };
    }
    originSite = "28car";
  }

  const identityKey = commenterKey({
    source: "whatsapp",
    authorName,
    externalId,
    waFromPhone: from,
    waToPhone: to,
  });
  const metaPostId = cleanMetaPostId(input.metaPostId);
  const metaPostPermalink = cleanMetaPostPermalink(input.metaPostPermalink);
  const metaPostCaption = cleanMetaPostCaption(input.metaPostCaption);
  const inquiry = { metaPostId, metaPostPermalink, customerText: body };

  const run = db.transaction((): RouteWhatsAppInboundResult => {
    const existing = db
      .prepare(
        `SELECT id, body, assignee_staff_id, status, author_name
         FROM comments
         WHERE source = 'whatsapp' AND external_id = ?`
      )
      .get(externalId) as ExistingCommentRow | undefined;

    if (!existing) {
      const folded = replayFoldedMessage("whatsapp", externalId, body);
      if (folded) {
        rememberReferralPost(folded.commentId, metaPostId, metaPostPermalink, metaPostCaption);
        const comment = getComment(folded.commentId);
        if (!comment) return { ok: false, error: "更新後讀唔返留言" };
        const routed = resolveAssignment(
          to,
          from,
          externalId,
          {
            id: comment.id,
            body: comment.body,
            assignee_staff_id: comment.assignee_staff_id,
            status: comment.status,
            author_name: comment.author_name,
          },
          false,
          inquiry,
          comment.status
        );
        let assigneeStaffId = comment.assignee_staff_id;
        let stored = comment;
        if (
          routed.line?.kind === "company" &&
          routed.assigneeStaffId != null &&
          comment.status !== "done" &&
          assigneeStaffId !== routed.assigneeStaffId
        ) {
          storePinnedAssignee(comment.id, routed.assigneeStaffId);
          const fresh = getComment(comment.id);
          if (!fresh) return { ok: false, error: "更新後讀唔返留言" };
          stored = fresh;
          assigneeStaffId = fresh.assignee_staff_id;
        }
        return {
          ok: true,
          outcome: routed.outcome,
          line: routed.line,
          assigneeStaffId,
          comment: stored,
          created: false,
          appended: false,
          inboundReplyId: folded.replyId,
        };
      }

      const open = findOpenThread({ source: "whatsapp", key: identityKey, authorName });
      if (open) {
        const appended = appendInboundMessage({
          commentId: open.id,
          source: "whatsapp",
          externalId,
          body,
          authorName,
          commenterKey: identityKey,
          fills: {
            waFromPhone: from,
            waToPhone: to,
            originSite,
            entryPath,
            metaPostId,
            metaPostPermalink,
            metaPostCaption,
          },
        });
        const comment = getComment(open.id);
        if (!comment) return { ok: false, error: "更新後讀唔返留言" };
        const routed = resolveAssignment(
          to,
          from,
          externalId,
          {
            id: open.id,
            body: open.author_name,
            assignee_staff_id: open.assignee_staff_id,
            status: open.status,
            author_name: open.author_name,
          },
          false,
          { metaPostId, metaPostPermalink, customerText: body },
          open.status
        );
        let assigneeStaffId = comment.assignee_staff_id;
        let stored = comment;
        if (
          routed.line?.kind === "company" &&
          routed.assigneeStaffId != null &&
          comment.status !== "done" &&
          assigneeStaffId !== routed.assigneeStaffId
        ) {
          storePinnedAssignee(comment.id, routed.assigneeStaffId);
          const fresh = getComment(comment.id);
          if (!fresh) return { ok: false, error: "更新後讀唔返留言" };
          stored = fresh;
          assigneeStaffId = fresh.assignee_staff_id;
        }
        return {
          ok: true,
          outcome: routed.outcome,
          line: routed.line,
          assigneeStaffId,
          comment: stored,
          created: false,
          appended: !appended.duplicate,
          inboundReplyId: appended.replyId,
        };
      }
    }

    const nextBody = existing ? mergeBody(existing.body, body, explicitExternalId == null) : body;
    let status: CommentStatus = existing?.status ?? "open";
    if (existing && nextBody !== existing.body && status === "done") {
      const otherOpen = findOpenThread({
        source: "whatsapp",
        key: identityKey,
        authorName,
        excludeId: existing.id,
      });
      if (!otherOpen) status = "open";
    }
    const { outcome, assigneeStaffId, line } = resolveAssignment(
      to,
      from,
      externalId,
      existing,
      true,
      { metaPostId, metaPostPermalink, customerText: nextBody },
      status
    );
    const keyToStore = existing ? keySafeToStore("whatsapp", existing.id, identityKey, status) : identityKey;

    if (!existing) {
      const info = db
        .prepare(
          `INSERT INTO comments (
             source, external_id, author_name, body, vehicle_ref, status, assignee_staff_id,
             intake_kind, origin_site, wa_from_phone, wa_to_phone, entry_path, commenter_key,
             meta_post_id, meta_post_permalink, meta_post_caption
           ) VALUES ('whatsapp', ?, ?, ?, NULL, 'open', ?, 'whatsapp_click', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          externalId,
          authorName,
          nextBody,
          assigneeStaffId,
          originSite,
          from,
          to,
          entryPath,
          keyToStore,
          metaPostId,
          metaPostPermalink,
          metaPostCaption
        );
      const comment = getComment(Number(info.lastInsertRowid));
      if (!comment) return { ok: false, error: "入庫後讀唔返留言" };
      return {
        ok: true,
        outcome,
        line,
        assigneeStaffId,
        comment,
        created: true,
        appended: false,
        inboundReplyId: null,
      };
    }

    db.prepare(
      `UPDATE comments
       SET author_name = ?, body = ?, status = ?, assignee_staff_id = ?,
           intake_kind = 'whatsapp_click',
           origin_site = COALESCE(origin_site, ?),
           wa_from_phone = ?,
           wa_to_phone = ?,
           entry_path = COALESCE(?, entry_path),
           commenter_key = COALESCE(commenter_key, ?),
           meta_post_id = COALESCE(meta_post_id, ?),
           meta_post_permalink = COALESCE(meta_post_permalink, ?),
           meta_post_caption = COALESCE(meta_post_caption, ?),
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      authorName,
      nextBody,
      status,
      assigneeStaffId,
      originSite,
      from,
      to,
      entryPath,
      keyToStore,
      metaPostId,
      metaPostPermalink,
      metaPostCaption,
      existing.id
    );
    const comment = getComment(existing.id);
    if (!comment) return { ok: false, error: "更新後讀唔返留言" };
    return {
      ok: true,
      outcome,
      line,
      assigneeStaffId,
      comment,
      created: false,
      appended: false,
      inboundReplyId: null,
    };
  });

  let result: RouteWhatsAppInboundResult;
  try {
    result = run();
  } catch (err) {
    if (!isOpenCommenterConflict(err)) throw err;
    result = run();
  }
  if (result.ok && result.created) {
    try {
      notifyNewComment({
        id: result.comment.id,
        source: result.comment.source,
        author_name: result.comment.author_name,
        body: result.comment.body,
        intake_kind: result.comment.intake_kind,
        origin_site: result.comment.origin_site,
        entry_path: result.comment.entry_path,
      });
    } catch (err) {
      console.error("[push] 未能排程推送", err);
    }
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  return "";
}

function messageBody(message: Record<string, unknown>): string {
  const text = asRecord(message.text);
  if (text && asString(text.body).trim()) return asString(text.body);
  if (typeof message.text === "string") return message.text;
  const button = asRecord(message.button);
  if (button && asString(button.text).trim()) return asString(button.text);
  const interactive = asRecord(message.interactive);
  const reply = interactive
    ? asRecord(interactive.button_reply) ?? asRecord(interactive.list_reply)
    : null;
  if (reply && asString(reply.title).trim()) return asString(reply.title);
  return "";
}

function graphMedia(message: Record<string, unknown>): (InboundWhatsAppMedia & { caption: string }) | null {
  const rawType = asString(message.type).toLowerCase();
  const type = rawType === "voice" ? "audio" : rawType === "sticker" ? "sticker" : rawType;
  if (type !== "image" && type !== "video" && type !== "audio" && type !== "sticker") return null;
  const block = asRecord(message[type]);
  if (!block) return null;
  const id = asString(block.id).trim();
  if (!/^\d{5,32}$/.test(id)) return null;
  const kind: MediaKind = type === "video" ? "video" : type === "audio" ? "audio" : "image";
  const mime = asString(block.mime_type).trim().toLowerCase();
  const voice = type === "audio" && (block.voice === true || block.voice === "true" || rawType === "voice");
  const sha = asString(block.sha256).trim().toLowerCase();
  return {
    kind,
    graphMediaId: id,
    mimeType: mime,
    isVoice: voice,
    sha256: /^[a-f0-9]{64}$/.test(sha) ? sha : null,
    caption: asString(block.caption).trim(),
  };
}

function messageContent(
  message: Record<string, unknown>
): { body: string; media: InboundWhatsAppMedia | null } | null {
  const text = messageBody(message).trim();
  const media = graphMedia(message);
  if (media) {
    const { caption, ...stored } = media;
    const body = text || caption || placeholderFor(stored.kind, stored.isVoice);
    return { body, media: stored };
  }
  if (!text) return null;
  return { body: text, media: null };
}

function classifyWhatsAppEntry(
  explicit: unknown,
  originSite: OriginSite | null,
  referralUrl: string | null
): { ok: true; originSite: OriginSite | null; entryPath: EntryPath | null } | { ok: false; error: string } {
  const resolved = resolveEntryPath({
    explicit,
    inferred: infer28carWaLink(originSite, referralUrl),
    channel: "whatsapp",
  });
  if (!resolved.ok) return resolved;
  if (resolved.entryPath === "28car_wa_link") {
    if (originSite && originSite !== "28car") {
      return { ok: false, error: "28car_wa_link 只可以配 origin_site=28car" };
    }
    return { ok: true, originSite: "28car", entryPath: "28car_wa_link" };
  }
  return { ok: true, originSite, entryPath: null };
}

function referralUrlFrom(record: Record<string, unknown>): string | null {
  const referral = record.referral;
  if (typeof referral === "string" && referral.trim()) return referral.trim();
  const referralRecord = asRecord(referral);
  if (referralRecord) {
    const url = asString(referralRecord.source_url ?? referralRecord.sourceUrl ?? referralRecord.url).trim();
    if (url) return url;
  }
  const direct = asString(record.source_url ?? record.sourceUrl).trim();
  return direct || null;
}

interface ReferralPost {
  id: string | null;
  permalink: string | null;
  caption: string | null;
}

/** Cloud API 文件：source_type 係 ad 或 post。`ig_post`、`facebook_ad` 同樣當帖文／廣告。 */
function isAdOrPostType(value: string): boolean {
  const s = value.trim().toLowerCase();
  if (!s) return false;
  return /(?:^|[^a-z0-9])(?:ad|post)(?:[^a-z0-9]|$)/.test(s);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isWhatsAppLink(url: string): boolean {
  const host = hostOf(url);
  return host === "whatsapp.com" || host === "api.whatsapp.com" || host === "wa.me" || host.endsWith(".whatsapp.com");
}

/** Instagram /p /reel，或 Facebook 帖文／影片／相簿 permalink。個人檔首頁唔算。 */
function looksLikeMetaContentUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.toLowerCase();
  if (host === "instagram.com" || host === "instagr.am") {
    return /^\/(?:p|reel|reels|tv|share)\//.test(path);
  }
  if (
    host === "facebook.com" ||
    host.endsWith(".facebook.com") ||
    host === "fb.com" ||
    host.endsWith(".fb.com") ||
    host === "m.facebook.com" ||
    host === "mbasic.facebook.com"
  ) {
    if (
      path.includes("/posts/") ||
      path.includes("/permalink") ||
      path.includes("/reel") ||
      path.includes("/videos/") ||
      path.includes("/photos/") ||
      path.includes("/share/")
    ) {
      return true;
    }
    return parsed.searchParams.has("story_fbid") || parsed.searchParams.has("fbid");
  }
  return false;
}

function isFbMeShortLink(url: string): boolean {
  if (hostOf(url) !== "fb.me") return false;
  try {
    return new URL(url).pathname.length > 1;
  } catch {
    return false;
  }
}

function openableReferralUrl(url: string, adOrPost: boolean): string | null {
  const cleaned = cleanMetaPostPermalink(url);
  if (!cleaned || isWhatsAppLink(cleaned)) return null;
  if (adOrPost || looksLikeMetaContentUrl(cleaned) || isFbMeShortLink(cleaned)) return cleaned;
  return null;
}

function firstContentUrl(text: string): string | null {
  const matches = text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? [];
  for (const raw of matches) {
    const cleaned = openableReferralUrl(raw.replace(/[),.;]+$/g, ""), false);
    if (cleaned && looksLikeMetaContentUrl(cleaned)) return cleaned;
  }
  return null;
}

function sameLink(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

function referralCaption(headline: string, body: string, permalink: string | null): string | null {
  let text = body.trim();
  const title = headline.trim();
  if (permalink && text && sameLink(text, permalink)) text = "";
  if (title && text && title !== text) {
    if (text.includes(title)) return cleanMetaPostCaption(text);
    if (title.includes(text)) return cleanMetaPostCaption(title);
    return cleanMetaPostCaption(`${title} — ${text}`);
  }
  return cleanMetaPostCaption(text || title);
}

/**
 * 由一則 referral 抽出帖文／廣告身份。
 * `source_type` 係 ad／post（或 fb.me、帖文 permalink）先至寫。
 * 個人檔掣、簡介連結、ig.me、空 referral 回 null。唔讀客戶訊息正文。
 */
function referralPostFrom(referral: unknown): ReferralPost | null {
  if (typeof referral === "string") {
    const permalink = openableReferralUrl(referral, false);
    if (!permalink) return null;
    return { id: null, permalink, caption: null };
  }
  const record = asRecord(referral);
  if (!record) return null;
  const adOrPost = isAdOrPostType(asString(record.source_type ?? record.sourceType));
  const sourceUrl = asString(record.source_url ?? record.sourceUrl ?? record.url).trim();
  let permalink = sourceUrl ? openableReferralUrl(sourceUrl, adOrPost) : null;
  const headline = asString(record.headline).trim();
  const referralBody = asString(record.body).trim();
  if (!permalink && adOrPost) permalink = firstContentUrl(`${headline}\n${referralBody}`);
  const id =
    adOrPost || (permalink && (looksLikeMetaContentUrl(permalink) || isFbMeShortLink(permalink)))
      ? cleanMetaPostId(record.source_id ?? record.sourceId)
      : null;
  const caption = adOrPost || permalink ? referralCaption(headline, referralBody, permalink) : null;
  if (!id && !permalink && !caption) return null;
  if (!adOrPost && !permalink) return null;
  return { id, permalink, caption };
}

function referralPostFields(record: Record<string, unknown>): {
  metaPostId: string | null;
  metaPostPermalink: string | null;
  metaPostCaption: string | null;
} {
  const context = asRecord(record.context);
  const post = referralPostFrom(record.referral) ?? (context ? referralPostFrom(context.referral) : null);
  return {
    metaPostId: post?.id ?? null,
    metaPostPermalink: post?.permalink ?? null,
    metaPostCaption: post?.caption ?? null,
  };
}

/**
 * 明確 origin 優先，跟住 referral.source_url（現有 utm／網域規則）。
 * 仍然係空先至睇 referral／context 其餘欄（source_type、permalink、welcome_message 等）。
 * 客戶訊息正文唔參與，避免有機對話被誤標。
 */
function inboundOrigin(
  record: Record<string, unknown>
): { ok: true; originSite: OriginSite | null } | { ok: false; error: string } {
  const explicit = record.origin_site ?? record.originSite;
  const resolved = resolveOriginSite(explicit === undefined ? null : explicit, referralUrlFrom(record));
  if (!resolved.ok || resolved.originSite) return resolved;
  return { ok: true, originSite: originSiteFromReferralSignals(record.referral, record.context) };
}

function parseMetaEntries(entries: unknown[]): { messages: RouteWhatsAppInboundInput[]; error?: string } {
  const out: RouteWhatsAppInboundInput[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record || !Array.isArray(record.changes)) continue;
    for (const change of record.changes) {
      const changeRecord = asRecord(change);
      const value = changeRecord ? asRecord(changeRecord.value) : null;
      if (!value) continue;
      const metadata = asRecord(value.metadata);
      const toPhone = metadata ? asString(metadata.display_phone_number) : "";
      const names = new Map<string, string>();
      if (Array.isArray(value.contacts)) {
        for (const contact of value.contacts) {
          const contactRecord = asRecord(contact);
          if (!contactRecord) continue;
          const waId = normalizePhone(asString(contactRecord.wa_id));
          const profile = asRecord(contactRecord.profile);
          const name = profile ? asString(profile.name).trim() : "";
          if (waId && name) names.set(waId, name);
        }
      }
      if (!Array.isArray(value.messages)) continue;
      for (const message of value.messages) {
        const messageRecord = asRecord(message);
        if (!messageRecord) continue;
        const content = messageContent(messageRecord);
        if (!content) continue;
        const fromPhone = asString(messageRecord.from);
        const referral = referralUrlFrom(messageRecord);
        const origin = inboundOrigin(messageRecord);
        if (!origin.ok) return { messages: [], error: origin.error };
        const entry = classifyWhatsAppEntry(
          messageRecord.entry_path ?? messageRecord.entryPath,
          origin.originSite,
          referral
        );
        if (!entry.ok) return { messages: [], error: entry.error };
        const post = referralPostFields(messageRecord);
        out.push({
          toPhone,
          fromPhone,
          body: content.body,
          externalId: asString(messageRecord.id) || null,
          authorName: names.get(normalizePhone(fromPhone)) ?? null,
          originSite: entry.originSite,
          entryPath: entry.entryPath,
          media: content.media,
          metaPostId: post.metaPostId,
          metaPostPermalink: post.metaPostPermalink,
          metaPostCaption: post.metaPostCaption,
        });
      }
    }
  }
  return { messages: out };
}

/**
 * 接受簡單 JSON `{ to, from, body, external_id? }`，
 * 以及簡化版 Meta Cloud API `entry[].changes[].value`。
 * 狀態回呼（只有 statuses、冇文字 messages）會變成 ignored。
 */
export function parseWhatsAppWebhookPayload(payload: unknown): ParsedWhatsAppWebhook {
  const root = asRecord(payload);
  if (!root) return { messages: [], ignored: false, error: "JSON 必須係物件" };

  if (Array.isArray(root.entry)) {
    const parsed = parseMetaEntries(root.entry);
    if (parsed.error) return { messages: [], ignored: false, error: parsed.error };
    return { messages: parsed.messages, ignored: parsed.messages.length === 0 };
  }

  const toPhone = asString(root.to ?? root.to_phone ?? root.toPhone);
  const fromPhone = asString(root.from ?? root.from_phone ?? root.fromPhone);
  const textRecord = asRecord(root.text);
  const body =
    asString(root.body ?? root.message) ||
    (textRecord ? asString(textRecord.body) : asString(root.text));
  const externalId = asString(root.external_id ?? root.externalId ?? root.id) || null;
  const authorName = asString(root.author_name ?? root.authorName ?? root.name) || null;
  const referral = referralUrlFrom(root);
  const origin = inboundOrigin(root);
  if (!origin.ok) return { messages: [], ignored: false, error: origin.error };
  const entry = classifyWhatsAppEntry(root.entry_path ?? root.entryPath, origin.originSite, referral);
  if (!entry.ok) return { messages: [], ignored: false, error: entry.error };
  const post = referralPostFields(root);

  if (!toPhone && !fromPhone && !body) {
    return {
      messages: [],
      ignored: false,
      error: "未能辨識 payload。請用 { to, from, body }，或 Meta entry[].changes[].value.messages。",
    };
  }

  return {
    messages: [
      {
        toPhone,
        fromPhone,
        body,
        externalId,
        authorName,
        originSite: entry.originSite,
        entryPath: entry.entryPath,
        metaPostId: post.metaPostId,
        metaPostPermalink: post.metaPostPermalink,
        metaPostCaption: post.metaPostCaption,
      },
    ],
    ignored: false,
  };
}
