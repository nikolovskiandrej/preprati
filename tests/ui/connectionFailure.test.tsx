// @vitest-environment jsdom
/**
 * What people see when two devices can't connect: while the app recovers on
 * its own, a status that says so (and asks for nothing); after that, a
 * cause-specific explanation, the actions that apply (relay mode first, where
 * it works), technical details on request, and the hand-off of the selected
 * files to Share Files.
 */
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { describeQuickError } from '../../src/client/features/quick/errors';
import {
  ConnectingStatus,
  QuickError,
  StoredCopyStatus,
  TransferProgress,
} from '../../src/client/features/quick/panels';
import { handOffFiles, handedOffFiles } from '../../src/client/lib/handoff';
import ShareScreen from '../../src/client/screens/ShareScreen';
import type { ConnectionDiagnostics, FailureCause } from '../../src/client/transfer/diagnostics';
import type { TransferSnapshot } from '../../src/client/transfer/engine';
import type { QuickState } from '../../src/client/transfer/quickSession';
import type { StoredCopyState } from '../../src/client/transfer/storedCopy';
import { renderWithProviders } from './render';

const diagnostics: ConnectionDiagnostics = {
  attempt: 0,
  stunServers: 2,
  turnServers: 0,
  local: { host: 1, srflx: 1, relay: 0, strictNat: false },
  remote: { host: 1, srflx: 2, relay: 0, strictNat: true },
  iceStates: [
    { state: 'checking', atMs: 400 },
    { state: 'failed', atMs: 15_500 },
  ],
  durationMs: 15_600,
  restarts: 0,
  sameNetwork: false,
};

function failedState(cause: FailureCause, overrides: Partial<QuickState> = {}): QuickState {
  return {
    phase: 'failed',
    isHost: true,
    role: 'sender',
    session: null,
    peer: { label: 'Android · Chrome', via: 'link' },
    route: null,
    reconnecting: false,
    recovering: false,
    reopened: false,
    waitingForSlot: false,
    pendingFiles: [],
    transfer: null,
    rate: null,
    received: [],
    error: 'connection-failed',
    failure: { cause, diagnostics },
    canRetry: true,
    relay: null,
    canRelay: false,
    ...overrides,
  };
}

