// Takes every screenshot of shots-app.mjs and shots-extension.mjs, in light and dark, at 2x.
// Usage (through run.sh): [--only <text>[,<text>]] [--engine chromium|webkit]
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";
import { installChromeStub } from "./chrome-stub.js";
import { appShots, MAIN } from "./shots-app.mjs";
import { extensionShots, SITES } from "./shots-extension.mjs";
import viteConfig from "./vite.config.mjs";

const { values: args } = parseArgs({ options: { only: { type: "string", default: "" }, engine: { type: "string" } } });
if (args.engine && !["chromium", "webkit"].includes(args.engine)) throw new Error(`unknown engine ${args.engine}`);

const here = fileURLToPath(new URL(".", import.meta.url));
const extensionDir = join(here, "../../extension");
const out = join(here, "out");
const WORKERS = 5;
/** The same moment as `NOW` in seed.ts, so relative dates and countdowns never change. */
const NOW = Date.UTC(2026, 5, 15, 8, 24, 0);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

const messages = Object.fromEntries(await Promise.all(["en", "de"].map(async (lang) => [
  lang, JSON.parse(await readFile(join(extensionDir, `_locales/${lang}/messages.json`), "utf8")),
])));
const manifest = JSON.parse(await readFile(join(extensionDir, "manifest.json"), "utf8"));
const contentScripts = manifest.content_scripts.flatMap((entry) => entry.js);

const server = await createServer(viteConfig);
await server.listen();
const base = `http://127.0.0.1:${viteConfig.server.port}/`;

async function prepareApp(page, shot, theme) {
  await page.clock.setFixedTime(NOW);
  await page.goto(`${base}?theme=${theme}&${shot.at ?? ""}${shot.hash ?? ""}`);
  await page.locator("#app > *").first().waitFor();
  await page.waitForLoadState("networkidle");
}

async function prepareExtension(page, shot) {
  // Extension files, the invented shop, and nothing else: no request may leave the machine.
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (shot.site && url.hostname === "shop.oakpine.example") return route.fulfill({ contentType: "text/html", body: SITES[shot.site] });
    const file = normalize(join(extensionDir, decodeURIComponent(url.pathname)));
    if (url.hostname !== "extension.lab" || !file.startsWith(extensionDir)) return route.abort();
    try {
      return await route.fulfill({ contentType: TYPES[extname(file)] ?? "application/octet-stream", body: await readFile(file) });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  const tab = { id: 1, url: shot.tabUrl ?? "https://github.com/login", active: true, title: "Sign in" };
  const language = shot.language ?? "en";
  // The full lab can run for longer than a prompt's lifetime. Start this fixture
  // with a fresh lifetime when its page opens, just as a new browser prompt would.
  const replies = structuredClone(shot.replies);
  if (replies?.getPrompt?.prompt) replies.getPrompt.prompt.expiresAt = Date.now() + 60_000;
  await page.addInitScript(installChromeStub, {
    messages: messages[language], language, replies, tab,
    frames: shot.frames ?? [], storage: shot.storage ?? {},
  });
  if (shot.page) await page.goto(`https://extension.lab/${shot.page}`);
  else {
    await page.goto("https://shop.oakpine.example/login");
    for (const path of contentScripts) await page.addScriptTag({ content: await readFile(join(extensionDir, path), "utf8") });
  }
  await page.waitForTimeout(400);
  if (replies?.getPrompt?.prompt) await page.locator(".pc-card .btn-primary").waitFor();
}

/** Popups and the tray panel are as tall as their content: cut the empty rest of the viewport off. */
const contentHeight = (page) => page.evaluate(() => {
  let height = document.body.getBoundingClientRect().bottom;
  for (const el of document.querySelectorAll('[role="menu"], [role="dialog"], [id$="-menu"]')) height = Math.max(height, el.getBoundingClientRect().bottom + 12);
  return Math.min(Math.ceil(height), window.innerHeight);
});

async function capture(browser, engine, shot, theme) {
  const size = shot.size ?? MAIN;
  const file = `${engine === "webkit" ? "webkit/" : ""}${shot.name}--${theme}.png`;
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 2, colorScheme: theme, locale: shot.language === "de" ? "de-DE" : "en-GB", reducedMotion: shot.reducedMotion, timezoneId: "Europe/Stockholm" });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  try {
    await (shot.page || shot.site ? prepareExtension : prepareApp)(page, shot, theme);
    await shot.run?.(page);
  } catch (error) {
    problems.push(String(error.message).split("\n")[0]);
  }
  await page.waitForTimeout(450); // let the entry transitions finish
  const fits = shot.page?.startsWith("popup") || shot.name.startsWith("tray");
  const clip = fits ? { x: 0, y: 0, width: size.width, height: await contentHeight(page) } : undefined;
  await page.screenshot({ path: join(out, file), clip, caret: "initial" });
  await context.close();
  return { file, size, problems };
}

const jobs = { chromium: [...appShots, ...extensionShots], webkit: appShots };
const engines = Object.entries({ chromium, webkit }).filter(([name]) => !args.engine || args.engine === name);
if (!args.only && !args.engine) await rm(out, { recursive: true, force: true });
await mkdir(join(out, "webkit"), { recursive: true });

const results = [];
const started = Date.now();
await Promise.all(engines.map(async ([engine, type]) => {
  const browser = await type.launch();
  const queue = jobs[engine].filter((shot) => args.only.split(",").some((text) => shot.name.includes(text))).flatMap((shot) => ["light", "dark"].map((theme) => [shot, theme]));
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) results.push(await capture(browser, engine, ...job));
  }));
  await browser.close();
}));
await server.close();

const files = (await readdir(out, { recursive: true })).filter((name) => name.endsWith(".png")).sort();
await writeFile(join(out, "INDEX.md"), `# UI screenshots\n\n2x PNG files. The app is taken in Chromium and, under \`webkit/\`, in WebKit (the macOS webview engine).\n\n${files.map((name) => `- [${name}](${name})`).join("\n")}\n`);
const failed = results.filter((result) => result.problems.length > 0);
for (const { file, problems } of failed) console.error(`FAILED ${file}: ${problems.join("; ")}`);
console.log(`${results.length} screenshots, ${failed.length} failed, ${Math.round((Date.now() - started) / 1000)} s: ${out}`);
process.exit(failed.length > 0 ? 1 : 0);
