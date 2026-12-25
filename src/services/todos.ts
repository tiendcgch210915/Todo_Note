import * as todosRepo from "../repositories/todos.js";
import * as tagsRepo from "../repositories/tags.js";
import { getUserById } from "../repositories/users.js";
import { newId } from "../utils/id.js";
import {
  firstRuleDateOnOrAfter,
  nextRecurrenceDateAfter,
  ruleAllowsDate,
  type RecurrenceRule,
} from "../utils/recurrence.js";
import {
  addDays, dayDiff, effectiveTimeZone, getLocalNowParts, HHMM_RE, localDateOf, localDateTimeToUtc,
} from "../utils/time.js";
import { autoLogHabitForCompletedTodo } from "./todo-habit-logs.js";
import {
  ensurePastTodoDayClosedForMutation,
  ensureTodoDayClosedForMutation,
  vietnamToday,
} from "./daily-todo-logs.js";
import * as notificationTriggers from "./notification-triggers.js";
import { pushLogger } from "./push-logger.js";
import type {
  CreateTodoInput,
  UpdateTodoInput,
  SplitTodoInput,
  SplitSubtaskInput,
  CompleteTodoInput,
  ToggleFrogInput,
  ClassifyEisenhowerInput,
  MoveToDayInput,
  AttachTagInput,
  ReplaceTodoTagsInput,
  ListTodosQueryInput,
} from "../schemas/api/todos.js";

export class ServiceError extends Error {
  constructor(
    public code:
      | "not_found"
      | "invalid_parent"
      | "invalid_trigger"
      | "invalid_habit"
      | "bad_input"
      | "time_scope_required"
      | "todo_completed"
      | "no_reminder"
      | "reminder_changed"
      | "cycle"
      | "duplicate"
      | "not_subtask"
      | "split_conflict"
  ) {
    super(code);
  }
}

export class TimeScopeRequired extends ServiceError {
  readonly prompt;

  constructor(today: boolean) {
    super("time_scope_required");
    this.prompt = {
      message: "Which reminders should use the new time?",
      options: [
        { value: "this", label: today ? "Today only" : "This occurrence only" },
        { value: "all", label: "All occurrences" },
      ],
    };
  }
}

/** Resolve the choice before writing any part of a REST edit or sync update. */
export const prepareSeriesTimeEdit = async (
  before: todosRepo.TodoRow,
  patch: Pick<UpdateTodoInput,
    "time" | "time_scope" | "scheduled_date" | "parent_id" | "recurrence_template_id" | "recurrence_type">
): Promise<todosRepo.SeriesTimeEdit | undefined> => {
  const scope = patch.time_scope;
  if (patch.time === undefined) {
    if (scope !== undefined) throw new ServiceError("bad_input");
    return;
  }
  // Clearing the date also removes its reminder. A non-recurring todo has one time.
  const seriesId = before.recurrence_template_id ?? before.id;
  const templateId = patch.recurrence_template_id === undefined
    ? before.recurrence_template_id : patch.recurrence_template_id;
  const rule = patch.recurrence_type === undefined ? before.recurrence_type : patch.recurrence_type;
  const sameSeries = (before.recurrence_type || before.recurrence_template_id) &&
    (rule || templateId) && templateId === before.recurrence_template_id;
  if (!sameSeries || before.parent_id !== null || patch.parent_id != null || patch.scheduled_date === null) {
    if (scope === "all") throw new ServiceError("bad_input");
    return;
  }
  if (!scope) {
    if (patch.time === before.time) return;
    const user = await getUserById(before.user_id);
    const today = localDateOf(new Date(), effectiveTimeZone(user?.timezone));
    throw new TimeScopeRequired((patch.scheduled_date ?? before.scheduled_date) === today);
  }
  if (scope === "all") {
    const dates = await todosRepo.listPastSeriesDatesForTimeEdit(before.user_id, seriesId, vietnamToday());
    for (const date of dates) await ensurePastTodoDayClosedForMutation(before.user_id, date);
  }
  return { scope, seriesId, time: patch.time };
};

const wrapRepo = (e: unknown): never => {
  if (e instanceof todosRepo.TodoRepoError) {
    throw new ServiceError(e.code);
  }
  throw e;
};

const hasOwn = <K extends PropertyKey>(
  obj: object,
  key: K
): obj is object & Record<K, unknown> =>
  Object.prototype.hasOwnProperty.call(obj, key);

// Quy tắc lặp nằm ở utils/recurrence.ts, dùng chung với lịch checklist.
const nextRecurrenceDate = (todo: todosRepo.TodoRow): string | null => {
  if (!todo.recurrence_type || !todo.scheduled_date) return null;
  return nextRecurrenceDateAfter(
    {
      type: todo.recurrence_type,
      interval: todo.recurrence_interval,
      daysOfWeek: todo.recurrence_days_of_week,
      endDate: todo.recurrence_end_date,
    },
    todo.scheduled_date
  );
};

