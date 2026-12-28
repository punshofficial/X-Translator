"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright");
const manifest = require("../manifest.json");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const scripts = manifest.content_scripts.flatMap(({ js }) => js).map(read).join("\n");
const translated = '[data-xtr-owned="translation"]';
let browser;

test.before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
});
test.after(async () => browser?.close());

function mockRuntime() {
  window.requests = [];
  window.chrome = {
    storage: {
      local: { get: (defaults, callback) => callback(defaults) },
      onChanged: { addListener: (listener) => { window.onSetting = listener; } },
    },
    runtime: {
      sendMessage({ items }, callback) {
        window.requests.push(...items.map((item) => item.plainText));
        callback({
          ok: true,
          results: items.map((item) => ({
            id: item.id,
            translatedHtml: item.html.replace("<div>", "<div>Перевод "),
            detectedLanguage: "en",
            cached: true,
          })),
        });
      },
    },
  };
}

async function thread(t, markup) {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(3000);
  await page.route("**/*", (route) => route.request().isNavigationRequest()
    ? route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="ru"><head><meta charset="utf-8">
        <style>${read("content.css")}</style>
        <script>(${mockRuntime})();</script><script>${scripts}</script></head>
        <body>${markup}</body></html>`,
    })
    : route.abort());
  await page.goto("https://x.com/alice/status/100");
  return page;
}

test("issue #1: plain articles, inline quote, late reply, original toggle and no duplicate requests", async (t) => {
  const page = await thread(t, `
    <article id="main">
      <header><div lang="en" class="whitespace-pre-wrap">Author name</div></header>
      <div lang="en" class="whitespace-pre-wrap">Main text</div>
      <div role="link"><div lang="en" class="whitespace-pre-wrap">Quote text</div></div>
      <div contenteditable="true"><div lang="en" class="whitespace-pre-wrap">Draft reply</div></div>
      <div lang="ru" class="whitespace-pre-wrap">Русский текст</div>
      <div lang="en">Other UI</div>
    </article>
    <div lang="en" class="whitespace-pre-wrap">Outside article</div>`);
  await page.waitForFunction(() => window.requests.length >= 2);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend",
      '<article id="reply"><div lang="en" class="whitespace-pre-wrap">Late reply</div></article>');
  });
  await page.locator(`#reply ${translated}`).waitFor();
  const button = page.locator('#main > [data-xtr-meta-slot] button');
  await button.click();
  assert.ok(await page.locator('#main > div[lang="en"]').first().isVisible());
  await button.click();
  await page.locator(`#main > ${translated}`).waitFor();
  assert.equal(await page.locator(translated).count(), 3);
  assert.deepEqual(await page.evaluate(() => window.requests.sort()), ["Late reply", "Main text", "Quote text"]);
  await page.evaluate(() => window.onSetting({ enabled: { newValue: false } }, "local"));
  assert.equal(await page.locator('[data-xtr-original-hidden], [data-xtr-owned]').count(), 0);
});

test("legacy, public and mixed layout nodes translate once, even after a DOM replacement", async (t) => {
  const page = await thread(t, `
    <article data-testid="tweet"><div data-testid="tweetText" lang="en">Old post</div></article>
    <article data-tweet-id="42" itemtype="https://schema.org/SocialMediaPosting">
      <meta itemprop="articleBody" content="Public post"><div dir="auto">Public post</div>
    </article>
    <article id="mixed"><div class="whitespace-pre-wrap" lang="en">
      <div data-testid="tweetText" lang="en">Mixed text</div></div>
    </article>`);
  await page.waitForFunction(() => document.querySelectorAll('[data-xtr-owned="translation"]').length >= 3);
  await page.evaluate(() => {
    const source = document.querySelector("#mixed [data-testid]");
    source.outerHTML = '<div lang="en" class="whitespace-pre-wrap">Updated text</div>';
  });
  await page.waitForFunction(() => window.requests.includes("Updated text"));
  assert.equal(await page.locator(translated).count(), 3);
  assert.deepEqual(await page.evaluate(() => window.requests.sort()),
    ["Mixed text", "Old post", "Public post", "Updated text"]);
});

