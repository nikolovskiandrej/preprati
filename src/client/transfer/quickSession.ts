/**
 * QuickSession — owns one Quick Transfer session end to end: signaling
 * socket, peer connection, transfer engine and the resulting files. UI code
 * subscribes to immutable state snapshots and calls the action methods.
 *
 * Phase order (host):  idle → creating-session → waiting-for-peer
 *                      [→ approval-required] → peer-connected → connecting
 *                      → connected → awaiting-acceptance → transferring → completed
 * Phase order (guest): idle → joining [→ awaiting-approval] → peer-connected
 *                      → connecting → connected → …
 * Terminal/side phases: rejected, cancelled (connection stays up; another
 * transfer can follow), expired, disconnected, failed.
 *
 * When a direct attempt fails, the session recovers on its own (`recovering`
 * while it does), so nobody has to press a button to get connected: the
 * sender switches to relay mode when the server and the chosen files allow
 * it, or otherwise starts one more direct attempt; the receiver waits for the
 * sender's next step. Only when that doesn't work either does the failure
 * show, with "Try again" (up to MAX_CONNECTION_ATTEMPTS per session): both
 * devices stay paired and renegotiate from scratch as attempt n+1. Signals
 * carry their attempt, so late messages from an abandoned attempt are
 * dropped. Once the data channel is open, the connection no longer depends
 * on signaling: drops are repaired with ICE restarts (see PeerLink) and the
 * other device's departure is reported by the channel itself.
 *
 * A connection that opened can still turn out useless: the path dies within
 * seconds, again after every repair. The sender then moves the session to
 * relay mode, also in the middle of a transfer (`handlePathTrouble`); files
 * the receiver had accepted carry on without asking again. When relay mode
 * isn't possible and repairs bring nothing across, the session stops and
 * says so instead of "reconnecting" forever.
 *
 * Relay mode (automatic as above, sooner for a sender with a stored copy, or the sender's
 * choice while a direct attempt drags on): the files travel as a temporary,
 * end-to-end encrypted share package instead (see ./relay.ts), and the rest
 * of the session — offer, accept, progress, received files — stays the same.
 *
 * File names and contents only ever travel over the encrypted data channel
 * or, in relay mode, encrypted end to end; the signaling server sees device
 * labels, WebRTC negotiation and ciphertext only.
 */
import { MAX_CONNECTION_ATTEMPTS } from '../../shared/constants';
import { appUrl, isSecureContextAvailable, isWebRtcAvailable, signalingUrl } from '../lib/env';
import { loadPublicConfig } from '../lib/runtimeConfig';
import { deviceLabel } from '../lib/device';
import { RateMeter, type RateEstimate } from '../lib/rateMeter';
import type {
  IceServerConfig,
  JoinTarget,
  RelayReason,
  ServerMessage,
  SignalingErrorCode,
  SignalPayload,
  TransferRole,
} from '../../shared/signaling';
import {
  classifyFailure,
  emptySummary,
  type ConnectionDiagnostics,
  type FailureCause,
} from './diagnostics';
import {
  TransferEngine,
  type EngineEvent,
  type FileTransport,
  type ReceivedFile,
  type TransferSnapshot,
} from './engine';
import { countIceServers, toRtcIceServers } from './iceConfig';
import { PeerLink, type ConnectionRoute, type PathTrouble } from './peerLink';
import { HttpSignalingClient } from './httpSignalingClient';
import {
  isActive,
  RelayEngine,
  relayLimitProblem,
  sameOffer,
  type RelayLimits,
  type RelayStorage,
} from './relay';
import {
  createRelayKeyPair,
  deriveRelayKey,
  type RelayKeyPair,
  type RelaySide,
} from './relayCrypto';
import { shareRelayStorage } from './relayStorage';
import { SignalingClient, type SignalingPace, type SignalingTransport } from './signalingClient';

export type QuickPhase =
  | 'idle'
  | 'creating-session'
  | 'waiting-for-peer'
  | 'approval-required'
  | 'joining'
  | 'awaiting-approval'
  | 'peer-connected'
  | 'connecting'
  | 'connected'
  | 'awaiting-acceptance'
  | 'transferring'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'disconnected'
  | 'failed';

export type QuickErrorCode =
  | 'unsupported'
  | 'signaling-unavailable'
  | 'session-not-found'
  | 'session-expired'
  | 'session-full'
  | 'rate-limited'
  | 'server-busy'
  | 'declined'
  | 'peer-left'
  | 'peer-ended'
  | 'connection-failed'
  /** The sender proposed relay mode and the other device never answered. */
  | 'relay-unanswered'
  | 'connection-lost'
  | 'protocol-error'
  | 'file-read-failed'
  | 'version-mismatch'
  /** The server forgot this device while its page sat in the background (or was cached). */
  | 'session-lost'
  | 'internal';

type LinkPhase = Exclude<
  QuickPhase,
  'awaiting-acceptance' | 'transferring' | 'completed' | 'rejected' | 'cancelled'
>;

export interface QuickSessionInfo {
  id: string;
  code: string;
  expiresAt: number;
  link: string;
}

export interface QuickState {
  phase: QuickPhase;
  isHost: boolean;
  role: TransferRole | null;
  session: QuickSessionInfo | null;
  peer: { label: string; via: 'link' | 'code' | null } | null;
  route: ConnectionRoute | null;
  /** The direct connection dropped and is being repaired. */
  reconnecting: boolean;
  /**
   * A direct attempt failed and the session is connecting the devices another
   * way on its own: relay mode, one more attempt, or (receiver) waiting for
   * the sender to start either. Only ever true while connecting.
   */
  recovering: boolean;
  /**
   * Host: the device that joined left before any files moved, and the session
   * waits for another one — the same link and code still work.
   */
  reopened: boolean;
  /**
   * Guest: the link is open on another device or in another browser right
   * now; this one joins as soon as that one lets go (for a few minutes).
   */
  waitingForSlot: boolean;
  /** Files chosen by the sender that have not been offered yet. */
  pendingFiles: File[];
  transfer: TransferSnapshot | null;
  /** Speed/ETA of the active transfer, once meaningful. */
  rate: RateEstimate | null;
  /** Files received during this session (receiver side). */
  received: ReceivedFile[];
  error: QuickErrorCode | null;
  /** Why the last connection attempt failed (set with `error: 'connection-failed'`). */
  failure: { cause: FailureCause; diagnostics: ConnectionDiagnostics } | null;
  /** "Try again" can reconnect within this session, without a new code. */
  canRetry: boolean;
  /**
   * Relay mode is available on this server and in this browser: its size
   * limits, and how long a package may stay stored at most.
   */
  relay: { limits: RelayLimits; ttlSeconds: number } | null;
  /** The sender can switch this session to relay mode now (`useRelay()`). */
  canRelay: boolean;
}

export interface QuickSessionOptions {
  /** Host-sender convenience: offer the selected files as soon as the peer is ready. */
  autoOffer?: boolean;
  /** WebSocket signaling endpoint (defaults to this origin). */
  signalingUrl?: string;
  /** Overrides transport selection (tests). */
  createSignaling?: () => SignalingTransport;
  /** Overrides relay mode's storage and limits, read from the server otherwise (tests). */
  relay?: RelaySetup;
  /**
   * Sender: adapts relay mode's storage — the send page hands relay mode the
   * stored copy it is already uploading, so nothing goes up twice.
   */
  wrapRelayStorage?: (storage: RelayStorage) => RelayStorage;
  /**
   * Sender: relay mode is ready to go at little cost (the files are already
   * being stored), so a direct attempt that hasn't opened after
   * QUICK_RELAY_MS gives way to it instead of waiting for ICE to give up.
   */
  preferRelayWhenSlow?: () => boolean;
  /** Overrides QUICK_RELAY_MS (tests). */
  quickRelayMs?: number;
}