// Serialises work per recurrence series inside this process, so two requests
// (double tap, retry) cannot both decide "the next occurrence does not exist".
// The INSERT in todosRepo.createNextRecurringTodo is the cross-process guard.
const seriesLocks = new Map<string, Promise<unknown>>();

const withSeriesLock = <T>(
  userId: string,
  seriesId: string,
  fn: () => Promise<T>
): Promise<T> => {
  const key = `${userId}:${seriesId}`;
  const run = (seriesLocks.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  seriesLocks.set(key, tail);
  void tail.then(() => {
    if (seriesLocks.get(key) === tail) seriesLocks.delete(key);
  });
  return run;
};

type NextSlot = {
  templateId: string;
  scheduledDate: string;
  /** Live occurrence already holding the slot, if any. */
  existing: todosRepo.TodoRow | null;
};

/**
 * The slot the next occurrence belongs in. A deleted single occurrence is a
 * recurrence exception, so its date is skipped instead of being recreated.
 */
const resolveNextSlot = async (
  userId: string,
  source: todosRepo.TodoRow
): Promise<NextSlot | null> => {
  const templateId = source.recurrence_template_id ?? source.id;
  if (!source.recurrence_type || !source.scheduled_date) return null;
  if (await todosRepo.hasRecurrenceStopAfter(source, templateId)) return null;
  let cursor = source;

  for (let skipped = 0; skipped < 1_000; skipped += 1) {
    const scheduledDate = nextRecurrenceDate(cursor);
    if (!scheduledDate) return null;

    const existing = await todosRepo.findRecurringOccurrenceByDate(
      userId,
      templateId,
      scheduledDate,
      true
    );
    if (!existing) return { templateId, scheduledDate, existing: null };
    if (existing.deleted_at === null) {
      return { templateId, scheduledDate, existing };
    }
    cursor = { ...cursor, scheduled_date: scheduledDate };
  }

  return null;
};

const createNextRecurringTodo = async (
  userId: string,
  source: todosRepo.TodoRow
): Promise<todosRepo.TodoRow | null> => {
  const slot = await resolveNextSlot(userId, source);
  if (!slot) return null;
  const { templateId, scheduledDate, existing } = slot;

  let occurrence: todosRepo.TodoRow;
  if (existing) {
    // 1. Reuse the slot, activating a parked row or legacy projection in place.
    occurrence =
      existing.status === "archived" || existing.recurrence_type === null
        ? await todosRepo.activateRecurringOccurrence(existing, source, scheduledDate)
        : existing;
  } else if (source.scheduled_date) {
    const parked = await todosRepo.findParkedOccurrence(source, templateId);
    if (parked) {
      // 2. Parked for another date (the schedule moved since): reuse it.
      occurrence = await todosRepo.activateRecurringOccurrence(parked, source, scheduledDate);
    } else {
      // 3. The user already has a live next occurrence somewhere else
      //    (rescheduled by hand): do not add a second one.
      const open = await todosRepo.findOpenSuccessor(
        userId,
        templateId,
        source.scheduled_date
      );
      occurrence =
        open ??
        (await todosRepo.createNextRecurringTodo(
          source,
          scheduledDate,
          templateId
        ));
    }
  } else {
    return null;
  }

  await todosRepo.ensureRecurringSubtasksCopied(
    source.id,
    occurrence.id,
    userId
  );
  await notificationTriggers.onTodoChanged(userId, occurrence.id);
  return occurrence;
};

/**
 * Undoing a completion must not leave the occurrence it generated behind: it
 * would sit next to the reopened todo, and completing again after a reschedule
 * would add yet another one. Park it; completing again revives it.
 */
const parkGeneratedNextOccurrence = (
  userId: string,
  reopened: todosRepo.TodoRow
): Promise<void> =>
  withSeriesLock(
    userId,
    reopened.recurrence_template_id ?? reopened.id,
    async () => {
      const slot = await resolveNextSlot(userId, reopened);
      const next = slot?.existing;
      if (next?.recurrence_type && next.status === "open") {
        await todosRepo.parkRecurringOccurrence(next.id, userId);
        await notificationTriggers.onTodoChanged(userId, next.id);
      }
    }
  );

// ── Rule propagation ─────────────────────────────────────────────────────────
// Every occurrence carries its own copy of the series rule (the next one is built
// from the todo just completed). Editing the rule on the series root therefore
// has to be copied to the occurrences that already exist, or the list keeps
// showing the old rule and completing them keeps generating dates by it.

const RULE_KEYS = [
  "recurrence_type",
  "recurrence_interval",
  "recurrence_days_of_week",
  "recurrence_end_date",
] as const;

/** True when a REST patch / sync payload carries any of the four rule fields. */
export const touchesRecurrenceRule = (patch: object): boolean =>
  RULE_KEYS.some((key) => hasOwn(patch, key));

/** The root of a series: carries a rule, is top-level and points at no template. */
export const isSeriesRoot = (todo: todosRepo.TodoRow): boolean =>
  todo.recurrence_type !== null &&
  todo.recurrence_template_id === null &&
  todo.parent_id === null;

const ruleOf = (todo: todosRepo.TodoRow): RecurrenceRule => ({
  type: todo.recurrence_type,
  interval: todo.recurrence_interval,
  daysOfWeek: todo.recurrence_days_of_week,
  endDate: todo.recurrence_end_date,
});

const shiftIsoByDays = (iso: string, days: number): string =>
  new Date(Date.parse(iso) + days * 86_400_000).toISOString();

/**
 * Where an open occurrence should move when the rule no longer allows its date, or
 * null to leave it. Only today and later move: an overdue occurrence stays where it
 * is (moving it would rewrite a closed day), and a parked one is re-dated by the
 * completion that revives it. Dates already held by another row of the series, live
 * or deleted, are skipped, like the next-occurrence slot does.
 */
const reaimedDate = async (
  userId: string,
  seriesId: string,
  occurrence: todosRepo.TodoRow,
  rule: RecurrenceRule,
  today: string
): Promise<string | null> => {
  const date = occurrence.scheduled_date;
  if (occurrence.status === "archived" || !date || date < today) return null;
  if (ruleAllowsDate(rule, date)) return null;

  let from = addDays(date, 1);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = firstRuleDateOnOrAfter(rule, from);
    // Past the end date there is nowhere to go: keep the date rather than drop a task.
    if (!candidate) return null;
    const taken = await todosRepo.findRecurringOccurrenceByDate(
      userId,
      seriesId,
      candidate,
      true
    );
    if (!taken) return candidate;
    from = addDays(candidate, 1);
  }
  return null;
};

