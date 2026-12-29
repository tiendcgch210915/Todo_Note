import { DISMISS, DISMISS_DATA_TYPE } from "../config/notification-policy.js";
import { env } from "../config/env.js";
import * as notificationsRepo from "../repositories/notifications.js";
import {
  pushLogger,
  sendFirebaseData,
  sendFirebasePush,
  type PushMessage,
  type PushResult,
} from "./firebase.js";

export class NotificationServiceError extends Error {
  constructor(public code: "not_found" | "bad_input") {
    super(code);
  }
}

export type NotificationSender = (message: PushMessage) => Promise<PushResult>;

let notificationSender: NotificationSender = sendFirebasePush;

export const setNotificationSenderForTests = (
  sender: NotificationSender | null
): void => {
  notificationSender = sender ?? sendFirebasePush;
};

export type RegisterDeviceInput = {
  registrationId: string;
  kind: notificationsRepo.DeviceKind;
  platform: notificationsRepo.DevicePlatform;
  localTodoCards?: boolean;
  /** Registration this device used before (FID/token rotation); see upsertUserDevice. */
  previousRegistrationId?: string | null;
};

/** Create or refresh the caller's device registration (bumps last_seen_at). */
export const registerDevice = async (
  userId: string,
  input: RegisterDeviceInput
): Promise<notificationsRepo.UserDeviceRow> => {
  const registrationId = input.registrationId.trim();
  if (registrationId.length === 0) {
    throw new NotificationServiceError("bad_input");
  }
  const exists = await notificationsRepo.activeUserExists(userId);
  if (!exists) throw new NotificationServiceError("not_found");
  return notificationsRepo.upsertUserDevice(userId, {
    ...input,
    registrationId,
  });
};

/** Remove one of the caller's own registrations (logout). Idempotent. */
export const unregisterDevice = async (
  userId: string,
  registrationId: string
): Promise<number> => {
  const trimmed = registrationId.trim();
  if (trimmed.length === 0) throw new NotificationServiceError("bad_input");
  return notificationsRepo.deleteUserDevice(userId, trimmed);
};

/** Legacy `register-token` endpoint: a bare FCM registration token. */
export const registerToken = async (
  userId: string,
  token: string
): Promise<notificationsRepo.UserDeviceRow> =>
  registerDevice(userId, {
    registrationId: token,
    kind: "token",
    platform: "android",
  });

const sendToUser = async (input: {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  targetDeviceId?: string | null;
  channelId?: string;
  tag?: string;
  ttlMs?: number;
  localTodoCard?: boolean;
}): Promise<PushResult & { deviceCount: number }> => {
  const allDevices = await notificationsRepo.listDevicesByUser(input.userId);
  // A message aimed at one device NEVER falls back to the user's other devices:
  // if that row is gone, nothing is sent.
  const devices = input.targetDeviceId
    ? allDevices.filter((device) => device.id === input.targetDeviceId)
    : allDevices;
  if (devices.length === 0) {
    return {
      successCount: 0,
      failureCount: 0,
      invalidDeviceIds: [],
      deviceCount: 0,
    };
  }

  const result = await notificationSender({
    devices: devices.map((device) => ({
      id: device.id,
      registrationId: device.registration_id,
      kind: device.kind,
      ...(input.localTodoCard && device.local_todo_cards ? { localTodoCards: true } : {}),
    })),
    title: input.title,
    body: input.body,
    // The tag also travels in `data` so the app can give its own foreground notification the same
    // tag (FCM only shows a notification by itself while the app is in the background).
    data: input.tag ? { ...input.data, tag: input.tag } : input.data,
    channelId: input.channelId,
    tag: input.tag,
    ttlMs: input.ttlMs,
    ...(input.localTodoCard ? { todoCardUserId: input.userId } : {}),
  });

  if (result.invalidDeviceIds.length > 0) {
    await notificationsRepo.deleteDevicesByIds(result.invalidDeviceIds);
  }

  return { ...result, deviceCount: devices.length };
};

export type NotifyUserInput = {
  title: string;
  body: string;
  /** Every value must be a string (FCM data payload); `type` and `id` are required. */
  data: { type: string; id: string } & Record<string, string>;
};

/** Per-message delivery options. */
export type NotifyOptions = {
  /** Send ONLY to this user_devices.id. Omitted/null = every device of the user. */
  targetDeviceId?: string | null;
  /** Android notification channel (defaults to the app's general channel). */
  channelId?: string;
  /**
   * Replace-in-tray key: a notification with the same tag already shown on the device is replaced
   * instead of stacked. Also added to `data.tag` (overriding any `data.tag` the caller passed).
   */
  tag?: string;
  /** FCM lifespan in milliseconds. */
  ttlMs?: number;
  /** Let opted-in clients render this Todo card with their Android actions. */
  localTodoCard?: boolean;
};

