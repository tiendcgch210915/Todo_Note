import * as habitsRepo from "../repositories/habits.js";
import * as todosRepo from "../repositories/todos.js";
import * as usersRepo from "../repositories/users.js";
import { effectiveTimeZone, localDateOf } from "../utils/time.js";
import { isDoneOn } from "./checklist-occurrence-done.js";

/**
 * Một todo gắn habit vừa hoàn thành → ghi log tự động cho ngày của todo (xong hết todo của ngày
 * đúng hạn thì tick, chưa thì giữ chỗ bằng 0).
 *
 * Tự động không bao giờ sửa trạng thái người dùng đã đặt cho ngày đó (đánh dấu bỏ lỡ trước, tick
 * tay): `upsertAutoLog` bỏ qua dòng ấy và trả về nguyên bản; chỉ người dùng đổi được. Trả về log
 * hiện có của ngày đó, dù có được ghi hay không.
 */
export const autoLogHabitForCompletedTodo = async (
  userId: string,
  todo: todosRepo.TodoRow
): Promise<habitsRepo.HabitLogRow | null> => {
  if (todo.status !== "done" || !todo.habit_id) {
    return null;
  }

  const habit = await habitsRepo.getHabitById(todo.habit_id, userId);
  if (!habit || habit.is_archived) return null;

  const day = await todosRepo.getHabitTodoDay(userId, todo.id, todo.habit_id);
  if (!day) return null;
  const { date, todos } = day;

  const user = await usersRepo.getUserById(userId);
  const zone = effectiveTimeZone(user?.timezone);
  let completed = todos.every(({ status, completed_at }) => {
    if (status !== "done" || !completed_at) return false;
    const at = new Date(completed_at);
    return !Number.isNaN(at.getTime()) && localDateOf(at, zone) <= date;
  });
  if (!completed && habit.checklist_template_id) {
    completed = await isDoneOn(
      userId,
      habit.checklist_template_id,
      date,
      zone
    );
  }
  const { log, written } = await habitsRepo.upsertAutoLog(
    todo.habit_id,
    date,
    completed
  );
  if (written) await habitsRepo.recomputeStreaks(todo.habit_id);
  return log;
};
