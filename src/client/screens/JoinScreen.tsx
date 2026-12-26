/**
 * Quick Transfer — joining device. Reached by scanning a session QR code
 * (/j/<session id>) or by typing a pairing code (/j/<code>). The role is
 * decided by the host: if it receives, we send; if it sends, we receive.
 *
 * A sender's link also carries its stored copy (`#<package id>.<key>`): when
 * the sending page is gone (closed, phone off), the live session can't be
 * joined, or it doesn't get going, this page opens the stored copy instead —
 * the files arrive either way, and nobody has to choose how.
 *
 * A link tapped in Instagram & co. opens in the app's built-in browser,
 * which can't save files. That page first offers the phone's own browser and
 * doesn't join until the person decides, so the real browser gets the
 * session (a session takes one device at a time).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation } from 'wouter';
import {
  normalizePairingCode,
  PAIRING_CODE_PATTERN,
  RANDOM_ID_PATTERN,
} from '../../shared/constants';
import type { JoinTarget } from '../../shared/signaling';
import { useConfig } from '../app/config';
import { useLeaveWarning, useLocationHash, useOwnedStore } from '../app/hooks';
import { FlowHeader } from '../features/common/FlowHeader';
import { InAppBrowserGate, useInAppBrowserGate } from '../features/common/InAppBrowserGate';
import { describeQuickError } from '../features/quick/errors';
import { quickFlight } from '../features/quick/flight';
import {
  ConnectingStatus,
  IncomingOffer,
  LivePanel,
  QuickError,
  ReceivedFilesList,
  ReconnectingNotice,
  StatusBlock,
  TransferDone,
  TransferProgress,
} from '../features/quick/panels';
import { useSessionWakeLock } from '../features/quick/wakeLock';
import { SelectedFilesPane } from '../features/common/SelectedFilesPane';
import { useI18n } from '../i18n';
import { ErrorIcon, LinkIcon, RetryIcon, SendIcon } from '../icons';
import { localFileId, type SelectedFile } from '../lib/files';
import { handOffFiles } from '../lib/handoff';
import { getShareInfo } from '../share/api';
import { QuickSession, type QuickState } from '../transfer/quickSession';
import { parseStoredCopyRef } from '../transfer/storedCopy';
import { Button } from '../ui/Button';
import styles from './QuickScreens.module.css';

/**
 * How long a live connection may take to get going before a receiver with a
 * stored copy at hand takes that instead (the sending page may be asleep in a
 * phone's background, where it can't connect). The sender switches to the
 * stored copy itself after 6 s, so a live sender gets there first.
 */
const LIVE_GRACE_MS = 12_000;

/** Whether the live session can't (or no longer will) bring the files, so the stored copy should. */
export function liveSessionIsOver(state: QuickState | null): boolean {
  if (!state || state.received.length > 0) return false;
  if (state.waitingForSlot) return true; // open elsewhere: the stored copy doesn't have to wait
  return state.phase === 'failed' || state.phase === 'expired' || state.phase === 'disconnected';
}

export function parseJoinToken(token: string): JoinTarget | null {
  if (RANDOM_ID_PATTERN.test(token)) return { via: 'link', sessionId: token };
  const code = normalizePairingCode(token);
  return PAIRING_CODE_PATTERN.test(code) ? { via: 'code', code } : null;
}