/**
 * Brings the unfinished occurrences of the series rooted at `rootId` in line with the
 * root's current rule: copies `recurrence_*` and moves an open occurrence whose date
 * the rule no longer allows to the first date it does. Idempotent (rows that already
 * match are untouched), so it is safe to run after every root write. Done occurrences
 * and the root's own date are left alone. Returns the ids it changed.
 */
export const propagateRecurrenceRule = (
  userId: string,
  rootId: string,
  now: Date = new Date()
): Promise<string[]> =>
  withSeriesLock(userId, rootId, async () => {
    const root = await todosRepo.getTodoByIdScoped(rootId, userId);
    if (!root || !isSeriesRoot(root)) return [];

    const rule = ruleOf(root);
    const today = vietnamToday(now);
    const changed: string[] = [];

    for (const occurrence of await todosRepo.listUnfinishedSeriesOccurrences(
      userId,
      rootId
    )) {
      const patch: todosRepo.UpdateTodoPatch = {};
      if (
        occurrence.recurrence_type !== root.recurrence_type ||
        occurrence.recurrence_interval !== root.recurrence_interval ||
        occurrence.recurrence_days_of_week !== root.recurrence_days_of_week ||
        occurrence.recurrence_end_date !== root.recurrence_end_date
      ) {
        patch.recurrence_type = root.recurrence_type;
        patch.recurrence_interval = root.recurrence_interval;
        patch.recurrence_days_of_week = root.recurrence_days_of_week;
        patch.recurrence_end_date = root.recurrence_end_date;
      }

      const moveTo = await reaimedDate(userId, rootId, occurrence, rule, today);
      if (moveTo && occurrence.scheduled_date) {
        const days = dayDiff(occurrence.scheduled_date, moveTo);
        patch.scheduled_date = moveTo;
        if (occurrence.due_at) patch.due_at = shiftIsoByDays(occurrence.due_at, days);
        if (occurrence.start_at) patch.start_at = shiftIsoByDays(occurrence.start_at, days);
        if (occurrence.is_frog === 1) patch.frog_date = moveTo;
      }
      if (Object.keys(patch).length === 0) continue;

      await ensureTodoDayClosedForMutation(userId, occurrence, now);
      const row = await todosRepo.updateTodo(occurrence.id, userId, patch);
      if (!row) continue;
      changed.push(occurrence.id);

      if (moveTo) {
        if (occurrence.is_frog === 1) {
          await todosRepo.setSingleFrogForDay(occurrence.id, userId, moveTo);
        }
        // Date moved: re-arm its reminders and drop a card shown for the old date.
        await notificationTriggers.onTodoChanged(userId, occurrence.id, now);
      }
    }
    return changed;
  });

/**
 * `propagateRecurrenceRule` for callers that already saved the root: a failure here
 * must not turn that successful save into an error. The next write to the root (or
 * saving the rule again) repeats the work.
 */
export const propagateRecurrenceRuleSafely = async (
  userId: string,
  rootId: string
): Promise<void> => {
  try {
    await propagateRecurrenceRule(userId, rootId);
  } catch (error) {
    pushLogger.error({ err: error, rootId }, "recurrence_rule_propagation_failed");
  }
};

