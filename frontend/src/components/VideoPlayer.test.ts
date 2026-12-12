import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import VideoPlayer from './VideoPlayer.vue'

const hlsMock = vi.hoisted(() => ({
  supported: false,
  constructed: vi.fn(),
}))

vi.mock('hls.js', () => ({
  default: class FakeHls {
    static Events = {
      MEDIA_ATTACHED: 'mediaAttached',
      MANIFEST_PARSED: 'manifestParsed',
      ERROR: 'error',
    }

    static ErrorTypes = {
      NETWORK_ERROR: 'networkError',
      MEDIA_ERROR: 'mediaError',
    }

    static isSupported() {
      return hlsMock.supported
    }

    constructor() {
      hlsMock.constructed()
    }

    attachMedia() {}

    loadSource() {}

    on() {}

    // The component registers its loadSource hook with once(), so the stub
    // needs it or every mount throws before reaching what these tests are
    // actually about.
    once() {}

    destroy() {}
  },
}))

describe('VideoPlayer native HLS support', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    hlsMock.supported = false
    hlsMock.constructed.mockClear()
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably')
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  })

  it('prefers native HLS on iPhone when Hls.js also reports support', () => {
    hlsMock.supported = true
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('')
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    )

    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })

    expect(wrapper.get('video').attributes('src')).toBe('/hls/native/master.m3u8')
    expect(hlsMock.constructed).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    [
      'Android Chrome',
      'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',
    ],
    [
      'desktop Safari',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
    ],
  ])('keeps %s on Hls.js when MediaSource is supported', (_browser, userAgent) => {
    hlsMock.supported = true
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent)

    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/managed/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })

    expect(hlsMock.constructed).toHaveBeenCalledOnce()
    expect(wrapper.get('video').attributes('src')).toBeUndefined()
    wrapper.unmount()
  })

  it('reports iOS autoplay blocking through the public component event', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(
      new DOMException('User gesture required', 'NotAllowedError'),
    )

    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: true,
      },
    })

    await wrapper.get('video').trigger('loadedmetadata')
    await Promise.resolve()

    expect(wrapper.emitted('autoplay-blocked')).toHaveLength(1)
    wrapper.unmount()
  })

  it('forwards a play started while the stream-settle guard is active', async () => {
    vi.useFakeTimers()
    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })
    const video = wrapper.get('video').element as HTMLVideoElement
    let paused = true
    Object.defineProperty(video, 'paused', {
      configurable: true,
      get: () => paused,
    })

    await wrapper.get('video').trigger('loadedmetadata')
    paused = false
    await wrapper.get('video').trigger('play')
    expect(wrapper.emitted('play')).toBeUndefined()

    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('play')).toHaveLength(1)

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('stays silent when the guard releases and the viewer never pressed play', async () => {
    // The other side of the same condition. Reconciling unconditionally
    // would have every viewer announce a play 500ms after their stream
    // settles, which starts the film for a room that chose to stay paused --
    // and the case above cannot see that, because it sets paused = false.
    vi.useFakeTimers()
    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })
    const video = wrapper.get('video').element as HTMLVideoElement
    Object.defineProperty(video, 'paused', { configurable: true, get: () => true })

    await wrapper.get('video').trigger('loadedmetadata')
    await vi.advanceTimersByTimeAsync(500)

    expect(wrapper.emitted('play')).toBeUndefined()

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('stays silent when the room is already playing', async () => {
    // props.playing true means the party is already running, so there is
    // nothing to reconcile and an emit here is an echo the room does not need.
    vi.useFakeTimers()
    // playing: true makes loadedmetadata call video.play(), which jsdom does
    // not implement. Left alone it returns undefined and the component's
    // .catch throws an unhandled error that fails the whole run.
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: true,
      },
    })
    const video = wrapper.get('video').element as HTMLVideoElement
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false })

    await wrapper.get('video').trigger('loadedmetadata')
    await vi.advanceTimersByTimeAsync(500)

    expect(wrapper.emitted('play')).toBeUndefined()

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('on touch, first tap reveals hidden controls without toggling playback', async () => {
    vi.useFakeTimers()
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})

    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })
    const video = wrapper.get('video')
    const videoEl = video.element as HTMLVideoElement
    Object.defineProperty(videoEl, 'paused', { configurable: true, get: () => false })

    await video.trigger('playing')
    await vi.advanceTimersByTimeAsync(2600)
    expect(wrapper.classes()).toContain('is-idle')

    await video.trigger('pointerdown', { pointerType: 'touch' })
    await video.trigger('click')

    expect(wrapper.classes()).not.toContain('is-idle')
    expect(playSpy).not.toHaveBeenCalled()
    expect(pauseSpy).not.toHaveBeenCalled()
    expect(wrapper.emitted('pause')).toBeUndefined()

    // Touch gets the same auto-hide as mouse: left alone, the revealed
    // chrome hides again after the delay -- and hiding is not a pause.
    await vi.advanceTimersByTimeAsync(2600)
    expect(wrapper.classes()).toContain('is-idle')
    expect(pauseSpy).not.toHaveBeenCalled()
    expect(wrapper.emitted('pause')).toBeUndefined()

    // Reveal again, then the explicit control tap pauses.
    await video.trigger('pointerdown', { pointerType: 'touch' })
    await video.trigger('click')
    expect(wrapper.classes()).not.toContain('is-idle')

    // Second action should be an explicit control tap, not a video-surface tap.
    const pauseButton = wrapper.get('.player-controls button.icon-btn')
    await pauseButton.trigger('click')
    expect(pauseSpy).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('releases the native HLS request when the player unmounts', () => {
    const wrapper = mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
      },
    })
    const video = wrapper.get('video').element as HTMLVideoElement
    expect(video.getAttribute('src')).toBe('/hls/native/master.m3u8')

    wrapper.unmount()

    expect(video.getAttribute('src')).toBeNull()
    expect(video.load).toHaveBeenCalledOnce()
  })
})