export default function JoinScreen({ params }: { params: { token: string } }) {
  const { t, locale } = useI18n();
  const [, navigate] = useLocation();
  const target = useMemo(() => parseJoinToken(params.token), [params.token]);
  const [session, state] = useOwnedStore<QuickState, QuickSession>(
    () => new QuickSession(),
    [params.token],
  );
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [composing, setComposing] = useState(false);
  const { config } = useConfig();
  const shareAvailable = config?.share.enabled === true;
  const gate = useInAppBrowserGate();
  const hash = useLocationHash();
  const stored = useMemo(() => parseStoredCopyRef(hash), [hash]);

  const phase = state?.phase ?? 'idle';
  const role = state?.role ?? null;
  const device = state?.peer?.label ?? t('common.unknownDevice');
  useLeaveWarning(
    phase === 'transferring' ||
      phase === 'awaiting-acceptance' ||
      (state?.received.length ?? 0) > 0,
  );
  useSessionWakeLock(state);

  useEffect(() => {
    if (session && target && phase === 'idle' && !gate.open) void session.join(target);
  }, [session, target, phase, gate.open]);

  // The stored copy, when the live session can't bring the files.
  const toStoredCopy = useMemo(
    () => (stored ? () => navigate(`/s/${stored.id}#${stored.secret}`, { replace: true }) : null),
    [stored, navigate],
  );
  const liveOver = role !== 'sender' && liveSessionIsOver(state);
  useEffect(() => {
    if (liveOver && toStoredCopy) toStoredCopy();
  }, [liveOver, toStoredCopy]);
  // A live connection that doesn't get going (the sender's page may be asleep): once the
  // stored copy is ready, take it.
  const stalled = role !== 'sender' && (phase === 'peer-connected' || phase === 'connecting');
  useEffect(() => {
    if (!stalled || !stored || !toStoredCopy) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      getShareInfo(stored.id, controller.signal).then(
        () => toStoredCopy(),
        () => undefined, // not ready yet: the live connection is the way for now
      );
    }, LIVE_GRACE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [stalled, stored, toStoredCopy]);

  const sendNow = () => {
    if (!session) return;
    session.setFiles(files.map((entry) => entry.file));
    if (session.send()) setComposing(false);
  };

  if (!target) {
    return (
      <div className={styles.single}>
        <FlowHeader title={t('quick.joinTitle')} />
        <LivePanel stateKey="invalid">
          <StatusBlock
            icon={<ErrorIcon size={26} />}
            title={t('errors.titles.session')}
            detail={t('quick.invalidLink')}
          >
            <div className={styles.liveButtons}>
              <Button variant="primary" onClick={() => navigate('/join')}>
                {t('quick.enterCode')}
              </Button>
            </div>
          </StatusBlock>
        </LivePanel>
      </div>
    );
  }

  // Which way the files go is known once the host has said; a stored copy says it too.
  const flightRole = role ?? (stored ? 'receiver' : null);
  const flight = flightRole
    ? quickFlight({ state, role: flightRole, t, locale, composing })
    : undefined;
  const live = renderLive();

  function renderLive(): { key: string; node: ReactNode } {
    if (gate.browser && gate.open) {
      return {
        key: 'in-app',
        node: <InAppBrowserGate browser={gate.browser} onStay={gate.stay} />,
      };
    }
    if (state?.waitingForSlot && phase === 'joining') {
      return {
        key: 'slot',
        node: (
          <StatusBlock busy title={t('quick.slotBusyTitle')} detail={t('quick.slotBusyBody')} />
        ),
      };
    }
    if (!state || !session || phase === 'idle' || phase === 'joining' || (liveOver && stored)) {
      return { key: 'joining', node: <StatusBlock busy title={t('join.joining')} /> };
    }
    const error = describeQuickError(state, { shareAvailable });
    if (error) {
      const retry = error.connection?.canRetry === true;
      const undelivered = phase === 'disconnected' && state.transfer?.status !== 'completed';
      const offerLink =
        (!!error.connection || undelivered) &&
        shareAvailable &&
        role === 'sender' &&
        files.length > 0;
      const actions =
        error.recovery === 'retry-send' ? (
          <Button variant="primary" onClick={sendNow} disabled={files.length === 0}>
            {t('quick.sendAgain')}
          </Button>
        ) : (
          <>
            {retry ? (
              <Button variant="primary" icon={RetryIcon} onClick={() => session.retryConnection()}>
                {t('quick.tryAgain')}
              </Button>
            ) : null}
            {offerLink ? (
              <Button
                variant={retry ? 'dark' : 'primary'}
                icon={LinkIcon}
                onClick={() => {
                  handOffFiles(files.map((entry) => entry.file));
                  navigate('/share');
                }}
              >
                {t('quick.sendAsLink')}
              </Button>
            ) : null}
            {error.recovery === 'rejoin' ? (
              <Button variant="primary" onClick={() => navigate('/join')}>
                {t('quick.enterCode')}
              </Button>
            ) : (
              <Button variant={retry || offerLink ? 'ghost' : 'dark'} onClick={() => navigate('/')}>
                {t('common.goHome')}
              </Button>
            )}
          </>
        );
      return {
        key: `error-${error.message}-${retry}`,
        node: <QuickError view={error} device={device} actions={actions} />,
      };
    }

    const endButton = (
      <Button variant="ghost" size="lg" onClick={() => navigate('/')}>
        {t('quick.endSession')}
      </Button>
    );
    const sendPanel = (
      <StatusBlock
        title={t('quick.connectedTo', { device })}
        detail={t('quick.chooseToSend', { device })}
      >
        <div className={styles.liveButtons}>
          <Button
            variant="primary"
            size="lg"
            icon={SendIcon}
            onClick={sendNow}
            disabled={files.length === 0}
          >
            {files.length > 0 ? t('quick.sendNow', { count: files.length }) : t('home.quick.send')}
          </Button>
        </div>
      </StatusBlock>
    );

    if (
      role === 'sender' &&
      composing &&
      ['completed', 'rejected', 'cancelled', 'connected'].includes(phase)
    ) {
      return { key: 'compose', node: sendPanel };
    }

    switch (phase) {
      case 'awaiting-approval':
        return {
          key: 'approval',
          node: <StatusBlock busy title={t('quick.awaitingApproval', { device })} />,
        };
      case 'peer-connected':
      case 'connecting':
        return { key: 'connecting', node: <ConnectingStatus device={device} /> };
      case 'connected':
        return role === 'sender'
          ? { key: 'compose', node: sendPanel }
          : {
              key: 'connected',
              node: (
                <StatusBlock
                  busy
                  title={t('quick.connectedTo', { device })}
                  detail={t('quick.waitingForFiles', { device })}
                />
              ),
            };
      case 'awaiting-acceptance':
        if (role === 'receiver' && state.transfer) {
          return {
            key: `offer-${state.transfer.id}`,
            node: (
              <IncomingOffer
                transfer={state.transfer}
                device={device}
                onAccept={() => session.accept()}
                onReject={() => session.reject()}
              />
            ),
          };
        }
        return {
          key: 'awaiting',
          node: (
            <StatusBlock busy title={t('quick.awaitingAcceptance', { device })}>
              <div className={styles.liveButtons}>
                <Button variant="ghost" onClick={() => session.cancelTransfer()}>
                  {t('common.cancel')}
                </Button>
              </div>
            </StatusBlock>
          ),
        };
      case 'transferring':
        return {
          key: 'transferring',
          node: state.transfer ? (
            <TransferProgress
              transfer={state.transfer}
              rate={state.rate}
              device={device}
              onCancel={() => session.cancelTransfer()}
              bar={!flight?.progress}
            />
          ) : null,
        };
      case 'completed':
        return role === 'sender'
          ? {
              key: 'completed',
              node: (
                <TransferDone
                  title={t('quick.completedSent', {
                    count: state.transfer?.files.length ?? 0,
                    device,
                  })}
                >
                  <div className={styles.liveButtons}>
                    <Button
                      variant="primary"
                      size="lg"
                      icon={SendIcon}
                      onClick={() => {
                        setFiles([]);
                        setComposing(true);
                      }}
                    >
                      {t('quick.sendMore')}
                    </Button>
                    {endButton}
                  </div>
                </TransferDone>
              ),
            }
          : {
              key: `completed-${state.transfer?.id}`,
              node: (
                <TransferDone
                  title={t('quick.completedReceived', {
                    count: state.transfer?.files.length ?? 0,
                    device,
                  })}
                >
                  <p className={styles.liveNote}>{t('quick.waitingForMore')}</p>
                  <div className={styles.liveButtons}>{endButton}</div>
                </TransferDone>
              ),
            };
      case 'rejected':
      case 'cancelled': {
        const title =
          phase === 'rejected'
            ? role === 'sender'
              ? t('quick.rejected', { device })
              : t('quick.youDeclined')
            : state.transfer?.endedBy === 'remote'
              ? t('quick.cancelledByPeer', { device })
              : t('quick.cancelledByYou');
        return {
          key: phase,
          node: (
            <StatusBlock title={title}>
              <div className={styles.liveButtons}>
                {role === 'sender' ? (
                  <Button
                    variant="primary"
                    size="lg"
                    icon={SendIcon}
                    onClick={sendNow}
                    disabled={files.length === 0}
                  >
                    {t('quick.sendAgain')}
                  </Button>
                ) : null}
                {endButton}
              </div>
            </StatusBlock>
          ),
        };
      }
      default:
        return { key: 'joining', node: <StatusBlock busy title={t('join.joining')} /> };
    }
  }

  const showPicker =
    role === 'sender' &&
    (phase === 'connected' ||
      composing ||
      ['rejected', 'cancelled'].includes(phase) ||
      phase === 'failed');
  const locked = phase === 'awaiting-acceptance' || phase === 'transferring';

  return (
    <div className={styles.single}>
      <FlowHeader title={t('quick.joinTitle')} />
      <LivePanel
        stateKey={live.key}
        flight={flight}
        route={state?.route}
        recovering={state?.recovering}
      >
        {state?.reconnecting ? <ReconnectingNotice /> : null}
        {live.node}
      </LivePanel>
      {showPicker || (role === 'sender' && files.length > 0) ? (
        <div className={styles.below}>
          <SelectedFilesPane
            title={t('quick.yourFiles')}
            files={files}
            onAdd={(added) =>
              setFiles((current) => [
                ...current,
                ...added.map((file) => ({ id: localFileId(), file })),
              ])
            }
            onRemove={(id) => setFiles((current) => current.filter((entry) => entry.id !== id))}
            locked={locked}
          />
        </div>
      ) : null}
      {state && state.received.length > 0 ? (
        <div className={styles.below}>
          <ReceivedFilesList files={state.received} inAppBrowser={!!gate.browser} />
        </div>
      ) : null}
    </div>
  );
}
