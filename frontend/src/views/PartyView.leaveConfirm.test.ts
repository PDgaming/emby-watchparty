import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth'
import { usePartyStore } from '@/stores/party'
import PartyView from './PartyView.vue'

/**
 * Leaving the party is destructive enough to ask first. Every trigger funnels
 * through one dialog: the header Leave button and a route change away from the
 * party. Cancelling must leave both the session and the current page alone.
 */

const routerPush = vi.fn()
const routeMocks = vi.hoisted(() => ({
  leaveGuard: null as null | ((to?: { name?: string }) => unknown),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'B39AZ' }, query: {} }),
  useRouter: () => ({ push: routerPush, replace: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
  onBeforeRouteLeave: (guard: () => unknown) => {
    routeMocks.leaveGuard = guard
  },
}))

vi.mock('@/stores/socket', () => ({
  useSocketStore: () => ({
    emit: vi.fn(),
    prepare: vi.fn(), connect: vi.fn(),
    disconnect: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    connected: true,
  }),
}))

// These tests exercise the party shell. Vue Test Utils may resolve an async
// child even when its rendered tag is stubbed, so mock the unrelated modules
// too. Their CSS must not load after this test environment has been destroyed.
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

function mountParty() {
  return mount(PartyView, {
    global: {
      plugins: [pinia],
      stubs: {
        VideoPlayer: true,
        VideoControls: true,
        LibraryBrowser: true,
        EmojiPicker: true,
        JoinVoteModal: true,
        JoinWaitingRoom: true,
        EmbyLoginModal: true,
        RouterLink: true,
        Teleport: true,
      },
    },
  })
}

async function settle() {
  await nextTick()
  await nextTick()
}

async function mountJoined() {
  const party = usePartyStore()
  vi.spyOn(party, 'join').mockResolvedValue(undefined as never)
  const leave = vi.spyOn(party, 'leave').mockResolvedValue(undefined as never)
  const auth = useAuthStore()
  vi.spyOn(auth, 'refresh').mockResolvedValue(undefined)

  const wrapper = mountParty()
  // The server confirmation normally assigns both of these.
  party.partyId = 'B39AZ'
  party.users = ['Alice']
  await settle()
  return { wrapper, party, leave }
}

function leaveButton(wrapper: ReturnType<typeof mountParty>) {
  return wrapper.get('button[title="Leave party"]')
}

function dialog(wrapper: ReturnType<typeof mountParty>) {
  return wrapper.get('[role="alertdialog"]')
}

function dialogButton(wrapper: ReturnType<typeof mountParty>, label: string) {
  const button = dialog(wrapper).findAll('button').find(value => value.text() === label)
  if (!button) throw new Error(`No ${label} button in the leave dialog`)
  return button
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.restoreAllMocks()
  routerPush.mockReset()
  routeMocks.leaveGuard = null
  localStorage.setItem('emby-watchparty-username', 'Alice')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('leaving through the header button', () => {
  it('asks before leaving and keeps the session when cancelled', async () => {
    const { wrapper, leave } = await mountJoined()

    await leaveButton(wrapper).trigger('click')
    expect(dialog(wrapper).text()).toContain('Leave party?')
    expect(leave).not.toHaveBeenCalled()

    await dialogButton(wrapper, 'Stay').trigger('click')
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(leave).not.toHaveBeenCalled()
    expect(routerPush).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('leaves and returns home only after the viewer confirms', async () => {
    const { wrapper, leave } = await mountJoined()

    await leaveButton(wrapper).trigger('click')
    await dialogButton(wrapper, 'Leave party').trigger('click')
    await flushPromises()

    expect(leave).toHaveBeenCalledOnce()
    expect(routerPush).toHaveBeenCalledWith('/')
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('navigating away from the party', () => {
  it('holds the route change open until the viewer cancels or confirms', async () => {
    const { wrapper, leave } = await mountJoined()
    const guard = routeMocks.leaveGuard
    expect(guard).toBeTypeOf('function')

    const navigation = guard!() as Promise<boolean>
    await settle()
    expect(dialog(wrapper).text()).toContain('Leave party?')

    await dialogButton(wrapper, 'Stay').trigger('click')
    await expect(navigation).resolves.toBe(false)
    expect(leave).not.toHaveBeenCalled()
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('leaves before resuming a confirmed route change', async () => {
    const { wrapper, leave } = await mountJoined()
    const guard = routeMocks.leaveGuard!

    const navigation = guard() as Promise<boolean>
    await settle()
    await dialogButton(wrapper, 'Leave party').trigger('click')

    await expect(navigation).resolves.toBe(true)
    expect(leave).toHaveBeenCalledOnce()
    // The pending navigation's own target resumes; nothing is pushed here.
    expect(routerPush).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('does not ask when there is no party session left to lose', async () => {
    const { wrapper, party, leave } = await mountJoined()
    party.partyId = null

    const result = await routeMocks.leaveGuard!()

    expect(result).toBe(true)
    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(leave).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('lets the viewer visit the version and admin pages without leaving', async () => {
    const { wrapper, leave } = await mountJoined()

    expect(await routeMocks.leaveGuard!({ name: 'version' })).toBe(true)
    expect(await routeMocks.leaveGuard!({ name: 'admin' })).toBe(true)

    expect(wrapper.find('[role="alertdialog"]').exists()).toBe(false)
    expect(leave).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