describe('VideoPlayer subtitle overlay', () => {
  interface FakeCue {
    text: string
    startTime: number
    endTime: number
    getCueAsHTML: () => DocumentFragment
  }

  // jsdom has no real TextTrack pipeline, so stand in a track object with
  // the slice the overlay uses: mode, activeCues, cuechange listeners.
  function fakeCue(text: string, startTime = 0, endTime = 5): FakeCue {
    return {
      text,
      startTime,
      endTime,
      getCueAsHTML() {
        const fragment = document.createDocumentFragment()
        fragment.appendChild(document.createTextNode(text))
        return fragment
      },
    }
  }

  function fakeTrack(cues: FakeCue[], mode: string = 'showing') {
    const listeners = new Map<string, Array<() => void>>()
    return {
      mode,
      activeCues: cues as unknown as TextTrackCueList,
      addEventListener(type: string, listener: () => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.set(type, (listeners.get(type) ?? []).filter((fn) => fn !== listener))
      },
      fire(type: string) {
        for (const listener of listeners.get(type) ?? []) listener()
      },
    }
  }

  // A <track> element for subtitle stream index 3, the URL shape the
  // player matches activeSubtitleIndex against.
  function appendSubtitleTrack(wrapper: ReturnType<typeof mount>, track: unknown) {
    const video = wrapper.get('video').element as HTMLVideoElement
    const element = document.createElement('track')
    element.kind = 'subtitles'
    element.label = 'English'
    element.src = 'http://localhost/api/v2/items/item-1/subtitles/source-1/3'
    Object.defineProperty(element, 'track', { value: track })
    video.appendChild(element)
    return element
  }

  function mountPlayer(props: Record<string, unknown> = {}) {
    setActivePinia(createPinia())
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    return mount(VideoPlayer, {
      props: {
        streamUrl: '/hls/native/master.m3u8',
        title: 'Movie',
        playing: false,
        activeSubtitleIndex: 3,
        ...props,
      },
    })
  }

  it('paints the selected track cues in the overlay and takes the track off native rendering', async () => {
    const wrapper = mountPlayer()
    const track = fakeTrack([fakeCue('Hello party')])
    appendSubtitleTrack(wrapper, track)

    await vi.waitFor(() => {
      expect(wrapper.get('.subtitle-overlay').text()).toContain('Hello party')
    })
    // 'hidden' is the app-rendered contract: cues still evaluate, but the
    // browser does not also paint them underneath the control bar.
    expect(track.mode).toBe('hidden')
    expect(wrapper.get('.subtitle-overlay').isVisible()).toBe(true)

    wrapper.unmount()
  })

  it('repaints when cuechange reports a new active cue', async () => {
    const wrapper = mountPlayer()
    const track = fakeTrack([fakeCue('First line', 0, 5)])
    appendSubtitleTrack(wrapper, track)
    await vi.waitFor(() => {
      expect(wrapper.get('.subtitle-overlay').text()).toContain('First line')
    })

    track.activeCues = [fakeCue('Second line', 5, 9)] as unknown as TextTrackCueList
    track.fire('cuechange')
    await flushPromises()

    expect(wrapper.get('.subtitle-overlay').text()).toContain('Second line')
    expect(wrapper.get('.subtitle-overlay').text()).not.toContain('First line')

    wrapper.unmount()
  })

  it('clears the overlay when no subtitle is selected', async () => {
    const wrapper = mountPlayer()
    const track = fakeTrack([fakeCue('Hello party')])
    appendSubtitleTrack(wrapper, track)
    await vi.waitFor(() => {
      expect(wrapper.get('.subtitle-overlay').text()).toContain('Hello party')
    })

    await wrapper.setProps({ activeSubtitleIndex: null })
    await flushPromises()

    expect(wrapper.get('.subtitle-overlay').text()).toBe('')
    expect(wrapper.get('.subtitle-overlay').isVisible()).toBe(false)

    wrapper.unmount()
  })

  it('publishes the measured controls lift for the overlay offset', async () => {
    const wrapper = mountPlayer({ activeSubtitleIndex: null })
    await flushPromises()

    // jsdom has no layout, so the measured bar is 0px tall at a 0px bottom
    // offset; the 10px gap is what remains. The CSS lift itself (bar below
    // the captions while visible, captions back at the bottom when idle)
    // is exercised in a real browser.
    expect(wrapper.attributes('style') ?? '').toContain('--controls-lift')

    wrapper.unmount()
  })
})
