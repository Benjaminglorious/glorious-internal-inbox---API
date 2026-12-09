/**
 * 示範 routeWhatsAppInbound：
 * 公司總機按輪流次序 Eddie → Wing → 其餘（按 staff id，Tony、Benjamin、Vivian、Raymond、Jason 除外），唔計未完成數；
 * 同事個人線路派畀綁定同事；未知線路入庫但未派。
 *
 * 先整一個舊 schema（source 冇 whatsapp）再載入 app，順便確認遷移。
 */
import fs from "fs";
import os from "os";
import path from "path";
import { createHmac } from "crypto";
import type { Server } from "http";
import type { AddressInfo } from "net";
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

const WEBHOOK_TOKEN = "demo-webhook-token";

/** Meta messages webhook reference 嘅 Incoming text message 形狀；收件號用公司總機。 */
function metaIncomingSample(messageId: string, messages?: unknown[]): Record<string, unknown> {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "102290129340398",
        changes: [
          {
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: COMPANY_WHATSAPP_PHONE,
                phone_number_id: "106540352242922",
              },
              contacts: [
                {
                  profile: { name: "Sheena Nelson" },
                  wa_id: "16505551234",
                },
              ],
              messages: messages ?? [
                {
                  from: "16505551234",
                  id: messageId,
                  timestamp: "1749416383",
                  type: "text",
                  text: { body: "Does it come in another color?" },
                },
              ],
            },
            field: "messages",
          },
        ],
      },
    ],
  };
}

function signBody(secret: string, raw: string): string {
  return "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
}

