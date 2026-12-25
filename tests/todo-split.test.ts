import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import Fastify from "fastify";
import { applyAllMigrations } from "./helpers/migrations.js";
import { insertTodo, insertUser, OTHER_USER_ID, USER_ID } from "./helpers/notification-fixtures.js";

process.env.TURSO_DATABASE_URL = "file::memory:";
process.env.TURSO_AUTH_TOKEN = "";
process.env.JWT_SECRET = "test-jwt-secret-123";
process.env.JWT_ADMIN_SECRET = "test-admin-secret-123";
process.env.COOKIE_SECRET = "test-cookie-secret-123456789012345";
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD_HASH = `$2b$12$${"a".repeat(53)}`;

const { turso } = await import("../src/config/db.js");
const { default: userAuth } = await import("../src/plugins/user-auth.js");
const { default: todoRoutes } = await import("../src/routes/api/v1/todos.js");
const { signUserToken } = await import("../src/services/api-auth.js");
const { newId } = await import("../src/utils/id.js");
const { addDays, localDateOf } = await import("../src/utils/time.js");
const { getChangesSince } = await import("../src/repositories/sync.repo.js");
const { createNote, linkTodo } = await import("../src/services/notes.js");
const { createTag } = await import("../src/repositories/tags.js");
const todos = await import("../src/services/todos.js");

const app = Fastify();
const date = addDays(localDateOf(new Date(), "Asia/Ho_Chi_Minh"), 2);

before(async () => {
  await applyAllMigrations(turso);
  await insertUser(turso, USER_ID);
  await insertUser(turso, OTHER_USER_ID);
  await app.register(userAuth);
  await app.register(todoRoutes, { prefix: "/api/v1/todos" });
  await app.ready();
});

after(async () => {
  await app.close();
  turso.close();
});

const request = (method: "GET" | "POST" | "DELETE", path: string, payload?: object, userId = USER_ID) =>
  app.inject({
    method,
    url: `/api/v1/todos${path}`,
    payload,
    headers: { authorization: `Bearer ${signUserToken(app, userId)}` },
  });

const seed = async (title: string, parentId?: string, userId = USER_ID) => {
  const id = newId();
  await insertTodo(turso, { id, userId, title, parentId });
  return id;
};

