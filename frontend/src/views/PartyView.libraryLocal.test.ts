import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { usePartyStore } from '@/stores/party'
import PartyView from './PartyView.vue'

/**
 * The library panel belongs to whoever opened it. It used to be a shared
 * "editor" state: one client's Browse/Hide click emitted `toggle_library`,
 * the server fanned it out to the room, and every other viewer's panel moved
 * with it. Browsing is a solo action -- it must not leave this client.
 */

const socket = vi.hoisted(() => ({
  emit: vi.fn(), prepare: vi.fn(), connect: vi.fn(), disconnect: vi.fn(),
  on: vi.fn(), off: vi.fn(), connected: true,
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'B39AZ' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
  onBeforeRouteLeave: vi.fn(),
}))

vi.mock('@/stores/socket', () => ({ useSocketStore: () => socket }))

// These tests exercise the party shell. Vue Test Utils may resolve an async
// child even when its rendered tag is stubbed, so mock the unrelated modules
// too. Their CSS must not load after this test environment has been destroyed.
vi.mock('@/components/LibraryBrowser.vue', () => ({
  __esModule: true,
  default: { name: 'LibraryBrowser', template: '<div />' },
}))
vi.mock('@/components/EmojiPicker.vue', () => ({
  __esModule: true,
  default: { name: 'EmojiPicker', template: '<div />' },
}))
vi.mock('@/components/JoinVoteModal.vue', () => ({
  __esModule: true,
  default: { name: 'JoinVoteModal', template: '<div />' },
}))
vi.mock('@/components/JoinWaitingRoom.vue', () => ({
  __esModule: true,
  default: { name: 'JoinWaitingRoom', template: '<div />' },
}))

let pinia: ReturnType<typeof createPinia>

async function joinedViewer(isHost = true) {
  const party = usePartyStore()
  vi.spyOn(party, 'join').mockResolvedValue(undefined as never)
  const auth = useAuthStore()
  vi.spyOn(auth, 'refresh').mockResolvedValue(undefined)
  auth.isHost = isHost
  auth.partyUnlocked = true

  const wrapper = mount(PartyView, {
    global: {
      plugins: [pinia],
      stubs: {
        LibraryBrowser: true,
        VideoPlayer: true,
        VideoControls: true,
        EmojiPicker: true,
        JoinVoteModal: true,
        JoinWaitingRoom: true,
        EmbyLoginModal: true,
        RouterLink: true,
        Teleport: true,
      },
    },
  })
  party.users = ['Alice']
  party.partyId = 'B39AZ'
  await nextTick()
  await nextTick()
  return { wrapper }
}

function libraryButton(wrapper: Awaited<ReturnType<typeof joinedViewer>>['wrapper']) {
  const button = wrapper.findAll('button')
    .find((candidate) => candidate.text() === 'Browse Library')
  expect(button, 'no way to open the library').toBeTruthy()
  return button!
}

describe('the library panel is local to each viewer', () => {
  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    vi.restoreAllMocks()
    socket.emit.mockClear()
    socket.on.mockClear()
    localStorage.setItem('emby-watchparty-username', 'Alice')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
  })

  it('opens and closes without emitting a room-wide toggle', async () => {
    const { wrapper } = await joinedViewer()

    await libraryButton(wrapper).trigger('click')
    await flushPromises()
    expect(wrapper.find('library-browser-stub').exists()).toBe(true)

    const hide = wrapper.findAll('button')
      .find((candidate) => candidate.text() === 'Hide Library')
    await hide!.trigger('click')
    await nextTick()
    expect(wrapper.find('library-browser-stub').exists()).toBe(false)

    expect(socket.emit.mock.calls.map(([event]) => event)).not.toContain('toggle_library')
    wrapper.unmount()
  })

  it('does not listen for another viewer toggling the library', async () => {
    const { wrapper } = await joinedViewer()

    expect(socket.on.mock.calls.map(([event]) => event)).not.toContain('toggle_library')
    wrapper.unmount()
  })

  it('offers guests no way to open the library', async () => {
    const { wrapper } = await joinedViewer(false)

    const labels = wrapper.findAll('button').map((button) => button.text())
    expect(labels).not.toContain('Browse Library')
    expect(labels).not.toContain('Hide Library')
    expect(wrapper.text()).toContain('Waiting for the host to choose a video.')

    expect(socket.emit.mock.calls.map(([event]) => event)).not.toContain('toggle_library')
    wrapper.unmount()
  })
})