const resolveTagIds = async (
  userId: string,
  input: { tag_ids?: string[]; tags?: string[] }
): Promise<string[]> => {
  const ids = new Set<string>();
  for (const tagId of input.tag_ids ?? []) {
    const tag = await tagsRepo.getTagById(tagId, userId);
    if (!tag) throw new ServiceError("not_found");
    ids.add(tag.id);
  }
  for (const name of input.tags ?? []) {
    const tag = await tagsRepo.findOrCreateByName(userId, name);
    ids.add(tag.id);
  }
  return [...ids];
};

const resolveFrogDate = (
  values: {
    frog_date?: string | null;
    scheduled_date?: string | null;
  },
  fallback?: {
    frog_date?: string | null;
    scheduled_date?: string | null;
  }
): string | null =>
  values.frog_date ??
  values.scheduled_date ??
  fallback?.frog_date ??
  fallback?.scheduled_date ??
  null;

export const createTodo = async (
  userId: string,
  input: CreateTodoInput
): Promise<todosRepo.TodoWithRelations> => {
  await ensureTodoDayClosedForMutation(userId, {
    scheduled_date: input.scheduled_date ?? null,
    parent_id: input.parent_id ?? null,
  });

  let todo: todosRepo.TodoRow;
  try {
    const frogDate = input.is_frog
      ? resolveFrogDate({
          frog_date: input.frog_date ?? null,
          scheduled_date: input.scheduled_date ?? null,
        })
      : input.frog_date ?? null;
    if (input.is_frog && !frogDate) throw new ServiceError("bad_input");

    todo = await todosRepo.createTodo({
      user_id: userId,
      title: input.title,
      description: input.description ?? null,
      parent_id: input.parent_id ?? null,
      scheduled_date: input.scheduled_date ?? null,
      status: input.status,
      is_frog: input.is_frog,
      frog_date: frogDate,
      is_important: input.is_frog ? true : input.is_important ?? null,
      is_urgent: input.is_frog ? true : input.is_urgent ?? null,
      estimated_minutes: input.estimated_minutes ?? null,
      start_at: input.start_at ?? null,
      due_at: input.due_at ?? null,
      time: input.time ?? null,
      trigger_after_todo_id: input.trigger_after_todo_id ?? null,
      habit_id: input.habit_id ?? null,
      position: input.position,
      recurrence_type: input.recurrence_type ?? null,
      recurrence_interval: input.recurrence_interval,
      recurrence_days_of_week: input.recurrence_days_of_week ?? null,
      recurrence_end_date: input.recurrence_end_date ?? null,
      recurrence_template_id: input.recurrence_template_id ?? null,
    });
    if (input.is_frog && frogDate) {
      const marked = await todosRepo.setSingleFrogForDay(
        todo.id,
        userId,
        frogDate
      );
      if (!marked) throw new ServiceError("not_found");
      todo = marked;
    }
  } catch (e) {
    return wrapRepo(e);
  }

  const tagIds = await resolveTagIds(userId, {
    tag_ids: input.tag_ids,
    tags: input.tags,
  });
  if (tagIds.length > 0) {
    const ok = await todosRepo.replaceTodoTags(todo.id, tagIds, userId);
    if (!ok) throw new ServiceError("not_found");
  }

  await notificationTriggers.onTodoChanged(userId, todo.id);

  const detail = await todosRepo.getTodoWithRelations(todo.id, userId);
  if (!detail) throw new ServiceError("not_found");
  return detail;
};

export const listTodos = async (
  userId: string,
  query: ListTodosQueryInput
): Promise<todosRepo.ListResult> => {
  const result = await todosRepo.listTodosByUser(userId, {
    cursor: query.cursor,
    limit: query.limit,
    scheduled_date: query.scheduled_date,
    status: query.status,
    is_frog: query.is_frog,
    parent_id: query.parent_id,
    q: query.q,
    tag: query.tag,
    tag_id: query.tag_id,
    habit_id: query.habit_id,
  });
  // Type guard: với opts object trả ListResult; với number trả array. Ở đây luôn object.
  if (Array.isArray(result)) {
    return {
      rows: result.map((row) => ({ ...row, tags: [], tag_ids: [] })),
      nextCursor: null,
    };
  }
  return result;
};

export const getTodoDetail = async (
  userId: string,
  id: string
): Promise<todosRepo.TodoWithRelations> => {
  const detail = await todosRepo.getTodoWithRelations(id, userId);
  if (!detail) throw new ServiceError("not_found");
  return detail;
};