async function postWhatsApp(
  base: string,
  payload: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const raw = JSON.stringify(payload);
  const res = await fetch(`${base}/api/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function checkLiveWhatsAppWebhook(appDb: Database.Database): Promise<void> {
  process.env.WEBHOOK_VERIFY_TOKEN = WEBHOOK_TOKEN;
  delete process.env.META_APP_SECRET;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const express = require("express") as typeof import("express");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { whatsappWebhookRouter } = require("../routes/webhooks") as typeof import("../routes/webhooks");
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as import("express").Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      },
    })
  );
  app.use("/api/webhooks/whatsapp", whatsappWebhookRouter);

  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });

  try {
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const company = appDb
      .prepare(`SELECT id FROM whatsapp_lines WHERE phone_e164 = ? AND kind = 'company' AND is_active = 1`)
      .get(COMPANY_WHATSAPP_PHONE) as { id: number } | undefined;

    const verify = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(WEBHOOK_TOKEN)}&hub.challenge=challenge-ok`
    );
    check(
      "GET hub.verify 回 challenge",
      verify.status === 200 && (await verify.text()) === "challenge-ok"
    );
    const badVerify = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=challenge-ok`
    );
    check("GET hub.verify token 唔啱回 403", badVerify.status === 403);

    const sampleId = "wamid.HTTP-SAMPLE";
    const sample = metaIncomingSample(sampleId);
    const open = await postWhatsApp(base, sample);
    const openResult = Array.isArray(open.json.results) ? (open.json.results[0] as Record<string, unknown>) : undefined;
    const stored = appDb
      .prepare(
        `SELECT id, source, intake_kind, origin_site, author_name, body, assignee_staff_id, wa_from_phone, wa_to_phone
         FROM comments WHERE external_id = 'wamid.OFFICIAL-SAMPLE'`
      )
      .get() as
      | {
          id: number;
          source: string;
          intake_kind: string;
          origin_site: string | null;
          author_name: string;
          body: string;
          assignee_staff_id: number | null;
          wa_from_phone: string | null;
          wa_to_phone: string | null;
        }
      | undefined;
    const sampleReply = stored
      ? (appDb
          .prepare(
            `SELECT body FROM comment_replies
             WHERE comment_id = ? AND direction = 'inbound' AND body = ?`
          )
          .get(stored.id, "Does it come in another color?") as { body: string } | undefined)
      : undefined;
    check(
      "Meta 樣本冇 X-Webhook-Token 入公司總機",
      open.status === 200 &&
        open.json.ok === true &&
        openResult?.outcome === "company" &&
        openResult?.created === false &&
        openResult?.appended === true &&
        openResult?.comment_id === stored?.id &&
        openResult?.line_id === company?.id &&
        openResult?.intake_kind === "whatsapp_click" &&
        stored?.source === "whatsapp" &&
        stored?.intake_kind === "whatsapp_click" &&
        stored?.origin_site == null &&
        stored?.author_name === "Sheena Nelson" &&
        stored?.body === "Does it come in another color?" &&
        stored?.assignee_staff_id != null &&
        stored?.wa_from_phone === "16505551234" &&
        stored?.wa_to_phone === COMPANY_WHATSAPP_PHONE &&
        sampleReply?.body === "Does it come in another color?",
      `status=${open.status} body=${JSON.stringify(open.json)}`
    );

    const wrongToken = await postWhatsApp(base, sample, { "x-webhook-token": "nope" });
    check(
      "帶咗錯 X-Webhook-Token 回 401",
      wrongToken.status === 401 && wrongToken.json.error === "webhook token 不正確"
    );
    const wrongBearer = await postWhatsApp(base, sample, { authorization: "Bearer nope" });
    check(
      "帶咗錯 Bearer 回 401",
      wrongBearer.status === 401 && wrongBearer.json.error === "webhook token 不正確"
    );

    const stub = await postWhatsApp(
      base,
      {
        to: COMPANY_WHATSAPP_PHONE,
        from: "85290001111",
        body: "想問 Alphard 有冇現貨",
        external_id: "stub-token-1",
      },
      { "x-webhook-token": WEBHOOK_TOKEN }
    );
    const stubResult = Array.isArray(stub.json.results) ? (stub.json.results[0] as Record<string, unknown>) : undefined;
    check(
      "stub 帶 X-Webhook-Token 仍然入公司總機",
      stub.status === 200 && stub.json.ok === true && stubResult?.outcome === "company" && stubResult?.created === true
    );
    const bearer = await postWhatsApp(
      base,
      {
        to: COMPANY_WHATSAPP_PHONE,
        from: "85290001112",
        body: "Bearer stub",
        external_id: "stub-bearer-1",
      },
      { authorization: `Bearer ${WEBHOOK_TOKEN}` }
    );
    check("stub 帶 Bearer 仍然成功", bearer.status === 200 && bearer.json.ok === true);

    const secret = "test-meta-app-secret";
    process.env.META_APP_SECRET = secret;
    const unsigned = await postWhatsApp(base, metaIncomingSample("wamid.UNSIGNED"));
    check(
      "有 secret 但冇簽名回 401",
      unsigned.status === 401 && unsigned.json.error === "缺少或無效 X-Hub-Signature-256"
    );
    const rawBad = JSON.stringify(metaIncomingSample("wamid.BADSIG"));
    const badSig = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=deadbeef",
      },
      body: rawBad,
    });
    const badSigJson = (await badSig.json()) as { error?: string };
    check(
      "簽名錯誤回 401",
      badSig.status === 401 && badSigJson.error === "X-Hub-Signature-256 不正確"
    );

    const signedId = "wamid.SIGNED";
    const signedPayload = metaIncomingSample(signedId);
    const signedRaw = JSON.stringify(signedPayload);
    const signed = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(secret, signedRaw),
      },
      body: signedRaw,
    });
    const signedJson = (await signed.json()) as {
      ok?: boolean;
      results?: Array<{ outcome?: string; created?: boolean; appended?: boolean }>;
    };
    check(
      "簽名正確且冇自訂 token 入庫",
      signed.status === 200 &&
        signedJson.ok === true &&
        signedJson.results?.[0]?.outcome === "company" &&
        signedJson.results?.[0]?.created === false &&
        signedJson.results?.[0]?.appended === true
    );
    const signedWrongToken = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(secret, signedRaw),
        "x-webhook-token": "nope",
      },
      body: signedRaw,
    });
    check("簽名啱但 token 錯仍回 401", signedWrongToken.status === 401);
    const signedGoodToken = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signBody(secret, signedRaw),
        "x-webhook-token": WEBHOOK_TOKEN,
      },
      body: signedRaw,
    });
    const signedGoodJson = (await signedGoodToken.json()) as { ok?: boolean; results?: Array<{ created?: boolean }> };
    check(
      "簽名同 token 都啱仍然成功",
      signedGoodToken.status === 200 && signedGoodJson.ok === true && signedGoodJson.results?.[0]?.created === false
    );
    delete process.env.META_APP_SECRET;

    const statuses = await postWhatsApp(base, {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "102290129340398",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: {
                  display_phone_number: COMPANY_WHATSAPP_PHONE,
                  phone_number_id: "106540352242922",
                },
                statuses: [
                  {
                    id: "wamid.STATUS",
                    status: "delivered",
                    timestamp: "1749416400",
                    recipient_id: "16505551234",
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    check(
      "狀態回呼忽略",
      statuses.status === 200 && statuses.json.ok === true && statuses.json.ignored === true
    );

    const imageOnly = await postWhatsApp(
      base,
      metaIncomingSample("wamid.IMAGE-ONLY", [
        {
          from: "85290008881",
          id: "wamid.IMAGE-ONLY",
          timestamp: "1749416383",
          type: "image",
          image: { mime_type: "image/jpeg", sha256: "abc", id: "123456789000001" },
        },
      ])
    );
    const imageRow = appDb.prepare(`SELECT id, body FROM comments WHERE external_id = 'wamid.IMAGE-ONLY'`).get() as
      | { id: number; body: string }
      | undefined;
    const imageMedia = imageRow
      ? (appDb
          .prepare(`SELECT byte_size, fetch_error FROM message_media WHERE comment_id = ?`)
          .get(imageRow.id) as { byte_size: number; fetch_error: string | null } | undefined)
      : undefined;
    check(
      "純圖片會入庫，未有 token 就唔下載",
      imageOnly.status === 200 &&
        imageOnly.json.ok === true &&
        imageOnly.json.ignored !== true &&
        imageRow?.body === "［圖片］" &&
        !!imageMedia &&
        imageMedia.byte_size === 0 &&
        (imageMedia.fetch_error || "").includes("WHATSAPP_ACCESS_TOKEN"),
      imageRow ? `${imageRow.body} ${imageMedia?.fetch_error || ""}` : "未入庫"
    );

    const mixedId = "wamid.MIX-TEXT";
    const mixed = await postWhatsApp(
      base,
      metaIncomingSample(mixedId, [
        {
          from: "85290008882",
          id: mixedId,
          timestamp: "1749416383",
          type: "text",
          text: { body: "文字同圖" },
        },
        {
          from: "85290008882",
          id: "wamid.MIX-IMG",
          timestamp: "1749416384",
          type: "image",
          image: { mime_type: "image/jpeg", sha256: "def", id: "123456789000002" },
        },
      ])
    );
    const mixedText = appDb.prepare(`SELECT id, body FROM comments WHERE external_id = ?`).get(mixedId) as
      | { id: number; body: string }
      | undefined;
    const mixedImage = mixedText
      ? (appDb
          .prepare(
            `SELECT body FROM comment_replies
             WHERE comment_id = ? AND direction = 'inbound' AND body = '［圖片］'`
          )
          .get(mixedText.id) as { body: string } | undefined)
      : undefined;
    const mixedResults = Array.isArray(mixed.json.results) ? mixed.json.results : [];
    const mixedIds = mixedResults.map((row) => (row as { comment_id?: number }).comment_id);
    check(
      "同一客人嘅文字同圖片併入同一個 ID",
      mixed.status === 200 &&
        mixed.json.ok === true &&
        mixedResults.length === 2 &&
        mixedText?.body === "文字同圖" &&
        mixedImage?.body === "［圖片］" &&
        mixedIds[0] === mixedText?.id &&
        mixedIds[1] === mixedText?.id,
      `results=${mixedResults.length} image=${mixedImage?.body || "none"}`
    );

    const originalFetch = globalThis.fetch;
    const graphHits: string[] = [];
    let graphMode: "spy" | "fill" | "fail" = "spy";
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const href = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!href.includes("graph.facebook.com")) return originalFetch(input, init);
      graphHits.push(href);
      if (graphMode === "fail") throw new Error("graph down");
      if (graphMode === "fill") {
        const body = href.includes("178900000000099")
          ? { id: "178900000000099", caption: "IG Graph 補回嘅帖文", permalink: "https://www.instagram.com/p/GraphFill/" }
          : href.includes("1212121212_3434343434")
            ? {
                id: "1212121212_3434343434",
                message: "Graph 由編號補回",
                permalink_url: "https://www.facebook.com/GloriousMotors/posts/3434343434",
              }
            : {
                id: "3333333333_4444444444",
                message: "Graph 補回嘅帖文",
                permalink_url: "https://www.facebook.com/permalink.php?story_fbid=4444444444&id=3333333333",
              };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: { message: "should not call" } }), { status: 500 });
    }) as typeof fetch;

    try {
      const storedReferral = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-FB-AD", [
          {
            from: "85295553001",
            id: "wamid.HTTP-FB-AD",
            timestamp: "1749416383",
            type: "text",
            text: { body: "你好！能否提供更多相關資訊？" },
            referral: {
              source_url: "https://fb.me/http-alphard",
              source_id: "1111111111_2222222222",
              source_type: "ad",
              headline: "HTTP 紅色 Alphard",
              body: "葵涌可以睇車",
              media_type: "image",
              image_url: "https://scontent.xx.fbcdn.net/v/t45.1600-4/example.jpg",
              ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
            },
          },
        ])
      );
      const httpAd = appDb
        .prepare(
          `SELECT source, intake_kind, origin_site, body, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-FB-AD'`
        )
        .get() as
        | {
            source: string;
            intake_kind: string;
            origin_site: string | null;
            body: string;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      check(
        "Webhook：Facebook 廣告 click 入庫帖文，冇 token 都唔打 Graph",
        storedReferral.status === 200 &&
          storedReferral.json.ok === true &&
          graphHits.length === 0 &&
          httpAd?.source === "whatsapp" &&
          httpAd.intake_kind === "whatsapp_click" &&
          httpAd.origin_site === "facebook" &&
          httpAd.body === "你好！能否提供更多相關資訊？" &&
          httpAd.meta_post_id === "1111111111_2222222222" &&
          httpAd.meta_post_permalink === "https://fb.me/http-alphard" &&
          httpAd.meta_post_caption === "HTTP 紅色 Alphard — 葵涌可以睇車",
        `status=${storedReferral.status} hits=${graphHits.length} row=${JSON.stringify(httpAd)}`
      );

      process.env.META_PAGE_ACCESS_TOKEN = "page-token";
      graphMode = "fill";
      const fill = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-FB-FILL", [
          {
            from: "85295553002",
            id: "wamid.HTTP-FB-FILL",
            timestamp: "1749416383",
            type: "text",
            text: { body: "想睇呢條帖文" },
            referral: {
              source_type: "post",
              source_id: "3333333333_4444444444",
              source_url: "https://www.facebook.com/GloriousMotors/posts/4444444444",
            },
          },
        ])
      );
      const filled = appDb
        .prepare(
          `SELECT body, origin_site, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-FB-FILL'`
        )
        .get() as
        | {
            body: string;
            origin_site: string | null;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      const fillUrl = graphHits.find((href) => href.includes("3333333333_4444444444")) ?? "";
      check(
        "Webhook：Graph 只補空白 caption，唔覆蓋 permalink，亦唔打回覆",
        fill.status === 200 &&
          fill.json.ok === true &&
          filled?.origin_site === "facebook" &&
          filled.body === "想睇呢條帖文" &&
          filled.meta_post_id === "3333333333_4444444444" &&
          filled.meta_post_permalink === "https://www.facebook.com/GloriousMotors/posts/4444444444" &&
          filled.meta_post_caption === "Graph 補回嘅帖文" &&
          fillUrl.includes("/3333333333_4444444444") &&
          fillUrl.includes("fields=") &&
          !fillUrl.includes("/comments") &&
          !fillUrl.includes("/replies"),
        `status=${fill.status} url=${fillUrl} row=${JSON.stringify(filled)}`
      );

      const igFill = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-IG-FILL", [
          {
            from: "85295553003",
            id: "wamid.HTTP-IG-FILL",
            timestamp: "1749416383",
            type: "text",
            text: { body: "IG 帖文入嚟" },
            referral: {
              source_type: "post",
              source_id: "178900000000099",
              source_url: "https://www.instagram.com/p/CxAb12/",
            },
          },
        ])
      );
      const igFilled = appDb
        .prepare(
          `SELECT origin_site, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-IG-FILL'`
        )
        .get() as
        | {
            origin_site: string | null;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      const igUrl = graphHits.find((href) => href.includes("178900000000099")) ?? "";
      check(
        "Webhook：Instagram 帖文用 caption／permalink 補空白",
        igFill.status === 200 &&
          igFilled?.origin_site === "instagram" &&
          igFilled.meta_post_permalink === "https://www.instagram.com/p/CxAb12/" &&
          igFilled.meta_post_caption === "IG Graph 補回嘅帖文" &&
          igUrl.includes("caption") &&
          igUrl.includes("permalink") &&
          !igUrl.includes("permalink_url"),
        `url=${igUrl} row=${JSON.stringify(igFilled)}`
      );

      const idOnly = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-FB-ID-ONLY", [
          {
            from: "85295553006",
            id: "wamid.HTTP-FB-ID-ONLY",
            timestamp: "1749416383",
            type: "text",
            text: { body: "只有帖文編號" },
            referral: {
              source_type: "post",
              source_id: "1212121212_3434343434",
            },
          },
        ])
      );
      const idOnlyRow = appDb
        .prepare(
          `SELECT origin_site, body, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-FB-ID-ONLY'`
        )
        .get() as
        | {
            origin_site: string | null;
            body: string;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      check(
        "Webhook：只有 Facebook 帖文編號時 Graph 補 permalink 同 caption",
        idOnly.status === 200 &&
          idOnly.json.ok === true &&
          !!idOnlyRow &&
          idOnlyRow.origin_site == null &&
          idOnlyRow.body === "只有帖文編號" &&
          idOnlyRow.meta_post_id === "1212121212_3434343434" &&
          idOnlyRow.meta_post_permalink === "https://www.facebook.com/GloriousMotors/posts/3434343434" &&
          idOnlyRow.meta_post_caption === "Graph 由編號補回",
        `status=${idOnly.status} row=${JSON.stringify(idOnlyRow)}`
      );

      graphMode = "fail";
      const broken = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-GRAPH-DOWN", [
          {
            from: "85295553004",
            id: "wamid.HTTP-GRAPH-DOWN",
            timestamp: "1749416383",
            type: "text",
            text: { body: "Graph 壞咗都要入" },
            referral: {
              source_type: "post",
              source_id: "5555555555_6666666666",
              source_url: "https://www.facebook.com/GloriousMotors/posts/6666666666",
            },
          },
        ])
      );
      const brokenRow = appDb
        .prepare(
          `SELECT body, origin_site, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-GRAPH-DOWN'`
        )
        .get() as
        | {
            body: string;
            origin_site: string | null;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      check(
        "Webhook：Graph 失敗仍然入庫，帖文連結留低",
        broken.status === 200 &&
          broken.json.ok === true &&
          brokenRow?.body === "Graph 壞咗都要入" &&
          brokenRow.origin_site === "facebook" &&
          brokenRow.meta_post_id === "5555555555_6666666666" &&
          brokenRow.meta_post_permalink === "https://www.facebook.com/GloriousMotors/posts/6666666666" &&
          brokenRow.meta_post_caption == null,
        `status=${broken.status} body=${JSON.stringify(broken.json)} row=${JSON.stringify(brokenRow)}`
      );

      const directHttp = await postWhatsApp(
        base,
        metaIncomingSample("wamid.HTTP-NO-REFERRAL", [
          {
            from: "85295553005",
            id: "wamid.HTTP-NO-REFERRAL",
            timestamp: "1749416383",
            type: "text",
            text: { body: "冇 referral 都要入" },
          },
        ])
      );
      const directRow = appDb
        .prepare(
          `SELECT body, origin_site, meta_post_id, meta_post_permalink, meta_post_caption
           FROM comments WHERE external_id = 'wamid.HTTP-NO-REFERRAL'`
        )
        .get() as
        | {
            body: string;
            origin_site: string | null;
            meta_post_id: string | null;
            meta_post_permalink: string | null;
            meta_post_caption: string | null;
          }
        | undefined;
      check(
        "Webhook：冇 referral 仍然入庫，帖文欄留空",
        directHttp.status === 200 &&
          directHttp.json.ok === true &&
          directRow?.body === "冇 referral 都要入" &&
          directRow.origin_site == null &&
          directRow.meta_post_id == null &&
          directRow.meta_post_permalink == null &&
          directRow.meta_post_caption == null,
        `status=${directHttp.status} row=${JSON.stringify(directRow)}`
      );
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.META_PAGE_ACCESS_TOKEN;
    }

    delete process.env.WEBHOOK_VERIFY_TOKEN;
    const missingEnv = await postWhatsApp(base, sample);
    check(
      "未設 WEBHOOK_VERIFY_TOKEN 回 503",
      missingEnv.status === 503 && missingEnv.json.error === "WEBHOOK_VERIFY_TOKEN 未設定"
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    process.env.WEBHOOK_VERIFY_TOKEN = WEBHOOK_TOKEN;
    delete process.env.META_APP_SECRET;
  }
}

