/**
 * Hai đường xử lý, dùng chung một bộ quy tắc an toàn:
 *
 *  - `runDispatch` (ĐƯỜNG NHANH): chỉ lấy job pending đã đến hạn -> kiểm tra trễ -> giành quyền
 *    nguyên tử -> kiểm tra lại điều kiện -> gửi -> ghi kết quả. Nhẹ, chạy mỗi vài giây.
 *  - `runMaintenance` (PLANNER + DỌN DẸP): trả job kẹt về hàng đợi, tạo tổng kết hôm nay/ngày mai,
 *    vá nhắc giờ còn thiếu, đánh `missed` hàng loạt, xóa job cũ. Chạy mỗi 60 giây.
 *  - `runTick` = maintenance rồi dispatch. Đây là thứ POST /internal/notifications/tick gọi,
 *    nên endpoint vẫn làm đủ cả hai việc (dự phòng + catch-up khi instance vừa thức dậy).
 *
 * Nhiều lần chạy song song (nhiều tiến trình, tick ngoài + vòng trong) vẫn an toàn vì mỗi job
 * chỉ một bên giành được.
 */
import {
  CHANNEL_ID,
  DATA_TYPE,
  DISPATCH,
  JOB_RETENTION_MS,
  LATENESS_MS,
  NOTIFICATION_KINDS,
  OVERDUE_DIGEST,
  TTL_MS,
  isDigestKind,
  notificationTag,
  type NotificationJobKind,
} from "../config/notification-policy.js";
import * as dashboardRepo from "../repositories/dashboard.js";
import * as jobsRepo from "../repositories/notification-jobs.js";
import * as settingsRepo from "../repositories/notification-settings.js";
import * as sourcesRepo from "../repositories/notification-sources.js";
import * as devicesRepo from "../repositories/notifications.js";
import * as timersRepo from "../repositories/todo-timers.js";
import * as todosRepo from "../repositories/todos.js";
import { addDays, localDateOf, localDateTimeToUtc } from "../utils/time.js";
import { isPushConfigured, pushLogger, type PushLogger } from "./firebase.js";
import { checkDueForSend } from "./checklist-due.js";
import { todoCardKey, todoTag } from "./notification-cards.js";
import { backfillChecklistRunNudges, findRunNudge } from "./checklist-run-nudges.js";
import { expireChecklistSchedules } from "./checklist-schedule-expiry.js";
import {
  buildChecklistCarryover,
  buildChecklistDue,
  buildChecklistRunning,
  buildHabitsDigest,
  buildMorningDigest,
  buildOverdueEveningDigest,
  buildOverdueMorningDigest,
  buildReviewDigest,
  buildTimerEnd,
  buildTodoOverdue,
  buildTodoReminder,
  buildTodosDigest,
  type DigestStats,
  type NotificationText,
} from "./notification-content.js";
import {
  backfillTodoReminders,
  planAllUsers,
} from "./notification-planner.js";
import { isDigestEnabled, resolveSettings } from "./notification-schedule.js";
import { notifyUser } from "./notifications.js";
import { isBusyWithAnotherTodo, reconcileAllReminderQueues } from "./reminder-queue.js";
import {
  isImportantAndUrgent,
  repeatIndexOf,
  scheduleReminderRepeats,
} from "./reminder-repeat.js";
import {
  backfillTodoOverdue,
  isOverdueSlot,
  todoOverdueIntervalMs,
} from "./overdue-nudges.js";

export type TickOptions = {
  now?: Date;
  /** true = chỉ ghi log, không gọi FCM (job vẫn được đánh `sent`). */
  dryRun?: boolean;
  maxJobs?: number;
  logger?: PushLogger;
};

/** Chỉ có số đếm: không chứa dữ liệu cá nhân. */
export type TickSummary = {
  dry_run: boolean;
  /** true = FCM chưa cấu hình nên không động vào job nào. */
  push_disabled: boolean;
  planned: number;
  backfilled: number;
  /** Mốc nhắc lặp vừa vá: todo_overdue cho todo chưa có dòng nào, checklist_running cho run đang chạy. */
  overdue_backfilled: number;
  /** Lịch checklist vừa bị xóa vì đã qua ngày kết thúc. */
  schedules_expired: number;
  recovered: number;
  stuck_failed: number;
  missed: number;
  purged: number;
  claimed: number;
  lost_claims: number;
  sent: number;
  cancelled: number;
  retried: number;
  failed: number;
};

