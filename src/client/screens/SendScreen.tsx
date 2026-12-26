/**
 * Quick Transfer — Send. Pick files; a live session starts (QR code, link,
 * pairing code) and, at the same time, the files are encrypted and stored as
 * a temporary copy, so the link keeps working after this page is closed or
 * the phone is switched off. A device that opens the link while this page is
 * open gets the files directly (fastest on one network); otherwise it gets
 * the stored copy. How the files travel is decided in the background — the
 * page shows one status: sending, then ready (or delivered).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'wouter';
import { useConfig } from '../app/config';
import { useLeaveWarning, useOwnedStore } from '../app/hooks';
import { FlowHeader } from '../features/common/FlowHeader';
import { SelectedFilesPane } from '../features/common/SelectedFilesPane';
import { describeQuickError } from '../features/quick/errors';
import { quickFlight } from '../features/quick/flight';
import {
  ApprovalPrompt,
  ConnectingStatus,
  GhostTicket,
  LivePanel,
  PairingTicket,
  QuickError,
  ReconnectingNotice,
  StatusBlock,
  StoredCopyStatus,
  TransferDone,
  TransferProgress,
} from '../features/quick/panels';
import { useSessionWakeLock } from '../features/quick/wakeLock';
import { useI18n } from '../i18n';
import { RetryIcon, SendIcon } from '../icons';
import { localFileId, type SelectedFile } from '../lib/files';
import { formatBytes, formatDateTime, formatTtl } from '../lib/format';
import { clearHandedOffFiles, handedOffFiles } from '../lib/handoff';
import { deleteShare } from '../share/api';
import {
  forgetPendingUpload,
  listPendingUploads,
  matchesPendingFiles,
  type PendingUpload,
} from '../share/pendingUploads';
import { QuickSession, type QuickState } from '../transfer/quickSession';
import { StoredCopy, storedCopyRelayStorage, type StoredCopyState } from '../transfer/storedCopy';
import { Button } from '../ui/Button';
import { Notice } from '../ui/Notice';
import { useMediaQuery } from '../ui/useMediaQuery';
import styles from './QuickScreens.module.css';

/** Files picked one after another within this window go into one stored copy. */
const SELECTION_SETTLE_MS = 150;

