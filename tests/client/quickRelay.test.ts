// @vitest-environment jsdom
/**
 * Relay mode end to end in-process: the scripted network lets nothing
 * connect, the sending device switches the session to relay mode on its own
 * (or when "Send through preprati." is pressed while a direct attempt drags
 * on), and the files arrive through (in-memory) storage while the real
 * SessionManager relays the encrypted control messages. Real timers: the key
 * agreement uses real Web Crypto.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferRole } from '../../src/shared/signaling';
import { QuickSession, type QuickSessionOptions } from '../../src/client/transfer/quickSession';
import { createRelayKeyPair } from '../../src/client/transfer/relayCrypto';
import { FakeNetwork, LoopbackSignaling, type LoopbackTransport } from '../helpers/fakeWebRtc';
import { MemoryStorage } from '../helpers/memoryRelayStorage';

const LIMITS = { maxFiles: 100, maxFileBytes: 1_000_000, maxPackageBytes: 2_000_000 };

async function until(check: () => boolean, ms = 8_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('QuickSession relay mode', () => {
  let network: FakeNetwork;
  let server: LoopbackSignaling;
  let storage: MemoryStorage;
  const sessions: QuickSession[] = [];

  beforeEach(() => {
    network = new FakeNetwork().install();
    network.canConnect = () => false; // e.g. one Wi-Fi that keeps its devices apart
    server = new LoopbackSignaling();
    storage = new MemoryStorage();
  });
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  type RelayOverrides = Partial<NonNullable<QuickSessionOptions['relay']>>;

  function device(options: QuickSessionOptions = {}, relay: RelayOverrides = {}) {
    let transport: LoopbackTransport | null = null;
    const session = new QuickSession({
      createSignaling: () => (transport = server.transport()),
      relay: { storage, limits: LIMITS, ttlSeconds: 86_400, ...relay },
      ...options,
    });
    sessions.push(session);
    return {
      session,
      get state() {
        return session.getSnapshot();
      },
      get transport() {
        return transport!;
      },
    };
  }

  async function pair(
    hostRole: TransferRole,
    {
      host: hostOptions = {},
      guestRelay = {},
    }: { host?: QuickSessionOptions; guestRelay?: RelayOverrides } = {},
  ) {
    const host = device(hostOptions);
    const guest = device({}, guestRelay);
    await host.session.host(hostRole);
    await until(() => !!host.state.session);
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });
    return { host, guest };
  }

  /** Records every phase a device goes through. */
  function phases(target: ReturnType<typeof device>) {
    const seen: string[] = [];
    target.session.subscribe(() => {
      const phase = target.state.phase;
      if (seen.at(-1) !== phase) seen.push(phase);
    });
    return seen;
  }

  it('switches to relay mode on its own when the devices can’t connect directly', async () => {
    const host = device();
    const guest = device();
    const hostPhases = phases(host);
    const guestPhases = phases(guest);
    await host.session.host('receiver');
    await until(() => !!host.state.session);
    expect(host.state.relay).toEqual({ limits: LIMITS, ttlSeconds: 86_400 });
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });

    // Nobody presses anything: the failed attempt turns into relay mode on both devices.
    await until(() => guest.state.route === 'server');
    expect(guest.state).toMatchObject({ phase: 'connecting', recovering: true, canRelay: false });
    await until(() => host.state.phase === 'connected' && guest.state.phase === 'connected');
    expect(host.state).toMatchObject({ route: 'server', recovering: false, error: null });
    expect(guest.state).toMatchObject({ route: 'server', recovering: false, error: null });
    expect(hostPhases).not.toContain('failed');
    expect(guestPhases).not.toContain('failed');
    expect(network.peers.every((pc) => pc.closed)).toBe(true);

    // The only actions left are the real ones: choose and send, accept.
    guest.session.setFiles([
      new File(['hello through the relay'], 'note.txt', { type: 'text/plain' }),
    ]);
    expect(guest.session.send()).toBe(true);
    await until(() => host.state.phase === 'awaiting-acceptance');
    expect(host.state.route).toBe('server');
    expect(host.state.transfer?.files.map((file) => file.name)).toEqual(['note.txt']);
    host.session.accept();
    await until(() => host.state.phase === 'completed' && guest.state.phase === 'completed');
    expect(await host.state.received[0]!.blob.text()).toBe('hello through the relay');
    expect(storage.packages.size).toBe(0); // deleted once delivered

    // End to end: the server relayed neither the file name nor the package key.
    const relayed = JSON.stringify(server.relayed);
    expect(relayed).not.toContain('note.txt');
    expect(relayed).not.toContain(storage.secrets[0]);
    // Signaling polls steadily while the transfer reports progress, and idles afterwards.
    expect(guest.transport.paces).toContain('live');
    expect(guest.transport.paces.at(-1)).toBe('standby');
    expect(host.transport.paces.at(-1)).toBe('standby');
  });

  it('offers a sending host’s files as soon as relay mode is up', async () => {
    const host = device({ autoOffer: true });
    const guest = device();
    host.session.setFiles([new File(['abc'], 'a.txt')]);
    await host.session.host('sender');
    await until(() => !!host.state.session);
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });
    // From scanning the code to "Accept": no other step on either device.
    await until(() => guest.state.phase === 'awaiting-acceptance');
    expect(guest.state.route).toBe('server');
    guest.session.accept();
    await until(() => guest.state.phase === 'completed' && host.state.phase === 'completed');
    expect(guest.state.received.map((file) => file.name)).toEqual(['a.txt']);
  });

  it('can replace a direct attempt that is still trying', async () => {
    network.failAfterMs = 60_000; // connectivity checks that would take a minute to fail
    const { host, guest } = await pair('receiver');
    await until(() => guest.state.phase === 'connecting' && host.state.phase === 'connecting');
    expect(guest.state.canRelay).toBe(true);
    guest.session.setFiles([new File(['quick'], 'q.txt')]);
    guest.session.useRelay();
    await until(() => host.state.phase === 'awaiting-acceptance');
    expect(network.peers.every((pc) => pc.closed)).toBe(true); // both direct attempts ended
    host.session.accept();
    await until(() => host.state.phase === 'completed');
  });

  it('doesn’t switch a selection that is too large for relay mode; tries directly again', async () => {
    const host = device({ autoOffer: true });
    const guest = device();
    host.session.setFiles([new File([new Uint8Array(3_000_000)], 'big.bin')]);
    await host.session.host('sender');
    await until(() => !!host.state.session);
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });
    // One more direct attempt instead; when that fails too, both devices explain it together.
    await until(() => host.state.phase === 'failed' && guest.state.phase === 'failed', 12_000);
    expect(host.state.failure?.diagnostics.attempt).toBe(1);
    expect(guest.state.error).toBe('connection-failed');
    expect(storage.packages.size).toBe(0);
  });

  it('tells both devices when the other one doesn’t answer, and lets the sender try again', async () => {
    const host = device();
    const guest = device({}, { answerTimeoutMs: 300 });
    await host.session.host('receiver');
    await until(() => !!host.state.session);
    // This receiver can't relay (no share storage on its side, say).
    (host.session as unknown as { relaySetup: null }).relaySetup = null;
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });
    await until(() => guest.state.error === 'relay-unanswered');
    expect(guest.state).toMatchObject({ phase: 'failed', canRelay: true, canRetry: true });
    // The sender said it had nothing left to try: the receiver explains it at once too.
    await until(() => host.state.phase === 'failed');
    expect(host.state.error).toBe('connection-failed');
  });

  it('completes relay mode when the answer comes after the sender stopped waiting', async () => {
    const { host, guest } = await pair('receiver', { guestRelay: { answerTimeoutMs: 1 } });
    guest.session.setFiles([new File(['late'], 'late.txt')]);
    await until(() => host.state.phase === 'awaiting-acceptance');
    expect(guest.state).toMatchObject({ route: 'server', error: null });
    host.session.accept();
    await until(() => host.state.phase === 'completed');
  });

  it('ignores an answer meant for a proposal it didn’t make', async () => {
    const host = device();
    const guest = device({}, { answerTimeoutMs: 5_000 });
    await host.session.host('receiver');
    await until(() => !!host.state.session);
    (host.session as unknown as { relaySetup: null }).relaySetup = null; // the receiver stays silent
    await guest.session.join({ via: 'link', sessionId: host.state.session!.id });
    await until(() =>
      server.relayed.some((m) => m.type === 'signal' && m.payload.kind === 'relay-hello'),
    );
    // An answer to some other proposal (an older one, or one the server made up).
    const [stranger, other] = [await createRelayKeyPair(), await createRelayKeyPair()];
    guest.transport.peer.send({
      type: 'signal',
      payload: { kind: 'relay-hello', key: stranger.publicKey, reply: other.publicKey },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(guest.state).toMatchObject({ phase: 'connecting', route: 'server' }); // still waiting
  });

  it('explains it when the other device leaves a relayed session after files moved', async () => {
    const { host, guest } = await pair('receiver');
    await until(() => host.state.phase === 'connected' && guest.state.phase === 'connected');
    expect(host.state.route).toBe('server');
    guest.session.setFiles([new File(['moved'], 'm.txt')]);
    guest.session.send();
    await until(() => host.state.phase === 'awaiting-acceptance');
    host.session.accept();
    await until(() => host.state.phase === 'completed');
    guest.session.dispose(); // "End session" or a closed page
    await until(() => host.state.phase === 'disconnected');
    expect(host.state.error).toBe('peer-ended');
  });

  it('waits for another device when a relayed guest leaves before anything moved', async () => {
    const { host, guest } = await pair('receiver');
    await until(() => host.state.phase === 'connected' && guest.state.phase === 'connected');
    guest.session.dispose();
    await until(() => host.state.phase === 'waiting-for-peer');
    expect(host.state).toMatchObject({ reopened: true, route: null, error: null });
  });

  it('doesn’t restart a completed relay transfer when a delayed proposal arrives', async () => {
    const { host, guest } = await pair('receiver');
    await until(() => host.state.phase === 'connected' && guest.state.phase === 'connected');
    const proposal = server.relayed.find(
      (m) => m.type === 'signal' && m.payload.kind === 'relay-hello' && !m.payload.reply,
    );
    guest.session.setFiles([new File(['once'], 'once.txt')]);
    guest.session.send();
    await until(() => host.state.phase === 'awaiting-acceptance');
    host.session.accept();
    await until(() => host.state.phase === 'completed' && guest.state.phase === 'completed');
    // The same proposal reaches the receiver again (a late or repeated delivery).
    expect(proposal?.type).toBe('signal');
    if (proposal?.type === 'signal') server.sessions.relay(guest.transport.peer, proposal.payload);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      server.relayed.filter((m) => m.type === 'signal' && m.payload.kind === 'relay-hello'),
    ).toHaveLength(2); // no new answer from the receiver
    expect(host.state.phase).toBe('completed');
    expect(host.state.received).toHaveLength(1);
  });

  it('with a stored copy, a direct attempt that drags on gives way to it within seconds', async () => {
    // A strict NAT: checks only fail after a long time (like ~17 s in real browsers).
    network.failAfterMs = 60_000;
    let wrapped = 0;
    const { host, guest } = await pair('sender', {
      host: {
        autoOffer: true,
        preferRelayWhenSlow: () => true,
        quickRelayMs: 300,
        wrapRelayStorage: (base) => {
          wrapped++;
          return base;
        },
      },
    });
    const hostPhases = phases(host);
    host.session.setFiles([new File(['stored before you scanned'], 'menu.pdf')]);
    const started = Date.now();
    await until(() => guest.state.phase === 'awaiting-acceptance', 10_000);
    // Long before the direct attempt could have failed on its own.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(host.state.route).toBe('server');
    expect(wrapped).toBe(1);
    guest.session.accept();
    await until(() => guest.state.phase === 'completed' && host.state.phase === 'completed');
    expect(await guest.state.received[0]!.blob.text()).toBe('stored before you scanned');
    expect(hostPhases).not.toContain('failed');
  });

  /** Two devices with a direct connection; `skew` moves the clock without waiting. */
  async function directPair(hostRole: TransferRole, options: QuickSessionOptions = {}) {
    network.canConnect = () => true;
    let ahead = 0;
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
    const { host, guest } = await pair(hostRole, { host: options });
    await until(() => host.state.route === 'direct' && guest.state.route === 'direct');
    const [sender, receiver] = hostRole === 'sender' ? [host, guest] : [guest, host];
    return { sender, receiver, skew: (ms: number) => void (ahead += ms) };
  }

  /** The path drops, and a repair would bring it back (for a moment). */
  const dropPath = () => {
    network.dropLinks();
    network.restoreLinks();
  };
  const silenceAfter = (bytes: number) => network.peers.forEach((pc) => pc.channel?.allow(bytes));

  const proposals = () =>
    server.relayed.flatMap((m) =>
      m.type === 'signal' && m.payload.kind === 'relay-hello' && !m.payload.reply
        ? [m.payload]
        : [],
    );

  for (const hostRole of ['receiver', 'sender'] as const) {
    it(`carries an accepted transfer on through storage when its path dies (${hostRole} hosts)`, async () => {
      const { sender, receiver } = await directPair(hostRole);
      const notes = new File(['x'.repeat(20_000)], 'notes.txt');
      const photo = new File([new Uint8Array(900_000).fill(7)], 'photo.jpg');
      sender.session.setFiles([notes, photo]);
      sender.session.send();
      await until(() => receiver.state.phase === 'awaiting-acceptance');
      silenceAfter(150_000); // the notes arrive, the photo doesn't
      receiver.session.accept();
      await until(() => receiver.state.received.length === 1);
      const seen = { sender: phases(sender), receiver: phases(receiver) };

      dropPath();
      await until(() => sender.state.phase === 'completed' && receiver.state.phase === 'completed');
      for (const side of [sender, receiver])
        expect(side.state).toMatchObject({ route: 'server', error: null, reconnecting: false });
      // Nobody is asked again, and no error or "waiting" shows on the way.
      for (const seenPhases of Object.values(seen))
        expect(new Set(seenPhases)).toEqual(new Set(['transferring', 'connecting', 'completed']));
      // The file that had already arrived isn't listed twice.
      expect(receiver.state.received.map((file) => file.name)).toEqual(['notes.txt', 'photo.jpg']);
      expect(receiver.state.received[1]!.blob.size).toBe(900_000);
      expect(storage.packages.size).toBe(0);
      expect(network.peers.every((pc) => pc.closed)).toBe(true);
      // The server's log can tell why, and over what kind of path, but no addresses.
      expect(proposals()).toMatchObject([{ reason: 'unstable', path: 'srflx/srflx' }]);
    });
  }

  it('asks once for files that were offered but not accepted when the path died', async () => {
    const { sender, receiver } = await directPair('receiver');
    sender.session.setFiles([new File(['abc'], 'a.txt')]);
    sender.session.send();
    await until(() => receiver.state.phase === 'awaiting-acceptance');
    dropPath();
    await until(
      () => receiver.state.route === 'server' && receiver.state.phase === 'awaiting-acceptance',
    );
    receiver.session.accept();
    await until(() => sender.state.phase === 'completed');
    expect(receiver.state.received.map((file) => file.name)).toEqual(['a.txt']);
  });

  it('lets a transfer that is nearly through finish on its repaired path', async () => {
    const { sender, receiver, skew } = await directPair('receiver');
    sender.session.setFiles([new File([new Uint8Array(900_000)], 'photo.jpg')]);
    sender.session.send();
    await until(() => receiver.state.phase === 'awaiting-acceptance');
    silenceAfter(650_000);
    receiver.session.accept();
    await new Promise((resolve) => setTimeout(resolve, 100)); // most of it arrives
    skew(600); // progress is acknowledged every half second
    silenceAfter(20_000);
    await until(() => (sender.state.transfer?.transferredBytes ?? 0) > 600_000);
    dropPath();
    await until(() => sender.state.reconnecting);
    await until(() => !sender.state.reconnecting);
    silenceAfter(Number.POSITIVE_INFINITY);
    await until(() => sender.state.phase === 'completed' && receiver.state.phase === 'completed');
    expect(sender.state.route).toBe('direct');
    expect(storage.secrets).toEqual([]);
  });

  it('moves an idle session whose path keeps dropping without showing it', async () => {
    const { sender, receiver, skew } = await directPair('receiver');
    const seen = [phases(sender), phases(receiver)];
    skew(20_000);
    dropPath();
    await until(() => sender.state.reconnecting);
    await until(() => !sender.state.reconnecting);
    expect(sender.state.route).toBe('direct'); // one drop is no reason to leave
    skew(10_000);
    dropPath();
    await until(() => sender.state.route === 'server' && receiver.state.route === 'server');
    await until(() => receiver.state.phase === 'connected' && !sender.state.recovering);
    expect(seen.flat().filter((phase) => phase !== 'connected')).toEqual([]);

    sender.session.setFiles([new File(['later'], 'later.txt')]);
    expect(sender.session.send()).toBe(true);
    await until(() => receiver.state.phase === 'awaiting-acceptance');
    receiver.session.accept();
    await until(() => receiver.state.phase === 'completed' && sender.state.phase === 'completed');

    // Too large for storage: worth another direct attempt, since one has worked before.
    sender.session.setFiles([new File([new Uint8Array(3_000_000)], 'video.mp4')]);
    expect(sender.session.send()).toBe(true);
    await until(() => receiver.state.phase === 'awaiting-acceptance');
    expect(receiver.state.route).toBe('direct');
    receiver.session.accept();
    await until(() => receiver.state.phase === 'completed');
    expect(receiver.state.received.map((file) => file.name)).toEqual(['later.txt', 'video.mp4']);
  });

  it('without a stored copy, keeps waiting for the direct attempt', async () => {
    network.failAfterMs = 60_000;
    const { host } = await pair('sender', {
      host: { autoOffer: true, preferRelayWhenSlow: () => false, quickRelayMs: 100 },
    });
    host.session.setFiles([new File(['x'], 'x.txt')]);
    await until(() => host.state.phase === 'connecting');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(host.state).toMatchObject({ phase: 'connecting', route: null });
  });
});