type Outcome = "sent" | "cancelled" | "retried" | "failed";

type Prepared =
  | { cancel: true }
  | {
      cancel?: false;
      text: NotificationText;
      /** data.id */
      id: string;
      /** data.date */
      date: string;
      /** Thẻ thay-thế-trong-khay (xem `notificationTag`): thông báo cùng thẻ chỉ còn bản mới nhất. */
      tag: string;
      /**
       * Khóa lịch (ngày + giờ hẹn) của todo lúc gửi, ghi vào job để sau này gỡ thông báo nếu lịch đổi
       * (xem `todoCardKey`). Chỉ nhắc đúng giờ và nhắc lặp có.
       */
      cardKey?: string;
      /** Khóa data bổ sung (giá trị là chuỗi); không ghi đè được `type`/`id`/`date`. */
      data?: Record<string, string>;
      /** Chạy sau khi gửi thành công. */
      afterSent?: () => Promise<void>;
    };

const CANCEL: Prepared = { cancel: true };

/** Tổng kết gắn với một ngày (data.id = data.date = ngày) và dùng thẻ chung của nhóm tổng kết. */
const digestPrepared = (
  kind: NotificationJobKind,
  text: NotificationText,
  date: string
): Prepared => ({ text, id: date, date, tag: notificationTag(kind, date) });

const isLive = (status: string): boolean =>
  status === "open" || status === "in_progress";

const digestStats = async (
  userId: string,
  localDate: string
): Promise<DigestStats> => {
  const [todos, habits] = await Promise.all([
    dashboardRepo.listDayTopLevelStats(userId, localDate),
    dashboardRepo.countDayHabits(userId, localDate),
  ]);
  return {
    totalTodos: todos.length,
    doneTodos: todos.filter((todo) => todo.status === "done").length,
    habitsTotal: habits.total,
    habitsDone: habits.completed,
  };
};

/**
 * Kiểm tra lại điều kiện NGAY TRƯỚC KHI gửi và dựng nội dung từ dữ liệu hiện tại.
 * Không khớp -> hủy, không gửi.
 */
