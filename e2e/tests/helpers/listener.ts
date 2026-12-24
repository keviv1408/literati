import { expect, type Page, type Response } from '@playwright/test';

/** One answer or message that a server sent to a device. The text is null when no answer came or its body could not be read. */
export interface Heard {
  from: string;
  text: Promise<string | null>;
}

const FETCH_LIMIT_MS = 30_000;

/** Playwright gives '' for a body that Chrome dropped. Only an answer that says it is empty is believed. */
async function _textOf(response: Response): Promise<string | null> {
  const text = await response.text().catch(() => null);
  const isEmpty = response.status() === 204 || response.headers()['content-length'] === '0';
  return text || isEmpty ? text : null;
}

/**
 * Keeps every message under /ws/ and every page, fetch and xhr answer that this page gets. Call it before the first goto.
 * Answers from addresses that start with one of `readFirst`, such as `http://localhost:3012/api/`, are read on their way
 * to the page, because Chrome drops the body of an answer that the page does not wait for.
 */
export async function listen(page: Page, readFirst: string[]): Promise<Heard[]> {
  const heard: Heard[] = [];
  const isReadFirst = (url: string) => readFirst.some(start => url.startsWith(start));
  page.on('websocket', (socket) => {
    const from = new URL(socket.url()).pathname;
    if (from.startsWith('/ws/')) socket.on('framereceived', ({ payload }) => heard.push({ from, text: Promise.resolve(String(payload)) }));
  });
  await page.route(({ href }) => isReadFirst(href), async (route) => {
    const response = await route.fetch({ timeout: FETCH_LIMIT_MS }).catch(() => null);
    const text = await response?.text().catch(() => null) ?? null;
    if (page.isClosed()) return;
    heard.push({ from: new URL(route.request().url()).pathname, text: Promise.resolve(text) });
    // After a failure the page gets a failed request and shows its own error.
    await (response && text !== null ? route.fulfill({ response }) : route.abort()).catch(() => {});
  });
  page.on('response', (response) => {
    if (isReadFirst(response.url()) || !['document', 'fetch', 'xhr'].includes(response.request().resourceType())) return;
    heard.push({ from: new URL(response.url()).pathname, text: _textOf(response) });
  });
  return heard;
}

/** Where the servers sent any of these names, in upper or lower case, since the message with this number. Fails when an answer could not be read. */
export async function mentions(heard: Heard[], names: string[], since = 0): Promise<string[]> {
  const messages = await Promise.all(heard.slice(since).map(async ({ from, text }) => ({ from, text: await text })));
  const unread = messages.filter(({ text }) => text === null).map(({ from }) => from);
  expect(unread, 'answers that could not be read').toEqual([]);
  return messages.flatMap(({ from, text }) => names.filter(name => text?.toLowerCase().includes(name.toLowerCase())).map(name => `${from}: ${name}`));
}
