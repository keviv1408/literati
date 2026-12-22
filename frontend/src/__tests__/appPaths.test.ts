import { gamePath, isAndroidBuild, roomPath, settingsPath, tutorialPath } from '@/lib/appPaths';

describe.each([
  [undefined, false, '/room/ABC123', '/game/ABC123', '/tutorial', '/settings'],
  ['android', true, '/?room=ABC123', '/?game=ABC123', '/tutorial.html', '/settings.html'],
])('build target %s', (target, android, room, game, tutorial, settings) => {
  beforeEach(() => {
    if (target) process.env.NEXT_PUBLIC_BUILD_TARGET = target;
    else delete process.env.NEXT_PUBLIC_BUILD_TARGET;
  });
  afterAll(() => { delete process.env.NEXT_PUBLIC_BUILD_TARGET; });

  it('builds the paths', () => {
    expect(isAndroidBuild()).toBe(android);
    expect(roomPath('ABC123')).toBe(room);
    expect(gamePath('ABC123')).toBe(game);
    expect(tutorialPath()).toBe(tutorial);
    expect(settingsPath()).toBe(settings);
  });
});