const prepare = async (job: jobsRepo.JobRow, now: Date): Promise<Prepared> => {
  const ctx = await settingsRepo.getUserContext(job.user_id);
  if (!ctx || !ctx.active) return CANCEL;
  const settings = resolveSettings(ctx);
  const runAtMs = Date.parse(job.run_at);
  const date = job.local_date ?? localDateOf(new Date(runAtMs), settings.timezone);

  // Người dùng đã tắt nhóm tổng kết này (có thể sau khi job được tạo): không gửi.
  if (isDigestKind(job.kind) && !isDigestEnabled(job.kind, settings)) return CANCEL;

  switch (job.kind) {
    case "todo_reminder": {
      if (!job.ref_id) return CANCEL;
      const todo = await todosRepo.getTodoByIdScoped(job.ref_id, job.user_id);
      if (
        !todo ||
        !isLive(todo.status) ||
        todo.parent_id !== null ||
        !todo.time ||
        !todo.scheduled_date
      ) {
        return CANCEL;
      }
      // `run_at` là giờ GỬI (có thể muộn hơn giờ hẹn vì đếm ngược của todo khác hoặc nhắc cùng giờ đi trước,
      // xem services/reminder-queue.ts) nên chỉ cần không SỚM hơn giờ hẹn. Giờ hẹn bị dời về sau khi job được
      // tạo -> job này lỗi thời. (Giờ hẹn bị dời về trước thì hàng đợi đã dời job theo ngay khi todo đổi.)
      const expected = localDateTimeToUtc(
        todo.scheduled_date,
        todo.time,
        settings.timezone
      );
      if (runAtMs < expected.getTime()) return CANCEL;
      // Đã bấm giờ (đang chạy, tạm dừng hay hết giờ) từ trước giờ hẹn tức là đã bắt đầu làm: không nhắc "đến giờ" nữa,
      // như nhắc lại và nhắc lặp. Hủy Ở ĐÂY lúc gửi chứ không hủy job khi bắt đầu, để dừng hẳn đồng hồ (idle) trước giờ
      // hẹn thì nhắc vẫn đến. Lưu ý: đồng hồ `finished`/`paused` còn sót (chưa `stop`) cũng tính là đã bắt đầu.
      const timer = await timersRepo.getTimer(todo.id);
      if (timer && timer.user_id === job.user_id && timersRepo.isTimerStarted(timer.status)) {
        return CANCEL;
      }
      return {
        text: buildTodoReminder(todo.title, todo.is_important, todo.is_urgent),
        id: todo.id,
        date,
        tag: todoTag(job.kind, todo),
        cardKey: todoCardKey(todo) ?? undefined,
        // Nhắc đúng giờ đã đi thì mới hẹn nhắc lại một lần (+5 phút, chỉ todo quan trọng và khẩn cấp);
        // xem services/reminder-repeat.ts.
        afterSent: () => scheduleReminderRepeats(job.user_id, todo, expected, now),
      };
    }

    case "todo_reminder_repeat": {
      if (!job.ref_id || !job.local_date) return CANCEL;
      const todo = await todosRepo.getTodoByIdScoped(job.ref_id, job.user_id);
      // `open` = chưa bắt đầu: `in_progress` (đã bắt đầu), xong, cất hay xóa đều không nhắc nữa. Đổi sang
      // nhóm khác sau khi job được tạo thì cũng bỏ: chỉ todo quan trọng và khẩn cấp được nhắc lại.
      if (
        !todo ||
        !isImportantAndUrgent(todo) ||
        todo.status !== "open" ||
        todo.parent_id !== null ||
        !todo.time ||
        todo.scheduled_date !== job.local_date
      ) {
        return CANCEL;
      }
      // Giờ hẹn đã bị sửa sau khi job được tạo -> mốc này không còn là mốc nhắc lại của giờ hẹn hiện tại.
      const scheduledAt = localDateTimeToUtc(todo.scheduled_date, todo.time, settings.timezone);
      const repeat = repeatIndexOf(scheduledAt, new Date(runAtMs));
      if (repeat === null) return CANCEL;
      // Đã bấm giờ (đang chạy, tạm dừng hay hết giờ) tức là đã bắt đầu làm: không nhắc nữa.
      const timer = await timersRepo.getTimer(todo.id);
      if (timer && timer.user_id === job.user_id && timersRepo.isTimerStarted(timer.status)) {
        return CANCEL;
      }
      // Người dùng đang đếm ngược một todo khác: không làm phiền, và nhắc lại này (trễ quá 2 phút thì bỏ) không
      // còn ý nghĩa nếu để dành sau đó.
      if (await isBusyWithAnotherTodo(job.user_id, todo.id, now)) return CANCEL;
      return {
        // Cùng nội dung và thẻ với nhắc đúng giờ: thẻ trên khay được thay bằng bản này và kêu lại.
        text: buildTodoReminder(todo.title, todo.is_important, todo.is_urgent),
        id: todo.id,
        date: job.local_date,
        tag: todoTag(job.kind, todo),
        data: { repeat: String(repeat) },
      };
    }

    case "todo_timer_end": {
      if (!job.ref_id || !job.target_device_id) return CANCEL;
      const todo = await todosRepo.getTodoByIdScoped(job.ref_id, job.user_id);
      if (!todo || !isLive(todo.status)) return CANCEL;
      const timer = await timersRepo.getTimer(job.ref_id);
      if (
        !timer ||
        timer.user_id !== job.user_id ||
        timer.status !== "running" ||
        !timer.ends_at ||
        Date.parse(timer.ends_at) !== runAtMs
      ) {
        return CANCEL;
      }
      // Thiết bị đích đã bị xóa (đăng xuất/dọn) -> hủy, KHÔNG gửi sang máy khác.
      const device = await devicesRepo.getUserDevice(
        job.user_id,
        job.target_device_id
      );
      if (!device) return CANCEL;
      const endsAt = timer.ends_at;
      return {
        text: buildTimerEnd(todo.title, timer.estimated_seconds),
        id: todo.id,
        date,
        tag: todoTag(job.kind, todo),
        afterSent: () => timersRepo.markTimerFinished(todo.id, endsAt),
      };
    }

    case "checklist_30m":
      // Loại CŨ (một nhắc sau 30 phút), đã thay bằng checklist_running: không gửi nữa.
      return CANCEL;

    case "checklist_running": {
      if (!job.ref_id) return CANCEL;
      const run = await sourcesRepo.getChecklistRunInfo(job.user_id, job.ref_id);
      if (!run || run.status !== "in_progress") return CANCEL;
      const startedAt = new Date(Date.parse(run.started_at));
      if (Number.isNaN(startedAt.getTime())) return CANCEL;
      // Giờ bắt đầu hoặc múi giờ đã đổi sau khi job được tạo -> mốc này không còn là mốc của run.
      const nudge = findRunNudge(startedAt, new Date(runAtMs), settings.timezone);
      if (!nudge) return CANCEL;
      // Tiêu đề thông báo là tiêu đề của chính checklist (mẫu), không phải tên đặt cho lần chạy.
      const title = run.template_title ?? run.name ?? "";
      const text =
        nudge.kind === "hourly"
          ? buildChecklistRunning(title, run.pending_steps, nudge.hours)
          : buildChecklistCarryover(title, run.pending_steps);
      // Thẻ theo CHECKLIST (không theo run): nhắc "đã làm 2 giờ" thay luôn thông báo "đến giờ" của nó.
      return text
        ? { text, id: run.id, date, tag: notificationTag(job.kind, run.template_id) }
        : CANCEL;
    }

    case "checklist_due": {
      if (!job.ref_id || !job.local_date) return CANCEL;
      // Checklist còn, lịch bật và còn hiệu lực cho đúng ngày, giờ khớp run_at, chưa có run xong.
      const due = await checkDueForSend(
        job.user_id,
        job.ref_id,
        job.local_date,
        settings.timezone,
        job.run_at
      );
      if (!due) return CANCEL;
      return {
        text: buildChecklistDue(due.template.title, due.stepCount),
        id: due.template.id,
        date: job.local_date,
        tag: notificationTag(job.kind, due.template.id),
      };
    }

    case "todo_overdue": {
      if (!job.ref_id || !job.local_date) return CANCEL;
      const todo = await todosRepo.getTodoByIdScoped(job.ref_id, job.user_id);
      if (!todo || todo.scheduled_date !== job.local_date) return CANCEL;
      // Còn làm dở và vẫn thuộc diện nhắc lặp; nhịp nhắc là nhịp HIỆN TẠI của nhóm todo (đổi nhóm
      // quan trọng/khẩn cấp sau khi job được tạo thì mốc không còn khớp nhịp mới là bỏ).
      const intervalMs = todoOverdueIntervalMs(todo);
      if (intervalMs === null || !todo.time) return CANCEL;
      // Giờ hẹn đã bị sửa sau khi job được tạo -> mốc này không còn là mốc của giờ hẹn hiện tại.
      const scheduledAt = localDateTimeToUtc(todo.scheduled_date, todo.time, settings.timezone);
      if (!isOverdueSlot(scheduledAt, new Date(runAtMs), job.local_date, settings.timezone, intervalMs)) {
        return CANCEL;
      }
      // Đã bắt đầu làm todo này (đồng hồ đang chạy, tạm dừng hoặc đã hết giờ mà chưa xong) thì không
      // phải "bỏ lỡ" nữa: không nhắc lặp thêm. Dừng hẳn đồng hồ (idle) thì các mốc sau được xét lại.
      const timer = await timersRepo.getTimer(todo.id);
      if (timer && timer.user_id === job.user_id && timersRepo.isTimerStarted(timer.status)) {
        return CANCEL;
      }
      // Người dùng đang đếm ngược một todo khác: bỏ mốc này (mốc kế tiếp, 1-2 giờ sau, được xét lại như thường).
      if (await isBusyWithAnotherTodo(job.user_id, todo.id, now)) return CANCEL;
      // Thông báo cũ của todo bị thay nên bản này phải tự nói được "đã trễ bao lâu".
      const lateMinutes = Math.round((runAtMs - scheduledAt.getTime()) / 60_000);
      return {
        text: buildTodoOverdue(todo.title, todo.time, lateMinutes),
        id: todo.id,
        date: job.local_date,
        tag: todoTag(job.kind, todo),
        cardKey: todoCardKey(todo) ?? undefined,
      };
    }

    case "checklist_overdue":
      // Loại CŨ (nhắc lặp giờ hẹn + 2h, +4h... của checklist): checklist chỉ còn nhắc MỘT lần đúng
      // giờ hẹn (checklist_due), nên dòng cũ nào còn sót cũng không được gửi.
      return CANCEL;

    case "digest_morning": {
      const stats = await digestStats(job.user_id, date);
      return digestPrepared(job.kind, buildMorningDigest(stats, date), date);
    }

    case "digest_todos": {
      const text = buildTodosDigest(await digestStats(job.user_id, date));
      return text ? digestPrepared(job.kind, text, date) : CANCEL;
    }

    case "digest_habits": {
      const text = buildHabitsDigest(await digestStats(job.user_id, date));
      return text ? digestPrepared(job.kind, text, date) : CANCEL;
    }

    case "digest_overdue_evening": {
      // Đếm lại lúc gửi: chỉ todo của HÔM NAY có giờ hẹn đã qua mà chưa xong. Không có thì không gửi.
      const count = await sourcesRepo.countOverdueImportantTodos(
        job.user_id,
        date,
        OVERDUE_DIGEST.eveningTime
      );
      const text = buildOverdueEveningDigest(count);
      return text ? digestPrepared(job.kind, text, date) : CANCEL;
    }

    case "digest_overdue_morning": {
      // Sáng nay đếm todo của HÔM QUA vẫn chưa xong (mọi giờ hẹn đều đã qua).
      const count = await sourcesRepo.countOverdueImportantTodos(
        job.user_id,
        addDays(date, -1),
        null
      );
      const text = buildOverdueMorningDigest(count);
      return text ? digestPrepared(job.kind, text, date) : CANCEL;
    }

    case "digest_review": {
      // Luôn gửi: đây là lời nhắc rà soát + lên kế hoạch, kể cả khi hôm nay trống.
      const stats = await digestStats(job.user_id, date);
      return digestPrepared(job.kind, buildReviewDigest(stats), date);
    }
  }
};

