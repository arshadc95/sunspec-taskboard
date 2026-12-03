import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.js';
import { shiftDate, todayDate } from '../src/time.js';

function jar() {
  const cookies = new Map();
  return {
    store(res) {
      for (const line of res.headers.getSetCookie?.() || []) {
        const pair = line.split(';')[0];
        const index = pair.indexOf('=');
        cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
    },
    header() {
      return [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');
    },
  };
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function page(base, cookies, urlPath) {
  const res = await fetch(base + urlPath, { redirect: 'manual', headers: { cookie: cookies.header() } });
  cookies.store(res);
  const text = await res.text();
  return { res, text, csrf: text.match(/name="_csrf" value="([a-f0-9]+)"/)?.[1] || '' };
}

async function post(base, cookies, urlPath, fields) {
  const res = await fetch(base + urlPath, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies.header(), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  cookies.store(res);
  return res;
}

async function login(base, email, password) {
  const cookies = jar();
  const form = await page(base, cookies, '/login');
  const res = await post(base, cookies, '/login', { email, password, _csrf: form.csrf, next: '/' });
  return { cookies, res };
}

test('projects home, inbox list, and project notes', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'taskboard-projects-'));
  const app = createApp({
    port: 8082,
    sessionSecret: 'test-session-secret-value',
    dbPath: path.join(dir, 'board.sqlite'),
    dataDir: dir,
    adminEmail: 'arshad@example.com',
    adminPassword: 'super-password',
    adminName: 'Arshad',
    loginMax: 8,
    loginWindowMs: 15 * 60 * 1000,
  });
  const db = app.locals.db;
  const { server, base } = await listen(app);
  try {
    const admin = await login(base, 'arshad@example.com', 'super-password');
    const users = await page(base, admin.cookies, '/users');
    await post(base, admin.cookies, '/users', {
      _csrf: users.csrf, name: 'Sam Cole', email: 'sam@example.com', password: 'password1', role: 'user',
    });
    await post(base, admin.cookies, '/users', {
      _csrf: users.csrf, name: 'Alex Kim', email: 'alex@example.com', password: 'password1', role: 'admin',
    });
    const samId = db.prepare("SELECT id FROM users WHERE email = 'sam@example.com'").get().id;
    const adminId = db.prepare("SELECT id FROM users WHERE email = 'arshad@example.com'").get().id;
    const form = await page(base, admin.cookies, '/tasks/new');
    const today = todayDate();
    const add = async (fields) => {
      const res = await post(base, admin.cookies, '/tasks', { _csrf: form.csrf, description: '', priority: '', project_id: '', ...fields });
      assert.equal(res.status, 302);
      return Number(res.headers.get('location').match(/\/tasks\/(\d+)/)[1]);
    };
    const lateId = await add({
      title: 'Fix the late meter', status: 'todo', priority: 'high', due_date: shiftDate(today, -1),
      assignee_id: String(adminId), new_project: 'Alpha Late',
    });
    const lateProject = db.prepare("SELECT id FROM projects WHERE name = 'Alpha Late'").get().id;
    await add({
      title: 'Alpha finished', status: 'done', due_date: shiftDate(today, -3),
      assignee_id: String(adminId), new_project: '', project_id: String(lateProject),
    });
    const slipId = await add({
      title: 'Move the drawing', status: 'todo', due_date: shiftDate(today, 10),
      assignee_id: String(adminId), new_project: 'Bravo Slip',
    });
    db.prepare('UPDATE tasks SET push_count = 1 WHERE id = ?').run(slipId);
    await add({
      title: 'Hold for supplier', status: 'todo', due_date: shiftDate(today, -2),
      assignee_id: String(adminId), new_project: 'Charlie Wait',
    });
    db.prepare("UPDATE tasks SET waiting_on = 'External delay' WHERE title = 'Hold for supplier'").run();
    const trackId = await add({
      title: 'Routine check', status: 'todo', due_date: shiftDate(today, 20),
      assignee_id: String(samId), new_project: 'Delta Track',
    });
    const quietAt = new Date(Date.now() - 10 * 86400000).toISOString();
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(quietAt, trackId);
    await add({
      title: 'Quiet filing', status: 'todo', due_date: shiftDate(today, 21),
      assignee_id: String(samId), new_project: '', project_id: String(db.prepare("SELECT id FROM projects WHERE name = 'Delta Track'").get().id),
    });
    db.prepare('UPDATE tasks SET updated_at = ? WHERE title = ?').run(quietAt, 'Quiet filing');
    await add({
      title: 'Loose cable', status: 'todo', due_date: shiftDate(today, 3),
      assignee_id: String(adminId), new_project: '',
    });
    db.prepare('INSERT INTO comments (task_id, author_id, body, created_at) VALUES (?, ?, ?, ?)').run(
      lateId, adminId, 'Bring the spare keys', new Date().toISOString(),
    );
    db.prepare('INSERT INTO mention_notices (user_id, task_id, created_at) VALUES (?, ?, ?)').run(adminId, lateId, new Date().toISOString());

    const home = await page(base, admin.cookies, '/');
    assert.match(home.text, />Projects</);
    assert.match(home.text, /<th>Health<\/th>/);
    assert.match(home.text, /<th>Progress<\/th>/);
    assert.match(home.text, /health-late">Late/);
    assert.match(home.text, /health-slipping">Slipping/);
    assert.match(home.text, /health-waiting">Waiting/);
    assert.match(home.text, /health-ontrack">On track/);
    assert.match(home.text, /1 \/ 2/);
    assert.match(home.text, /class="w-50"/);
    assert.match(home.text, /Fix the late meter/);
    assert.match(home.text, /Bring the spare keys/);
    assert.match(home.text, /class="mention-snip"/);
    assert.match(home.text, /Quiet 7d/);
    assert.match(home.text, /No project/);
    assert.match(home.text, /href="\/\?tasks=1"/);
    assert.doesNotMatch(home.text, /<th>Task<\/th>/);
    assert.doesNotMatch(home.text, / style=/);
    const order = ['Alpha Late', 'Bravo Slip', 'Charlie Wait', 'Delta Track'].map((name) => home.text.indexOf(name));
    assert.ok(order.every((index) => index > 0));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));

    const sam = await login(base, 'sam@example.com', 'password1');
    const samHome = await page(base, sam.cookies, '/');
    assert.match(samHome.text, /<th>Project<\/th>/);
    assert.doesNotMatch(samHome.text, /<th>Task<\/th>/);
    const alex = await login(base, 'alex@example.com', 'password1');
    const alexHome = await page(base, alex.cookies, '/');
    assert.match(alexHome.text, /<th>Health<\/th>/);

    const inside = await page(base, admin.cookies, `/?project=${lateProject}`);
    assert.match(inside.text, /<th>Task<\/th>/);
    assert.match(inside.text, /Fix the late meter/);
    assert.match(inside.text, /Project notes/);
    assert.match(inside.text, /No project notes yet/);
    assert.match(inside.text, /Projects<\/a>[\s\S]*Alpha Late/);
    const none = await page(base, admin.cookies, '/?project=none');
    assert.match(none.text, /Loose cable/);
    assert.doesNotMatch(none.text, /Project notes/);

    const first = await post(base, sam.cookies, `/projects/${lateProject}/notes`, {
      _csrf: samHome.csrf, body: 'Agreed to wait for the meter',
    });
    assert.equal(first.status, 302);
    const second = await post(base, admin.cookies, `/projects/${lateProject}/notes`, {
      _csrf: home.csrf, body: 'Supplier called back',
    });
    assert.equal(second.status, 302);
    const noted = await page(base, admin.cookies, `/?project=${lateProject}`);
    assert.ok(noted.text.indexOf('Supplier called back') < noted.text.indexOf('Agreed to wait for the meter'));
    const noteId = db.prepare("SELECT id FROM project_notes WHERE body = 'Agreed to wait for the meter'").get().id;
    const edited = await post(base, sam.cookies, `/projects/${lateProject}/notes/${noteId}`, {
      _csrf: samHome.csrf, body: 'Agreed to wait until Friday',
    });
    assert.equal(edited.status, 302);
    assert.equal(db.prepare('SELECT body FROM project_notes WHERE id = ?').get(noteId).body, 'Agreed to wait until Friday');
    const blocked = await post(base, alex.cookies, `/projects/${lateProject}/notes/${noteId}`, {
      _csrf: alexHome.csrf, body: 'Alex rewrites this',
    });
    assert.equal(blocked.status, 403);
    const removed = await post(base, admin.cookies, `/projects/${lateProject}/notes/${noteId}/delete`, { _csrf: home.csrf });
    assert.equal(removed.status, 302);
    assert.equal(db.prepare('SELECT id FROM project_notes WHERE id = ?').get(noteId), undefined);

    const mineList = await page(base, sam.cookies, '/?mentions=1');
    assert.match(mineList.text, /Routine check/);
    assert.match(mineList.text, /Quiet filing/);
    assert.doesNotMatch(mineList.text, /Fix the late meter/);
    assert.match(mineList.text, />Everyone</);
    assert.match(mineList.text, /Mark all read/);
    db.prepare('UPDATE tasks SET description = ? WHERE id = ?').run(`Ask @[Sam Cole](${samId}) about the check`, trackId);
    db.prepare('INSERT INTO mention_notices (user_id, task_id, created_at) VALUES (?, ?, ?)').run(samId, trackId, new Date().toISOString());
    const unseen = await page(base, sam.cookies, '/?mentions=1');
    assert.ok(unseen.text.indexOf('Unseen') < unseen.text.indexOf('Quiet filing'));
    assert.match(unseen.text, /class="mention-snip"/);
    const everyone = await page(base, sam.cookies, '/?mentions=1&scope=all');
    assert.match(everyone.text, /Fix the late meter/);

    const team = await page(base, admin.cookies, '/team');
    assert.match(team.text, /role-superuser/);
    assert.doesNotMatch(team.text, /<h2>[\s\S]*?role-superuser/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
