import { createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import { expect, type Browser, type BrowserContext, type Locator, type Page, type WebSocket } from "@playwright/test";
import { z } from "zod";

import { ATTACHMENT_BUCKET, SEND_LIMIT_PER_USER, SEND_WINDOW_SECONDS, STAGED_ATTACHMENTS_PER_UPLOADER } from "../../src/lib/support/limits";

import { createSyntheticUser, E2E_USERS, findUserId, removeSyntheticUser, type SyntheticUser } from "./auth";
import { adminClient, personalWorkspace } from "./db";
import { FrameSchema, LIVE_TIMEOUT_MS, StreamReadySchema } from "./realtime";

/*
 * Support chat (#680) from the outside: a member of its own with a client address of its own, the
 * Realtime joins the screens make, and the rate limit's counter. e2e/support-chat.spec.ts.
 */

export type SupportMember = Readonly<{
  user: SyntheticUser;
  /** The member's personal workspace, which every new account gets. */
  workspace: Readonly<{ id: string; slug: string; name: string }>;
}>;

/** A brand new user who writes to support, so nobody else's conversations or counts are touched. */
export async function createSupportMember(label: string): Promise<SupportMember> {
  const user = await createSyntheticUser(label);
  return { user, workspace: await personalWorkspace(user.id) };
}

/**
 * Deletes the member's images from the support bucket, then the member, whose conversations go
 * with the account (on delete cascade). The app's own account deletion removes the images the same
 * way (deleteOwnerObjects in src/lib/support/attachment-store.ts): no cascade reaches Storage.
 */
export async function removeSupportMember(member: SupportMember): Promise<void> {
  const bucket = adminClient().storage.from(ATTACHMENT_BUCKET);
  const { data, error } = await bucket.list(member.user.id, { limit: 100 });
  if (error) throw new Error(`Listing the member's support images failed: ${error.message}`);
  if (data.length > 0) {
    const removed = await bucket.remove(data.map((object) => `${member.user.id}/${object.name}`));
    if (removed.error) throw new Error(`Removing the member's support images failed: ${removed.error.message}`);
  }
  await removeSyntheticUser(member.user);
}

/**
 * A client address in the IPv6 documentation range, new per call. Support chat's rate limit counts
 * by user and by client address (src/lib/rate-limit/attempts.ts), and every local request comes
 * from one address, so a context that sends gets its own: no other test, and no earlier run within
 * the limit's window, shares the count. Reached directly, the app reads the client from
 * x-forwarded-for, as e2e/project-pages.spec.ts relies on too.
 */
export function clientAddress(): string {
  return `2001:db8::${randomBytes(4).toString("hex").replace(/(.{4})(.{4})/, "$1:$2")}`;
}

/** A browser context signed in as the member, from a client address of its own. */
export function memberContext(browser: Browser, member: SupportMember): Promise<BrowserContext> {
  return browser.newContext({
    storageState: { cookies: member.user.cookies, origins: [] },
    extraHTTPHeaders: { "x-forwarded-for": clientAddress() },
  });
}

export type SupportChannel = Readonly<{
  /** Whether the stream of the page's latest join of the topic is ready. */
  ready: () => boolean;
}>;

/**
 * Watches the page's Realtime socket for its channel on a private support topic, as
 * `watchLiveChannel` (./realtime.ts) does for the workspace channel: the page's support channels
 * join with `broadcast.replication_ready`, and Realtime sends the channel a `system` message once
 * the replication connection that carries the database's hints is up for that join. A hint written
 * after it reaches the page, so a test waits for it before writing. Call it before navigating. A
 * new document, a new join of the topic, or the socket closing clears it until that join's stream
 * is ready. Frames are realtime-js serializer 2.0.0 text frames, [join_ref, ref, topic, event,
 * payload].
 */
export function watchSupportChannel(page: Page, topic: string): SupportChannel {
  const wire = `realtime:${topic}`;
  let ready = false;
  // The page's current Realtime socket, the one whose channel `ready` describes.
  let current: WebSocket | null = null;

  function topicFrame(data: string | Buffer): z.infer<typeof FrameSchema> | null {
    if (typeof data !== "string") return null;
    const frame = FrameSchema.safeParse(JSON.parse(data));
    return frame.success && frame.data[2] === wire ? frame.data : null;
  }

  page.on("request", (request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    current = null;
    ready = false;
  });

  page.on("websocket", (socket) => {
    if (!socket.url().includes("/realtime/v1/websocket")) return;
    current = socket;
    ready = false;
    socket.on("framesent", ({ payload }) => {
      if (topicFrame(payload)?.[3] === "phx_join") ready = false;
    });
    socket.on("framereceived", ({ payload }) => {
      const frame = topicFrame(payload);
      if (socket === current && frame?.[3] === "system" && StreamReadySchema.safeParse(frame[4]).success) ready = true;
    });
    socket.on("close", () => {
      if (socket !== current) return;
      current = null;
      ready = false;
    });
  });

  return { ready: () => ready };
}

export async function expectStreamReady(channel: SupportChannel, topic: string): Promise<void> {
  await expect
    .poll(channel.ready, { timeout: LIVE_TIMEOUT_MS, message: `The page's channel on ${topic} never had its stream ready` })
    .toBe(true);
}

/**
 * The rate limit key of the user's sends, made the way src/lib/rate-limit/attempts.ts makes it
 * (`rateLimitKey`, under `derivedKey("support-rate-limit")` from src/lib/crypto/credentials.ts),
 * both server-only modules this spec cannot import. If either changes, the seeded count lands on
 * another key and the rate limit test fails on the missing refusal, never silently.
 */
function sendLimitUserKey(userId: string): string {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const encryptionKey = Buffer.from(z.string().min(1).parse(process.env.STACKDASH_ENCRYPTION_KEY).trim(), "base64");
  const derived = Buffer.from(hkdfSync("sha256", encryptionKey, Buffer.alloc(0), "stackdash key v1:support-rate-limit", 32));
  return createHmac("sha256", derived).update(`send:user:${userId.toLowerCase()}`).digest("hex");
}

/**
 * Spends the user's whole send allowance through the counter the app bumps
 * (bump_support_rate_limit), so the next send is refused, without sending the messages. The
 * client address side gets a key nobody uses, so no other sender is limited. The limit counts the
 * current window and the one before, so a window that starts between this and the send still
 * counts these attempts.
 */
export async function spendSendLimit(userId: string): Promise<void> {
  const userKey = sendLimitUserKey(userId);
  const ipKey = randomBytes(32).toString("hex");
  for (let attempt = 0; attempt < SEND_LIMIT_PER_USER; attempt += 1) {
    const { error } = await adminClient().rpc("bump_support_rate_limit", {
      p_user_key: userKey,
      p_ip_key: ipKey,
      p_window_seconds: SEND_WINDOW_SECONDS,
    });
    if (error) throw new Error(`Counting a support send failed (code ${error.code}).`);
  }
}

/**
 * Clears the e2e owner's send count, which every inbox test's replies add to. The owner is the
 * operator in every e2e run (playwright.config.ts), a user the tests share, where each test makes a
 * member of its own, so without this the replies of earlier tests, and of earlier repeats of the
 * same test, refuse a reply within the limit's window. Only the owner's own counter rows go.
 */
export async function clearOperatorSendCount(): Promise<void> {
  const admin = adminClient();
  const operatorId = await findUserId(admin, E2E_USERS.owner.email);
  if (operatorId === null) throw new Error("No e2e owner; global setup creates it.");
  const { error } = await admin.from("support_rate_limit_counters").delete().eq("key", sendLimitUserKey(operatorId));
  if (error) throw new Error(`Clearing the e2e owner's support send count failed (code ${error.code}).`);
}

/** How many support emails about the thread the database recorded for `recipient`. */
export async function supportDeliveries(threadId: string, recipient: string): Promise<number> {
  const { count, error } = await adminClient()
    .from("support_message_deliveries")
    .select("id", { count: "exact", head: true })
    .eq("thread_id", threadId)
    .eq("recipient", recipient);
  if (error) throw new Error(`Counting support emails failed (code ${error.code}).`);
  return count ?? 0;
}

/**
 * A conversation the member started, written through the function the app's start action calls
 * (support_start_thread), so a test can begin with one already there, with `attachmentIds` (from
 * `stageImage`) sent in its first message. Returns its id.
 */
export async function seedThread(member: SupportMember, subject: string, body: string, attachmentIds: readonly string[] = []): Promise<string> {
  const { data, error } = await adminClient()
    .rpc("support_start_thread", { p_user_id: member.user.id, p_subject: subject, p_body: body, p_attachment_ids: [...attachmentIds] })
    .single();
  if (error) throw new Error(`Starting a support conversation failed (code ${error.code}).`);
  return data.thread_id;
}

export type StagedImage = Readonly<{ attachmentId: string; objectName: string }>;

/**
 * An image `uploaderId` claimed for a new conversation, through the function the claim action calls
 * (stage_support_attachment), with `png` stored under the claimed name as the browser would upload
 * it. Unsent until a send names it.
 */
export async function stageImage(uploaderId: string, png: Buffer): Promise<StagedImage> {
  const admin = adminClient();
  const { data, error } = await admin
    .rpc("stage_support_attachment", {
      p_uploader_id: uploaderId,
      p_filename: "screenshot.png",
      p_mime: "image/png",
      p_bytes: png.length,
      p_max_staged: STAGED_ATTACHMENTS_PER_UPLOADER,
    })
    .single();
  if (error) throw new Error(`Claiming a support image failed (code ${error.code}).`);
  if (data.attachment_id === null || data.object_name === null) throw new Error(`Claiming a support image was refused (${data.refusal ?? "no reason"}).`);
  const uploaded = await admin.storage.from(ATTACHMENT_BUCKET).upload(data.object_name, png, { contentType: "image/png" });
  if (uploaded.error) throw new Error(`Uploading a support image failed: ${uploaded.error.message}`);
  return { attachmentId: data.attachment_id, objectName: data.object_name };
}

/** The images the user claimed and has not sent, oldest first. */
export async function unsentImages(uploaderId: string): Promise<StagedImage[]> {
  const { data, error } = await adminClient()
    .from("support_attachments")
    .select("id, object_name")
    .eq("uploader_id", uploaderId)
    .is("message_id", null)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Listing unsent support images failed (code ${error.code}).`);
  return data.map((row) => ({ attachmentId: row.id, objectName: row.object_name }));
}

/** The names of the objects in the user's folder of the support bucket. */
export async function supportFolder(userId: string): Promise<string[]> {
  const { data, error } = await adminClient().storage.from(ATTACHMENT_BUCKET).list(userId, { limit: 100 });
  if (error) throw new Error(`Listing a support folder failed: ${error.message}`);
  return data.map((object) => object.name);
}

/**
 * When Storage signed a URL, in whole seconds: the `iat` of its token. Two reads within the same
 * second get the very same URL, since the token holds nothing else that changes.
 */
export function signedAt(signedUrl: string): number {
  const token = new URL(signedUrl).searchParams.get("token") ?? "";
  const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  return z.object({ iat: z.number().int() }).parse(payload).iat;
}

/**
 * A reply from the e2e owner, a super admin in every e2e run (playwright.config.ts), written through
 * the function the inbox's reply action calls (support_operator_reply), which sends the member the
 * same hint a reply from the inbox does. The owner's mirror row is synced first, as the app does on
 * each admin check, because the function refuses an operator without one.
 */
export async function seedOperatorReply(threadId: string, body: string): Promise<void> {
  const admin = adminClient();
  const operatorId = await findUserId(admin, E2E_USERS.owner.email);
  if (operatorId === null) throw new Error("No e2e owner; global setup creates it.");
  const synced = await admin.rpc("sync_super_admin", { p_user_id: operatorId, p_listed_emails: [E2E_USERS.owner.email] });
  if (synced.error) throw new Error(`Syncing the e2e owner's super admin row failed (code ${synced.error.code}).`);
  const { error } = await admin.rpc("support_operator_reply", { p_thread_id: threadId, p_operator_id: operatorId, p_body: body, p_attachment_ids: [] });
  if (error) throw new Error(`Replying as the e2e owner failed (code ${error.code}).`);
}

/** A PNG drawn by the browser, so its bytes are a real image the picker and the bucket accept. */
export async function drawnPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 120;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("No 2D canvas context.");
    const gradient = context.createLinearGradient(0, 0, 160, 120);
    gradient.addColorStop(0, "#1d4ed8");
    gradient.addColorStop(1, "#0f766e");
    context.fillStyle = gradient;
    context.fillRect(0, 0, 160, 120);
    context.fillStyle = "#ffffff";
    context.fillRect(20, 70, 24, 30);
    context.fillRect(56, 50, 24, 50);
    context.fillRect(92, 30, 24, 70);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

/** Waits until the image has loaded and has pixels: a signed URL the CSP or Storage refused never does. */
export async function expectImageLoaded(image: Locator): Promise<void> {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => (element.complete ? element.naturalWidth : 0)), {
      message: "The image never loaded",
    })
    .toBeGreaterThan(0);
}