/** Kết thúc một lần thử thất bại tạm thời: thử lại nếu còn lượt, hết lượt thì `failed`. */
const settleTransientFailure = async (
  job: jobsRepo.JobRow,
  attempts: number
): Promise<Outcome> => {
  if (attempts >= DISPATCH.maxAttempts) {
    await jobsRepo.markTerminal(job.id, job.run_at, "failed");
    return "failed";
  }
  await jobsRepo.releaseForRetry(job.id, job.run_at);
  return "retried";
};

/**
 * Một dòng log có cấu trúc cho MỖI job đã gửi, dùng để đo độ trễ thật:
 *  - claim_delay_ms = locked_at - run_at  (thời gian job chờ tới lượt vòng lặp)
 *  - fcm_ms         = thời gian gọi FCM    (null khi chạy thử NOTIFY_DRY_RUN)
 *  - lag_ms         = sent_at - run_at     (độ trễ tổng so với giờ hẹn)
 * Chỉ có id job, loại và số liệu thời gian: không tên todo, không registrationId, không user_id.
 */
const logSent = (
  logger: PushLogger,
  job: jobsRepo.JobRow,
  sentAt: string,
  fcmMs: number | null
): void => {
  const runAtMs = Date.parse(job.run_at);
  logger.info(
    {
      job_id: job.id,
      kind: job.kind,
      run_at: job.run_at,
      locked_at: job.locked_at,
      sent_at: sentAt,
      fcm_ms: fcmMs,
      lag_ms: Date.parse(sentAt) - runAtMs,
      claim_delay_ms: job.locked_at ? Date.parse(job.locked_at) - runAtMs : null,
      attempts: job.attempts,
      ...(fcmMs === null ? { dry_run: true } : {}),
    },
    "notification sent"
  );
};

