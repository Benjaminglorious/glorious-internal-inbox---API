/** comments 表欄位。新庫同啟動遷移共用，避免 CHECK 漂移。 */
export const COMMENTS_CREATE_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('28car', 'glorious_web', 'facebook', 'instagram', 'whatsapp', 'email')),
  external_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  vehicle_ref TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done')),
  assignee_staff_id INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  intake_kind TEXT NOT NULL DEFAULT 'site_comment' CHECK (intake_kind IN ('site_comment', 'whatsapp_click', 'email')),
  origin_site TEXT CHECK (origin_site IS NULL OR origin_site IN ('28car', 'glorious_web', 'facebook', 'instagram')),
  wa_from_phone TEXT,
  wa_to_phone TEXT,
  entry_path TEXT CHECK (entry_path IS NULL OR entry_path IN ('28car_board', '28car_wa_link')),
  meta_sender_id TEXT,
  meta_surface TEXT CHECK (meta_surface IS NULL OR meta_surface IN ('comment', 'message')),
  meta_post_id TEXT,
  meta_post_permalink TEXT,
  meta_post_caption TEXT,
  commenter_key TEXT,
  email_from TEXT,
  email_subject TEXT,
  email_message_id TEXT,
  email_references TEXT,
  UNIQUE (source, external_id),
  CHECK (
    (
      source IN ('28car', 'glorious_web', 'facebook', 'instagram')
      AND intake_kind = 'site_comment'
      AND origin_site IS NULL
    )
    OR (
      source = 'whatsapp'
      AND intake_kind = 'whatsapp_click'
    )
    OR (
      source = 'email'
      AND intake_kind = 'email'
      AND origin_site IS NULL
    )
  )
`;

/** 舊庫都有呢啲欄，可以喺遷移之前建立。 */
export const COMMENT_BASE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(status);
CREATE INDEX IF NOT EXISTS idx_comments_source ON comments(source);
CREATE INDEX IF NOT EXISTS idx_comments_assignee ON comments(assignee_staff_id);
`;

/** 新欄位索引。必須等 comments 遷移完先至跑，否則舊庫會話冇 intake_kind。 */
export const COMMENT_INDEX_SQL = `
${COMMENT_BASE_INDEX_SQL}
CREATE INDEX IF NOT EXISTS idx_comments_intake ON comments(intake_kind);
CREATE INDEX IF NOT EXISTS idx_comments_origin ON comments(origin_site);
`;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS comments (
  ${COMMENTS_CREATE_COLUMNS}
);

${COMMENT_BASE_INDEX_SQL}

CREATE TABLE IF NOT EXISTS whatsapp_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone_e164 TEXT NOT NULL UNIQUE,
  display_label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('company', 'staff')),
  staff_id INTEGER REFERENCES staff(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (kind = 'company' AND staff_id IS NULL) OR
    (kind = 'staff' AND staff_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_lines_staff ON whatsapp_lines(staff_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_lines_one_active_staff
  ON whatsapp_lines(staff_id)
  WHERE kind = 'staff' AND is_active = 1;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_staff ON push_subscriptions(staff_id);

CREATE TABLE IF NOT EXISTS comment_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  staff_id INTEGER REFERENCES staff(id),
  direction TEXT NOT NULL DEFAULT 'outbound' CHECK (direction IN ('outbound', 'inbound')),
  body TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'stub' CHECK (delivery_status IN ('stored', 'stub', 'failed', 'sent')),
  delivery_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (direction = 'outbound' AND staff_id IS NOT NULL) OR
    (direction = 'inbound')
  )
);

CREATE INDEX IF NOT EXISTS idx_comment_replies_comment ON comment_replies(comment_id, id);

CREATE TABLE IF NOT EXISTS car_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL DEFAULT '28car' CHECK (source = '28car'),
  stock_id TEXT NOT NULL,
  vid TEXT,
  account_username TEXT NOT NULL,
  title TEXT NOT NULL,
  price_hkd INTEGER,
  price_text TEXT,
  comment_count INTEGER,
  listing_updated_at TEXT,
  public_url TEXT,
  dealer_url TEXT,
  blurb TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  sync_origin TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, stock_id)
);