interface RelaySetup {
  storage: RelayStorage;
  limits: RelayLimits;
  ttlSeconds: number;
  /** How long a relay proposal waits for the other device's answer. */
  answerTimeoutMs?: number;
}

const INITIAL: QuickState = {
  phase: 'idle',
  isHost: false,
  role: null,
  session: null,
  peer: null,
  route: null,
  reconnecting: false,
  recovering: false,
  reopened: false,
  waitingForSlot: false,
  pendingFiles: [],
  transfer: null,
  rate: null,
  received: [],
  error: null,
  failure: null,
  canRetry: false,
  relay: null,
  canRelay: false,
};

/** Longest wait for the server to confirm a new or joined session. */
const SETUP_TIMEOUT_MS = 20_000;
/** After a failed attempt, how long "Try again" stays possible (signaling idles meanwhile). */
const RETRY_WINDOW_MS = 5 * 60_000;
/** A guest that asked for another attempt waits this long for the host's new offer. */
const RETRY_WAIT_MS = 30_000;
/** A sender that proposed relay mode waits this long for the other device's answer. */
const RELAY_WAIT_MS = 20_000;
/** Direct attempts started automatically after a failure (when relay mode isn't possible). */
const AUTO_RETRIES = 1;
/** Pause before an automatic attempt, so both devices have let go of the failed one. */
const AUTO_RETRY_DELAY_MS = 1_000;
/**
 * A receiver whose attempt failed waits this long for the sender's next step
 * (relay mode or another attempt). The sender notices the same failure at
 * about the same time; this also covers its 30 s connection timeout.
 */
const RECOVERY_WAIT_MS = 30_000;
/** Once the data channel is open, how long the other device's `hello` may take. */
const HELLO_TIMEOUT_MS = 15_000;
/**
 * A guest whose link is open elsewhere keeps asking this long — longer than
 * the server takes to notice a page that went away without saying so.
 */
const SLOT_WAIT_MS = 3 * 60_000;
const SLOT_RETRY_MS = 4_000;
/**
 * With a stored copy, how long a direct attempt may take to open before the
 * sender switches to it. Direct paths on one network open within a second or
 * two, and across networks within a few; one that can't open takes ~17 s to
 * be declared failed (measured on a strict NAT), which is what this saves.
 */
const QUICK_RELAY_MS = 6_000;
/**
 * Moving from a direct connection that had worked to relay mode: how long the
 * other device may take to answer. Longer than for a fresh proposal, because
 * a phone may just have locked its screen for a moment.
 */
const MOVE_WAIT_MS = 45_000;
/** Repairs in a row that bring no file data across before the session stops trying. */
const MAX_DEAD_REPAIRS = 4;
/** How long a transfer that moves to relay mode may take to be offered again. */
const RESUME_WAIT_MS = 30_000;
/** A direct connection that was given up stays open this long, so its closing can't be mistaken for a departure. */
const RETIRED_LINK_MS = 10_000;
/** In relay mode, how long signaling keeps a brisk pace for the first offer before it idles. */
const RELAY_ATTENTIVE_MS = 2 * 60_000;
/** Relay messages kept while the relay is still being set up (only a few can be early). */
const MAX_PENDING_RELAY_MESSAGES = 32;

/** Every field that describes one connection, reset whenever a new one starts. */
const FRESH_CONNECTION = {
  route: null,
  reconnecting: false,
  error: null,
  failure: null,
} satisfies Partial<QuickState>;

const attemptOf = (payload: SignalPayload): number =>
  'attempt' in payload ? (payload.attempt ?? 0) : 0;

type SessionTimer =
  | 'setup'
  | 'retry-window'
  | 'retry-wait'
  | 'relay-wait'
  | 'auto-retry'
  | 'recovery-wait'
  | 'hello'
  | 'slot'
  | 'quick-relay'
  | 'retired-link'
  | 'resume'
  | 'relay-idle';

type ConnectionFailure = NonNullable<QuickState['failure']>;

function mapSignalingError(code: SignalingErrorCode): QuickErrorCode {
  switch (code) {
    case 'session-not-found':
    case 'session-expired':
    case 'session-full':
    case 'rate-limited':
    case 'server-busy':
      return code;
    default:
      return 'internal';
  }
}