const prepareFrogEdit = (todoPatch: todosRepo.UpdateTodoPatch, before: todosRepo.TodoRow): string | null => {
  const hasScheduledDate = hasOwn(todoPatch, "scheduled_date");
  const hasFrogDate = hasOwn(todoPatch, "frog_date");
  const isSelectingFrog = todoPatch.is_frog === true;
  const staysFrog = before.is_frog === 1 && todoPatch.is_frog !== false;
  const clearFrogBecauseDateRemoved =
    staysFrog && hasScheduledDate && todoPatch.scheduled_date === null && !hasFrogDate;
  const shouldResolveFrogDate = isSelectingFrog || (staysFrog && (hasScheduledDate || hasFrogDate));
  const frogDate = shouldResolveFrogDate && !clearFrogBecauseDateRemoved
    ? resolveFrogDate(todoPatch, before)
    : null;

  if (clearFrogBecauseDateRemoved) {
    todoPatch.is_frog = false;
    todoPatch.frog_date = null;
  } else if (shouldResolveFrogDate) {
    if (!frogDate) throw new ServiceError("bad_input");
    todoPatch.frog_date = frogDate;
  } else if (todoPatch.is_frog === false && todoPatch.frog_date === undefined) {
    todoPatch.frog_date = null;
  }
  if (!clearFrogBecauseDateRemoved && (isSelectingFrog || staysFrog)) {
    todoPatch.is_important = true;
    todoPatch.is_urgent = true;
  }
  return frogDate;
};

export const updateTodo = async (
  userId: string,
  id: string,
  patch: UpdateTodoInput,
  reminderBefore?: todosRepo.TodoRow
): Promise<todosRepo.TodoWithTags> => {
  const { tags, tag_ids, time_scope, ...todoPatch } = patch;
  const shouldReplaceTags = tags !== undefined || tag_ids !== undefined;
  try {
    const before = reminderBefore ?? await todosRepo.getTodoByIdScoped(id, userId);
    if (!before) throw new ServiceError("not_found");
    const timeEdit = await prepareSeriesTimeEdit(before, { ...todoPatch, time_scope });
    await ensureTodoDayClosedForMutation(userId, before);
    if (todoPatch.scheduled_date !== undefined) {
      await ensurePastTodoDayClosedForMutation(
        userId,
        todoPatch.scheduled_date
      );
    }

    const frogDate = prepareFrogEdit(todoPatch, before);
    const saved = await todosRepo.updateTodoAndSeriesTime(id, userId, todoPatch, timeEdit, reminderBefore);
    let row = saved.todo;
    if (!row) throw new ServiceError(reminderBefore ? "reminder_changed" : "not_found");
    for (const siblingId of saved.siblingIds) {
      await notificationTriggers.onTodoChanged(userId, siblingId);
    }
    if (frogDate) {
      row = await todosRepo.setSingleFrogForDay(id, userId, frogDate);
      if (!row) throw new ServiceError("not_found");
    }
    if (shouldReplaceTags) {
      const resolvedTagIds = await resolveTagIds(userId, {
        tag_ids,
        tags,
      });
      const ok = await todosRepo.replaceTodoTags(id, resolvedTagIds, userId);
      if (!ok) throw new ServiceError("not_found");
    }
    const withTags = await todosRepo.getTodoWithTags(id, userId);
    if (!withTags) throw new ServiceError("not_found");
    if (touchesRecurrenceRule(todoPatch) && isSeriesRoot(row)) {
      await propagateRecurrenceRuleSafely(userId, id);
    }
    await notificationTriggers.onTodoChanged(userId, id);
    return withTags;
  } catch (e) {
    return wrapRepo(e);
  }
};

type TodoSubtaskTree = todosRepo.TodoRow & { subtasks: TodoSubtaskTree[] };
type TodoSplitDetail = Omit<todosRepo.TodoWithRelations, "subtasks"> & { subtasks: TodoSubtaskTree[] };

const getSplitDetail = async (userId: string, id: string, preview = false): Promise<TodoSplitDetail> => {
  const detail = await getTodoDetail(userId, id);
  if (preview && detail.todo.parent_id === null) throw new ServiceError("not_subtask");
  const descendants = await todosRepo.listTodoDescendants(id, userId);
  const nodes = new Map(descendants.map((todo): [string, TodoSubtaskTree] => [todo.id, { ...todo, subtasks: [] }]));
  const roots: TodoSubtaskTree[] = [];
  for (const node of nodes.values()) {
    if (node.parent_id === id) roots.push(node);
    else if (node.parent_id !== null) nodes.get(node.parent_id)?.subtasks.push(node);
  }
  return { ...detail, subtasks: roots };
};

export const getTodoSplitPreview = (userId: string, id: string): Promise<TodoSplitDetail> =>
  getSplitDetail(userId, id, true);

