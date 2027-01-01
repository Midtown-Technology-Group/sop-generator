const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const read = (file) => readFileSync(join(__dirname, "../extension/browser", file), "utf8");
const sessions = "http://127.0.0.1:8765/api/sessions";
const firstId = "0123456789abcdef0123456789abcdef";
const secondId = "fedcba9876543210fedcba9876543210";
const acknowledged = () => Response.json({ ok: true });
const unavailable = () => new Response(null, { status: 503 });

// Restarting the worker and popup preserves only chrome.storage.local.
function extension(stored = {}) {
  const requests = [];
  const replies = [];
  let listener;
  const chrome = {
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...stored }),
        set: async (values) => Object.assign(stored, structuredClone(values)),
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: (message) => new Promise((resolve) => {
        listener(message, {}, (reply) => resolve(structuredClone(reply)));
      }),
    },
    tabs: { onUpdated: { addListener() {} } },
  };

  async function fetch(url, { method, body }) {
    requests.push({ url, method, body: JSON.parse(body) });
    assert.ok(replies.length, "Unexpected request");
    return replies.shift();
  }
  runInNewContext(read("background.js"), { chrome, fetch });

  async function popup() {
    const elements = {};
    for (const [, id] of read("popup.html").matchAll(/\bid="([^"]+)"/g)) {
      elements[id] = { value: "", addEventListener(type, fn) { this[type] = fn; } };
    }
    const document = { getElementById: (id) => elements[id] };
    runInNewContext(read("popup.js"), { chrome, document });
    await new Promise(setImmediate); // Let the popup's get-state message finish.
    return elements;
  }
  return { stored, requests, replies, popup, send: chrome.runtime.sendMessage };
}

test("Stop exposes just the acknowledged ID immediately and after reopening", async () => {
  const app = extension();
  const ui = await app.popup();
  assert.equal(ui.status.textContent, "Idle");
  assert.equal(ui.receipt.hidden, true);
  app.replies.push(Response.json({ id: firstId }), acknowledged(), acknowledged());
  ui.title.value = "Invented title";
  await ui.start.click();
  assert.equal(ui.status.textContent, "Recording");
  const event = { type: "click", url: "https://example.test/", label: "Example" };
  assert.deepEqual(await app.send({ type: "capture-event", event }), { ok: true });
  await ui.stop.click();
  assert.equal(app.requests[2].url, `${sessions}/${firstId}/events`);
  assert.equal(app.requests[2].method, "POST");
  assert.equal(app.requests[2].body.type, "stop");
  assert.deepEqual(app.stored, {
    sessionId: null, recording: false, paused: false, lastStoppedSessionId: firstId,
  });
  assert.equal(ui.status.textContent, "Idle");
  assert.equal(ui.receipt.hidden, false);
  assert.equal(ui["session-id"].value, firstId);

  const restarted = extension(app.stored);
  const reopened = await restarted.popup();
  assert.equal(reopened.receipt.hidden, false);
  assert.equal(reopened["session-id"].value, firstId);
  assert.equal(reopened.start.disabled, false);
  assert.equal(reopened.stop.disabled, true);
  const skipped = await restarted.send({ type: "capture-event", event });
  assert.deepEqual(skipped, { ok: false, skipped: true });
  assert.equal((await restarted.send({ type: "stop" })).state.lastStoppedSessionId, firstId);
  assert.deepEqual(restarted.requests, []);
});

test("a failed Stop preserves recording or pause, and a paused Stop can be retried", async () => {
  const app = extension({ sessionId: firstId, recording: true, paused: false });
  const ui = await app.popup();
  app.replies.push(unavailable(), acknowledged());
  await ui.stop.click();
  assert.match(ui.message.textContent, /503/);
  assert.equal(ui.status.textContent, "Recording");
  assert.equal(ui.receipt.hidden, true);
  await ui.pause.click();
  assert.equal(ui.status.textContent, "Paused");
  assert.equal(ui.stop.disabled, false);
  const skipped = await app.send({ type: "capture-event", event: { type: "click" } });
  assert.deepEqual(skipped, { ok: false, skipped: true });
  for (const failure of [Response.json({ ok: false }), new Response("unconfirmed")]) {
    app.replies.push(failure);
    await ui.stop.click();
    assert.equal(ui.message.className, "error");
    assert.match(ui.message.textContent, /^The companion /);
    assert.doesNotMatch(ui.message.textContent, /unconfirmed/);
    assert.equal(ui.status.textContent, "Paused");
    assert.equal(ui.receipt.hidden, true);
    assert.deepEqual(app.stored, { sessionId: firstId, recording: true, paused: true });
  }
  app.replies.push(acknowledged());
  await ui.stop.click();
  assert.equal(ui.status.textContent, "Idle");
  assert.equal(ui["session-id"].value, firstId);
  const types = app.requests.map(({ body }) => body.type);
  assert.deepEqual(types, ["stop", "pause", "stop", "stop", "stop"]);
});

test("only a successful new Start clears the receipt, then the next Stop replaces it", async () => {
  const app = extension({ lastStoppedSessionId: firstId });
  const ui = await app.popup();
  for (const failure of [unavailable(), Response.json({}), new Response("unconfirmed")]) {
    app.replies.push(failure);
    await ui.start.click();
    assert.equal(ui.message.className, "error");
    assert.doesNotMatch(ui.message.textContent, /unconfirmed/);
    assert.equal(ui["session-id"].value, firstId);
    assert.equal(app.stored.lastStoppedSessionId, firstId);
  }
  app.replies.push(Response.json({ id: secondId }), acknowledged());
  await ui.start.click();
  assert.equal(ui.status.textContent, "Recording");
  assert.equal(ui.receipt.hidden, true);
  assert.equal(ui["session-id"].value, "");
  assert.deepEqual(app.stored, {
    sessionId: secondId, recording: true, paused: false, lastStoppedSessionId: null,
  });
  await ui.stop.click();
  assert.equal(ui["session-id"].value, secondId);
  assert.equal(app.stored.lastStoppedSessionId, secondId);
});

test("a delayed duplicate Stop cannot replace a newer active session", async () => {
  const app = extension({ sessionId: firstId, recording: true, paused: false });
  let confirm;
  app.replies.push(new Promise((resolve) => { confirm = resolve; }));
  const pending = app.send({ type: "stop" });
  await new Promise(setImmediate);
  assert.equal(app.requests[0].body.type, "stop");
  assert.deepEqual(app.stored, { sessionId: firstId, recording: true, paused: false });

  app.replies.push(acknowledged(), Response.json({ id: secondId }));
  await app.send({ type: "stop" });
  await app.send({ type: "start" });
  confirm(acknowledged());
  assert.equal((await pending).state.sessionId, secondId);
  assert.equal(app.stored.recording, true);
  assert.equal(app.stored.lastStoppedSessionId, null);
});
