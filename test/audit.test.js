import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditBoard, createUser, findOrCreateProject, openDatabase, recordProjectView, recordSignIn, recordSignOut } from '../src/db.js';
import { createApp } from '../src/server.js';
import { shiftDate, todayDate } from '../src/time.js';

function noon(ymd) {
  return new Date(`${ymd}T12:00:00+02:00`);
}

test('audit starts empty and only keeps real sign-ins and deduped views', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'taskboard-audit-'));
  const db = openDatabase(path.join(dir, 'board.sqlite'));
  try {
    const ada = createUser(db, { email: 'ada@example.com', name: 'Ada Lovelace', password: 'password1', role: 'admin' });
    const sam = createUser(db, { email: 'sam@example.com', name: 'Sam Cole', password: 'password1', role: 'user' });
    const bot = createUser(db, { email: 'bot@example.com', name: 'Grok', password: 'password1', role: 'user' });
    db.prepare('UPDATE users SET is_bot = 1 WHERE id = ?').run(bot.id);
    const projectId = findOrCreateProject(db, 'Alpha');
    const empty = auditBoard(db);
    assert.equal(empty.people.length, 2);
    assert.equal(empty.people.find((person) => person.name === 'Ada Lovelace').lastSignIn, null);
    assert.equal(empty.people.find((person) => person.name === 'Ada Lovelace').weekCount, 0);
    assert.equal(empty.people.find((person) => person.name === 'Ada Lovelace').lastProject, '');
    assert.equal(empty.projects[0].views, 0);
    assert.equal(empty.projects[0].people, 0);
    assert.equal(empty.projects[0].lastViewed, null);
    assert.equal(empty.projects[0].everyone, true);
    assert.deepEqual(empty.notes.map((note) => note.text), [
      'Ada Lovelace has no sign-in recorded.',
      'Sam Cole has no sign-in recorded.',
      'Alpha has not been opened by anyone.',
    ]);
    assert.equal(recordSignIn(db, bot.id), false);
    assert.equal(recordProjectView(db, projectId, bot.id), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_events').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_views').get().n, 0);

    const old = noon(shiftDate(todayDate(), -8));
    assert.equal(recordSignIn(db, sam.id, old), true);
    const quiet = auditBoard(db).people.find((person) => person.id === sam.id);
    assert.equal(quiet.weekCount, 0);
    assert.equal(quiet.stale, true);
    assert.match(auditBoard(db).notes.find((note) => note.tone === 'quiet' && note.text.includes('Sam Cole')).text, /has not signed in for \d+ days/);

    assert.equal(recordSignIn(db, ada.id), true);
    assert.equal(recordSignOut(db, ada.id), true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE user_id = ? AND action = 'sign_in'").get(ada.id).n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE user_id = ? AND action = 'sign_out'").get(ada.id).n, 1);
    const fresh = auditBoard(db).people.find((person) => person.id === ada.id);
    assert.equal(fresh.weekCount, 1);
    assert.equal(fresh.stale, false);

    const now = new Date();
    assert.equal(recordProjectView(db, projectId, ada.id, now), true);
    assert.equal(recordProjectView(db, projectId, ada.id, new Date(now.getTime() + 60 * 1000)), false);
    assert.equal(recordProjectView(db, projectId, ada.id, new Date(now.getTime() + 31 * 60 * 1000)), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_views').get().n, 2);
    const looked = auditBoard(db);
    const alpha = looked.projects[0];
    assert.equal(alpha.views, 2);
    assert.equal(alpha.people, 1);
    assert.equal(alpha.everyone, false);
    assert.deepEqual(alpha.missing, ['Sam Cole']);
    assert.equal(looked.people.find((person) => person.id === ada.id).lastProject, 'Alpha');
    assert.match(looked.notes.find((note) => note.tone === 'uneven').text, /Alpha was opened 2 times by Ada Lovelace, and not at all by Sam Cole/);

    recordSignIn(db, sam.id);
    recordProjectView(db, projectId, sam.id, new Date(now.getTime() + 40 * 60 * 1000));
    const calm = auditBoard(db);
    assert.equal(calm.projects[0].missing.length, 0);
    assert.equal(calm.projects[0].people, 2);
    assert.equal(calm.notes.some((note) => note.tone === 'uneven' || note.tone === 'noviews'), false);
    assert.equal(calm.notes.some((note) => note.text.includes('Sam Cole')), false);
    assert.equal(calm.notes.length, 0);
  } finally {
    db.close();
  }
});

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