/** Tên và thông điệp lỗi để log: thông điệp của lỗi DB không chứa dữ liệu người dùng. */
const errorFields = (error: unknown) => ({
  errorName: error instanceof Error ? error.name : "unknown",
  errorMessage: error instanceof Error ? error.message : String(error),
});

/**
 * Ghi kết quả của một job mà tin đã được GỬI. Mọi lỗi ở đây chỉ được log, KHÔNG được ném ra: ném ra
 * sẽ bị coi là "gửi lỗi tạm" và job được gửi lại 2 phút sau (tối đa 3 lần), tức người dùng nhận cùng một
 * thông báo nhiều lần dù lần đầu đã tới nơi.
 *  - ghi `sent` kèm khóa lịch lỗi (ví dụ cột `card_key` chưa có vì chưa áp migration 0026) thì ghi lại
 *    bản tối thiểu không có khóa lịch; chỉ mất việc gỡ thông báo cũ khi đổi giờ;
 *  - `afterSent` lỗi (ví dụ chưa áp migration 0027 nên chưa tạo được nhắc lại) thì bỏ qua phần đó.
 */
const settleDelivered = async (
  claimed: jobsRepo.JobRow,
  prepared: Extract<Prepared, { cancel?: false }>,
  fcmMs: number,
  logger: PushLogger
): Promise<void> => {
  const sentAt = new Date().toISOString();
  // Chỉ lần gửi thật mới ghi khóa lịch: chạy thử (NOTIFY_DRY_RUN) không để lại thông báo nào trên máy.
  try {
    await jobsRepo.markSent(claimed.id, claimed.run_at, sentAt, prepared.cardKey ?? null);
  } catch (error) {
    logger.error(
      { jobId: claimed.id, kind: claimed.kind, ...errorFields(error) },
      "marking a delivered notification as sent failed; retrying without the card key"
    );
    try {
      await jobsRepo.markSent(claimed.id, claimed.run_at, sentAt, null);
    } catch (fallbackError) {
      logger.error(
        { jobId: claimed.id, kind: claimed.kind, ...errorFields(fallbackError) },
        "could not mark a delivered notification as sent; it will not be retried"
      );
    }
  }
  logSent(logger, claimed, sentAt, fcmMs);
  try {
    await prepared.afterSent?.();
  } catch (error) {
    logger.error(
      { jobId: claimed.id, kind: claimed.kind, ...errorFields(error) },
      "after-send step failed"
    );
  }
};