CREATE INDEX IF NOT EXISTS idx_car_listings_account ON car_listings(account_username, active);

CREATE TABLE IF NOT EXISTS car_listing_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stock_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  is_seller INTEGER NOT NULL DEFAULT 0,
  posted_at TEXT,
  inbox_comment_id INTEGER REFERENCES comments(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (stock_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_car_listing_messages_stock ON car_listing_messages(stock_id, id);

CREATE TABLE IF NOT EXISTS car_reply_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  stock_id TEXT,
  vid TEXT,
  account_username TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held', 'posting', 'sent', 'failed')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_car_reply_queue_status ON car_reply_queue(status, id);

CREATE TABLE IF NOT EXISTS car_sync_state (
  source TEXT PRIMARY KEY,
  last_run_at TEXT,
  last_mode TEXT,
  last_error TEXT,
  listings_upserted INTEGER NOT NULL DEFAULT 0,
  comments_upserted INTEGER NOT NULL DEFAULT 0,
  network_used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS car_egress_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_lease_id TEXT,
  last_operation TEXT,
  updated_at TEXT
);

-- 公司自動派單輪流游標。只得一行。唔計未完成數。
CREATE TABLE IF NOT EXISTS email_sync_state (
  mailbox TEXT PRIMARY KEY,
  uid_validity TEXT,
  last_uid INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS auto_assign_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_staff_id INTEGER,
  last_username TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 360 CS 分開派游標。只得一行。新派單輪流 Eddie → Wing → Ken。舊列可以係 Ken 或 Benjamin。唔好用 auto_assign_state。
CREATE TABLE IF NOT EXISTS cs360_assign_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_staff_id INTEGER,
  last_username TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS message_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  reply_id INTEGER REFERENCES comment_replies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  is_voice INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,
  sha256 TEXT,
  fetch_error TEXT,
  data BLOB,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_message_media_comment ON message_media(comment_id, id);
CREATE INDEX IF NOT EXISTS idx_message_media_reply ON message_media(reply_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_message_media_inbound_external
  ON message_media(comment_id, external_id)
  WHERE external_id IS NOT NULL AND reply_id IS NULL;

CREATE TABLE IF NOT EXISTS comment_message_keys (
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  reply_id INTEGER REFERENCES comment_replies(id) ON DELETE SET NULL,
  PRIMARY KEY (source, external_id)
);

CREATE INDEX IF NOT EXISTS idx_comment_message_keys_comment ON comment_message_keys(comment_id);

-- 客戶入站回覆時限。每則新留言或 inbound 再留言一筆。逾時只記一次。
CREATE TABLE IF NOT EXISTS reply_sla (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  inbound_reply_id INTEGER,
  inbound_at TEXT NOT NULL,
  count_start_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  limit_seconds INTEGER NOT NULL,
  met_reply_id INTEGER,
  met_at TEXT,
  delay_staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
  delay_recorded_at TEXT,
  notified_at TEXT,
  skipped_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reply_sla_opening
  ON reply_sla(comment_id)
  WHERE inbound_reply_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_reply_sla_followup
  ON reply_sla(inbound_reply_id)
  WHERE inbound_reply_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reply_sla_due
  ON reply_sla(due_at)
  WHERE delay_recorded_at IS NULL AND met_at IS NULL AND skipped_at IS NULL;

-- 部署後檢查器第一次跑的 UTC 時間。重啟唔改，避免舊訊息的鐘被重設。
-- settlement_live_at：第一次可以成功寫入同事逾時狀態的 UTC 時間。只寫一次。
-- 在這之前已過期、但從未記低結果的未覆訊息，會由該次檢查按同一套計時規則重新計，
-- 唔會因為中間每次寫入都失敗而即時逾時或暫停派單。已經記低的結果唔會重開。
CREATE TABLE IF NOT EXISTS reply_sla_epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  effective_at TEXT NOT NULL,
  settlement_live_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments(created_at);

CREATE INDEX IF NOT EXISTS idx_comment_replies_inbound_created
  ON comment_replies(created_at)
  WHERE direction = 'inbound';

-- 本輪逾時次數同暫停自動派單到期（UTC）。到期即自動回到輪流，唔使管理員恢復。
-- 每次累積 3 次逾時都暫停 3 日。suspensions_started 只記開過幾次，唔再決定 3 日定 7 日。重啟唔會清。
-- 2026-11-20 一次過重置會把未滿 1 的人設成 1（見 app_boot_once）。呢個欄位保留，但暫停長度唔再睇佢。
-- 2026-11-23 只把 Ken Kan（username=ken）的 suspensions_started 設回 0 一次。
-- 暫停結束（suspended_until 已到）會把 delay_count 歸零。每月 1 日 00:00 香港時間亦會把進行中次數歸零，但唔會提早結束未到期的暫停。
CREATE TABLE IF NOT EXISTS staff_reply_sla (
  staff_id INTEGER PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  delay_count INTEGER NOT NULL DEFAULT 0,
  suspended_from TEXT,
  suspended_until TEXT,
  suspensions_started INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_staff_reply_sla_until ON staff_reply_sla(suspended_until);

-- 由呢次規則上線起先記低的逾時事件。唔會用舊 reply_sla 補回上線前的次數。
-- recorded_at 係 UTC。月報按香港曆月加總。同一則 reply_sla 只記一次。
CREATE TABLE IF NOT EXISTS staff_reply_sla_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  comment_id INTEGER NOT NULL,
  reply_sla_id INTEGER,
  recorded_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_staff_reply_sla_events_recorded
  ON staff_reply_sla_events(recorded_at);

CREATE INDEX IF NOT EXISTS idx_staff_reply_sla_events_staff
  ON staff_reply_sla_events(staff_id, recorded_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_reply_sla_events_case
  ON staff_reply_sla_events(reply_sla_id)
  WHERE reply_sla_id IS NOT NULL;

-- open_month：檢查器最後對齊的香港曆月。report_from_month：呢次月報上線的月份，唔會前移。
-- 第一次寫入只記低當月，唔會把進行中次數歸零。之後先至係每月 1 日歸零。
CREATE TABLE IF NOT EXISTS staff_reply_sla_month (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  open_month TEXT NOT NULL,
  report_from_month TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 啟動時只跑一次嘅標記。key 唔好改：改咗就會再清一次逾時次數。
-- staff_reply_sla_clear_20261120：清走暫停同本輪次數，並把 suspensions_started 提到至少 1。
-- staff_reply_sla_clear_ken_20261123：只清 Ken 的次數、暫停同輪次（suspensions_started=0）。
-- staff_reply_sla_rebaseline_ken_20261123：Ken 歸零之後，第一次檢查先重計佢未覆個案的時限。
-- staff_reply_sla_pause3_monthly_20261123：把仍在生效的 7 日暫停改為由原開始起計 3 日；已滿 3 日就結束並歸零。
-- assign_ferrari_360_cs_reel_ken_20261123：未完成、來源係 2026-11-23 Ferrari 360 Challenge Stradale Reel 的對話改派畀 ken。已完成唔改、唔重開。呢個 key 已經跑過，唔好再用佢來掃。
-- assign_360_cs_benjamin_ken_20261201：未完成、而且係 360 CS（指定 Reel，或者客戶句子問 360 CS／360 Challenge Stradale）改入 Benjamin／Ken。已完成唔改、唔重開。Benjamin 或 Ken 未在職就唔寫。呢個 key 已經用嚟掃過就唔好再寫，亦唔好另開新 key 改走已派對話。
-- staff_jason_ex_staff_20261206：只把 username=jason 的 display_name 改成 Jason (ex-staff)，並設 active=0。唔改用戶名、角色、密碼或已派留言。
-- staff_reply_sla_clear_benjamin_20261206：只清 Benjamin 的次數、暫停、輪次，同逾時月報事件。
-- staff_reply_sla_rebaseline_benjamin_20261206：Benjamin 歸零之後，第一次檢查先重計佢未覆個案的時限。
-- staff_reply_sla_lift_wing_20261223：只提早結束 Wing 而家的暫停。保留 delay_count、suspensions_started 同逾時月報事件。之後再累積 3 次仍然暫停 3 日。
CREATE TABLE IF NOT EXISTS app_boot_once (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  comment_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_staff_notices_staff ON staff_notices(staff_id, id);
`;