describe('a failed connection', () => {
  it.each([
    ['incompatible-networks', /their networks don’t allow a direct connection/],
    ['local-network', /This device’s network blocks direct connections/],
    ['remote-network', /The other device’s network blocks direct connections/],
    ['no-remote-details', /didn’t answer in time/],
    ['same-network-only', /connects devices directly only when they’re on the same network/],
    ['same-network-blocked', /Both devices are on the same network, but it doesn’t let them/],
  ] as const)('explains %s in plain language', (cause, message) => {
    const view = describeQuickError(failedState(cause))!;
    renderWithProviders(<QuickError view={view} device="Android · Chrome" actions={null} />);
    expect(screen.getByText('Couldn’t connect the devices')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('points senders and receivers to a share link only where sharing works', () => {
    const sender = describeQuickError(failedState('incompatible-networks'), {
      shareAvailable: true,
    })!;
    expect(sender.hint).toBe('errors.connectionLinkSender');
    expect(sender.connection).toEqual({ canRetry: true, canRelay: false, diagnostics });
    const receiver = describeQuickError(
      failedState('incompatible-networks', { role: 'receiver' }),
      {
        shareAvailable: true,
      },
    )!;
    expect(receiver.hint).toBe('errors.connectionLinkReceiver');
    expect(describeQuickError(failedState('incompatible-networks'))!.hint).toBeUndefined();
  });

  const relay = {
    limits: { maxFiles: 100, maxFileBytes: 100_000_000, maxPackageBytes: 100_000_000 },
    ttlSeconds: 86_400,
  };

  it('offers relay mode to the sender, and no relay instructions to the receiver', () => {
    const sender = describeQuickError(
      failedState('same-network-blocked', { relay, canRelay: true }),
      { shareAvailable: true },
    )!;
    expect(sender.connection).toMatchObject({ canRetry: true, canRelay: true });
    expect(sender.hint).toBeUndefined(); // the button says it

    // The sending device switches to relay mode by itself when it can; a failure that still
    // reaches the receiver is one that relay mode couldn't fix, so it isn't suggested there.
    const receiver = describeQuickError(
      failedState('same-network-blocked', { role: 'receiver', isHost: false, relay }),
      { shareAvailable: true },
    )!;
    expect(receiver.hint).toBe('errors.connectionLinkReceiver');
    renderWithProviders(<QuickError view={receiver} device="Android · Chrome" actions={null} />);
    expect(screen.queryByText(/choose “Send through preprati.”/)).not.toBeInTheDocument();
  });

  it('shows what each side found on request, without addresses', async () => {
    const user = userEvent.setup();
    const view = describeQuickError(failedState('incompatible-networks'))!;
    renderWithProviders(<QuickError view={view} device="Android · Chrome" actions={null} />);
    const toggle = screen.getByText('Connection details');
    expect(screen.getByText('Public address found (strict NAT)')).not.toBeVisible();
    await user.click(toggle);
    expect(screen.getByText('This device').nextSibling).toHaveTextContent('Public address found');
    expect(screen.getByText('Other device').nextSibling).toHaveTextContent(
      'Public address found (strict NAT)',
    );
    expect(screen.getByText('Relay server').nextSibling).toHaveTextContent(
      'Not set up on this server',
    );
    expect(screen.getByText('Network').nextSibling).toHaveTextContent(
      'Different from the other device',
    );
    expect(screen.getByText('Attempt 1, stopped after 16 s')).toBeVisible();
  });

  it('is described in Macedonian too', () => {
    const view = describeQuickError(failedState('local-network'))!;
    renderWithProviders(<QuickError view={view} device="Android · Chrome" actions={null} />, {
      locale: 'mk',
    });
    expect(screen.getByText('Уредите не можеа да се поврзат')).toBeInTheDocument();
    expect(screen.getByText(/Мрежата на овој уред блокира/)).toBeInTheDocument();
    expect(screen.getByText('Детали за врската')).toBeInTheDocument();
  });

  it('hands the selected files over to Share Files', () => {
    handOffFiles([new File(['report'], 'report.pdf', { type: 'application/pdf' })]);
    renderWithProviders(<ShareScreen />, { path: '/share' });
    expect(screen.getByText('report')).toBeInTheDocument(); // the name, shown without extension
    expect(screen.getByText(/1 file selected/)).toBeInTheDocument();
    expect(handedOffFiles()).toEqual([]); // used once
  });

  it('connects with one steady message that never talks about methods', () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<ConnectingStatus device="Android · Chrome" />);
      const before = document.body.textContent;
      expect(screen.getByText('Connecting to Android · Chrome…')).toBeVisible();
      act(() => void vi.advanceTimersByTime(30_000));
      // Nothing changes while the app tries one way after another in the background.
      expect(document.body.textContent).toBe(before);
      expect(before).not.toMatch(/direct|relay|through preprati|another way|trying|method/i);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('transfer progress', () => {
  const transfer = (patch: Partial<TransferSnapshot>): TransferSnapshot => ({
    id: 't1',
    direction: 'incoming',
    status: 'transferring',
    files: [
      {
        index: 0,
        name: 'video.mp4',
        size: 1000,
        type: 'video/mp4',
        lastModified: 0,
        transferredBytes: 0,
        done: false,
      },
    ],
    totalBytes: 1000,
    transferredBytes: 0,
    startedAt: 0,
    finishedAt: null,
    endedBy: null,
    error: null,
    ...patch,
  });

  it('shows the two legs of a stored transfer as one progress that never starts over', () => {
    const percents: string[] = [];
    for (const patch of [
      { stage: 'upload' as const, transferredBytes: 500 },
      { stage: 'upload' as const, transferredBytes: 1000 },
      { stage: 'download' as const, transferredBytes: 0 },
      { stage: 'download' as const, transferredBytes: 1000 },
    ]) {
      const { unmount } = renderWithProviders(
        <TransferProgress
          transfer={transfer(patch)}
          rate={null}
          device="Laptop"
          onCancel={() => undefined}
        />,
      );
      // The same title whichever leg is running.
      expect(screen.getByText('Receiving from Laptop')).toBeVisible();
      percents.push(screen.getByRole('progressbar').getAttribute('aria-valuenow')!);
      unmount();
    }
    expect(percents).toEqual(['25', '50', '50', '100']);
  });
});

describe('the stored copy', () => {
  const copy = (patch: Partial<StoredCopyState>): StoredCopyState => ({
    phase: 'uploading',
    ref: 'AAAAAAAAAAAAAAAAAAAAAA.' + 'B'.repeat(43),
    uploadedBytes: 2_500_000,
    totalBytes: 10_000_000,
    rate: null,
    waitingForNetwork: false,
    paused: false,
    expiresAt: null,
    error: null,
    ...patch,
  });

  it('says "sending" with real progress until the server has verified it, then "ready"', () => {
    const { unmount } = renderWithProviders(
      <StoredCopyStatus copy={copy({})} fileCount={1} onDelete={() => undefined} />,
    );
    expect(screen.getByText('Sending file…')).toBeVisible();
    expect(screen.getByText('2.5 MB of 10 MB')).toBeVisible();
    expect(screen.queryByText(/ready|turn off/i)).not.toBeInTheDocument();
    unmount();

    // Every byte sent, but not yet verified: still not ready, and never 100 %.
    const { unmount: unmount2 } = renderWithProviders(
      <StoredCopyStatus
        copy={copy({ uploadedBytes: 10_000_000 })}
        fileCount={1}
        onDelete={() => undefined}
      />,
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '99');
    expect(screen.queryByText(/ready/i)).not.toBeInTheDocument();
    unmount2();

    renderWithProviders(
      <StoredCopyStatus
        copy={copy({
          phase: 'ready',
          uploadedBytes: 10_000_000,
          expiresAt: Date.UTC(2030, 0, 2, 12),
        })}
        fileCount={2}
        onDelete={() => undefined}
      />,
    );
    expect(screen.getByText('Files ready')).toBeVisible();
    expect(screen.getByText(/You can close preprati\. or turn off your phone/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Delete from preprati. now' })).toBeVisible();
  });

  it('says when it waits for the internet, and carries on by itself', () => {
    renderWithProviders(
      <StoredCopyStatus
        copy={copy({ waitingForNetwork: true })}
        fileCount={1}
        onDelete={() => undefined}
      />,
    );
    expect(screen.getByText(/Waiting for the internet — it continues by itself/)).toBeVisible();
  });
});