/**
 * 輪流次序係 Eddie → Wing → 其餘（按 id），唔計未完成數。
 * Tony、Benjamin、Vivian、Raymond、Jason 唔會被派，即使在職而且未完成數係 0。只剩佢哋時回 null。
 * Eddie 即使 id 最大、而且已經有未完成，第一輪仍然由佢開始。
 * 用 transaction 回滾，唔影響後面嘅線路示範。
 */
function checkSequentialRotation(appDb: Database.Database): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const assignApi = require("../services/assign") as typeof import("../services/assign");
  const { pickNextAutoAssignStaffId } = assignApi;
  // Benjamin 任何時間都唔參與公司輪流。鎖鐘只係令呢段唔跟牆鐘。
  assignApi.setAutoAssignClock(() => assignApi.autoAssignNow(-1000));
  const probe = appDb.transaction(() => {
    appDb.prepare(`UPDATE staff SET active = 0`).run();
    appDb.prepare(`DELETE FROM auto_assign_state`).run();
    const insertStaff = appDb.prepare(
      `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
       VALUES (?, ?, 'x', ?, 1)`
    );
    // Tony、Benjamin、Vivian、Raymond 先插入，staff.id 較小。Eddie 最後插入而且係管理員，輪流仍然由佢開始。
    const tonyId = Number(insertStaff.run("tony", "Tony Chan", 1).lastInsertRowid);
    const benjaminId = Number(insertStaff.run("benjamin", "Benjamin", 1).lastInsertRowid);
    const vivianId = Number(insertStaff.run("vivian", "Vivian", 1).lastInsertRowid);
    const raymondId = Number(insertStaff.run("raymond", "Raymond Chan", 1).lastInsertRowid);
    const futureId = Number(insertStaff.run("newbie", "新同事", 0).lastInsertRowid);
    const jasonId = Number(insertStaff.run("jason", "Jason Cheng", 0).lastInsertRowid);
    const wingId = Number(insertStaff.run("wing", "Wing Cheng", 0).lastInsertRowid);
    const eddieId = Number(insertStaff.run("eddie", "Eddie Lau", 1).lastInsertRowid);

    const insertOpen = appDb.prepare(
      `INSERT INTO comments (
         source, external_id, author_name, body, status, assignee_staff_id, intake_kind, origin_site
       ) VALUES ('28car', ?, '客', 'priority', 'open', ?, 'site_comment', NULL)`
    );
    insertOpen.run("prio-preload-eddie", eddieId);

    const picked: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = pickNextAutoAssignStaffId();
      if (id == null) throw new Error("沒有在職同事");
      if (id === tonyId || id === benjaminId || id === vivianId || id === raymondId || id === jasonId) {
        throw new Error("自動派單唔可以派畀 Tony、Benjamin、Vivian、Raymond 或 Jason");
      }
      picked.push(id);
    }
    const expected = [eddieId, wingId, futureId, eddieId, wingId];
    if (picked.join(",") !== expected.join(",")) {
      throw new Error(
        `次序 ${picked.join(",")}，期望 Eddie → Wing → 新同事 → Eddie → Wing（Eddie 有未完成、其餘係 0 都唔改次序；唔包括 Tony ${tonyId}、Benjamin ${benjaminId}、Vivian ${vivianId}、Raymond ${raymondId}、Jason ${jasonId}）（${expected.join(",")}）`
      );
    }

    appDb
      .prepare(
        `UPDATE auto_assign_state
         SET last_staff_id = ?, last_username = 'eddie'
         WHERE id = 1`
      )
      .run(eddieId);
    appDb.prepare(`UPDATE staff SET active = 0 WHERE id = ?`).run(eddieId);
    const afterEddieOff = pickNextAutoAssignStaffId();
    if (afterEddieOff !== wingId) {
      throw new Error(`上一位 Eddie 停用後應由 Wing 接，實際 ${afterEddieOff}`);
    }
    appDb.prepare(`UPDATE staff SET active = 1 WHERE id = ?`).run(eddieId);

    appDb
      .prepare(
        `UPDATE auto_assign_state
         SET last_staff_id = ?, last_username = 'tony', version = version + 1
         WHERE id = 1`
      )
      .run(tonyId);
    const afterExcludedCursor = pickNextAutoAssignStaffId();
    if (
      afterExcludedCursor === tonyId ||
      afterExcludedCursor === benjaminId ||
      afterExcludedCursor === vivianId ||
      afterExcludedCursor === raymondId ||
      afterExcludedCursor !== futureId
    ) {
      throw new Error(
        `游標停喺 Tony 時應跳去下一位新同事 ${futureId}，實際 ${afterExcludedCursor}（Tony ${tonyId}）`
      );
    }

    appDb
      .prepare(
        `UPDATE auto_assign_state
         SET last_staff_id = 999999, last_username = 'wing', version = version + 1
         WHERE id = 1`
      )
      .run();
    const afterMissingWing = pickNextAutoAssignStaffId();
    if (afterMissingWing !== futureId) {
      throw new Error(`上一位 Wing 嘅帳號已經唔存在時應由新同事接，唔好派 Jason，實際 ${afterMissingWing}`);
    }

    const cursorBeforeGap = appDb
      .prepare(`SELECT last_staff_id, last_username FROM auto_assign_state WHERE id = 1`)
      .get() as { last_staff_id: number; last_username: string };
    appDb.prepare(`UPDATE staff SET active = 0 WHERE username NOT IN ('tony', 'benjamin', 'vivian', 'raymond', 'jason')`).run();
    const onlyExcluded = pickNextAutoAssignStaffId();
    const cursorAfterGap = appDb
      .prepare(`SELECT last_staff_id, last_username FROM auto_assign_state WHERE id = 1`)
      .get() as { last_staff_id: number; last_username: string };
    if (onlyExcluded != null) {
      throw new Error(`只剩 Tony、Benjamin、Vivian、Raymond 同在職 Jason 時唔應派單，實際 ${onlyExcluded}`);
    }
    if (
      cursorAfterGap.last_staff_id !== cursorBeforeGap.last_staff_id ||
      cursorAfterGap.last_username !== cursorBeforeGap.last_username ||
      cursorAfterGap.last_staff_id === tonyId
    ) {
      throw new Error(
        `冇人可派時唔好改游標，之前 ${cursorBeforeGap.last_staff_id}/${cursorBeforeGap.last_username}，之後 ${cursorAfterGap.last_staff_id}/${cursorAfterGap.last_username}`
      );
    }

    throw new Error("__rollback_priority__");
  });

  try {
    probe();
    check("輪流次序 Eddie → Wing → 新同事，跳過 Tony、Benjamin、Vivian、Raymond 同 Jason", false, "transaction 冇回滾");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    check(
      "輪流次序 Eddie → Wing → 新同事，跳過 Tony、Benjamin、Vivian、Raymond 同 Jason（即使 Eddie 有未完成而且 id 最大）",
      message === "__rollback_priority__",
      message === "__rollback_priority__" ? undefined : message
    );
  } finally {
    assignApi.setAutoAssignClock(null);
  }
}

interface StoredPost {
  id: number;
  source: string;
  intake_kind: string;
  origin_site: string | null;
  body: string;
  assignee_staff_id: number | null;
  meta_post_id: string | null;
  meta_post_permalink: string | null;
  meta_post_caption: string | null;
}

function storedPost(appDb: Database.Database, externalId: string): StoredPost | undefined {
  return appDb
    .prepare(
      `SELECT id, source, intake_kind, origin_site, body, assignee_staff_id,
              meta_post_id, meta_post_permalink, meta_post_caption
       FROM comments WHERE external_id = ?`
    )
    .get(externalId) as StoredPost | undefined;
}

function cookieHeader(res: Response): string {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return raw
    .map((item) => item.split(";")[0])
    .filter((item) => item.startsWith("connect.sid="))
    .join("; ");
}

/**
 * 新嘅 Facebook／Instagram 帖文或廣告 click-to-WhatsApp 要記住帖文。
 * 冇 referral、個人檔掣、簡介連結唔寫帖文欄，訊息仍然入庫。
 */