const planSplitSubtasks = (id: string, input: SplitSubtaskInput[], before: todosRepo.TodoRow[]) => {
  const children = new Map<string, todosRepo.TodoRow[]>();
  for (const row of before) {
    if (row.parent_id === null) continue;
    const siblings = children.get(row.parent_id) ?? [];
    siblings.push(row);
    children.set(row.parent_id, siblings);
  }
  const edits: todosRepo.SplitSubtaskWrite[] = [];
  const additions: todosRepo.SplitSubtaskWrite[] = [];
  const plan = (parentId: string, draft: SplitSubtaskInput[]) => {
    if (draft.length === 0) return;
    const remaining = new Map((children.get(parentId) ?? []).map((row) => [row.id, row]));
    let position = 0;
    for (const entry of draft) {
      let childId: string;
      if (entry.id !== undefined) {
        const existing = remaining.get(entry.id);
        if (!existing) throw new ServiceError("bad_input");
        remaining.delete(entry.id);
        childId = existing.id;
        const title = entry.title ?? existing.title;
        const description = entry.description === undefined ? existing.description : entry.description;
        if (title !== existing.title || description !== existing.description || position !== existing.position) {
          edits.push({ id: childId, parent_id: parentId, title, description, position });
        }
      } else {
        if (entry.title === undefined) throw new ServiceError("bad_input");
        childId = newId();
        additions.push({ id: childId, parent_id: parentId, title: entry.title, description: entry.description ?? null, position });
      }
      position += 1;
      if (entry.subtasks) plan(childId, entry.subtasks);
    }
    for (const row of remaining.values()) {
      if (row.position !== position) {
        edits.push({ id: row.id, parent_id: parentId, title: row.title, description: row.description, position });
      }
      position += 1;
    }
  };
  plan(id, input);
  return { before, edits, additions };
};

export const splitTodo = async (userId: string, id: string, input: SplitTodoInput): Promise<TodoSplitDetail> => {
  const before = await todosRepo.getTodoByIdScoped(id, userId);
  if (!before) throw new ServiceError("not_found");
  if (before.parent_id === null) throw new ServiceError("not_subtask");

  const { subtasks, tags, tag_ids, ...fields } = input;
  const patch: todosRepo.UpdateTodoPatch = { ...fields, parent_id: null, recurrence_template_id: null };
  if (patch.scheduled_date === null && patch.time === undefined) patch.time = null;
  if (patch.recurrence_type === null) {
    patch.recurrence_interval = null;
    patch.recurrence_days_of_week = null;
    patch.recurrence_end_date = null;
  } else if (patch.recurrence_type && patch.recurrence_interval === undefined && before.recurrence_interval === null) {
    patch.recurrence_interval = 1;
  }
  if (prepareFrogEdit(patch, before)) patch.is_frog = true;

  const subtaskEdits = subtasks?.length
    ? planSplitSubtasks(id, subtasks, await todosRepo.listTodoDescendants(id, userId))
    : undefined;
  const tagChanges = tags !== undefined || tag_ids !== undefined
    ? { ids: [...new Set(tag_ids)], names: tags ?? [] }
    : undefined;
  for (const tagId of tagChanges?.ids ?? []) {
    if (!await tagsRepo.getTagById(tagId, userId)) throw new ServiceError("not_found");
  }

  await ensureTodoDayClosedForMutation(userId, before);
  if (patch.scheduled_date !== undefined) await ensurePastTodoDayClosedForMutation(userId, patch.scheduled_date);
  try {
    await todosRepo.splitTodo(before, patch, subtaskEdits, tagChanges);
  } catch (error) {
    return wrapRepo(error);
  }
  await notificationTriggers.onTodoChanged(userId, id);
  return getSplitDetail(userId, id);
};

export const snoozeTodo = async (userId: string, id: string, minutes: number, now = new Date()) => {
  const before = await todosRepo.getTodoByIdScoped(id, userId);
  if (!before) throw new ServiceError("not_found");
  if (before.status === "done" || before.status === "archived") throw new ServiceError("todo_completed");
  if (before.parent_id || !before.scheduled_date || !before.time || !HHMM_RE.test(before.time)) {
    throw new ServiceError("no_reminder");
  }
  const previous = { scheduled_date: before.scheduled_date, time: before.time };
  const user = await getUserById(userId);
  const timezone = effectiveTimeZone(user?.timezone);
  const minuteMs = 60_000;
  const scheduled = localDateTimeToUtc(previous.scheduled_date, previous.time, timezone);
  if (!Number.isFinite(scheduled.getTime())) throw new ServiceError("no_reminder");
  const currentMinute = Math.floor(now.getTime() / minuteMs) * minuteMs;
  let target = Math.max(scheduled.getTime(), currentMinute) + minutes * minuteMs;
  let local = getLocalNowParts(timezone, new Date(target));
  let remindAt = localDateTimeToUtc(local.date, local.hhmm, timezone);
  // A repeated wall time can resolve to the earlier hour. Use the first
  // schedulable minute at or after the requested delay.
  while (remindAt.getTime() < target) {
    target += minuteMs;
    local = getLocalNowParts(timezone, new Date(target));
    remindAt = localDateTimeToUtc(local.date, local.hhmm, timezone);
  }
  const dateChanged = local.date !== previous.scheduled_date;
  const isRecurring = before.recurrence_type || before.recurrence_template_id;
  const assertDateFree = async () => {
    if (!dateChanged || !isRecurring) return;
    const existing = await todosRepo.findRecurringOccurrenceByDate(
      userId, before.recurrence_template_id ?? id, local.date
    );
    if (existing && existing.id !== id) throw new ServiceError("duplicate");
  };
  await assertDateFree();

  try {
    const todo = await updateTodo(userId, id, {
      ...(dateChanged ? { scheduled_date: local.date } : {}),
      time: local.hhmm,
      time_scope: "this",
    }, before);
    return { todo, minutes, remind_at: remindAt.toISOString(), previous };
  } catch (error) {
    if (error instanceof ServiceError && error.code === "reminder_changed") await assertDateFree();
    throw error;
  }
};