const processClaimed = async (
  claimed: jobsRepo.JobRow,
  options: { dryRun: boolean; logger: PushLogger; now?: Date }
): Promise<Outcome> => {
  // `claimed` đã ở trạng thái processing (attempts đã được tăng khi giành quyền).
  const attempts = claimed.attempts;
  try {
    const prepared = await prepare(claimed, options.now ?? new Date());
    if (prepared.cancel) {
      await jobsRepo.markTerminal(claimed.id, claimed.run_at, "cancelled");
      return "cancelled";
    }

    if (options.dryRun) {
      const sentAt = new Date().toISOString();
      await jobsRepo.markSent(claimed.id, claimed.run_at, sentAt);
      logSent(options.logger, claimed, sentAt, null);
      await prepared.afterSent?.();
      return "sent";
    }

    const fcmStartedAt = performance.now();
    const type = DATA_TYPE[claimed.kind];
    const result = await notifyUser(
      claimed.user_id,
      {
        title: prepared.text.title,
        body: prepared.text.body,
        data: {
          ...prepared.data,
          type,
          id: prepared.id,
          date: prepared.date,
        },
      },
      {
        // Có đích thì CHỈ gửi thiết bị đó; không có cơ chế quay về gửi tất cả.
        targetDeviceId: claimed.target_device_id,
        channelId: CHANNEL_ID[claimed.kind],
        tag: prepared.tag,
        ttlMs: TTL_MS[claimed.kind],
        // Timer-end cards share the same tray card as reminders.
        localTodoCard: type === "todo" || type === "todo_timer_end",
      }
    );

    const fcmMs = Math.round(performance.now() - fcmStartedAt);
    if (result.sent > 0) {
      // Tin ĐÃ tới FCM: từ đây không được để lỗi nào dẫn tới gửi lại.
      await settleDelivered(claimed, prepared, fcmMs, options.logger);
      return "sent";
    }
    // notifyUser báo lỗi nội bộ bằng error (kèm devices = 0): đó là lỗi tạm, không phải "hết thiết bị".
    if (result.error) return settleTransientFailure(claimed, attempts);
    if (result.devices === 0 || result.removed >= result.devices) {
      // Không còn thiết bị nào để gửi (hoặc tất cả đều đã chết và bị xóa).
      await jobsRepo.markTerminal(claimed.id, claimed.run_at, "cancelled");
      return "cancelled";
    }
    return settleTransientFailure(claimed, attempts);
  } catch (error) {
    options.logger.error(
      { jobId: claimed.id, kind: claimed.kind, ...errorFields(error) },
      "notification job crashed"
    );
    try {
      return await settleTransientFailure(claimed, attempts);
    } catch {
      return "failed"; // sẽ được khôi phục bởi bước xử lý job kẹt ở lần tick sau
    }
  }
};