test('the audit page is staff only and shows recorded activity', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'taskboard-audit-http-'));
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
    const anon = jar();
    const loginForm = await page(base, anon, '/login');
    const missed = await post(base, anon, '/login', {
      email: 'arshad@example.com', password: 'wrong-password', _csrf: loginForm.csrf,
    });
    assert.equal(missed.status, 302);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_events').get().n, 0);
    const admin = await login(base, 'arshad@example.com', 'super-password');
    assert.equal(admin.res.status, 302);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE action = 'sign_in'").get().n, 1);
    const users = await page(base, admin.cookies, '/users');
    await post(base, admin.cookies, '/users', {
      _csrf: users.csrf, name: 'Sam Cole', email: 'sam@example.com', password: 'password1', role: 'user',
    });
    await post(base, admin.cookies, '/users', {
      _csrf: users.csrf, name: 'Alex Kim', email: 'alex@example.com', password: 'password1', role: 'admin',
    });
    await post(base, admin.cookies, '/users', {
      _csrf: users.csrf, name: 'Quiet Person', email: 'quiet@example.com', password: 'password1', role: 'user',
    });
    const sam = await login(base, 'sam@example.com', 'password1');
    const samHome = await page(base, sam.cookies, '/');
    assert.doesNotMatch(samHome.text, /href="\/audit"/);
    const denied = await page(base, sam.cookies, '/audit');
    assert.equal(denied.res.status, 403);
    const alex = await login(base, 'alex@example.com', 'password1');
    assert.equal((await page(base, alex.cookies, '/audit')).res.status, 200);
    const home = await page(base, admin.cookies, '/');
    assert.match(home.text, /href="\/audit"/);
    const form = await page(base, admin.cookies, '/tasks/new');
    const created = await post(base, admin.cookies, '/tasks', {
      _csrf: form.csrf,
      title: 'Meter check',
      description: '',
      status: 'todo',
      priority: '',
      due_date: '',
      assignee_id: '',
      project_id: '',
      new_project: 'Alpha',
    });
    const taskId = Number(created.headers.get('location').match(/\/tasks\/(\d+)/)[1]);
    const projectId = db.prepare("SELECT id FROM projects WHERE name = 'Alpha'").get().id;
    await post(base, admin.cookies, '/tasks', {
      _csrf: form.csrf,
      title: 'Loose cable',
      description: '',
      status: 'todo',
      priority: '',
      due_date: '',
      assignee_id: '',
      project_id: '',
      new_project: '',
    });
    const before = await page(base, admin.cookies, '/audit');
    assert.match(before.text, /<th>Person<\/th><th>Last sign-in<\/th><th>This week<\/th><th>Last project opened<\/th>/);
    assert.match(before.text, /<th>Project<\/th><th>Views<\/th><th>People<\/th><th>Last viewed<\/th><th>Not opened<\/th>/);
    assert.match(before.text, /Login activity/);
    assert.match(before.text, /Who is looking/);
    assert.match(before.text, /Worth a look/);
    assert.match(before.text, /No sign-in recorded/);
    assert.match(before.text, /Alpha has not been opened by anyone/);
    assert.match(before.text, /No views/);
    assert.match(before.text, />Everyone</);
    assert.match(before.text, />Never</);
    assert.doesNotMatch(before.text, /No project/);
    assert.doesNotMatch(before.text, / style=/);
    assert.equal(auditBoard(db).people.some((person) => person.name === 'Grok'), false);
    await page(base, admin.cookies, '/?project=none');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_views').get().n, 0);
    await page(base, admin.cookies, `/?project=${projectId}`);
    await page(base, admin.cookies, `/?project=${projectId}`);
    await page(base, admin.cookies, `/tasks/${taskId}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_views WHERE project_id = ?').get(projectId).n, 1);
    const after = await page(base, admin.cookies, '/audit');
    assert.match(after.text, /Alpha/);
    assert.match(after.text, />1</);
    assert.doesNotMatch(after.text, /Alpha has not been opened by anyone/);
    assert.match(after.text, /Today, /);
    const left = await post(base, admin.cookies, '/logout', { _csrf: after.csrf });
    assert.equal(left.status, 302);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE action = 'sign_out'").get().n, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