const removeTodoSeriesFromDate = async (
  userId: string,
  seriesId: string,
  fromDate: string,
  deletedAt?: string
): Promise<void> => {
  const now = new Date();
  const today = vietnamToday(now);
  if (fromDate < today) {
    const pastDates = await todosRepo.listPastSeriesDatesForDeletion(userId, seriesId, fromDate, today);
    for (const date of pastDates) await ensurePastTodoDayClosedForMutation(userId, date, now);
  }
  const result = await todosRepo.softDeleteTodoSeriesFromDate(
    userId, seriesId, fromDate, deletedAt
  );
  await notificationTriggers.onTodosRemoved(userId, result.deleted_ids);
};

export const deleteTodoSeriesFromDate = (
  userId: string,
  seriesId: string,
  fromDate: string
): Promise<void> =>
  withSeriesLock(userId, seriesId, () =>
    removeTodoSeriesFromDate(userId, seriesId, fromDate)
  );

export const deleteTodo = async (
  userId: string,
  id: string,
  scope: todosRepo.TodoDeleteScope = "this",
  deletedAt?: string,
  fromDate?: string
): Promise<void> => {
  const selected = await todosRepo.getTodoByIdScoped(id, userId, scope === "all");
  if (!selected) throw new ServiceError("not_found");
  const seriesId = selected.recurrence_template_id ?? id;

  try {
    await withSeriesLock(userId, seriesId, async () => {
      const source = await todosRepo.getTodoByIdScoped(id, userId, scope === "all");
      if (!source) throw new ServiceError("not_found");
      if (scope === "all") {
        let cutoff = fromDate;
        if (cutoff === undefined) {
          const actionAt = deletedAt === undefined ? new Date() : new Date(deletedAt);
          if (Number.isNaN(actionAt.getTime())) throw new ServiceError("bad_input");
          const user = await getUserById(userId);
          cutoff = localDateOf(actionAt, effectiveTimeZone(user?.timezone));
        }
        await removeTodoSeriesFromDate(userId, seriesId, cutoff);
        return;
      }

      await ensureTodoDayClosedForMutation(userId, source);
      if (scope === "future" && (source.recurrence_type || source.recurrence_template_id)) {
        if (!source.scheduled_date) throw new ServiceError("bad_input");
        await removeTodoSeriesFromDate(userId, seriesId, source.scheduled_date, deletedAt);
        return;
      }
      if (scope === "this" && source.parent_id === null) {
        let recurrenceSource = source;
        if (!source.recurrence_type && source.recurrence_template_id && !source.recurrence_end_date) {
          const template = await todosRepo.getTodoByIdScoped(seriesId, userId, true);
          if (template?.recurrence_type) {
            recurrenceSource = {
              ...source,
              recurrence_type: template.recurrence_type,
              recurrence_interval: template.recurrence_interval,
              recurrence_days_of_week: template.recurrence_days_of_week,
              recurrence_end_date: template.recurrence_end_date,
            };
          }
        }
        await createNextRecurringTodo(userId, recurrenceSource);
      }
      const result = await todosRepo.softDeleteSelectedTodoTree(userId, id, deletedAt);
      await notificationTriggers.onTodosRemoved(userId, result.deleted_ids);
    });
  } catch (e) {
    return wrapRepo(e);
  }
};

export const completeTodo = async (
  userId: string,
  id: string,
  body: CompleteTodoInput
): Promise<{
  todo: todosRepo.TodoRow;
  triggered_todos: todosRepo.TodoRow[];
  next_recurring_todo: todosRepo.TodoRow | null;
}> => {
  const before = await todosRepo.getTodoByIdScoped(id, userId);
  if (!before) throw new ServiceError("not_found");
  await ensureTodoDayClosedForMutation(userId, before);

  const result = await todosRepo.completeTodo(id, userId, body.actual_minutes);
  if (!result) throw new ServiceError("not_found");
  const { todo, completedNow } = result;
  const next_recurring_todo =
    completedNow && todo.recurrence_type
      ? await withSeriesLock(
          userId,
          todo.recurrence_template_id ?? id,
          async () => {
            const current = await todosRepo.getTodoByIdScoped(id, userId);
            return current?.status === "done"
              ? createNextRecurringTodo(userId, current)
              : null;
          }
        )
      : null;
  if (completedNow) {
    await autoLogHabitForCompletedTodo(userId, todo);
  }
  await notificationTriggers.onTodoChanged(userId, id);
  const triggered_todos = await todosRepo.listTriggeredTodos(id, userId);
  return { todo, triggered_todos, next_recurring_todo };
};