const emptySummary = (dryRun: boolean): TickSummary => ({
  dry_run: dryRun,
  push_disabled: false,
  planned: 0,
  backfilled: 0,
  overdue_backfilled: 0,
  schedules_expired: 0,
  recovered: 0,
  stuck_failed: 0,
  missed: 0,
  purged: 0,
  claimed: 0,
  lost_claims: 0,
  sent: 0,
  cancelled: 0,
  retried: 0,
  failed: 0,
});

/**
 * PLANNER + DỌN DẸP. Mọi bước idempotent; ghi nhiều nên KHÔNG chạy mỗi vài giây.
 */
const maintain = async (
  options: TickOptions,
  summary: TickSummary
): Promise<void> => {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const logger = options.logger ?? pushLogger;

  // Mỗi bước độc lập: một bước lỗi (ví dụ thiếu migration cho đúng loại job của nó) chỉ bị log, các bước
  // còn lại vẫn chạy. Nếu không, một bước hỏng mãi sẽ chặn cả việc đánh `missed` và dọn dẹp.
  const step = async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      logger.error({ step: name, ...errorFields(error) }, "notification maintenance step failed");
    }
  };

  // 0. Job kẹt ở processing (tiến trình chết giữa chừng).
  await step("recover_stuck", async () => {
    const stuck = await jobsRepo.recoverStuckJobs(
      new Date(nowMs - DISPATCH.stuckAfterMs).toISOString(),
      DISPATCH.maxAttempts
    );
    summary.recovered = stuck.requeued;
    summary.stuck_failed = stuck.failed;
  });

  // 1a. Lịch checklist đã qua ngày kết thúc bị xóa trước, để planner không lập job cho chúng.
  await step("expire_schedules", async () => {
    summary.schedules_expired = await expireChecklistSchedules(now);
  });

  // 1b. Lập lịch (idempotent): tổng kết hôm nay/ngày mai + vá nhắc giờ todo thiếu job.
  await step("plan_digests", async () => {
    summary.planned = await planAllUsers(now);
  });
  await step("backfill_reminders", async () => {
    summary.backfilled = await backfillTodoReminders(now);
  });
  // Xếp lại hàng đợi nhắc giờ SAU khi vá job thiếu: dữ liệu có trước tính năng và hook bị lỡ được kéo về đúng
  // (đếm ngược đang chạy, nhắc cùng giờ). Không đổi gì khi mọi thứ đã đúng.
  await step("reminder_queue", async () => {
    await reconcileAllReminderQueues(now);
  });
  await step("backfill_todo_overdue", async () => {
    summary.overdue_backfilled += await backfillTodoOverdue(now);
  });
  await step("backfill_checklist_running", async () => {
    summary.overdue_backfilled += await backfillChecklistRunNudges(now);
  });

  // 2. Chính sách trễ (quét hàng loạt): job pending chạy muộn quá ngưỡng thì bỏ, KHÔNG gửi.
  //    Đường nhanh cũng tự kiểm tra từng ứng viên nên không phụ thuộc bước này.
  await step("mark_missed", async () => {
    const cutoffs = Object.fromEntries(
      NOTIFICATION_KINDS.map((kind) => [
        kind,
        new Date(nowMs - LATENESS_MS[kind]).toISOString(),
      ])
    ) as Record<NotificationJobKind, string>;
    summary.missed += await jobsRepo.markMissed(cutoffs);
  });

  // Dọn job đã kết thúc từ lâu để bảng không phình mãi.
  await step("purge_finished", async () => {
    summary.purged = await jobsRepo.purgeFinishedJobs(
      new Date(nowMs - JOB_RETENTION_MS).toISOString()
    );
  });
};