test("SSR resolves an expandable main post and nested quote separately without fetch", async (t) => {
  const page = await thread(t, `
    <article>
      <a href="/alice/status/100"><time>now</time></a>
      <div lang="en" class="whitespace-pre-wrap">Main preview <button>Show more</button></div>
      <article><div lang="en" class="whitespace-pre-wrap">Quote preview <button>Show more</button></div></article>
    </article>
    <script>
      self.$R = { tsr: { rest_id: "100", details: { full_text: "Main preview with complete ending #tag https://t.co/a" },
        hashtag_entities: [{ text: "tag" }],
        url_entities: [{ url: "https://t.co/a", display_url: "example.com", expanded_url: "https://example.com/" }],
        quoted_tweet_results: { result: { rest_id: "200" } } } };
      self.__INITIAL_DATA__ = { data: { rest_id: "200", details: { full_text: "Quote preview with separate ending" } } };
    </script>`);
  await page.waitForFunction(() => document.querySelectorAll('[data-xtr-owned="translation"]').length === 2);
  const main = page.locator(`body > article > ${translated}`);
  assert.match(await main.textContent(), /Main preview with complete ending/);
  assert.equal(await main.locator('a[href="https://example.com/"]').count(), 1);
  assert.equal(await main.locator('a[href*="search?q="]').count(), 1);
  assert.match(await page.locator(`article article ${translated}`).textContent(), /Quote preview with separate ending/);
  assert.equal(await page.evaluate(() => window.requests.length), 2);
});

test("a linkless main article can use the SSR thread ID, but an unrelated reply cannot", async (t) => {
  const page = await thread(t, `
    <article id="main"><div lang="en" class="whitespace-pre-wrap">Main text <button>Show more</button></div></article>
    <article id="other"><div lang="en" class="whitespace-pre-wrap">Other text <button>Show more</button></div></article>
    <script>self.__INITIAL_DATA__ = { rest_id: "100", details: { full_text: "Main text with full ending" } };</script>`);
  await page.locator(`#main ${translated}`).waitFor();
  await page.locator('#other .xtr-inline-action').waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests), ["Main text with full ending"]);
  assert.equal(await page.locator(`#other ${translated}`).count(), 0);
});

test("late Relay fetch supplies the full text without consuming X's response", async (t) => {
  const page = await thread(t, `
    <article>
      <a href="/bob/status/300"><time>now</time></a>
      <div lang="en" class="whitespace-pre-wrap">Reply preview <button>Show more</button></div>
    </article>`);
  const full = "Reply preview with complete ending";
  await page.route("https://api.x.com/**", (route) => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "https://x.com" },
    json: { data: { rest_id: "300", details: { full_text: full } } },
  }));
  const original = await page.evaluate(async () => {
    const response = await fetch("https://api.x.com/graphql/hash/ThreadDetail");
    return (await response.json()).data.details.full_text;
  });
  assert.equal(original, full);
  await page.locator(translated).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests), [full]);
});

test("recycled article releases Russian text and ignores private chat routes", async (t) => {
  const page = await thread(t, '<article><div lang="en" class="whitespace-pre-wrap">Original post</div></article>');
  await page.locator(translated).waitFor();
  await page.evaluate(() => {
    const source = document.querySelector("article > [lang=en]");
    source.lang = "ru";
    source.textContent = "Новый текст";
  });
  await page.locator(translated).waitFor({ state: "detached" });
  assert.ok(await page.getByText("Новый текст").isVisible());
  await page.evaluate(() => {
    history.pushState({}, "", "/i/chat/123");
    document.body.innerHTML = '<article><div lang="en" class="whitespace-pre-wrap">Private message</div></article>';
  });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 150)));
  assert.deepEqual(await page.evaluate(() => window.requests), ["Original post"]);
});