export type NotifyUserResult = {
  devices: number;
  sent: number;
  failed: number;
  /** Registrations FCM reported dead and that were deleted. */
  removed: number;
  /** Set when nothing could be attempted (bad input, DB/SDK failure). */
  error?: string;
};

/**
 * Push a notification to every device of `userId`.
 * Never throws: a failure here must not break the caller's own request. Use
 * `await` when you need the summary (scripts, tests) or call
 * `notifyUserInBackground` to fire and forget.
 */
export const notifyUser = async (
  userId: string,
  input: NotifyUserInput,
  options: NotifyOptions = {}
): Promise<NotifyUserResult> => {
  try {
    const { type, id } = input.data ?? {};
    if (!type || !id) {
      throw new NotificationServiceError("bad_input");
    }
    const result = await sendToUser({ userId, ...input, ...options });
    return {
      devices: result.deviceCount,
      sent: result.successCount,
      failed: result.failureCount,
      removed: result.invalidDeviceIds.length,
    };
  } catch (error) {
    pushLogger.error(
      {
        userId,
        errorName: error instanceof Error ? error.name : "unknown",
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      "notifyUser failed"
    );
    return {
      devices: 0,
      sent: 0,
      failed: 0,
      removed: 0,
      error: error instanceof Error ? error.message : "unknown",
    };
  }
};

export type DismissInput = {
  /** Tag of the notification(s) to remove from the tray (the same `tag` they were sent with). */
  tag: string;
  /** What the notification was about (todo id): context for the app, not used to find the card. */
  id: string;
};

/**
 * Ask every device of `userId` to remove the notification carrying `input.tag` from its tray.
 *
 * The server cannot delete a notification that is already on a phone, so this sends a DATA-ONLY
 * message (`type: "dismiss"`); the app's background handler cancels the notification by tag.
 * `before` is the moment of the decision: an app that can read when a notification was posted should
 * only remove the ones posted before it. The message is short-lived (`DISMISS.ttlMs`, or the caller's
 * shorter `options.ttlMs`) so a late delivery cannot remove a newer notification that reuses the tag.
 *
 * Never throws (best effort). With `NOTIFY_DRY_RUN` it only logs, like the tick.
 */
export const dismissNotification = async (
  userId: string,
  input: DismissInput,
  now: Date = new Date(),
  options: { ttlMs?: number } = {}
): Promise<NotifyUserResult> => {
  try {
    const devices = await notificationsRepo.listDevicesByUser(userId);
    if (devices.length === 0) return { devices: 0, sent: 0, failed: 0, removed: 0 };
    if (env.NOTIFY_DRY_RUN) {
      pushLogger.info({ devices: devices.length }, "dismiss push skipped (NOTIFY_DRY_RUN)");
      return { devices: devices.length, sent: 0, failed: 0, removed: 0 };
    }

    const result = await sendFirebaseData({
      devices: devices.map((device) => ({
        id: device.id,
        registrationId: device.registration_id,
        kind: device.kind,
      })),
      data: {
        type: DISMISS_DATA_TYPE,
        id: input.id,
        tag: input.tag,
        before: now.toISOString(),
      },
      ttlMs: options.ttlMs ?? DISMISS.ttlMs,
    });
    if (result.invalidDeviceIds.length > 0) {
      await notificationsRepo.deleteDevicesByIds(result.invalidDeviceIds);
    }
    return {
      devices: devices.length,
      sent: result.successCount,
      failed: result.failureCount,
      removed: result.invalidDeviceIds.length,
    };
  } catch (error) {
    pushLogger.error(
      {
        userId,
        errorName: error instanceof Error ? error.name : "unknown",
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      "dismissNotification failed"
    );
    return {
      devices: 0,
      sent: 0,
      failed: 0,
      removed: 0,
      error: error instanceof Error ? error.message : "unknown",
    };
  }
};

/** Fire-and-forget variant of `notifyUser` for use inside request handlers. */
export const notifyUserInBackground = (
  userId: string,
  input: NotifyUserInput,
  options: NotifyOptions = {}
): void => {
  void notifyUser(userId, input, options);
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STALE_DEVICE_DAYS = 30;

/**
 * Delete (or, with dryRun, only count) device registrations whose app has not
 * checked in via POST /devices for more than `days` days. Not scheduled
 * automatically; run `npm run devices:cleanup` by hand.
 */
export const cleanupStaleDevices = async (
  days: number = DEFAULT_STALE_DEVICE_DAYS,
  options: { dryRun?: boolean; now?: Date } = {}
): Promise<{ cutoff: string; count: number; dryRun: boolean }> => {
  if (!Number.isFinite(days) || days <= 0) {
    throw new NotificationServiceError("bad_input");
  }
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  const dryRun = options.dryRun ?? false;
  const count = dryRun
    ? await notificationsRepo.countStaleDevices(cutoff)
    : await notificationsRepo.deleteStaleDevices(cutoff);
  return { cutoff, count, dryRun };
};