export default function SendScreen() {
  const { t, locale } = useI18n();
  const [, navigate] = useLocation();
  const { config } = useConfig();
  const shareLimits = config?.share.enabled ? config.share : null;
  const configReady = !!config;

  const [copyStore, copy] = useOwnedStore<StoredCopyState, StoredCopy>(() => new StoredCopy());
  // The session reaches the copy through a ref: both stores are created by effects.
  const copyRef = useRef<StoredCopy | null>(null);
  useEffect(() => {
    copyRef.current = copyStore;
  }, [copyStore]);
  const [session, state] = useOwnedStore<QuickState, QuickSession>(
    () =>
      new QuickSession({
        autoOffer: true,
        wrapRelayStorage: (base) => storedCopyRelayStorage(() => copyRef.current, base),
        preferRelayWhenSlow: () => !!copyRef.current?.alive,
      }),
  );
  // Files dropped on the home page arrive with the navigation.
  const [files, setFiles] = useState<SelectedFile[]>(() =>
    handedOffFiles().map((file) => ({ id: localFileId(), file })),
  );
  useEffect(() => clearHandedOffFiles(), []);
  const fileList = useMemo(() => files.map((entry) => entry.file), [files]);
  const [composing, setComposing] = useState(false);
  const [pending, setPending] = useState<PendingUpload[]>(() => listPendingUploads());

  const phase = state?.phase ?? 'idle';
  const copyPhase = copy?.phase ?? 'idle';
  const locked = phase === 'awaiting-acceptance' || phase === 'transferring';
  const copyMoving =
    copyPhase === 'creating' || copyPhase === 'uploading' || copyPhase === 'finalizing';
  useLeaveWarning(locked || copyMoving);
  useSessionWakeLock(state);

  // A session starts as soon as there is something to send.
  useEffect(() => {
    if (session && phase === 'idle' && files.length > 0) void session.host('sender');
  }, [session, phase, files.length]);

  // Keep the selection that will be offered in sync (ignored while a transfer is in flight).
  useEffect(() => {
    session?.setFiles(fileList);
  }, [session, fileList]);

  // Store the selection (once the server's limits are known). An unfinished upload of the
  // same files from earlier continues where it stopped, under the same link.
  const limitsRef = useRef(shareLimits);
  useEffect(() => {
    limitsRef.current = shareLimits;
  }, [shareLimits]);
  useEffect(() => {
    if (!copyStore || !configReady) return;
    const timer = setTimeout(() => {
      const resume = listPendingUploads().find((upload) => matchesPendingFiles(upload, fileList));
      copyStore.start(fileList, limitsRef.current, resume);
      if (resume) setPending((list) => list.filter((upload) => upload !== resume));
    }, SELECTION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [copyStore, configReady, fileList]);

  // A direct transfer gets the connection to itself; the stored copy waits meanwhile.
  const directTransfer = phase === 'transferring' && state?.route !== 'server';
  useEffect(() => copyStore?.setPaused(directTransfer), [copyStore, directTransfer]);

  // The link recipients get: the live session, plus the stored copy behind it.
  const link = state?.session
    ? copy?.ref
      ? `${state.session.link}#${copy.ref}`
      : state.session.link
    : null;
  useEffect(() => {
    if (link && copy?.ref) copyStore?.setLink(link);
  }, [copyStore, link, copy?.ref]);

  const addFiles = (added: File[]) => {
    setFiles((current) => [...current, ...added.map((file) => ({ id: localFileId(), file }))]);
  };
  const removeFile = (id: string) =>
    setFiles((current) => current.filter((entry) => entry.id !== id));

  const sendNow = () => {
    if (!session) return;
    session.setFiles(fileList);
    if (session.send()) setComposing(false);
  };
  const sendMore = () => {
    setFiles([]);
    setComposing(true);
  };
  const end = () => navigate('/');
  const deleteCopy = () => void copyStore?.delete().catch(() => undefined);
  const discardPending = (upload: PendingUpload) => {
    forgetPendingUpload(upload.handle.id);
    void deleteShare(upload.handle.id, upload.handle.ownerToken).catch(() => undefined);
    setPending((list) => list.filter((entry) => entry !== upload));
  };

  const device = state?.peer?.label ?? t('common.unknownDevice');
  const fileCount = files.length;
  const flight = quickFlight({ state, role: 'sender', t, locale, copy, fileCount, composing });
  // In one column, the code to scan comes before the list once something is chosen.
  const stacked = !useMediaQuery('(min-width: 900px)');
  /** The stored copy is (being) made: the link works without this page once it's ready. */
  const copyAlive = copyMoving || copyPhase === 'ready';
  /** Waiting for the stored copy's id, which the link needs — the QR waits for it too. */
  const copyStarting =
    fileCount > 0 &&
    !!shareLimits &&
    !copy?.ref &&
    (copyPhase === 'idle' || copyPhase === 'creating');
  const copyStatus =
    copy && copyAlive ? (
      <StoredCopyStatus
        copy={copy}
        fileCount={fileCount}
        onDelete={deleteCopy}
        bar={!flight.progress}
      />
    ) : null;

  /** What the link does, given the stored copy's state. */
  const linkNote = (): string => {
    if (copy?.phase === 'ready' && copy.expiresAt)
      return t('quick.copyLinkNote', { date: formatDateTime(copy.expiresAt, locale) });
    if (copyMoving && config?.share)
      return t('quick.copyLinkPending', { ttl: formatTtl(config.share.ttlSeconds, locale) });
    if (copy?.phase === 'unavailable' && copy.error !== 'share-disabled' && shareLimits)
      return t('quick.copyTooLarge', { size: formatBytes(shareLimits.maxPackageBytes, locale) });
    if (copy?.phase === 'failed') return t('quick.copyFailed');
    if (copy?.phase === 'deleted') return t('quick.copyDeleted');
    return t('quick.linkNote');
  };
  const imageNote = (): string | undefined =>
    copy?.phase === 'ready' && copy.expiresAt
      ? t('qr.sessionImageNoteStored', { date: formatDateTime(copy.expiresAt, locale) })
      : copyMoving
        ? t('qr.sessionImageNoteStoring')
        : undefined;

  const ticket = (showCode: boolean, notice?: ReactNode) =>
    state?.session && link ? (
      <PairingTicket
        session={{ ...state.session, link }}
        hostRole="sender"
        reopened={state.reopened}
        status={
          <>
            {notice}
            {copyStatus}
          </>
        }
        showCode={showCode}
        linkNote={linkNote()}
        imageNote={imageNote()}
        keepOpenNote={copyAlive ? t('quick.copyKeepOpen') : undefined}
      />
    ) : null;

  const live = renderLive();

  function renderLive(): { key: string; node: ReactNode } {
    if (!state || !session || phase === 'idle') {
      return {
        key: 'pick',
        node: (
          <StatusBlock title={t('quick.connect')} detail={t('quick.pickFirst')}>
            <GhostTicket />
          </StatusBlock>
        ),
      };
    }
    const error = describeQuickError(state, { shareAvailable: false });
    if (error) {
      const retry = error.connection?.canRetry === true;
      const transferDone = state.transfer?.status === 'completed';
      // The live session is over, but the stored copy still gets the files there.
      if (
        copyAlive &&
        state.session &&
        !retry &&
        !transferDone &&
        error.recovery !== 'retry-send'
      ) {
        return {
          key: 'link-only',
          node: ticket(
            false,
            phase === 'disconnected' ? (
              <p className={styles.liveNote} role="status">
                {t('quick.liveEndedCopy', { device })}
              </p>
            ) : null,
          ),
        };
      }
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
            {error.recovery === 'restart' ? (
              <Button
                variant={retry ? 'ghost' : 'primary'}
                onClick={() => void session.host('sender')}
              >
                {t('quick.newSession')}
              </Button>
            ) : (
              <Button variant="dark" onClick={end}>
                {t('common.goHome')}
              </Button>
            )}
          </>
        );
      return {
        key: `error-${error.message}-${retry}`,
        node: <QuickError view={error} device={device} actions={actions} note={copyStatus} />,
      };
    }
    if (
      composing &&
      (phase === 'completed' ||
        phase === 'rejected' ||
        phase === 'cancelled' ||
        phase === 'connected')
    ) {
      return {
        key: 'compose',
        node: (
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
                {files.length > 0
                  ? t('quick.sendNow', { count: files.length })
                  : t('home.quick.send')}
              </Button>
              <Button variant="ghost" size="lg" onClick={end}>
                {t('quick.endSession')}
              </Button>
            </div>
          </StatusBlock>
        ),
      };
    }
    switch (phase) {
      case 'creating-session':
        return { key: 'creating', node: <StatusBlock busy title={t('quick.creating')} /> };
      case 'waiting-for-peer':
        return state.session && !copyStarting
          ? { key: 'pairing', node: ticket(true) }
          : { key: 'creating', node: <StatusBlock busy title={t('quick.creating')} /> };
      case 'approval-required':
        return {
          key: 'approval',
          node: (
            <ApprovalPrompt
              device={device}
              onAllow={() => session.approvePeer()}
              onDecline={() => session.declinePeer()}
            />
          ),
        };
      case 'peer-connected':
      case 'connecting':
        return { key: 'connecting', node: <ConnectingStatus device={device} /> };
      case 'connected':
        return {
          key: 'connected',
          node: (
            <StatusBlock
              title={t('quick.connectedTo', { device })}
              detail={t('quick.chooseToSend', { device })}
            />
          ),
        };
      case 'awaiting-acceptance':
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
              bar={!flight.progress}
            />
          ) : null,
        };
      case 'completed':
        return {
          key: 'completed',
          node: (
            <TransferDone
              title={t('quick.completedSent', { count: state.transfer?.files.length ?? 0, device })}
            >
              {copyStatus}
              <div className={styles.liveButtons}>
                <Button variant="primary" size="lg" icon={SendIcon} onClick={sendMore}>
                  {t('quick.sendMore')}
                </Button>
                <Button variant="ghost" size="lg" onClick={end}>
                  {t('quick.endSession')}
                </Button>
              </div>
            </TransferDone>
          ),
        };
      case 'rejected':
      case 'cancelled': {
        const message =
          phase === 'rejected'
            ? t('quick.rejected', { device })
            : state.transfer?.endedBy === 'remote'
              ? t('quick.cancelledByPeer', { device })
              : t('quick.cancelledByYou');
        return {
          key: phase,
          node: (
            <StatusBlock title={message}>
              <div className={styles.liveButtons}>
                <Button
                  variant="primary"
                  size="lg"
                  icon={SendIcon}
                  onClick={sendNow}
                  disabled={files.length === 0}
                >
                  {t('quick.sendAgain')}
                </Button>
                <Button variant="ghost" size="lg" onClick={end}>
                  {t('quick.endSession')}
                </Button>
              </div>
            </StatusBlock>
          ),
        };
      }
      default:
        return { key: 'creating', node: <StatusBlock busy title={t('quick.creating')} /> };
    }
  }

  const unfinished = files.length === 0 ? pending[0] : undefined;

  const panes = [
    <div key="files" className={styles.side}>
      {unfinished ? (
        <Notice tone="info" title={t('quick.resumeTitle')} role="status">
          <p>
            {t('quick.resumeBody', {
              name:
                unfinished.files.length === 1
                  ? unfinished.files[0]!.name
                  : t('quick.resumeFiles', { count: unfinished.files.length }),
            })}
          </p>
          <div className={styles.noticeActions}>
            <Button variant="ghost" size="sm" onClick={() => discardPending(unfinished)}>
              {t('quick.resumeDiscard')}
            </Button>
          </div>
        </Notice>
      ) : null}
      <SelectedFilesPane
        title={t('quick.yourFiles')}
        files={files}
        onAdd={addFiles}
        onRemove={removeFile}
        locked={locked}
      />
    </div>,
    <LivePanel
      key="live"
      stateKey={live.key}
      flight={flight}
      route={state?.route}
      recovering={state?.recovering}
    >
      {state?.reconnecting ? <ReconnectingNotice /> : null}
      {live.node}
    </LivePanel>,
  ];

  return (
    <div>
      <FlowHeader title={t('quick.sendTitle')} lead={t('quick.sendLead')} />
      <div className={styles.workspace}>
        {stacked && files.length > 0 ? [panes[1], panes[0]] : panes}
      </div>
    </div>
  );
}