export class QuickSession {
  private state: QuickState = INITIAL;
  private linkPhase: LinkPhase = 'idle';
  private readonly listeners = new Set<() => void>();
  private signaling: SignalingTransport | null = null;
  private peerLink: PeerLink | null = null;
  /** Moves the files: TransferEngine over the direct connection, RelayEngine in relay mode. */
  private engine: FileTransport | null = null;
  private iceServers: IceServerConfig[] = [];
  private sessionId: string | null = null;
  /** The server's public origin for the session link (`linkOrigin`), if it names one. */
  private linkOrigin: string | null = null;
  private relaySetup: RelaySetup | null = null;
  /** Sender: own key pair, from proposing relay mode until the receiver's half arrives. */
  private relayKeys: RelayKeyPair | null = null;
  private relayPending = false;
  /** Receiver: the sender's public key of the relay currently set up. */
  private relayPeerKey: string | null = null;
  /** Receiver: every proposal answered so far (a repeated delivery must not start it again). */
  private readonly seenRelayKeys = new Set<string>();
  /** Relay messages that arrived while the relay key was still being derived. */
  private pendingRelayMessages: Array<{ seq: number; data: string }> = [];
  /** Offer the selected files as soon as the devices are connected (again). */
  private offerWhenReady = false;
  /**
   * The direct connection being replaced by relay mode. It is only closed once
   * the other device has answered: closing it first could reach that device
   * before the proposal does, and look like this one had left.
   */
  private retiredLink: PeerLink | null = null;
  /** Moving to relay mode while nothing is being sent: the page keeps showing "connected". */
  private quietMove = false;
  /** An accepted transfer is moving to relay mode: shown as connecting until it carries on. */
  private resuming = false;
  /** Receiver: the accepted transfer that was interrupted by the move. */
  private interrupted: TransferSnapshot | null = null;
  /** Receiver: the transfer that carries on, and the one whose files it repeats. */
  private resumed: { id: string; from: string } | null = null;
  /** A direct connection has worked in this session. */
  private directWorked = false;
  /** Repairs in a row that brought no file data across, and where the transfer stood. */
  private deadRepairs = 0;
  private bytesAtTrouble: { id: string | null; bytes: number } = { id: null, bytes: 0 };
  /** Signals that arrived before the peer connection they belong to exists. */
  private pendingSignals: SignalPayload[] = [];
  private peerSaidBye = false;
  private disposed = false;
  private readonly meter = new RateMeter();
  private meterTransferId: string | null = null;
  private generation = 0;
  /** Current connection attempt (0, then +1 per new negotiation). */
  private attempt = 0;
  /** Automatic attempts since the devices were last connected (or "Try again" was pressed). */
  private autoRetries = 0;
  /** Receiver: why its attempt failed, while it waits for the sender's next step. */
  private recoveryFailure: ConnectionFailure | null = null;
  /** Files have started to move in this session (the host then locks it). */
  private filesMoved = false;
  /** Sender: the files of the latest offer, offered again if that device left without them. */
  private offeredFiles: File[] = [];
  /** Guest: what it joined, to ask again while the link is open elsewhere. */
  private joinTarget: JoinTarget | null = null;
  private slotWaitUntil = 0;
  private readonly timers = new Map<SessionTimer, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: QuickSessionOptions = {}) {
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', this.handleVisibility);
  }

  /* ------------------------------------------------------------------------ */
  /* Store interface (useSyncExternalStore)                                   */
  /* ------------------------------------------------------------------------ */

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): QuickState => this.state;

  /* ------------------------------------------------------------------------ */
  /* Actions                                                                  */
  /* ------------------------------------------------------------------------ */

  /** Creates a new session on this device and waits for the other one to join. */
  async host(role: TransferRole): Promise<void> {
    if (!isWebRtcAvailable()) {
      this.update({ isHost: true, role, error: 'unsupported' }, 'failed');
      return;
    }
    const generation = this.resetConnection();
    this.update(
      { ...FRESH_CONNECTION, isHost: true, role, session: null, peer: null, transfer: null },
      'creating-session',
    );
    const client = await this.openSignaling(generation);
    if (!client) return;
    client.send({ type: 'create-session', role, device: { label: deviceLabel() } });
    this.armSetupTimeout(generation, 'creating-session');
    void this.loadRelaySetup(generation);
  }

  /** Joins a session from a link (session id) or a typed pairing code. */
  async join(target: JoinTarget): Promise<void> {
    if (!isWebRtcAvailable()) {
      this.update({ isHost: false, error: 'unsupported' }, 'failed');
      return;
    }
    const generation = this.resetConnection();
    this.update(
      { ...FRESH_CONNECTION, isHost: false, role: null, session: null, peer: null, transfer: null },
      'joining',
    );
    this.joinTarget = target;
    const client = await this.openSignaling(generation);
    if (!client) return;
    client.send({ type: 'join-session', target, device: { label: deviceLabel() } });
    this.armSetupTimeout(generation, 'joining');
    void this.loadRelaySetup(generation);
  }

  approvePeer(): void {
    if (this.linkPhase !== 'approval-required') return;
    this.signaling?.send({ type: 'approve-peer' });
    this.update({}, 'peer-connected');
    this.startPeer(true);
  }

  declinePeer(): void {
    if (this.linkPhase !== 'approval-required') return;
    this.signaling?.send({ type: 'decline-peer' });
    this.update({ peer: null }, 'waiting-for-peer');
  }

  /**
   * After a failed attempt: reconnects the same two devices without a new
   * code. The host renegotiates right away; a guest asks the host to.
   */
  retryConnection(): void {
    if (!this.state.canRetry || !this.signaling) return;
    this.autoRetries = 0; // a fresh start: this attempt may recover on its own again
    this.offerWhenReady = false;
    this.nextAttempt(false);
  }

  /**
   * Sender: sends the files through temporary, end-to-end encrypted storage
   * instead of a direct connection (which failed, or is taking too long).
   * The selected files are offered as soon as the other device is ready.
   */
  useRelay(): void {
    if (!this.state.canRelay || !this.signaling) return;
    this.proposeRelay('chosen', { automatic: false });
  }

  /** Sender: replaces the selection that will be offered next. */
  setFiles(files: File[]): void {
    if (this.engine?.busy) return;
    this.update({ pendingFiles: files });
    this.maybeAutoOffer();
  }

  /** Sender: offers the selected files to the connected device. */
  send(): boolean {
    const files = this.state.pendingFiles;
    if (this.state.role !== 'sender' || files.length === 0) return false;
    if (this.quietMove) {
      // The session is just moving to relay mode: the files go as soon as it's there.
      this.offerWhenReady = true;
      this.quietMove = false;
      this.update({});
      return true;
    }
    const engine = this.engine;
    if (!engine || !engine.ready || engine.busy) return false;
    if (this.shouldReturnToDirect(files)) {
      this.offerWhenReady = true;
      this.nextAttempt(true);
      return true;
    }
    engine.offer(files);
    this.offeredFiles = files;
    this.update({ pendingFiles: [] });
    return true;
  }

  accept(): void {
    const transfer = this.state.transfer;
    if (transfer?.direction === 'incoming') this.engine?.accept(transfer.id);
  }

  reject(): void {
    const transfer = this.state.transfer;
    if (transfer?.direction === 'incoming') this.engine?.reject(transfer.id);
  }

  cancelTransfer(): void {
    this.engine?.cancel();
  }

  /** Leaves the session and releases every resource (and received files). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.handleVisibility);
    this.teardown(true);
    this.state = { ...INITIAL };
    this.listeners.clear();
  }

  /** Back in the foreground (phones pause background pages): repair a dropped path now. */
  private readonly handleVisibility = () => {
    if (document.visibilityState === 'visible') this.peerLink?.resume();
  };

  /* ------------------------------------------------------------------------ */
  /* Recovering from a failed attempt                                         */
  /* ------------------------------------------------------------------------ */

  /**
   * A direct attempt failed. Connects the devices another way on its own
   * when there is one; shows the failure (with "Try again") when there isn't.
   * `automatic: false` skips straight to showing it.
   */
  private connectionFailed(diagnostics: ConnectionDiagnostics, automatic = true): void {
    const failure = { cause: classifyFailure(diagnostics), diagnostics };
    if (automatic && this.recover(failure)) return;
    this.showFailure(failure);
    this.announceGaveUp();
  }

  /** Sender: nothing left to try automatically — a receiver waiting for it can stop. */
  private announceGaveUp(): void {
    if (this.state.role !== 'sender') return;
    this.signaling?.send({ type: 'signal', payload: { kind: 'gave-up', attempt: this.attempt } });
  }

  /**
   * Starts the next step without anyone pressing a button. The sender
   * decides: relay mode when this server and the chosen files allow it (no
   * direct path is likely to appear by itself), otherwise one more direct
   * attempt. The receiver waits for that step, then gives up and explains.
   * Returns false when there is nothing left to try automatically.
   */
  private recover(failure: ConnectionFailure): boolean {
    const signaling = this.signaling;
    if (!signaling?.isOpen || !this.state.peer || this.engine?.busy) return false;
    const mayRetry = this.autoRetries < AUTO_RETRIES && this.attempt + 1 < MAX_CONNECTION_ATTEMPTS;
    const generation = this.generation;
    this.releasePeer();
    if (this.state.role === 'sender') {
      if (this.relayPossible()) {
        this.proposeRelay('failed', { automatic: true });
        return true;
      }
      if (!mayRetry) return false;
      this.autoRetries += 1;
      this.update({ ...FRESH_CONNECTION, recovering: true }, 'connecting');
      this.setTimer('auto-retry', AUTO_RETRY_DELAY_MS, () => {
        if (generation === this.generation && this.linkPhase === 'connecting' && !this.peerLink)
          this.nextAttempt(true);
      });
      return true;
    }
    // Relay mode and new attempts are the sender's to start (see routeSignal, handleRelayHello).
    const senderMayRecover = this.autoRetries === 0 && (!!this.relaySetup || mayRetry);
    if (!senderMayRecover) return false;
    this.recoveryFailure = failure;
    // The sender may not have noticed yet (its browser can keep trying for up to 30 s).
    signaling.send({ type: 'signal', payload: { kind: 'attempt-failed', attempt: this.attempt } });
    signaling.setPace?.('normal');
    this.update({ ...FRESH_CONNECTION, recovering: true }, 'connecting');
    this.setTimer('recovery-wait', RECOVERY_WAIT_MS, () => {
      if (generation !== this.generation || this.linkPhase !== 'connecting') return;
      if (this.peerLink || this.engine || this.relayPeerKey) return; // the sender did act
      this.showFailure(failure);
    });
    return true;
  }

  /** Relay mode would work from here: the server stores packages and the selection fits. */
  private relayPossible(files: File[] = this.state.pendingFiles): boolean {
    const setup = this.relaySetup;
    return (
      !!setup &&
      this.state.role === 'sender' &&
      !this.relayPending &&
      !(this.engine instanceof RelayEngine) &&
      relayLimitProblem(files, setup.limits) === null
    );
  }

  /**
   * Relay mode can't carry this selection (it's over the storage limits), but
   * a direct connection has worked in this session: worth another attempt.
   */
  private shouldReturnToDirect(files: File[]): boolean {
    return (
      this.engine instanceof RelayEngine &&
      this.directWorked &&
      !!this.relaySetup &&
      relayLimitProblem(files, this.relaySetup.limits) !== null &&
      !!this.signaling?.isOpen &&
      this.attempt + 1 < MAX_CONNECTION_ATTEMPTS
    );
  }

  /**
   * The direct connection opened, but its path keeps failing (see
   * PathTrouble). The sender decides, like after a failed attempt: move to
   * relay mode when that's possible, unless the transfer is nearly through;
   * otherwise let the repairs go on for as long as they get files across.
   */
  private handlePathTrouble(trouble: PathTrouble, link: PeerLink): void {
    if (this.state.role !== 'sender') return; // the receiver follows the sender's lead
    const transfer = isActive(this.state.transfer) ? this.state.transfer : null;
    // One early drop with nothing under way may be a phone that switched apps for a moment.
    if (trouble === 'early' && !transfer) return;

    const last = this.bytesAtTrouble;
    const bytes = transfer?.transferredBytes ?? 0;
    const gained = bytes - (transfer && last.id === transfer.id ? last.bytes : 0);
    this.bytesAtTrouble = { id: transfer?.id ?? null, bytes };

    const files = transfer ? this.offeredFiles : this.state.pendingFiles;
    if (this.signaling?.isOpen && this.relayPossible(files)) {
      const left = transfer ? transfer.totalBytes - bytes : 0;
      const nearlyThrough = trouble !== 'stuck' && gained > 0 && left <= gained * 2;
      if (!nearlyThrough) this.moveToRelay(link);
      return;
    }
    if (trouble === 'stuck') return; // the reconnect window decides
    this.deadRepairs = gained > 0 ? 0 : this.deadRepairs + 1;
    if (this.deadRepairs < MAX_DEAD_REPAIRS) return;
    const diagnostics = link.diagnostics();
    this.retireLink(link);
    this.connectionFailed(diagnostics, false);
  }

  /** Sender: replaces a direct connection that keeps failing with relay mode. */
  private moveToRelay(link: PeerLink): void {
    const transfer = this.state.transfer;
    const active = isActive(transfer);
    this.retireLink(link);
    this.resuming = transfer?.status === 'transferring';
    this.quietMove = !active;
    if (active) this.update(this.withdrawTransfer());
    this.proposeRelay('unstable', {
      automatic: true,
      offer: active,
      path: link.path ?? undefined,
      waitMs: MOVE_WAIT_MS,
    });
  }

  /** Takes back a transfer that can't finish on its connection; a sender can offer it again. */
  private withdrawTransfer(): Partial<QuickState> {
    if (!isActive(this.state.transfer)) return {};
    return {
      transfer: null,
      rate: null,
      ...(this.state.role === 'sender' ? { pendingFiles: this.offeredFiles } : {}),
    };
  }

  /** Stops using a direct connection without closing it yet (see `retiredLink`). */
  private retireLink(link: PeerLink): void {
    this.closeRetiredLink();
    this.clearTimer('hello');
    this.clearTimer('quick-relay');
    this.engine?.dispose();
    this.engine = null;
    this.peerLink = null;
    this.retiredLink = link;
    this.setTimer('retired-link', RETIRED_LINK_MS, () => this.closeRetiredLink());
  }

  private closeRetiredLink(): void {
    this.clearTimer('retired-link');
    this.retiredLink?.close();
    this.retiredLink = null;
  }

  /** Forgets a move to relay mode that ended (it worked, failed, or the session starts over). */
  private endMove(): void {
    this.quietMove = false;
    this.resuming = false;
    this.interrupted = null;
    this.clearTimer('resume');
  }

  /** Reports a failed attempt and keeps signaling (slowly) for a possible "Try again". */
  private showFailure(failure: ConnectionFailure): void {
    this.releasePeer();
    this.clearTimer('auto-retry');
    this.clearTimer('recovery-wait');
    this.recoveryFailure = null;
    this.deadRepairs = 0;
    this.endMove();
    this.update(
      { ...FRESH_CONNECTION, ...this.withdrawTransfer(), error: 'connection-failed', failure },
      'failed',
    );
    this.signaling?.setPace?.('standby');
    const generation = this.generation;
    this.setTimer('retry-window', RETRY_WINDOW_MS, () => {
      if (generation !== this.generation || this.linkPhase !== 'failed') return;
      this.closeSignaling();
      this.update({});
    });
  }

  /** Starts the next direct attempt (host), or asks the host to (guest). */
  private nextAttempt(automatic: boolean): void {
    const signaling = this.signaling;
    if (!signaling) return;
    this.clearTimer('retry-window');
    const next = this.attempt + 1;
    if (this.state.isHost) {
      this.startAttempt(next, undefined, automatic);
      return;
    }
    // Only the host offers, so ask it for the next attempt and wait for its offer.
    this.releasePeer();
    signaling.setPace?.('normal');
    signaling.send({ type: 'signal', payload: { kind: 'retry', attempt: next } });
    this.update({ ...FRESH_CONNECTION, recovering: automatic }, 'connecting');
    const generation = this.generation;
    this.setTimer('retry-wait', RETRY_WAIT_MS, () => {
      if (generation !== this.generation || this.peerLink || this.linkPhase !== 'connecting')
        return;
      // Nothing came back from the host: report it like an attempt that heard nothing.
      this.showFailure(this.emptyFailure(next, RETRY_WAIT_MS));
      this.announceGaveUp();
    });
  }

  /** A failed attempt that heard nothing from the other device. */
  private emptyFailure(attempt: number, durationMs: number): ConnectionFailure {
    const servers = countIceServers(toRtcIceServers(this.iceServers));
    const diagnostics: ConnectionDiagnostics = {
      attempt,
      stunServers: servers.stun,
      turnServers: servers.turn,
      local: emptySummary(),
      remote: emptySummary(),
      iceStates: [],
      durationMs,
      restarts: 0,
      sameNetwork: false,
    };
    return { cause: classifyFailure(diagnostics), diagnostics };
  }

  /**
   * Sender: proposes relay mode (half of the key agreement) and waits for the
   * answer. `offer`: send the selected files once it's up (default: if any
   * are selected).
   */
  private proposeRelay(
    reason: RelayReason,
    {
      automatic,
      offer = this.state.pendingFiles.length > 0,
      path,
      waitMs = RELAY_WAIT_MS,
    }: { automatic: boolean; offer?: boolean; path?: string; waitMs?: number },
  ): void {
    const generation = this.generation;
    this.releasePeer(); // a direct attempt that is still trying
    this.clearTimer('retry-window');
    this.clearTimer('retry-wait');
    this.clearTimer('auto-retry');
    this.relayPending = true;
    this.offerWhenReady = offer;
    this.signaling?.setPace?.('normal');
    this.update({ ...FRESH_CONNECTION, route: 'server', recovering: automatic }, 'connecting');
    createRelayKeyPair()
      .then((keys) => {
        if (generation !== this.generation || !this.relayPending) return;
        this.relayKeys = keys;
        this.signaling?.send({
          type: 'signal',
          payload: { kind: 'relay-hello', key: keys.publicKey, reason, path },
        });
        this.setTimer('relay-wait', this.relaySetup?.answerTimeoutMs ?? waitMs, () => {
          if (generation !== this.generation || !this.relayPending) return;
          this.relayPending = false;
          this.endMove();
          this.signaling?.setPace?.('standby');
          this.update({ ...FRESH_CONNECTION, error: 'relay-unanswered' }, 'failed');
          this.announceGaveUp();
        });
      })
      .catch(() => {
        if (generation !== this.generation) return;
        this.relayPending = false;
        this.endMove();
        this.update({ ...FRESH_CONNECTION, error: 'internal' }, 'failed');
      });
  }

  /* ------------------------------------------------------------------------ */
  /* Signaling                                                                */
  /* ------------------------------------------------------------------------ */

  private async openSignaling(generation: number): Promise<SignalingTransport | null> {
    const client = this.options.createSignaling?.() ?? (await this.createTransport());
    if (generation !== this.generation || this.disposed) return null;
    this.signaling = client;
    try {
      await client.connect();
    } catch {
      if (generation !== this.generation) return null;
      this.update({ error: 'signaling-unavailable' }, 'failed');
      return null;
    }
    if (generation !== this.generation || this.disposed) {
      client.close();
      return null;
    }
    client.onMessage((message) => this.handleServerMessage(message));
    client.onClose((reason) => {
      if (generation !== this.generation) return;
      this.signaling = null;
      this.abandonMove();
      if (this.engine instanceof RelayEngine) {
        this.handlePeerGone(); // relay mode can't go on without signaling
        return;
      }
      // A peer connection in progress may still finish (its candidates may all be
      // exchanged), and an open one no longer needs signaling at all.
      if (this.peerLink || this.isTerminal()) {
        this.update({}); // "Try again" needs signaling: refresh canRetry
        return;
      }
      // `ended`: the server no longer knows this device (its page was in the background or
      // cached for too long), which is not the same as not reaching the server at all.
      this.update(
        { error: reason === 'ended' ? 'session-lost' : 'signaling-unavailable' },
        'failed',
      );
    });
    return client;
  }

  /** WebSocket unless the server asks for HTTP polling (serverless deployments). */
  private async createTransport(): Promise<SignalingTransport> {
    const config = await loadPublicConfig().catch(() => null);
    this.linkOrigin = config?.linkOrigin ?? null;
    if (config?.quickTransfer.signaling === 'http') return new HttpSignalingClient();
    return new SignalingClient(this.options.signalingUrl ?? signalingUrl());
  }

  private handleServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'session-created':
        this.clearTimer('setup');
        this.sessionId = message.sessionId;
        this.iceServers = message.iceServers;
        this.update(
          {
            role: message.role,
            session: {
              id: message.sessionId,
              code: message.code,
              expiresAt: message.expiresAt,
              link: appUrl(`/j/${message.sessionId}`, this.linkOrigin),
            },
          },
          'waiting-for-peer',
        );
        return;
      case 'session-joined':
        this.clearTimer('setup');
        this.clearTimer('slot');
        this.sessionId = message.sessionId;
        this.iceServers = message.iceServers;
        this.update(
          {
            role: message.role,
            peer: { label: message.peer.label, via: null },
            waitingForSlot: false,
          },
          message.awaitingApproval ? 'awaiting-approval' : 'peer-connected',
        );
        if (!message.awaitingApproval) this.startPeer(false);
        return;
      case 'peer-joined':
        this.update(
          { peer: { label: message.peer.label, via: message.via }, reopened: false },
          message.needsApproval ? 'approval-required' : 'peer-connected',
        );
        if (!message.needsApproval) this.startPeer(true);
        return;
      case 'peer-approved':
        this.update({}, 'peer-connected');
        this.startPeer(false);
        return;
      case 'peer-declined':
        this.closeSignaling();
        this.update({ error: 'declined' }, 'failed');
        return;
      case 'signal':
        this.routeSignal(message.payload);
        return;
      case 'peer-left':
        if (this.linkPhase === 'approval-required') {
          this.update({ peer: null }, 'waiting-for-peer');
          return;
        }
        if (
          this.state.isHost &&
          message.expiresAt !== undefined &&
          !this.filesMoved &&
          !(message.reason === 'gone' && this.peerLink?.isOpen)
        ) {
          // Nothing moved yet, and the server keeps the session for the next device.
          this.reopen(message.expiresAt);
          return;
        }
        if (this.engine instanceof RelayEngine) {
          // Relay mode lives on signaling: the other device leaving ends it. Leaving on
          // purpose is how a relaying device says goodbye.
          if (message.reason !== 'gone') this.peerSaidBye = true;
          this.handlePeerGone(true);
          return;
        }
        if (message.reason === 'gone' && this.peerLink?.isOpen) {
          // The other device went quiet on the signaling side (a phone that put the page in
          // the background, a dropped server connection), but the direct connection works
          // without signaling and reports a real departure itself (`bye`, the channel
          // closing, or ICE failing for good).
          this.closeSignaling();
          this.update({});
          return;
        }
        if (
          this.linkPhase === 'failed' &&
          (this.state.error === 'connection-failed' || this.state.error === 'relay-unanswered')
        ) {
          // Nobody is left to retry with; keep explaining the failure itself.
          this.closeSignaling();
          this.update({});
          return;
        }
        this.handlePeerGone(true);
        return;
      case 'session-expired':
        this.closeSignaling();
        this.update({ error: 'session-expired' }, 'expired');
        return;
      case 'session-closed':
        this.closeSignaling();
        if (this.peerLink?.isOpen) {
          this.update({});
          return; // the direct connection carries on
        }
        this.update(
          {
            error:
              message.reason === 'server-shutdown' ? 'signaling-unavailable' : 'session-expired',
          },
          'failed',
        );
        return;
      case 'error':
        this.handleSignalingError(message.code);
        return;
      case 'pong':
        return;
    }
  }

  private handleSignalingError(code: SignalingErrorCode): void {
    if (code === 'session-full' && this.waitForSlot()) return;
    // Errors while setting up are fatal; later ones (e.g. a dropped relay) are not.
    if (this.linkPhase === 'creating-session' || this.linkPhase === 'joining') {
      this.clearTimer('setup');
      this.closeSignaling();
      this.update(
        { error: mapSignalingError(code) },
        code === 'session-expired' ? 'expired' : 'failed',
      );
    }
  }

  /**
   * Guest: the link is open on another device or in another browser (an
   * app's built-in browser, say, or the same link tapped twice). That page
   * may let go — the server frees the session when it leaves before any
   * files moved — so keep asking for a few minutes instead of failing.
   */
  private waitForSlot(): boolean {
    const target = this.joinTarget;
    if (this.linkPhase !== 'joining' || !target || !this.signaling?.isOpen) return false;
    if (!this.slotWaitUntil) this.slotWaitUntil = Date.now() + SLOT_WAIT_MS;
    if (Date.now() >= this.slotWaitUntil) return false;
    this.clearTimer('setup');
    this.update({ waitingForSlot: true });
    const generation = this.generation;
    this.setTimer('slot', SLOT_RETRY_MS, () => {
      if (generation !== this.generation || this.linkPhase !== 'joining') return;
      this.signaling?.send({ type: 'join-session', target, device: { label: deviceLabel() } });
      this.armSetupTimeout(generation, 'joining');
    });
    return true;
  }

  /**
   * Host: the device that joined left before any files moved. The server
   * keeps the session (same link and code) until `expiresAt`, so go back to
   * waiting for the next device; the files are offered again then.
   */
  private reopen(expiresAt: number): void {
    this.releasePeer();
    for (const timer of [
      'retry-window',
      'retry-wait',
      'relay-wait',
      'auto-retry',
      'recovery-wait',
      'relay-idle',
    ] as const)
      this.clearTimer(timer);
    this.pendingSignals = [];
    this.attempt = 0;
    this.autoRetries = 0;
    this.recoveryFailure = null;
    this.peerSaidBye = false;
    this.relayKeys = null;
    this.relayPending = false;
    this.relayPeerKey = null;
    this.pendingRelayMessages = [];
    this.offerWhenReady = false;
    this.forgetConnectionHistory();
    const offered = this.state.transfer?.direction === 'outgoing' ? this.offeredFiles : [];
    this.signaling?.setPace?.('normal');
    this.update(
      {
        ...FRESH_CONNECTION,
        peer: null,
        transfer: null,
        rate: null,
        reopened: true,
        pendingFiles: this.state.pendingFiles.length > 0 ? this.state.pendingFiles : offered,
        session: this.state.session ? { ...this.state.session, expiresAt } : null,
      },
      'waiting-for-peer',
    );
  }

  /** Hands a signal to the peer connection of its attempt (or keeps it until that exists). */
  private routeSignal(payload: SignalPayload): void {
    if (payload.kind === 'relay-hello') {
      void this.handleRelayHello(payload.key, payload.reply ?? null);
      return;
    }
    if (payload.kind === 'relay-message') {
      if (this.engine instanceof RelayEngine) this.engine.handleMessage(payload.seq, payload.data);
      else if (this.pendingRelayMessages.length < MAX_PENDING_RELAY_MESSAGES)
        this.pendingRelayMessages.push({ seq: payload.seq, data: payload.data });
      return;
    }
    if (payload.kind === 'retry') {
      // A guest asks for another attempt; the host decides the attempt numbers.
      if (
        this.state.isHost &&
        payload.attempt > this.attempt &&
        this.canStartAttempt(payload.attempt)
      )
        this.followAttempt(payload.attempt);
      return;
    }
    if (payload.kind === 'attempt-failed') {
      this.handleReceiverFailed(payload.attempt);
      return;
    }
    if (payload.kind === 'gave-up') {
      this.handleSenderGaveUp(payload.attempt);
      return;
    }
    const attempt = attemptOf(payload);
    if (attempt < this.attempt) return; // from an abandoned attempt
    if (this.state.isHost) {
      if (attempt === this.attempt) void this.peerLink?.handleSignal(payload);
      return;
    }
    const isOffer = payload.kind === 'description' && payload.description.type === 'offer';
    // A repair of the connection that relay mode is replacing (or has replaced) comes too late.
    const replaced = this.relayPending || this.engine instanceof RelayEngine;
    if (attempt === this.attempt && replaced) return;
    if (isOffer && (attempt > this.attempt || !this.peerLink) && this.canStartAttempt(attempt)) {
      // The host started a new attempt (on its own, or after "Try again" on either device).
      this.followAttempt(attempt, payload);
      return;
    }
    if (attempt === this.attempt && this.peerLink) void this.peerLink.handleSignal(payload);
    else this.pendingSignals.push(payload);
  }

  private canStartAttempt(attempt: number): boolean {
    return attempt < MAX_CONNECTION_ATTEMPTS && !!this.state.peer && !this.engine?.busy;
  }

  /**
   * The other device started attempt `attempt`. While this device recovers
   * on its own, that's the sender's automatic attempt; otherwise someone
   * pressed "Try again", which starts the automatic steps afresh.
   */
  private followAttempt(attempt: number, offer?: SignalPayload): void {
    this.autoRetries = this.state.recovering ? this.autoRetries + 1 : 0;
    this.startAttempt(attempt, offer);
  }

  /**
   * Sender: the receiver closed its side of attempt `attempt`, so that attempt
   * can't connect any more; take the next step now instead of waiting for
   * this browser to notice.
   */
  private handleReceiverFailed(attempt: number): void {
    const link = this.peerLink;
    if (this.state.role !== 'sender' || attempt !== this.attempt || !link || link.isOpen) return;
    const diagnostics = link.diagnostics();
    this.releasePeer();
    this.connectionFailed(diagnostics);
  }

  /**
   * Receiver: the sender has nothing left to try after attempt `attempt`, so
   * this device stops waiting and explains the failure too.
   */
  private handleSenderGaveUp(attempt: number): void {
    if (this.state.role !== 'receiver' || attempt < this.attempt) return;
    // Also over a connection that had opened, but whose path kept failing.
    const abandoned = this.linkPhase === 'connected' && this.peerLink?.unreliable === true;
    if (this.linkPhase !== 'connecting' && this.linkPhase !== 'peer-connected' && !abandoned)
      return;
    if (this.engine instanceof RelayEngine || this.relayPeerKey) return;
    const diagnostics = this.peerLink?.diagnostics() ?? this.recoveryFailure?.diagnostics;
    this.showFailure(
      diagnostics
        ? { cause: classifyFailure(diagnostics), diagnostics }
        : this.emptyFailure(attempt, 0),
    );
  }

  /** Replaces the current peer connection with a fresh negotiation as `attempt`. */
  private startAttempt(attempt: number, offer?: SignalPayload, recovering?: boolean): void {
    this.releasePeer();
    this.clearTimer('retry-window');
    this.clearTimer('retry-wait');
    this.clearTimer('auto-retry');
    this.clearTimer('recovery-wait');
    this.clearTimer('relay-idle');
    this.recoveryFailure = null;
    this.relayPeerKey = null; // relay mode, if it was in use, gives way to this attempt
    this.deadRepairs = 0;
    this.endMove();
    this.attempt = attempt;
    this.signaling?.setPace?.('normal');
    this.update(
      recovering === undefined ? FRESH_CONNECTION : { ...FRESH_CONNECTION, recovering },
      'peer-connected',
    );
    this.startPeer(this.state.isHost);
    if (offer) void this.peerLink?.handleSignal(offer);
  }

  /* ------------------------------------------------------------------------ */
  /* Peer connection                                                          */
  /* ------------------------------------------------------------------------ */

  private startPeer(isOfferer: boolean): void {
    if (this.peerLink) return;
    const generation = this.generation;
    let link: PeerLink;
    try {
      link = this.createPeerLink(isOfferer, generation);
    } catch {
      // This browser couldn't set up a peer connection at all; relay mode may still work.
      this.connectionFailed(this.emptyFailure(this.attempt, 0).diagnostics);
      return;
    }
    this.peerLink = link;
    this.engine = new TransferEngine(link.channel, {
      getMaxMessageSize: () => link.maxMessageSize,
      onEvent: (event) => this.handleEngineEvent(event, generation, link),
    });
    this.update({}, 'connecting');
    this.armQuickRelay(generation, link);
    // Signals that arrived early: apply this attempt's, keep any for a later one.
    const early = this.pendingSignals;
    this.pendingSignals = early.filter((payload) => attemptOf(payload) > this.attempt);
    for (const payload of early) {
      if (attemptOf(payload) === this.attempt) void link.handleSignal(payload);
    }
    link.start().catch(() => {
      if (generation !== this.generation || this.peerLink !== link) return;
      const diagnostics = link.diagnostics();
      this.releasePeer();
      this.connectionFailed(diagnostics);
    });
  }

  /**
   * Sender with a stored copy: if this direct attempt hasn't opened in
   * QUICK_RELAY_MS, switch to relay mode (the copy) rather than wait for it to fail.
   */
  private armQuickRelay(generation: number, link: PeerLink): void {
    if (this.state.role !== 'sender' || !this.options.preferRelayWhenSlow) return;
    this.setTimer('quick-relay', this.options.quickRelayMs ?? QUICK_RELAY_MS, () => {
      if (generation !== this.generation || this.peerLink !== link || link.isOpen) return;
      if (this.linkPhase !== 'connecting' && this.linkPhase !== 'peer-connected') return;
      if (!this.options.preferRelayWhenSlow?.() || !this.relayPossible()) return;
      if (!this.signaling?.isOpen || !this.state.peer || this.engine?.busy) return;
      this.proposeRelay('slow', { automatic: true });
    });
  }

  /** Events of either engine; `link` is the direct connection (absent in relay mode). */
  private handleEngineEvent(event: EngineEvent, generation: number, link?: PeerLink): void {
    if (generation !== this.generation) return;
    switch (event.type) {
      case 'ready':
        this.autoRetries = 0;
        this.clearTimer('hello');
        if (link) {
          this.directWorked = true;
          this.signaling?.setPace?.('quiet');
          this.update({}, 'connected');
          void link.route().then((route) => {
            if (generation === this.generation && this.peerLink === link) this.update({ route });
          });
        } else {
          // The first offer is probably about to come; idle only if it doesn't.
          this.signaling?.setPace?.('normal');
          this.setTimer('relay-idle', RELAY_ATTENTIVE_MS, () => {
            if (generation === this.generation && this.engine instanceof RelayEngine)
              if (!this.engine.busy) this.signaling?.setPace?.('standby');
          });
          this.update({ route: 'server' }, 'connected');
        }
        this.maybeAutoOffer();
        return;
      case 'version-mismatch':
        this.update({ error: 'version-mismatch' }, 'failed');
        this.releasePeer();
        return;
      case 'transfer': {
        const transfer = event.transfer;
        if (
          this.interrupted &&
          transfer.direction === 'incoming' &&
          transfer.status === 'offered'
        ) {
          const interrupted = this.interrupted;
          this.endMove();
          if (sameOffer(interrupted, transfer)) {
            // The files that were accepted before the move: carry on without asking again.
            this.resumed = { id: transfer.id, from: interrupted.id };
            this.engine?.accept(transfer.id);
            return;
          }
        }
        if (transfer.status !== 'awaiting-acceptance') this.resuming = false;
        if (
          !this.filesMoved &&
          (transfer.status === 'transferring' || transfer.status === 'completed')
        ) {
          // From now on this session belongs to the device in it (see reopen()).
          this.filesMoved = true;
          if (this.state.isHost) this.signaling?.send({ type: 'lock-session' });
        }
        const meterKey = `${transfer.id}:${transfer.stage ?? ''}`;
        if (meterKey !== this.meterTransferId) {
          this.meter.reset();
          this.meterTransferId = meterKey;
        }
        const rate =
          transfer.status === 'transferring'
            ? this.meter.push(transfer.transferredBytes, transfer.totalBytes)
            : null;
        if (!link) this.signaling?.setPace?.(relayPace(transfer));
        this.update({ transfer, rate });
        return;
      }
      case 'file-received':
        // A file that had arrived completely before the move is already in the list.
        if (
          this.resumed?.id === event.file.transferId &&
          this.state.received.some(
            (file) => file.transferId === this.resumed?.from && file.index === event.file.index,
          )
        )
          return;
        this.update({ received: [...this.state.received, event.file] });
        return;
      case 'peer-bye':
        this.peerSaidBye = true;
        return;
      case 'channel-closed':
        this.handlePeerGone();
        return;
    }
  }

  private createPeerLink(isOfferer: boolean, generation: number): PeerLink {
    const attempt = this.attempt;
    // Not for a link that was replaced: it only waits to be closed (see `retiredLink`).
    const current = () =>
      generation === this.generation && attempt === this.attempt && this.retiredLink !== link;
    const link: PeerLink = new PeerLink({
      iceServers: this.iceServers,
      isOfferer,
      attempt,
      sendSignal: (payload) => {
        if (this.retiredLink !== link) this.signaling?.send({ type: 'signal', payload });
      },
      onOpen: () => {
        if (!current()) return;
        this.engine?.start();
        // The channel is up; without the other side's hello, it still isn't a connection.
        this.setTimer('hello', HELLO_TIMEOUT_MS, () => {
          if (!current() || this.linkPhase === 'connected' || this.peerLink !== link) return;
          const diagnostics = link.diagnostics();
          this.releasePeer();
          this.connectionFailed(diagnostics);
        });
      },
      onFailed: (_reason, diagnostics) => {
        if (!current()) return;
        this.releasePeer();
        this.connectionFailed(diagnostics);
      },
      onLost: () => {
        if (!current()) return;
        this.handlePeerGone();
      },
      onReconnecting: (reconnecting) => {
        if (!current()) return;
        // Restart offers and answers should travel fast; afterwards signaling idles again.
        this.signaling?.setPace?.(reconnecting ? 'normal' : 'quiet');
        this.update({ reconnecting });
      },
      onUnstable: (trouble) => {
        if (current()) this.handlePathTrouble(trouble, link);
      },
    });
    return link;
  }

  /* ------------------------------------------------------------------------ */
  /* Relay mode                                                               */
  /* ------------------------------------------------------------------------ */

  /** Relay mode needs Web Crypto and a server with share storage. */
  private async loadRelaySetup(generation: number): Promise<void> {
    let setup: RelaySetup | null = this.options.relay ?? null;
    if (!setup && isSecureContextAvailable()) {
      const config = await loadPublicConfig().catch(() => null);
      if (config?.share.enabled) {
        const share = config.share;
        setup = {
          storage: shareRelayStorage(share.chunkBytes),
          limits: {
            maxFiles: share.maxFiles,
            maxFileBytes: share.maxFileBytes,
            maxPackageBytes: share.maxPackageBytes,
          },
          ttlSeconds: share.ttlSeconds,
        };
      }
    }
    if (!setup || generation !== this.generation || this.disposed) return;
    const wrap = this.options.wrapRelayStorage;
    this.relaySetup = wrap ? { ...setup, storage: wrap(setup.storage) } : setup;
    this.update({ relay: { limits: setup.limits, ttlSeconds: setup.ttlSeconds } });
  }

  /**
   * One half of the relay key agreement from the other device: a proposal
   * (from the sender) or an answer to one (from the receiver, `reply` naming
   * the proposal). A receiver answers with its own half and is ready; a
   * sender completes the proposal it made — also when the answer comes late.
   * A receiver accepts a new proposal at any time (the sender started over, or
   * the direct connection keeps failing, maybe in the middle of a transfer),
   * unless a transfer is running in relay mode already.
   */
  private async handleRelayHello(peerKey: string, reply: string | null): Promise<void> {
    const generation = this.generation;
    const setup = this.relaySetup;
    const sessionId = this.sessionId;
    if (!setup || !sessionId) return; // no relay here: the sender's proposal times out
    try {
      if (this.state.role === 'receiver') {
        const relaying = this.engine instanceof RelayEngine && this.engine.busy;
        if (reply || this.seenRelayKeys.has(peerKey) || relaying) return;
        this.seenRelayKeys.add(peerKey);
        this.relayPeerKey = peerKey;
        const own = await createRelayKeyPair();
        const key = await deriveRelayKey(own, peerKey, {
          sessionId,
          senderKey: peerKey,
          receiverKey: own.publicKey,
        });
        if (generation !== this.generation || this.relayPeerKey !== peerKey) return;
        this.signaling?.send({
          type: 'signal',
          payload: { kind: 'relay-hello', key: own.publicKey, reply: peerKey },
        });
        this.startRelay(key, 'receiver', setup);
        return;
      }
      const own = this.relayKeys;
      if (!own || reply !== own.publicKey || this.engine instanceof RelayEngine) return;
      const key = await deriveRelayKey(own, peerKey, {
        sessionId,
        senderKey: own.publicKey,
        receiverKey: peerKey,
      });
      const waiting =
        this.relayPending ||
        (this.linkPhase === 'failed' && this.state.error === 'relay-unanswered');
      if (generation !== this.generation || this.relayKeys !== own || !waiting) return;
      this.startRelay(key, 'sender', setup);
    } catch {
      // An unusable key: ignore it (a sender's proposal then times out).
    }
  }

  private startRelay(key: CryptoKey, side: RelaySide, setup: RelaySetup): void {
    const generation = this.generation;
    const transfer = this.state.transfer;
    if (side === 'receiver' && transfer?.status === 'transferring') {
      // The sender offers these files again in a moment.
      this.interrupted = transfer;
      this.resuming = true;
    }
    if (this.resuming)
      this.setTimer('resume', RESUME_WAIT_MS, () => {
        this.endMove();
        this.update({});
      });
    // Nothing is being sent: this device keeps showing "connected", like the sender.
    if (side === 'receiver') this.quietMove = this.linkPhase === 'connected' && !isActive(transfer);
    this.deadRepairs = 0;
    this.releasePeer();
    this.closeRetiredLink();
    this.clearTimer('retry-window');
    this.clearTimer('retry-wait');
    this.clearTimer('relay-wait');
    this.clearTimer('auto-retry');
    this.clearTimer('recovery-wait');
    this.recoveryFailure = null;
    this.relayPending = false;
    this.relayKeys = null;
    const engine = new RelayEngine({
      side,
      key,
      storage: setup.storage,
      limits: setup.limits,
      send: (payload) => this.signaling?.send({ type: 'signal', payload }),
      onEvent: (event) => this.handleEngineEvent(event, generation),
    });
    this.engine = engine;
    this.update({ ...FRESH_CONNECTION, ...this.withdrawTransfer(), route: 'server' }, 'connecting');
    const early = this.pendingRelayMessages;
    this.pendingRelayMessages = [];
    for (const message of early) engine.handleMessage(message.seq, message.data);
    engine.start(); // ready at once: relay mode has no handshake of its own
    this.quietMove = false;
  }

  /**
   * The other device is gone. `ended`: the server says the session is over;
   * otherwise only the connection said so (its channel closed), and a host
   * whose guest left before any files moved goes back to waiting: the server
   * keeps such a session for the next device and confirms with `peer-left`.
   */
  private handlePeerGone(ended = false): void {
    if (this.isTerminal()) return;
    if (!ended && this.state.isHost && !this.filesMoved && this.signaling?.isOpen) {
      this.reopen(this.state.session?.expiresAt ?? Date.now());
      return;
    }
    const error: QuickErrorCode = this.peerSaidBye
      ? 'peer-ended'
      : this.engine
        ? 'connection-lost'
        : 'peer-left';
    this.releasePeer();
    this.closeSignaling();
    this.update({ error, reconnecting: false }, 'disconnected');
  }

  private maybeAutoOffer(): void {
    if (this.state.role !== 'sender' || this.linkPhase !== 'connected') return;
    if (this.offerWhenReady) {
      this.offerWhenReady = false;
      this.send();
      return;
    }
    if (!this.options.autoOffer || !this.state.isHost || this.state.transfer) return;
    this.send();
  }

  /* ------------------------------------------------------------------------ */
  /* Housekeeping                                                             */
  /* ------------------------------------------------------------------------ */

  private isTerminal(): boolean {
    return (
      this.linkPhase === 'expired' ||
      this.linkPhase === 'disconnected' ||
      this.linkPhase === 'failed'
    );
  }

  private resetConnection(): number {
    this.teardown(false);
    this.peerSaidBye = false;
    this.pendingSignals = [];
    this.attempt = 0;
    this.autoRetries = 0;
    this.recoveryFailure = null;
    this.filesMoved = false;
    this.offeredFiles = [];
    this.slotWaitUntil = 0;
    this.sessionId = null;
    this.relayKeys = null;
    this.relayPending = false;
    this.relayPeerKey = null;
    this.pendingRelayMessages = [];
    this.offerWhenReady = false;
    this.forgetConnectionHistory();
    this.generation += 1;
    return this.generation;
  }

  /** Another device (or session) starts with a clean slate. */
  private forgetConnectionHistory(): void {
    this.endMove();
    this.closeRetiredLink();
    this.resumed = null;
    this.directWorked = false;
    this.deadRepairs = 0;
    this.bytesAtTrouble = { id: null, bytes: 0 };
  }

  private teardown(sayGoodbye: boolean): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (sayGoodbye) this.engine?.sayGoodbye();
    if (this.signaling?.isOpen) this.signaling.send({ type: 'leave-session' });
    this.closeRetiredLink();
    this.releasePeer();
    this.closeSignaling();
  }

  /** Fails a session that the server never confirmed. */
  private armSetupTimeout(generation: number, phase: 'creating-session' | 'joining'): void {
    this.setTimer('setup', SETUP_TIMEOUT_MS, () => {
      if (generation !== this.generation || this.linkPhase !== phase) return;
      this.closeSignaling();
      this.update({ error: 'signaling-unavailable' }, 'failed');
    });
  }

  private setTimer(name: SessionTimer, ms: number, callback: () => void): void {
    this.clearTimer(name);
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        callback();
      }, ms),
    );
  }

  private clearTimer(name: SessionTimer): void {
    const timer = this.timers.get(name);
    if (timer) clearTimeout(timer);
    this.timers.delete(name);
  }

  private releasePeer(): void {
    this.clearTimer('hello');
    this.clearTimer('quick-relay');
    this.engine?.dispose();
    this.engine = null;
    this.peerLink?.close();
    this.peerLink = null;
  }

  private closeSignaling(): void {
    this.signaling?.close();
    this.signaling = null;
    this.abandonMove();
  }

  /** Without signaling, a proposal of relay mode can't be answered any more. */
  private abandonMove(): void {
    this.relayPending = false;
    this.clearTimer('relay-wait');
    this.endMove();
    this.closeRetiredLink();
  }

  private update(patch: Partial<QuickState>, linkPhase?: LinkPhase): void {
    if (this.disposed) return;
    if (linkPhase) this.linkPhase = linkPhase;
    const next: QuickState = { ...this.state, ...patch };
    // Moving to relay mode while nothing is being sent isn't worth showing.
    const quiet = this.quietMove && this.linkPhase === 'connecting';
    next.phase = derivePhase(quiet ? 'connected' : this.linkPhase, next.transfer);
    // An accepted transfer that moves isn't new to anyone: no "waiting for …" in between.
    if (this.resuming && (next.phase === 'connected' || next.phase === 'awaiting-acceptance'))
      next.phase = 'connecting';
    next.recovering =
      next.recovering && (this.linkPhase === 'connecting' || this.linkPhase === 'peer-connected');
    const failedToConnect =
      this.linkPhase === 'failed' &&
      (next.error === 'connection-failed' || next.error === 'relay-unanswered');
    next.canRetry =
      failedToConnect && !!this.signaling?.isOpen && this.attempt + 1 < MAX_CONNECTION_ATTEMPTS;
    next.canRelay =
      !!this.relaySetup &&
      next.role === 'sender' &&
      !!next.peer &&
      !!this.signaling?.isOpen &&
      !this.relayPending &&
      !(this.engine instanceof RelayEngine) &&
      (failedToConnect || this.linkPhase === 'peer-connected' || this.linkPhase === 'connecting');
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}

/** How eagerly to poll in relay mode, where control messages travel over signaling. */
function relayPace(transfer: TransferSnapshot): SignalingPace {
  if (transfer.status === 'transferring') return 'live';
  if (transfer.status === 'offered' || transfer.status === 'awaiting-acceptance') return 'normal';
  return 'standby';
}

/** Public phase: the connection phase, refined by the transfer status once connected. */
export function derivePhase(linkPhase: LinkPhase, transfer: TransferSnapshot | null): QuickPhase {
  if (linkPhase !== 'connected' || !transfer) return linkPhase;
  switch (transfer.status) {
    case 'offered':
    case 'awaiting-acceptance':
      return 'awaiting-acceptance';
    case 'transferring':
      return 'transferring';
    case 'completed':
      return 'completed';
    case 'rejected':
      return 'rejected';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
      return transfer.error === 'connection-lost' ? 'disconnected' : 'failed';
  }
}
