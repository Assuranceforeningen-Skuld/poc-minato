const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "public/index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];

function render(fetch) {
  assert.ok(script, "home page contains an inline form script");
  const quotes = {
    children: [],
    append(node) { this.children.push(node); },
    replaceChildren() { this.children = []; }
  };
  const status = { textContent: "" };
  const input = { value: "" };
  const button = { disabled: false };
  const more = { hidden: true, disabled: false, addEventListener(event, callback) { assert.equal(event, "click"); this.click = callback; } };
  const form = {
    querySelector(selector) { assert.equal(selector, "button"); return button; },
    addEventListener(event, callback) { assert.equal(event, "submit"); this.submit = callback; }
  };
  const nodes = { "#saved-quotes": quotes, "#quote-status": status, "#quote": input, "#quote-form": form, "#more-quotes": more };
  const document = {
    querySelector(selector) { assert.ok(nodes[selector], selector); return nodes[selector]; },
    createElement(tag) { assert.equal(tag, "blockquote"); return { textContent: "" }; }
  };
  vm.runInNewContext(script, { document, fetch }, { timeout: 1000 });
  return { quotes, status, input, button, form, more };
}

const response = (quotes = [], nextBefore = null) => ({ ok: true, json: async () => ({ quotes, nextBefore }) });
const tick = () => new Promise(resolve => setImmediate(resolve));

test("form loads persisted quotes as inert text and posts trimmed user input", async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (options?.method === "POST") return { ok: true };
    return response(calls.length === 1 ? ["<img src=x onerror=alert(1)>"] : ["Saved quote"]);
  };
  const page = render(fetch);
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“<img src=x onerror=alert(1)>”"]);
  page.input.value = "  Saved quote  ";
  let prevented = false;
  await page.form.submit({ preventDefault() { prevented = true; }, currentTarget: page.form });
  assert.equal(prevented, true);
  assert.equal(calls[1].url, "/api/quotes");
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { quote: "Saved quote" });
  assert.equal(page.input.value, "");
  assert.equal(page.button.disabled, false);
  assert.equal(page.status.textContent, "Quote saved to your account.");
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“Saved quote”"]);
});

test("form does not submit blank input and preserves input on failed save", async () => {
  const calls = [];
  const page = render(async (url, options) => {
    calls.push({ url, options });
    if (options?.method === "POST") return { ok: false };
    return response();
  });
  await tick();
  page.input.value = "  \n ";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  assert.equal(page.status.textContent, "Please enter a quote.");
  assert.equal(calls.length, 1);
  page.input.value = "Keep me";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  assert.equal(page.input.value, "Keep me");
  assert.equal(page.button.disabled, false);
  assert.equal(page.status.textContent, "Could not save your quote. Please try again.");
});

test("form reports initial load failure", async () => {
  const page = render(async () => { throw new Error("offline"); });
  await tick();
  assert.equal(page.status.textContent, "Could not load quotes. Please try reloading the page.");
});

test("load older quotes appends pages, and a later refresh wins an overlapping older load", async () => {
  let releaseOlder;
  const older = new Promise(resolve => { releaseOlder = resolve; });
  const calls = [];
  const page = render(async (url, options) => {
    calls.push(url);
    if (options?.method === "POST") return { ok: true };
    if (url.includes("before=")) return older;
    return response(calls.length === 1 ? ["latest"] : ["new latest", "latest"], calls.length === 1 ? "42" : null);
  });
  await tick();
  assert.equal(page.more.hidden, false);
  page.more.click();
  await tick();
  assert.equal(calls[1], "/api/quotes?before=42");
  assert.equal(page.more.disabled, true);
  page.input.value = "new latest";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  releaseOlder(response(["stale older"], null));
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“new latest”", "“latest”"]);
  assert.equal(page.more.hidden, true);
  assert.equal(page.status.textContent, "Quote saved to your account.");
});

test("older pages append without clearing previously loaded quotes", async () => {
  const page = render(async url => url.includes("before=") ? response(["older"]) : response(["newer"], "7"));
  await tick();
  page.more.click();
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“newer”", "“older”"]);
  assert.equal(page.more.hidden, true);
});

test("initial request resolving after a saved quote cannot overwrite the refreshed list", async () => {
  let releaseInitial;
  const initial = new Promise(resolve => { releaseInitial = resolve; });
  let gets = 0;
  const page = render(async (url, options) => {
    if (options?.method === "POST") return { ok: true };
    return ++gets === 1 ? initial : response(["saved"]);
  });
  page.input.value = "saved";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  releaseInitial(response(["stale"]));
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“saved”"]);
  assert.equal(page.status.textContent, "Quote saved to your account.");
});

test("stale initial load failure cannot replace a successful save, including its cursor", async () => {
  let rejectInitial;
  const initial = new Promise((_, reject) => { rejectInitial = reject; });
  let gets = 0;
  const page = render(async (url, options) => {
    if (options?.method === "POST") return { ok: true };
    return ++gets === 1 ? initial : response(["saved"], "17");
  });
  page.input.value = "saved";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  rejectInitial(new Error("old load failed"));
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“saved”"]);
  assert.equal(page.status.textContent, "Quote saved to your account.");
  assert.equal(page.more.hidden, false);
  assert.equal(page.more.disabled, false);
});

test("a failed older load cannot overwrite a refreshed page or start duplicate older requests", async () => {
  let rejectOlder;
  const older = new Promise((_, reject) => { rejectOlder = reject; });
  const calls = [];
  const page = render(async (url, options) => {
    calls.push(url);
    if (options?.method === "POST") return { ok: true };
    if (url.includes("before=")) return older;
    return response(calls.length === 1 ? ["original"] : ["saved", "original"], calls.length === 1 ? "7" : null);
  });
  await tick();
  page.more.click();
  page.more.click();
  assert.equal(calls.filter(url => url.includes("before=")).length, 1);
  page.input.value = "saved";
  await page.form.submit({ preventDefault() {}, currentTarget: page.form });
  rejectOlder(new Error("old page failed"));
  await tick();
  assert.deepEqual(page.quotes.children.map(node => node.textContent), ["“saved”", "“original”"]);
  assert.equal(page.status.textContent, "Quote saved to your account.");
  assert.equal(page.more.hidden, true);
});
