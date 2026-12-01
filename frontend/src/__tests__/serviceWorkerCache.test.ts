import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

it('leaves router responses to the network and still handles hashed chunks', () => {
  const origin = 'https://example.test';
  const addEventListener = jest.fn();
  runInNewContext(readFileSync(path.join(__dirname, '../../public/sw.js'), 'utf8'), {
    URL, self: { location: { origin }, addEventListener }, caches: { match: async () => ({}) },
  });
  const [, handleFetch] = addEventListener.mock.calls.find(([type]) => type === 'fetch')!;
  function intercepts(pathname: string, headers = new Headers()) {
    const respondWith = jest.fn();
    handleFetch({ request: { method: 'GET', url: origin + pathname, headers }, respondWith });
    return respondWith.mock.calls.length > 0;
  }
  expect(intercepts('/game/ROOM', new Headers({ RSC: '1' }))).toBe(false);
  expect(intercepts('/game/ROOM?_rsc=abc')).toBe(false);
  expect(intercepts('/_next/static/chunks/abc123.js')).toBe(true);
});