/**
 * ĐƯỜNG NHANH. Chỉ một SELECT nhẹ (chỉ mục idx_notification_jobs_due) khi không có gì đến hạn;
 * không có câu lệnh ghi nào cho tới khi có job để giành quyền.
 */
const dispatchDue = async (
  options: TickOptions,
  summary: TickSummary
): Promise<void> => {
  const dryRun = options.dryRun ?? false;
  const logger = options.logger ?? pushLogger;

  // FCM chưa cấu hình: để nguyên job (ngưỡng trễ sẽ tự dọn) thay vì đốt hết lượt thử.
  if (!dryRun && !isPushConfigured()) {
    summary.push_disabled = true;
    return;
  }

  // Lấy ứng viên, rồi giành quyền từng job bằng một câu UPDATE nguyên tử.
  const selectedAt = options.now ?? new Date();
  const candidates = await jobsRepo.listDueCandidates(
    selectedAt.toISOString(),
    new Date(selectedAt.getTime() - DISPATCH.retrySpacingMs).toISOString(),
    DISPATCH.maxAttempts,
    Math.min(options.maxJobs ?? DISPATCH.batchSize, DISPATCH.batchSize)
  );

  const handle = async (candidate: jobsRepo.JobRow): Promise<void> => {
    // Giờ THẬT lúc giành quyền (locked_at), để log đo claim_delay_ms chính xác.
    const claimAt = options.now ?? new Date();

    // Chính sách trễ: quá ngưỡng thì đánh missed, KHÔNG gửi (ví dụ sau khi khởi động lại).
    if (claimAt.getTime() - Date.parse(candidate.run_at) > LATENESS_MS[candidate.kind]) {
      if (await jobsRepo.markPendingMissed(candidate.id)) summary.missed++;
      return;
    }

    if (!(await jobsRepo.claimJob(candidate.id, claimAt.toISOString()))) {
      summary.lost_claims++; // tick khác đã giành trước
      return;
    }
    summary.claimed++;
    // Đọc lại sau khi giành quyền: run_at/đích có thể vừa bị sửa.
    const claimed = await jobsRepo.getJobById(candidate.id);
    if (!claimed || claimed.status !== "processing") return;
    const outcome = await processClaimed(claimed, { dryRun, logger, now: options.now });
    summary[outcome]++;
  };

  // Xử lý có giới hạn song song.
  for (let i = 0; i < candidates.length; i += DISPATCH.concurrency) {
    await Promise.all(candidates.slice(i, i + DISPATCH.concurrency).map(handle));
  }
};

/** Đường nhanh: chỉ gửi job đến hạn. */
export const runDispatch = async (
  options: TickOptions = {}
): Promise<TickSummary> => {
  const summary = emptySummary(options.dryRun ?? false);
  await dispatchDue(options, summary);
  return summary;
};

/** Planner + dọn dẹp, không gửi gì. */
export const runMaintenance = async (
  options: TickOptions = {}
): Promise<TickSummary> => {
  const summary = emptySummary(options.dryRun ?? false);
  await maintain(options, summary);
  return summary;
};

/** Cả hai đường theo thứ tự cũ (maintenance rồi dispatch): hợp đồng của endpoint tick. */
export const runTick = async (
  options: TickOptions = {}
): Promise<TickSummary> => {
  const summary = emptySummary(options.dryRun ?? false);
  await maintain(options, summary);
  await dispatchDue(options, summary);
  return summary;
};