export const uncompleteTodo = async (
  userId: string,
  id: string
): Promise<todosRepo.TodoRow> => {
  const before = await todosRepo.getTodoByIdScoped(id, userId);
  if (!before) throw new ServiceError("not_found");
  await ensureTodoDayClosedForMutation(userId, before);

  const todo = await todosRepo.uncompleteTodo(id, userId);
  if (!todo) throw new ServiceError("not_found");
  await notificationTriggers.onTodoChanged(userId, id);
  if (
    before.status === "done" &&
    todo.recurrence_type !== null &&
    todo.parent_id === null
  ) {
    await parkGeneratedNextOccurrence(userId, todo);
  }
  return todo;
};

export const markFrog = async (
  userId: string,
  id: string,
  body: ToggleFrogInput
): Promise<todosRepo.TodoRow> => {
  const todo = await todosRepo.markFrog(id, userId, body.date);
  if (!todo) throw new ServiceError("not_found");
  return todo;
};

export const unmarkFrog = async (
  userId: string,
  id: string
): Promise<todosRepo.TodoRow> => {
  const todo = await todosRepo.unmarkFrog(id, userId);
  if (!todo) throw new ServiceError("not_found");
  return todo;
};

export const classifyEisenhower = async (
  userId: string,
  id: string,
  body: ClassifyEisenhowerInput
): Promise<todosRepo.TodoRow> => {
  const before = await todosRepo.getTodoByIdScoped(id, userId);
  if (!before) throw new ServiceError("not_found");
  const todo = await todosRepo.classifyEisenhower(
    id,
    userId,
    before.is_frog === 1 ? true : body.is_important,
    before.is_frog === 1 ? true : body.is_urgent
  );
  if (!todo) throw new ServiceError("not_found");
  return todo;
};

export const moveToDay = async (
  userId: string,
  id: string,
  body: MoveToDayInput
): Promise<todosRepo.TodoRow> => {
  try {
    const before = await todosRepo.getTodoByIdScoped(id, userId);
    if (!before) throw new ServiceError("not_found");
    await ensureTodoDayClosedForMutation(userId, before);
    await ensurePastTodoDayClosedForMutation(userId, body.date);

    const patch: todosRepo.UpdateTodoPatch = {
      scheduled_date: body.date,
      ...(body.date === null ? { time: null } : {}),
    };
    if (before.is_frog === 1) {
      if (body.date === null) {
        patch.is_frog = false;
        patch.frog_date = null;
      } else {
        patch.frog_date = body.date;
        patch.is_important = true;
        patch.is_urgent = true;
      }
    }

    let row = await todosRepo.updateTodo(id, userId, patch);
    if (!row) throw new ServiceError("not_found");
    if (before.is_frog === 1 && body.date !== null) {
      row = await todosRepo.setSingleFrogForDay(id, userId, body.date);
      if (!row) throw new ServiceError("not_found");
    }
    await notificationTriggers.onTodoChanged(userId, id);
    return row;
  } catch (e) {
    return wrapRepo(e);
  }
};

export const attachTag = async (
  userId: string,
  todoId: string,
  body: AttachTagInput
): Promise<tagsRepo.TagRow> => {
  let tag: tagsRepo.TagRow | null;
  if ("tagId" in body) {
    tag = await tagsRepo.getTagById(body.tagId, userId);
    if (!tag) throw new ServiceError("not_found");
  } else if ("tag_id" in body) {
    tag = await tagsRepo.getTagById(body.tag_id, userId);
    if (!tag) throw new ServiceError("not_found");
  } else {
    tag = await tagsRepo.findOrCreateByName(userId, body.name, body.color);
  }
  try {
    await todosRepo.attachTagToTodo(todoId, tag.id, userId);
  } catch (e) {
    wrapRepo(e);
  }
  return tag;
};

export const detachTag = async (
  userId: string,
  todoId: string,
  tagId: string
): Promise<void> => {
  const ok = await todosRepo.detachTagFromTodo(todoId, tagId, userId);
  if (!ok) throw new ServiceError("not_found");
};

export const replaceTags = async (
  userId: string,
  todoId: string,
  body: ReplaceTodoTagsInput
): Promise<{ tags: tagsRepo.TagRow[]; tag_ids: string[] }> => {
  const tagIds = await resolveTagIds(userId, body);
  const ok = await todosRepo.replaceTodoTags(todoId, tagIds, userId);
  if (!ok) throw new ServiceError("not_found");
  const tags = await todosRepo.listTodoTags(todoId);
  return { tags, tag_ids: tags.map((tag) => tag.id) };
};

export const listDayTopLevel = async (
  userId: string,
  date: string
): Promise<todosRepo.DayTopLevelRow[]> => {
  return todosRepo.listDayTopLevel(userId, date);
};

export const listSubtasks = async (
  userId: string,
  parentId: string
): Promise<todosRepo.TodoRow[]> => {
  // verify parent thuộc user
  const parent = await todosRepo.getTodoByIdScoped(parentId, userId);
  if (!parent) throw new ServiceError("not_found");
  return todosRepo.listSubtasks(parentId, userId);
};