test("a split prefills the subtree and atomically saves nested edits, order, reminders, and repeat", async () => {
  const parent = await seed("Large todo");
  const child = await seed("Split this", parent);
  const first = await seed("First", child);
  const second = await seed("Second", child);
  const nested = await seed("Nested", second);
  const tag = await createTag(USER_ID, "Work");
  await todos.attachTag(USER_ID, child, { tag_id: tag.id });
  const { note } = await createNote(USER_ID, { title: "Notes", type: "free" });
  await linkTodo(USER_ID, note.id, { todoId: child });

  const preview = await request("GET", `/${child}/split`);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().todo.parent_id, parent);
  assert.equal(preview.json().subtasks[1].subtasks[0].id, nested);
  assert.deepEqual(preview.json().tag_ids, [tag.id]);

  const saved = await request("POST", `/${child}/split`, {
    title: "Independent todo",
    scheduled_date: date,
    recurrence_type: "daily",
    time: "10:30",
    tag_ids: [tag.id, tag.id],
    tags: ["Daily", "daily"],
    subtasks: [
      { id: second, title: "Second revised", subtasks: [{ id: nested, description: "More detail" }] },
      { title: "New subtask", subtasks: [{ title: "New nested subtask" }] },
    ],
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const result = saved.json();
  assert.equal(result.todo.id, child);
  assert.equal(result.todo.parent_id, null);
  assert.equal(result.todo.scheduled_date, date);
  assert.equal(result.todo.time, "10:30");
  assert.equal(result.todo.recurrence_interval, 1);
  assert.deepEqual(result.tags.map((item: { name: string }) => item.name), ["Daily", "Work"]);
  assert.deepEqual(result.linked_notes, [{ id: note.id, title: "Notes" }]);
  assert.deepEqual(result.subtasks.map((item: { title: string }) => item.title), ["Second revised", "New subtask", "First"]);
  assert.equal(result.subtasks[0].subtasks[0].id, nested);
  assert.equal(result.subtasks[0].subtasks[0].description, "More detail");
  assert.equal(result.subtasks[1].subtasks[0].title, "New nested subtask");
  assert.equal(result.subtasks[2].id, first);

  const jobs = await turso.execute({
    sql: "SELECT local_date FROM notification_jobs WHERE ref_id = ? AND kind = 'todo_reminder' AND status = 'pending'",
    args: [child],
  });
  assert.deepEqual(jobs.rows.map((row) => row.local_date), [date]);

  const changes = await getChangesSince(USER_ID, preview.json().todo.updated_at);
  assert.equal(changes.todos.find((todo) => todo.id === child)?.parent_id, null);
  assert.equal(changes.todos.find((todo) => todo.id === second)?.position, 0);
  assert.equal(changes.todos.find((todo) => todo.id === nested)?.description, "More detail");
  assert.equal(changes.todos.find((todo) => todo.id === result.subtasks[1].id)?.parent_id, child);

  assert.deepEqual((await request("GET", `/${parent}/subtasks`)).json().items, []);
  const day = await request("GET", `/day/${date}`);
  assert.equal(day.json().items.find((todo: { id: string }) => todo.id === child).has_subtasks, 1);
  assert.equal((await request("DELETE", `/${parent}`)).statusCode, 204);
  assert.equal((await request("GET", `/${nested}`)).statusCode, 200);

  const completion = await todos.completeTodo(USER_ID, child, {});
  assert.equal(completion.next_recurring_todo?.recurrence_template_id, child);
  assert.equal(completion.next_recurring_todo?.time, "10:30");
});

test("invalid drafts and cross-user requests leave the subtree unchanged", async () => {
  const parent = await seed("Owner's todo");
  const child = await seed("Owner's subtask", parent);
  const nested = await seed("Child of subtask", child);
  const foreign = await seed("Foreign todo", undefined, OTHER_USER_ID);
  const url = `/${child}/split`;
  assert.equal((await request("GET", url, undefined, OTHER_USER_ID)).statusCode, 404);
  assert.equal((await request("POST", url, {}, OTHER_USER_ID)).statusCode, 404);
  assert.equal((await request("POST", url, { time: "09:00" })).statusCode, 400);
  assert.equal((await request("POST", url, { subtasks: [{ id: nested }, { id: nested }] })).statusCode, 400);
  assert.equal((await request("POST", url, { subtasks: [{ id: foreign, title: "Wrong owner" }] })).statusCode, 400);
  assert.equal((await request("POST", url, { subtasks: [{}] })).statusCode, 400);
  assert.equal((await todos.getTodoDetail(USER_ID, child)).todo.parent_id, parent);
  assert.deepEqual((await todos.listSubtasks(USER_ID, child)).map((todo) => todo.id), [nested]);
});

test("splitting without edits preserves the subtask data and relationships", async () => {
  const parent = await seed("Parent with a branch");
  const child = await seed("Branch to move", parent);
  const descendant = await seed("Descendant", child);
  const tag = await createTag(USER_ID, "Keep this tag");
  await todos.attachTag(USER_ID, child, { tag_id: tag.id });
  const url = `/${child}/split`;
  const original = (await request("GET", url)).json();

  const saved = await request("POST", url);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().todo.parent_id, null);
  assert.equal(saved.json().todo.title, original.todo.title);
  assert.equal(saved.json().subtasks[0].id, descendant);
  assert.deepEqual(saved.json().subtasks, original.subtasks);
  assert.deepEqual(saved.json().tag_ids, [tag.id]);
});

test("concurrent splits promote a subtask once and retries cannot add duplicate children", async () => {
  const parent = await seed("Parent");
  const child = await seed("Child", parent);
  const url = `/${child}/split`;
  const payload = { subtasks: [{ title: "Add once" }] };
  const results = await Promise.all([request("POST", url, payload), request("POST", url, payload)]);
  assert.deepEqual(results.map((response) => response.statusCode).sort(), [200, 409]);
  assert.deepEqual((await request("POST", url, payload)).json(), { error: "not_subtask" });
  assert.deepEqual((await todos.listSubtasks(USER_ID, child)).map((todo) => todo.title), ["Add once"]);
});