async function checkReferralPostCapture(
  wa: typeof import("../services/whatsapp"),
  appDb: Database.Database
): Promise<void> {
  const fbPayload = metaIncomingSample("wamid.FB-POST-CLICK", [
    {
      from: "85295551001",
      id: "wamid.FB-POST-CLICK",
      timestamp: "1749416383",
      type: "text",
      text: { body: "你好！能否提供更多相關資訊？" },
      referral: {
        source_url: "https://fb.me/glorious-alphard",
        source_id: "1111111111_2222222222",
        source_type: "ad",
        headline: "CTWA紅色Alphard帖文",
        body: "葵涌可以睇車",
        media_type: "image",
        image_url: "https://scontent.xx.fbcdn.net/v/t45.1600-4/not-the-post.jpg",
        ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
        welcome_message: { text: "歡迎查詢" },
      },
    },
  ]);
  const parsedFb = wa.parseWhatsAppWebhookPayload(fbPayload);
  const fbMessage = parsedFb.messages[0];
  check(
    "解析 Facebook 廣告 referral 嘅帖文，客戶句子唔係 headline",
    !parsedFb.error &&
      fbMessage?.originSite === "facebook" &&
      fbMessage.body === "你好！能否提供更多相關資訊？" &&
      fbMessage.metaPostId === "1111111111_2222222222" &&
      fbMessage.metaPostPermalink === "https://fb.me/glorious-alphard" &&
      fbMessage.metaPostCaption === "CTWA紅色Alphard帖文 — 葵涌可以睇車" &&
      !fbMessage.metaPostPermalink?.includes("not-the-post")
  );
  const routedFb = fbMessage ? wa.routeWhatsAppInbound(fbMessage) : null;
  const fbRow = storedPost(appDb, "wamid.FB-POST-CLICK");
  check(
    "Facebook click 入庫係 whatsapp，並寫低帖文編號、連結同內容",
    !!routedFb?.ok &&
      routedFb.created === true &&
      routedFb.comment.source === "whatsapp" &&
      routedFb.comment.intake_kind === "whatsapp_click" &&
      routedFb.comment.origin_site === "facebook" &&
      fbRow?.body === "你好！能否提供更多相關資訊？" &&
      fbRow.meta_post_id === "1111111111_2222222222" &&
      fbRow.meta_post_permalink === "https://fb.me/glorious-alphard" &&
      fbRow.meta_post_caption === "CTWA紅色Alphard帖文 — 葵涌可以睇車",
    routedFb?.ok ? `id=${fbRow?.meta_post_id} link=${fbRow?.meta_post_permalink}` : routedFb?.error
  );
  const alphardAssignee = appDb
    .prepare(
      `SELECT s.username AS username
       FROM comments c JOIN staff s ON s.id = c.assignee_staff_id
       WHERE c.external_id = 'wamid.FB-POST-CLICK'`
    )
    .get() as { username: string } | undefined;
  check(
    "其他 fb.me 短連結唔當 360 CS，仍然公司輪流",
    alphardAssignee?.username === "loaded" || alphardAssignee?.username === "free",
    alphardAssignee?.username ?? "unassigned"
  );

  const retryBare = wa.routeWhatsAppInbound({
    toPhone: COMPANY_WHATSAPP_PHONE,
    fromPhone: "85295551001",
    body: "你好！能否提供更多相關資訊？",
    externalId: "wamid.FB-POST-CLICK",
  });
  const afterRetry = storedPost(appDb, "wamid.FB-POST-CLICK");
  check(
    "冇 referral 嘅重試唔會清走已記住嘅帖文",
    retryBare.ok &&
      retryBare.created === false &&
      afterRetry?.meta_post_id === "1111111111_2222222222" &&
      afterRetry.meta_post_permalink === "https://fb.me/glorious-alphard" &&
      afterRetry.meta_post_caption === "CTWA紅色Alphard帖文 — 葵涌可以睇車" &&
      afterRetry.body === "你好！能否提供更多相關資訊？"
  );

  const later = wa.routeWhatsAppInbound({
    toPhone: COMPANY_WHATSAPP_PHONE,
    fromPhone: "85295551001",
    body: "再講多句，唔係新帖",
    externalId: "wamid.FB-POST-FOLLOWUP",
  });
  const followStored = storedPost(appDb, "wamid.FB-POST-CLICK");
  check(
    "同一客人跟住冇 referral 嘅訊息併入原帖，帖文留低",
    later.ok &&
      later.appended === true &&
      later.comment.id === fbRow?.id &&
      followStored?.meta_post_permalink === "https://fb.me/glorious-alphard" &&
      followStored.assignee_staff_id === fbRow?.assignee_staff_id
  );

  const igPayload = metaIncomingSample("wamid.IG-POST-CLICK", [
    {
      from: "85295551002",
      id: "wamid.IG-POST-CLICK",
      timestamp: "1749416383",
      type: "text",
      text: { body: "想問呢條 IG" },
      referral: {
        source_type: "post",
        source_id: "178900000000099",
        source_url: "https://www.instagram.com/p/CxAb12/",
        headline: "白色七人車限量",
        body: "現貨可以預約",
      },
    },
  ]);
  const parsedIg = wa.parseWhatsAppWebhookPayload(igPayload);
  const routedIgPost = parsedIg.messages[0] ? wa.routeWhatsAppInbound(parsedIg.messages[0]) : null;
  const igRow = storedPost(appDb, "wamid.IG-POST-CLICK");
  check(
    "Instagram 帖文 click 記住 permalink 同 caption",
    !!routedIgPost?.ok &&
      parsedIg.messages[0]?.originSite === "instagram" &&
      igRow?.source === "whatsapp" &&
      igRow.origin_site === "instagram" &&
      igRow.body === "想問呢條 IG" &&
      igRow.meta_post_id === "178900000000099" &&
      igRow.meta_post_permalink === "https://www.instagram.com/p/CxAb12/" &&
      igRow.meta_post_caption === "白色七人車限量 — 現貨可以預約"
  );

  const reelOnly = wa.parseWhatsAppWebhookPayload(
    metaIncomingSample("wamid.IG-REEL-BODY", [
      {
        from: "85295551007",
        id: "wamid.IG-REEL-BODY",
        timestamp: "1749416383",
        type: "text",
        text: { body: "想睇 reel" },
        referral: {
          source_type: "ad",
          source_id: "120210000000111",
          headline: "Reel",
          body: "https://www.instagram.com/reel/CxAb12/",
          media_type: "video",
        },
      },
    ])
  );
  const routedReel = reelOnly.messages[0] ? wa.routeWhatsAppInbound(reelOnly.messages[0]) : null;
  const reelRow = storedPost(appDb, "wamid.IG-REEL-BODY");
  check(
    "廣告 body 入面嘅 IG reel 連結可以開，headline 做內容",
    !!routedReel?.ok &&
      reelRow?.origin_site === "instagram" &&
      reelRow.meta_post_id === "120210000000111" &&
      reelRow.meta_post_permalink === "https://www.instagram.com/reel/CxAb12/" &&
      reelRow.meta_post_caption === "Reel" &&
      reelRow.body === "想睇 reel"
  );

  const noReferral = wa.parseWhatsAppWebhookPayload(
    metaIncomingSample("wamid.NO-REFERRAL", [
      {
        from: "85295551003",
        id: "wamid.NO-REFERRAL",
        timestamp: "1749416383",
        type: "text",
        text: { body: "直接打嚟問價" },
      },
    ])
  );
  const routedDirect = noReferral.messages[0] ? wa.routeWhatsAppInbound(noReferral.messages[0]) : null;
  const directRow = storedPost(appDb, "wamid.NO-REFERRAL");
  check(
    "冇 referral 仍然入庫，帖文欄留空",
    !!routedDirect?.ok &&
      routedDirect.created === true &&
      noReferral.messages[0]?.metaPostId == null &&
      noReferral.messages[0]?.metaPostPermalink == null &&
      noReferral.messages[0]?.metaPostCaption == null &&
      !!directRow &&
      directRow.origin_site == null &&
      directRow.body === "直接打嚟問價" &&
      directRow.meta_post_id == null &&
      directRow.meta_post_permalink == null &&
      directRow.meta_post_caption == null &&
      directRow.source === "whatsapp"
  );

  const emptyReferral = wa.parseWhatsAppWebhookPayload(
    metaIncomingSample("wamid.EMPTY-REFERRAL-POST", [
      {
        from: "85295551006",
        id: "wamid.EMPTY-REFERRAL-POST",
        timestamp: "1749416383",
        type: "text",
        text: { body: "空 referral" },
        referral: {},
      },
    ])
  );
  const routedEmpty = emptyReferral.messages[0] ? wa.routeWhatsAppInbound(emptyReferral.messages[0]) : null;
  const emptyRow = storedPost(appDb, "wamid.EMPTY-REFERRAL-POST");
  check(
    "空 referral 仍然入庫，帖文欄留空",
    !!routedEmpty?.ok &&
      !!emptyRow &&
      emptyRow.origin_site == null &&
      emptyRow.meta_post_id == null &&
      emptyRow.meta_post_permalink == null &&
      emptyRow.meta_post_caption == null
  );

  const profile = wa.parseWhatsAppWebhookPayload(
    metaIncomingSample("wamid.IG-PROFILE-NOPOST", [
      {
        from: "85295551004",
        id: "wamid.IG-PROFILE-NOPOST",
        timestamp: "1749416383",
        type: "text",
        text: { body: "主頁掣" },
        referral: {
          source_type: "instagram",
          source_id: "17841405822304914",
          headline: "Glorious Motors",
          body: "WhatsApp",
          media_type: "image",
        },
      },
    ])
  );
  const routedProfile = profile.messages[0] ? wa.routeWhatsAppInbound(profile.messages[0]) : null;
  const profileRow = storedPost(appDb, "wamid.IG-PROFILE-NOPOST");
  check(
    "IG 主頁掣有 referral 但冇帖文，來源係 IG，帖文欄留空",
    !!routedProfile?.ok &&
      profile.messages[0]?.originSite === "instagram" &&
      profileRow?.origin_site === "instagram" &&
      profileRow.body === "主頁掣" &&
      profileRow.meta_post_id == null &&
      profileRow.meta_post_permalink == null &&
      profileRow.meta_post_caption == null
  );

  const bio = wa.parseWhatsAppWebhookPayload({
    to: COMPANY_WHATSAPP_PHONE,
    from: "85295551005",
    body: "簡介連結",
    external_id: "wamid.IG-BIO-NOPOST",
    referral: { source_url: "http://glorious.hk/?utm_source=ig&utm_medium=social&utm_content=link_in_bio" },
  });
  const routedBio = bio.messages[0] ? wa.routeWhatsAppInbound(bio.messages[0]) : null;
  const bioRow = storedPost(appDb, "wamid.IG-BIO-NOPOST");
  check(
    "IG 簡介連結唔當帖文 permalink",
    !!routedBio?.ok &&
      bioRow?.origin_site === "instagram" &&
      bioRow.meta_post_id == null &&
      bioRow.meta_post_permalink == null &&
      bioRow.meta_post_caption == null
  );

  const bareAd = wa.parseWhatsAppWebhookPayload({
    to: COMPANY_WHATSAPP_PHONE,
    from: "85295551008",
    body: "廣告冇平台",
    external_id: "wamid.AD-ID-ONLY",
    referral: {
      source_type: "ad",
      source_id: "52540693396957",
      media_type: "image",
      ctwa_clid: "AfhN-JKvx8HeFTmfB",
    },
  });
  const routedAd = bareAd.messages[0] ? wa.routeWhatsAppInbound(bareAd.messages[0]) : null;
  const adRow = storedPost(appDb, "wamid.AD-ID-ONLY");
  check(
    "只有廣告編號仍然記住 source_id，來源維持直接 WhatsApp",
    !!routedAd?.ok &&
      bareAd.messages[0]?.originSite == null &&
      !!adRow &&
      adRow.origin_site == null &&
      adRow.meta_post_id === "52540693396957" &&
      adRow.meta_post_permalink == null &&
      adRow.meta_post_caption == null &&
      adRow.body === "廣告冇平台"
  );

  const firstPlain = wa.routeWhatsAppInbound({
    toPhone: COMPANY_WHATSAPP_PHONE,
    fromPhone: "85295551009",
    body: "先問價錢",
    externalId: "wamid.PLAIN-THEN-POST",
  });
  const thenPost = wa.parseWhatsAppWebhookPayload(
    metaIncomingSample("wamid.THEN-POST", [
      {
        from: "85295551009",
        id: "wamid.THEN-POST",
        timestamp: "1749416384",
        type: "text",
        text: { body: "跟住撳咗帖文" },
        referral: {
          source_type: "post",
          source_id: "7777777777_8888888888",
          source_url: "https://www.facebook.com/GloriousMotors/posts/8888888888",
          body: "跟帖內容",
        },
      },
    ])
  );
  const routedThen = thenPost.messages[0] ? wa.routeWhatsAppInbound(thenPost.messages[0]) : null;
  const plainRow = storedPost(appDb, "wamid.PLAIN-THEN-POST");
  check(
    "未完成對話之後先撳帖文，帖文補上同一條，唔開新 ID",
    firstPlain.ok &&
      !!routedThen?.ok &&
      routedThen.appended === true &&
      routedThen.comment.id === firstPlain.comment.id &&
      plainRow?.body === "先問價錢" &&
      plainRow.origin_site === "facebook" &&
      plainRow.meta_post_id === "7777777777_8888888888" &&
      plainRow.meta_post_permalink === "https://www.facebook.com/GloriousMotors/posts/8888888888" &&
      plainRow.meta_post_caption === "跟帖內容"
  );

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const site = require("../services/site-comments") as typeof import("../services/site-comments");
  if (directRow) {
    const untouched = site.fillMetaPostIfMissing(directRow.id, {
      id: "999_999",
      permalink: "https://www.facebook.com/GloriousMotors/posts/999",
      caption: "唔應該寫入直接 WhatsApp",
    });
    const stillDirect = storedPost(appDb, "wamid.NO-REFERRAL");
    check(
      "直接 WhatsApp 唔會被 Graph 補料寫入帖文",
      untouched?.meta_post_id == null &&
        stillDirect?.meta_post_id == null &&
        stillDirect?.meta_post_caption == null
    );
  } else {
    check("有直接 WhatsApp 先至測唔寫帖文", false);
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const passwords = require("../auth/passwords") as typeof import("../auth/passwords");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const express = require("express") as typeof import("express");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const session = require("express-session") as typeof import("express-session");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pageRoutes = require("../routes/pages") as typeof import("../routes/pages");
  appDb
    .prepare(
      `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
       VALUES ('referral-admin', 'Referral Admin', ?, 1, 1)`
    )
    .run(passwords.hashPassword("ReferralDemo1!"));

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(session({ secret: "referral-demo", resave: false, saveUninitialized: false }));
  app.use(pageRoutes.pagesRouter);
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await fetch(`${base}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "referral-admin", password: "ReferralDemo1!" }),
    });
    const cookie = cookieHeader(login);
    check("同事可以登入睇帖文", login.status === 302 && cookie.includes("connect.sid="));

    const fbPage = fbRow ? await fetch(`${base}/comments/${fbRow.id}`, { headers: { cookie } }) : null;
    const fbHtml = fbPage ? await fbPage.text() : "";
    check(
      "留言頁顯示 Facebook 廣告帖文、連結同客戶句子",
      fbPage?.status === 200 &&
        fbHtml.includes("所屬Facebook帖文") &&
        fbHtml.includes("CTWA紅色Alphard帖文 — 葵涌可以睇車") &&
        fbHtml.includes("1111111111_2222222222") &&
        fbHtml.includes("開啟Facebook原帖") &&
        fbHtml.includes("https://fb.me/glorious-alphard") &&
        fbHtml.includes("你好！能否提供更多相關資訊？") &&
        fbHtml.includes("來自Facebook"),
      `status=${fbPage?.status}`
    );

    const list = await fetch(`${base}/?q=` + encodeURIComponent("CTWA紅色Alphard帖文"), { headers: { cookie } });
    const listHtml = await list.text();
    check(
      "留言箱列表顯示帖文摘要",
      list.status === 200 && listHtml.includes("帖文：CTWA紅色Alphard帖文 — 葵涌可以睇車") && listHtml.includes("搵到 1 條")
    );

    const igPage = igRow ? await fetch(`${base}/comments/${igRow.id}`, { headers: { cookie } }) : null;
    const igHtml = igPage ? await igPage.text() : "";
    check(
      "留言頁顯示 Instagram 原帖連結",
      igPage?.status === 200 &&
        igHtml.includes("所屬Instagram帖文") &&
        igHtml.includes("白色七人車限量 — 現貨可以預約") &&
        igHtml.includes("開啟Instagram原帖") &&
        igHtml.includes("https://www.instagram.com/p/CxAb12/") &&
        igHtml.includes("來自東榮 IG")
    );

    const directPage = directRow ? await fetch(`${base}/comments/${directRow.id}`, { headers: { cookie } }) : null;
    const directHtml = directPage ? await directPage.text() : "";
    check(
      "冇 referral 嘅 WhatsApp 唔顯示所屬帖文",
      directPage?.status === 200 &&
        directHtml.includes("直接打嚟問價") &&
        directHtml.includes("直接 WhatsApp") &&
        !directHtml.includes("所屬") &&
        !directHtml.includes("parent-post")
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const assignApi = require("../services/assign") as typeof import("../services/assign");
  const mainBefore = appDb
    .prepare(`SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1`)
    .get() as { last_staff_id: number | null; last_username: string | null; version: number } | undefined;
  assignApi.setAutoAssignClock(() => assignApi.autoAssignNow(-1000));
  try {
    const probe = appDb.transaction(() => {
      appDb
        .prepare(
          `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
           VALUES ('eddie', 'Eddie Lau', 'x', 1, 1),
                  ('wing', 'Wing Cheng', 'x', 0, 1),
                  ('jason', 'Jason Cheng', 'x', 0, 1),
                  ('benjamin', 'Benjamin', 'x', 1, 1),
                  ('ken', 'Ken Kan', 'x', 0, 1)`
        )
        .run();
      const idOf = (username: string) =>
        (appDb.prepare(`SELECT id FROM staff WHERE username = ?`).get(username) as { id: number }).id;
      const eddieId = idOf("eddie");
      const wingId = idOf("wing");
      const jasonId = idOf("jason");
      const benjaminId = idOf("benjamin");
      const kenId = idOf("ken");
      const personalId = Number(
        appDb
          .prepare(
            `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
             VALUES ('wing360', 'Wing 360', 'x', 0, 1)`
          )
          .run().lastInsertRowid
      );
      appDb
        .prepare(
          `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
           VALUES ('85262220002', '360 私人', 'staff', ?, 1)`
        )
        .run(personalId);
      const shortOnly = wa.routeWhatsAppInbound({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85297770001",
        body: "短連結入嚟",
        externalId: "wamid.CS360-SHORT",
        metaPostPermalink: "https://fb.me/4qUBixkb2",
        originSite: "facebook",
      });
      const adOnly = wa.routeWhatsAppInbound({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85297770002",
        body: "只有廣告編號",
        externalId: "wamid.CS360-AD",
        metaPostId: "120248960422070289",
        originSite: "facebook",
      });
      const asked = wa.routeWhatsAppInbound({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85297770003",
        body: "360 CS 幾多錢",
        externalId: "wamid.CS360-TEXT",
        metaPostPermalink: "https://fb.me/glorious-alphard",
        metaPostId: "1111111111_2222222222",
      });
      const bare = wa.routeWhatsAppInbound({
        toPhone: COMPANY_WHATSAPP_PHONE,
        fromPhone: "85297770004",
        body: "想問 360",
        externalId: "wamid.CS360-BARE",
      });
      const personal = wa.routeWhatsAppInbound({
        toPhone: "85262220002",
        fromPhone: "85297770005",
        body: "360 Challenge Stradale 價錢",
        externalId: "wamid.CS360-PERSONAL",
        metaPostPermalink: "https://fb.me/4qUBixkb2",
        metaPostId: "120248960422070289",
      });
      const mainAfter = appDb
        .prepare(`SELECT last_staff_id, last_username, version FROM auto_assign_state WHERE id = 1`)
        .get() as { last_staff_id: number | null; last_username: string | null; version: number };
      const pairAfter = appDb
        .prepare(`SELECT last_username, version FROM cs360_assign_state WHERE id = 1`)
        .get() as { last_username: string; version: number } | undefined;
      if (!shortOnly.ok || shortOnly.assigneeStaffId !== eddieId) {
        throw new Error(`短連結應派 Eddie，實際 ${shortOnly.ok ? shortOnly.assigneeStaffId : shortOnly.error}`);
      }
      if (!adOnly.ok || adOnly.assigneeStaffId !== wingId) {
        throw new Error(`CTWA source_id 應派 Wing，實際 ${adOnly.ok ? adOnly.assigneeStaffId : adOnly.error}`);
      }
      if (!asked.ok || asked.assigneeStaffId !== kenId) {
        throw new Error(`360 CS 句子應派 Ken，實際 ${asked.ok ? asked.assigneeStaffId : asked.error}`);
      }
      const poolIds = [shortOnly.assigneeStaffId, adOnly.assigneeStaffId, asked.ok ? asked.assigneeStaffId : null];
      if (poolIds.includes(benjaminId) || poolIds.includes(jasonId)) {
        throw new Error(`新的 360 CS 唔可以派 Benjamin 或 Jason，實際 ${poolIds.join(",")}`);
      }
      if (!bare.ok || bare.assigneeStaffId == null) {
        throw new Error(`光是 360 應該公司輪流，實際 ${bare.ok ? bare.assigneeStaffId : bare.error}`);
      }
      if (!personal.ok || personal.assigneeStaffId !== personalId) {
        throw new Error(`個人線 360 CS 應留喺綁定同事，實際 ${personal.ok ? personal.assigneeStaffId : personal.error}`);
      }
      if (
        mainAfter.version !== (mainBefore?.version ?? 0) + 1 ||
        mainAfter.last_staff_id === benjaminId
      ) {
        throw new Error(
          `公司游標只應因光是 360 推進一格，之前 ${mainBefore?.version}，之後 ${mainAfter.version}/${mainAfter.last_staff_id}`
        );
      }
      if (pairAfter?.last_username !== "ken" || pairAfter.version !== 3) {
        throw new Error(`配對游標應停喺 Ken 第 3 下，實際 ${pairAfter?.last_username}/${pairAfter?.version}`);
      }
      throw new Error("__rollback_360_cs__");
    });
    try {
      probe();
      check("WhatsApp 360 CS 短連結、CTWA 同句子入配對，而且回滾", false, "transaction 冇回滾");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      check(
        "WhatsApp：fb.me/4qUBixkb2、CTWA source_id 同 360 CS 句子輪流 Eddie → Wing → Ken，Benjamin 同 Jason 唔會收到，個人線同光是 360 唔入配對，公司游標唔會被 360 CS 推進",
        message === "__rollback_360_cs__",
        message === "__rollback_360_cs__" ? undefined : message
      );
    }
  } finally {
    assignApi.setAutoAssignClock(null);
  }
}

async function main(): Promise<number> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "glorious-wa-"));
  const dbFile = path.join(tmp, "inbox.db");
  let appDb: Database.Database | undefined;

  try {
    const legacy = new Database(dbFile);
    legacy.exec(`
      CREATE TABLE staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK (source IN ('28car', 'glorious_web', 'facebook')),
        external_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        body TEXT NOT NULL,
        vehicle_ref TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'done')),
        assignee_staff_id INTEGER REFERENCES staff(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (source, external_id)
      );
      INSERT INTO staff (username, display_name, password_hash, is_admin, active)
      VALUES ('loaded', '同事甲', 'x', 0, 1);
      INSERT INTO comments (source, external_id, author_name, body, vehicle_ref, status, assignee_staff_id)
      VALUES ('28car', 'legacy-1', '舊客', '遷移前留言', NULL, 'open', 1);
    `);
    legacy.close();

    process.env.INBOX_DB = "sqlite";
    process.env.DATABASE_PATH = dbFile;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.META_PAGE_ACCESS_TOKEN;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dbMod = require("../db") as typeof import("../db");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wa = require("../services/whatsapp") as typeof import("../services/whatsapp");
    appDb = dbMod.db;

    const ddl = appDb
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comments'`)
      .get() as { sql: string };
    const commentCount = appDb.prepare(`SELECT COUNT(*) AS n FROM comments`).get() as { n: number };
    check("舊留言遷移後仍在", commentCount.n === 1);
    check("comments.source 包含 whatsapp", ddl.sql.includes("whatsapp"));
    check("comments.source 包含 instagram", ddl.sql.includes("'instagram'"));
    check("comments 有 intake_kind", ddl.sql.includes("intake_kind"));

    const survived = appDb.prepare(`SELECT body, assignee_staff_id FROM comments WHERE id = 1`).get() as {
      body: string;
      assignee_staff_id: number;
    };
    check("遷移保留內容同負責人", survived.body === "遷移前留言" && survived.assignee_staff_id === 1);
    const legacyKind = appDb
      .prepare(`SELECT intake_kind, origin_site FROM comments WHERE external_id = 'legacy-1'`)
      .get() as { intake_kind: string; origin_site: string | null };
    check(
      "舊 28car 留言係網站留言",
      legacyKind.intake_kind === "site_comment" && legacyKind.origin_site == null
    );

    const staffB = appDb
      .prepare(
        `INSERT INTO staff (username, display_name, password_hash, is_admin, active)
         VALUES ('free', '同事乙', 'x', 0, 1)`
      )
      .run();
    const staffAId = 1;
    const staffBId = Number(staffB.lastInsertRowid);

    wa.ensureCompanyWhatsAppLine();
    const company = wa.listWhatsAppLines().find((line) => line.phone_e164 === COMPANY_WHATSAPP_PHONE);
    check(
      "seed 公司總機 85221740001／東榮總機",
      !!company && company.kind === "company" && company.staff_id == null && company.display_label === "東榮總機"
    );

    const staffPhone = "85261111111";
    const bound = wa.addStaffWhatsAppLine({ staffId: staffAId, phone: "+852 6111-1111", displayLabel: "同事甲個人" });
    check("綁定同事甲個人線路", bound.ok && bound.ok && bound.line.staff_id === staffAId);
    check("拒絕重複綁定", !wa.addStaffWhatsAppLine({ staffId: staffBId, phone: staffPhone }).ok);
    check(
      "拒絕將總機綁成個人線路",
      !wa.addStaffWhatsAppLine({ staffId: staffBId, phone: "85221740001" }).ok
    );

    let staffCheckFailed = false;
    try {
      appDb
        .prepare(
          `INSERT INTO whatsapp_lines (phone_e164, display_label, kind, staff_id, is_active)
           VALUES ('85269999999', 'bad', 'staff', NULL, 1)`
        )
        .run();
    } catch {
      staffCheckFailed = true;
    }
    check("staff 線路必須有 staff_id", staffCheckFailed);

    const company1 = wa.routeWhatsAppInbound({
      toPhone: "+852 2174 0001",
      fromPhone: "85290000001",
      body: "總機第一則",
      externalId: "m-company-1",
    });
    check(
      "總機第一則派畀輪流第一位同事甲（即使未完成較多）",
      company1.ok && company1.outcome === "company" && company1.assigneeStaffId === staffAId,
      company1.ok ? `assignee=${company1.assigneeStaffId} outcome=${company1.outcome}` : company1.error
    );

    const staffMsg = wa.routeWhatsAppInbound({
      toPhone: staffPhone,
      fromPhone: "85290000002",
      body: "打去同事甲",
      externalId: "m-staff-1",
      authorName: "陳生",
    });
    check(
      "個人線路派畀同事甲（即使未完成較多）",
      staffMsg.ok && staffMsg.outcome === "staff" && staffMsg.assigneeStaffId === staffAId && staffMsg.comment.author_name === "陳生",
      staffMsg.ok ? `assignee=${staffMsg.assigneeStaffId}` : staffMsg.error
    );
    const cursorAfterPersonal = appDb
      .prepare(`SELECT last_staff_id FROM auto_assign_state WHERE id = 1`)
      .get() as { last_staff_id: number } | undefined;
    check(
      "個人線路唔推進總機輪流",
      cursorAfterPersonal?.last_staff_id === staffAId,
      `cursor=${cursorAfterPersonal?.last_staff_id}`
    );

    const company2 = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85290000003",
      body: "總機第二則",
      externalId: "m-company-2",
    });
    check(
      "總機第二則派畀下一位同事乙（唔再睇未完成數）",
      company2.ok && company2.assigneeStaffId === staffBId,
      company2.ok ? `assignee=${company2.assigneeStaffId}` : company2.error
    );

    const company3 = wa.routeWhatsAppInbound({
      toPhone: "0085221740001",
      fromPhone: "85290000004",
      body: "總機第三則（輪返 id 較細嘅同事甲）",
      externalId: "m-company-3",
    });
    check(
      "總機第三則輪返同事甲",
      company3.ok && company3.outcome === "company" && company3.assigneeStaffId === staffAId,
      company3.ok ? `assignee=${company3.assigneeStaffId} A=${staffAId} B=${staffBId}` : company3.error
    );
    checkSequentialRotation(appDb);
    const cursorAfterProbe = appDb
      .prepare(`SELECT last_staff_id FROM auto_assign_state WHERE id = 1`)
      .get() as { last_staff_id: number } | undefined;
    check(
      "輪流探測回滾後總機游標仍然係同事甲",
      cursorAfterProbe?.last_staff_id === staffAId,
      `cursor=${cursorAfterProbe?.last_staff_id}`
    );

    const retry = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85290000001",
      body: "總機第一則",
      externalId: "m-company-1",
    });
    check(
      "同一 externalId 冪等、唔改派",
      retry.ok &&
        company1.ok &&
        retry.created === false &&
        retry.comment.id === company1.comment.id &&
        retry.assigneeStaffId === staffAId &&
        retry.comment.body === "總機第一則",
      retry.ok ? `id=${retry.comment.id} created=${retry.created}` : retry.error
    );

    const unknown = wa.routeWhatsAppInbound({
      toPhone: "85269998888",
      fromPhone: "85290000005",
      body: "打去未綁定號碼",
      externalId: "m-unknown-1",
    });
    check(
      "未知線路入庫但未派",
      unknown.ok && unknown.outcome === "unassigned_unknown_line" && unknown.assigneeStaffId == null,
      unknown.ok ? `outcome=${unknown.outcome} assignee=${unknown.assigneeStaffId}` : unknown.error
    );

    const thread1 = wa.routeWhatsAppInbound({
      toPhone: staffPhone,
      fromPhone: "85292220000",
      body: "第一句",
    });
    const thread2 = wa.routeWhatsAppInbound({
      toPhone: staffPhone,
      fromPhone: "85292220000",
      body: "第二句",
    });
    check(
      "冇 externalId 時同一客人合成對話並維持同事甲",
      thread1.ok &&
        thread2.ok &&
        thread2.created === false &&
        thread2.comment.id === thread1.comment.id &&
        thread2.comment.body.includes("第一句") &&
        thread2.comment.body.includes("第二句") &&
        thread2.assigneeStaffId === staffAId
    );

    if (bound.ok) {
      const deactivated = wa.deactivateWhatsAppLine(bound.line.id);
      check("停用同事線路", deactivated.ok && deactivated.line.is_active === false);
    }
    const afterOff = wa.routeWhatsAppInbound({
      toPhone: staffPhone,
      fromPhone: "85290000006",
      body: "線路已停用",
      externalId: "m-staff-off",
    });
    check(
      "已停用線路當未知線路",
      afterOff.ok && afterOff.outcome === "unassigned_unknown_line" && afterOff.assigneeStaffId == null
    );

    const rebound = wa.addStaffWhatsAppLine({ staffId: staffAId, phone: staffPhone });
    check("重新綁定已停用號碼", rebound.ok && rebound.line.is_active);
    appDb.prepare(`UPDATE staff SET active = 0 WHERE id = ?`).run(staffAId);
    const inactiveStaff = wa.routeWhatsAppInbound({
      toPhone: staffPhone,
      fromPhone: "85290000007",
      body: "同事已停用",
      externalId: "m-staff-inactive",
    });
    check(
      "綁定同事已停用則未派",
      inactiveStaff.ok &&
        inactiveStaff.outcome === "unassigned_inactive_staff" &&
        inactiveStaff.assigneeStaffId == null
    );

    const meta = wa.parseWhatsAppWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { display_phone_number: "+852 2174 0001" },
                contacts: [{ wa_id: "85293330000", profile: { name: "阿強" } }],
                messages: [
                  {
                    from: "85293330000",
                    id: "wamid.DEMO",
                    type: "text",
                    text: { body: "Alphard 幾多錢？" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    check("Meta payload 解析到一則文字", meta.messages.length === 1 && meta.messages[0]?.authorName === "阿強");
    const official = wa.parseWhatsAppWebhookPayload(metaIncomingSample("wamid.OFFICIAL-SAMPLE"));
    check(
      "Meta Incoming Message 樣本用 display_phone_number 對公司總機",
      official.messages.length === 1 &&
        official.messages[0]?.toPhone === COMPANY_WHATSAPP_PHONE &&
        official.messages[0]?.fromPhone === "16505551234" &&
        official.messages[0]?.authorName === "Sheena Nelson" &&
        official.messages[0]?.body === "Does it come in another color?" &&
        official.messages[0]?.originSite == null &&
        !official.error
    );
    const officialRouted = official.messages[0] ? wa.routeWhatsAppInbound(official.messages[0]) : null;
    check(
      "樣本訊息派去公司總機",
      !!officialRouted?.ok &&
        officialRouted.outcome === "company" &&
        officialRouted.line?.phone_e164 === COMPANY_WHATSAPP_PHONE &&
        officialRouted.comment.source === "whatsapp" &&
        officialRouted.comment.intake_kind === "whatsapp_click" &&
        officialRouted.comment.wa_from_phone === "16505551234" &&
        officialRouted.comment.wa_to_phone === COMPANY_WHATSAPP_PHONE
    );
    const metaRouted = meta.messages[0] ? wa.routeWhatsAppInbound(meta.messages[0]) : null;
    check(
      "Meta 總機訊息入庫",
      !!metaRouted?.ok && metaRouted.outcome === "company" && metaRouted.comment.author_name === "阿強" && metaRouted.comment.source === "whatsapp"
    );

    const statusOnly = wa.parseWhatsAppWebhookPayload({
      entry: [{ changes: [{ value: { statuses: [{ id: "wamid.x", status: "delivered" }] } }] }],
    });
    check("Meta 狀態回呼忽略", statusOnly.ignored && statusOnly.messages.length === 0 && !statusOnly.error);

    const bad = wa.parseWhatsAppWebhookPayload({ foo: 1 });
    check("認唔到嘅 JSON 回報錯誤", !!bad.error && bad.messages.length === 0);

    const fromIg = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85296660001",
      body: "IG 別名",
      externalId: "m-ig-1",
      originSite: "ig",
    });
    check(
      "origin ig 正規化成 instagram，來源仍然係 whatsapp",
      fromIg.ok &&
        fromIg.comment.source === "whatsapp" &&
        fromIg.comment.intake_kind === "whatsapp_click" &&
        fromIg.comment.origin_site === "instagram",
      fromIg.ok ? `origin=${fromIg.comment.origin_site}` : fromIg.error
    );
    const retryOrigin = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85296660001",
      body: "IG 別名",
      externalId: "m-ig-1",
      originSite: "facebook",
    });
    check(
      "已有來源唔會被後續 webhook 改走",
      retryOrigin.ok && retryOrigin.created === false && retryOrigin.comment.origin_site === "instagram"
    );

    const bioUrl = "http://glorious.hk/?utm_source=ig&utm_medium=social&utm_content=link_in_bio";
    const parsedIg = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85296660002",
      body: "link in bio",
      external_id: "m-ig-utm",
      referral: { source_url: bioUrl },
    });
    check(
      "glorious.hk?utm_source=ig 係 Instagram 而唔係官網",
      !parsedIg.error && parsedIg.messages[0]?.originSite === "instagram"
    );
    const routedIg = parsedIg.messages[0] ? wa.routeWhatsAppInbound(parsedIg.messages[0]) : null;
    check(
      "bio link 入庫係 whatsapp + origin instagram",
      !!routedIg?.ok && routedIg.comment.origin_site === "instagram" && routedIg.comment.source === "whatsapp"
    );

    const wrapped =
      "https://l.instagram.com/?u=" +
      encodeURIComponent("http://glorious.hk/?utm_source=ig&utm_medium=social&utm_content=link_in_bio");
    const wrappedParsed = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85296660003",
      body: "wrapped bio",
      external_id: "m-ig-wrap",
      referral: { source_url: wrapped },
    });
    check("l.instagram.com 展開後仍係 Instagram", wrappedParsed.messages[0]?.originSite === "instagram");

    const webOnly = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85296660004",
      body: "官網掣",
      external_id: "m-web-1",
      referral: { source_url: "https://glorious.hk/cn2/" },
    });
    check("冇 utm 嘅官網連結仍然係 glorious_web", webOnly.messages[0]?.originSite === "glorious_web");

    const bioContentOnly = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85296660005",
      body: "只有 link_in_bio",
      external_id: "m-ig-content",
      referral: { source_url: "http://glorious.hk/?utm_medium=social&utm_content=link_in_bio" },
    });
    check("utm_content=link_in_bio 亦當 Instagram", bioContentOnly.messages[0]?.originSite === "instagram");

    const igMe = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481249",
      body: "Test",
      external_id: "m-ig-me",
      referral: { source_url: "https://ig.me/m/gloriousmotors" },
    });
    check("ig.me 係 Instagram", igMe.messages[0]?.originSite === "instagram");

    const igProfileType = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.IG-PROFILE", [
        {
          from: "85294481249",
          id: "wamid.IG-PROFILE",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
          referral: {
            source_type: "instagram",
            source_id: "17841405822304914",
            headline: "Glorious Motors",
            body: "WhatsApp",
            media_type: "image",
          },
        },
      ])
    );
    check(
      "referral.source_type=instagram 標成 IG（冇 source_url 都算）",
      !igProfileType.error && igProfileType.messages[0]?.originSite === "instagram"
    );

    const igToken = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481250",
      body: "Test",
      external_id: "m-ig-source-type",
      referral: { source_type: "ig_profile", source_id: "999" },
    });
    check("source_type 含 ig 標成 IG", igToken.messages[0]?.originSite === "instagram");

    const igOverWaLink = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481260",
      body: "Test",
      external_id: "m-ig-wa-link",
      referral: {
        source_type: "ig",
        source_url: "https://api.whatsapp.com/send?phone=85221740001",
      },
    });
    check(
      "source_type=ig 而且 source_url 只係 WhatsApp 連結，仍然係 IG",
      igOverWaLink.messages[0]?.originSite === "instagram"
    );

    const igPermalink = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.IG-REEL", [
        {
          from: "85294481251",
          id: "wamid.IG-REEL",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
          referral: {
            source_type: "ad",
            source_id: "120210000000000",
            headline: "Reel",
            body: "https://www.instagram.com/reel/CxAb12/",
            media_type: "video",
            video_url: "https://scontent.cdninstagram.com/v/example.mp4",
            ctwa_clid: "ARAkLkA8rmlFeiCktEJQ",
            welcome_message: { text: "你好，想問邊架？" },
          },
        },
      ])
    );
    check(
      "IG permalink 或 cdninstagram 標成 IG",
      !igPermalink.error && igPermalink.messages[0]?.originSite === "instagram"
    );

    const igCdn = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481252",
      body: "Test",
      external_id: "m-ig-cdn",
      referral: {
        source_type: "post",
        media_type: "image",
        image_url: "https://instagram.fabc-1.fna.fbcdn.net/v/example.jpg",
      },
    });
    check("instagram.*.fbcdn.net 標成 IG", igCdn.messages[0]?.originSite === "instagram");

    const igContext = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.IG-CTX", [
        {
          from: "85294481253",
          id: "wamid.IG-CTX",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
          context: {
            from: COMPANY_WHATSAPP_PHONE,
            id: "wamid.EARLIER",
            referral: {
              source_type: "post",
              source_url: "https://www.instagram.com/glorious.motors/",
            },
          },
        },
      ])
    );
    check(
      "context.referral 嘅 IG 網址標成 IG",
      !igContext.error && igContext.messages[0]?.originSite === "instagram"
    );

    const igWelcome = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481254",
      body: "Test",
      external_id: "m-ig-welcome",
      referral: {
        source_type: "post",
        welcome_message: { text: "https://www.instagram.com/p/AbCdEf1/" },
      },
    });
    check("welcome_message 入面嘅 IG permalink 標成 IG", igWelcome.messages[0]?.originSite === "instagram");

    const emptyReferral = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.DIRECT-EMPTY", [
        {
          from: "85294481249",
          id: "wamid.DIRECT-EMPTY",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
          referral: {},
        },
      ])
    );
    check(
      "空 referral 仍然係直接 WhatsApp",
      !emptyReferral.error && emptyReferral.messages[0]?.originSite == null
    );

    const organic = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.ORGANIC", [
        {
          from: "85294481249",
          id: "wamid.ORGANIC",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
        },
      ])
    );
    check(
      "冇 referral 嘅有機對話係直接 WhatsApp",
      !organic.error && organic.messages[0]?.originSite == null
    );

    const saysIg = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481255",
      body: "I came from instagram.com/glorious",
      external_id: "m-say-ig",
    });
    check("客人內文提到 IG 唔當來源", saysIg.messages[0]?.originSite == null && !saysIg.error);

    const adWithoutPlatform = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481256",
      body: "Test",
      external_id: "m-ad-bare",
      referral: {
        source_type: "ad",
        source_id: "52540693396957",
        media_type: "image",
        ctwa_clid: "AfhN-JKvx8HeFTmfB",
        welcome_message: { text: "歡迎查詢" },
        image_url: "https://scontent.xx.fbcdn.net/v/t45.1600-4/example.jpg",
      },
    });
    check(
      "只有 ad、ctwa_clid、media_type、fbcdn 唔當 IG",
      adWithoutPlatform.messages[0]?.originSite == null
    );

    const fbStill = wa.parseWhatsAppWebhookPayload(
      metaIncomingSample("wamid.FB-AD", [
        {
          from: "85294481257",
          id: "wamid.FB-AD",
          timestamp: "1749416383",
          type: "text",
          text: { body: "Test" },
          referral: {
            source_type: "ad",
            source_id: "111",
            source_url: "https://fb.me/AAAAA",
            headline: "FB ad",
            body: "This is a great product",
            media_type: "image",
            image_url: "https://scontent.xx.fbcdn.net/v/t45.1600-4/example.jpg",
            ctwa_clid: "ARAkLkA8rmlFeiCktEJQ-QTw",
            welcome_message: { text: "Can I learn more?" },
          },
        },
      ])
    );
    check(
      "Facebook CTWA source_url 仍然係 facebook",
      !fbStill.error && fbStill.messages[0]?.originSite === "facebook"
    );

    const explicitWins = wa.parseWhatsAppWebhookPayload({
      to: COMPANY_WHATSAPP_PHONE,
      from: "85294481258",
      body: "Test",
      external_id: "m-explicit-fb",
      origin_site: "facebook",
      referral: { source_type: "instagram", source_url: "https://www.instagram.com/p/ZZZ/" },
    });
    check("明確 origin_site 優先於 referral", explicitWins.messages[0]?.originSite === "facebook");

    const badOrigin = wa.routeWhatsAppInbound({
      toPhone: COMPANY_WHATSAPP_PHONE,
      fromPhone: "85296660009",
      body: "bad origin",
      externalId: "m-bad-origin",
      originSite: "craigslist",
    });
    check("拒絕未知 origin_site", !badOrigin.ok);

    let rejectedKind = false;
    try {
      appDb
        .prepare(
          `INSERT INTO comments (source, external_id, author_name, body, intake_kind)
           VALUES ('whatsapp', 'bad-kind', 'x', 'y', 'site_comment')`
        )
        .run();
    } catch {
      rejectedKind = true;
    }
    check("whatsapp 唔可以係網站留言", rejectedKind);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const replies = require("../services/replies") as typeof import("../services/replies");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const commentsApi = require("../services/comments") as typeof import("../services/comments");
    if (routedIg?.ok) {
      const sent = await replies.createStaffReply({
        commentId: routedIg.comment.id,
        staffId: staffBId,
        body: "系統內回覆 IG WhatsApp",
      });
      check(
        "公司 WhatsApp 冇 token 就標失敗，唔當已發送",
        sent.ok &&
          sent.reply.delivery_status === "failed" &&
          (sent.reply.delivery_error || "").includes("WHATSAPP_ACCESS_TOKEN") &&
          sent.reply.direction === "outbound" &&
          sent.comment.status === "in_progress" &&
          sent.comment.reply_count === 1,
        sent.ok ? `status=${sent.reply.delivery_status} err=${sent.reply.delivery_error}` : sent.error
      );
      const pending = commentsApi.listComments({ status: "pending" });
      check(
        "回覆後仍喺擱置／未處理",
        sent.ok && pending.some((row) => row.id === sent.comment.id && (row.last_reply_body || "").includes("系統內回覆"))
      );
      const openOnly = commentsApi.listComments({ status: "open" });
      check("已回覆唔再標未處理", sent.ok && !openOnly.some((row) => row.id === sent.comment.id));
      const igOrigin = commentsApi.listComments({ origin: "instagram", intake: "whatsapp_click" });
      check(
        "篩選來自 IG 的 WhatsApp",
        igOrigin.some((row) => row.id === routedIg.comment.id)
      );
      const asWeb = commentsApi.listComments({ source: "glorious_web" });
      check(
        "IG bio 唔出現喺官網來源",
        !asWeb.some((row) => row.id === routedIg.comment.id)
      );
    } else {
      check("有 IG bio 留言先至測回覆", false);
    }

    const igInsert = appDb
      .prepare(
        `INSERT INTO comments (
           source, external_id, author_name, body, intake_kind, origin_site, status, assignee_staff_id
         ) VALUES ('instagram', 'ig-demo', 'IG用戶', '帖文留言', 'site_comment', NULL, 'open', ?)`
      )
      .run(staffBId);
    const igReply = await replies.createStaffReply({
      commentId: Number(igInsert.lastInsertRowid),
      staffId: staffBId,
      body: "IG 留言回覆",
    });
    check(
      "東榮 IG 示範留言可喺系統內回覆，唔係 Graph comment id 就標失敗",
      igReply.ok &&
        igReply.comment.source === "instagram" &&
        igReply.comment.intake_kind === "site_comment" &&
        igReply.comment.origin_site == null &&
        igReply.reply.delivery_status === "failed" &&
        (igReply.reply.delivery_error || "").includes("Graph comment id") &&
        igReply.comment.status === "in_progress",
      igReply.ok ? `${igReply.reply.delivery_status} ${igReply.reply.delivery_error || ""}` : igReply.error
    );
    const igList = commentsApi.listComments({ source: "instagram", intake: "site_comment" });
    check(
      "IG 留言篩選",
      igReply.ok && igList.some((row) => row.id === igReply.comment.id)
    );
    const emptyReply = await replies.createStaffReply({
      commentId: Number(igInsert.lastInsertRowid),
      staffId: staffBId,
      body: "   ",
    });
    check("空回覆拒絕", !emptyReply.ok);
    if (igReply.ok) {
      commentsApi.updateStatus(igReply.comment.id, "done");
      const afterDone = await replies.createStaffReply({
        commentId: igReply.comment.id,
        staffId: staffBId,
        body: "完成後再補一句",
      });
      check(
        "已完成唔會因為回覆重新打開",
        afterDone.ok && afterDone.comment.status === "done" && afterDone.comment.reply_count === 2
      );
    }

    const openCounts = appDb
      .prepare(
        `SELECT assignee_staff_id AS id, COUNT(*) AS n
         FROM comments
         WHERE status IN ('open', 'in_progress') AND assignee_staff_id IS NOT NULL
         GROUP BY assignee_staff_id
         ORDER BY id`
      )
      .all();
    console.log("未完成分佈：", openCounts);

    await checkReferralPostCapture(wa, appDb);
    await checkLiveWhatsAppWebhook(appDb);

    if (failures.length) {
      console.error(`\n${failures.length} 項失敗`);
      return 1;
    }
    console.log("\nrouteWhatsAppInbound 示範通過");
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
