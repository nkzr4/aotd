import { describe, expect, it, vi } from 'vitest';
import {
  SpotifyEmbedController,
  SpotifyPlayerCoordinator,
} from '../../components/SpotifyAutoplayEmbed';

function createMockController(withPause = true): SpotifyEmbedController & {
  pause: ReturnType<typeof vi.fn>;
  togglePlay: ReturnType<typeof vi.fn>;
} {
  const pause = vi.fn();
  const togglePlay = vi.fn();
  return {
    addListener: vi.fn(),
    play: vi.fn(),
    ...(withPause ? { pause } : {}),
    togglePlay,
  } as SpotifyEmbedController & {
    pause: ReturnType<typeof vi.fn>;
    togglePlay: ReturnType<typeof vi.fn>;
  };
}

describe('SpotifyPlayerCoordinator', () => {
  it('pauses the currently playing player when another player starts playback', () => {
    const coordinator = new SpotifyPlayerCoordinator();
    const main = createMockController(true);
    const alt1 = createMockController(true);
    const alt2 = createMockController(true);

    coordinator.register('main', main);
    coordinator.register('alt-1', alt1);
    coordinator.register('alt-2', alt2);

    // Main player starts automatically
    coordinator.notifyPlaying('main');
    expect(coordinator.getEntry('main')?.isPlaying).toBe(true);
    expect(coordinator.hasOtherPlaying('alt-1')).toBe(true);

    // User plays alternative 1 -> main must be paused, alt-2 untouched
    coordinator.notifyPlaying('alt-1');
    expect(main.pause).toHaveBeenCalledTimes(1);
    expect(alt2.pause).not.toHaveBeenCalled();
    expect(coordinator.getEntry('main')?.isPlaying).toBe(false);
    expect(coordinator.getEntry('alt-1')?.isPlaying).toBe(true);

    // User plays alternative 2 -> alt-1 paused, main not redundantly toggled
    coordinator.notifyPlaying('alt-2');
    expect(alt1.pause).toHaveBeenCalledTimes(1);
    expect(main.togglePlay).not.toHaveBeenCalled();
    expect(coordinator.getEntry('alt-1')?.isPlaying).toBe(false);
    expect(coordinator.getEntry('alt-2')?.isPlaying).toBe(true);
  });

  it('falls back to togglePlay only when pause is unavailable and player is actively playing', () => {
    const coordinator = new SpotifyPlayerCoordinator();
    const main = createMockController(false);
    delete (main as Partial<SpotifyEmbedController>).pause;
    const alt1 = createMockController(false);
    delete (alt1 as Partial<SpotifyEmbedController>).pause;

    coordinator.register('main', main);
    coordinator.register('alt-1', alt1);

    coordinator.notifyPlaying('main');
    coordinator.notifyPlaying('alt-1');
    expect(main.togglePlay).toHaveBeenCalledTimes(1);
    expect(coordinator.getEntry('main')?.isPlaying).toBe(false);

    // Already paused main should NOT be toggled back on when alt-1 pauses/resumes
    coordinator.notifyPaused('alt-1');
    coordinator.notifyPlaying('alt-1');
    expect(main.togglePlay).toHaveBeenCalledTimes(1);
  });

  it('unregisters cleaned-up players cleanly', () => {
    const coordinator = new SpotifyPlayerCoordinator();
    const main = createMockController(true);
    coordinator.register('main', main);
    coordinator.notifyPlaying('main');

    expect(coordinator.hasOtherPlaying('alt-1')).toBe(true);
    coordinator.unregister('main');
    expect(coordinator.hasOtherPlaying('alt-1')).toBe(false);
  });
});
