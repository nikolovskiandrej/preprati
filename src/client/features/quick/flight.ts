/**
 * Where the plane is, derived from the session (and, on the sending side, the
 * stored copy). The sender is always the left end of the line and the
 * receiver the right, so the files only ever travel one way.
 */
import type { Flight } from '../../brand/FlightPath';
import type { Translate } from '../../i18n';
import { deviceLabel } from '../../lib/device';
import { formatBytes, formatPercent } from '../../lib/format';
import type { TransferSnapshot } from '../../transfer/engine';
import type { QuickState } from '../../transfer/quickSession';
import type { StoredCopyState } from '../../transfer/storedCopy';

/**
 * Relay mode moves the files in two legs (stored, then downloaded). They show as one
 * progress — the first half is the files reaching storage, the second the other device
 * getting them — so the bar never starts over.
 */
export function transferFraction(transfer: TransferSnapshot): number {
  const leg = transfer.totalBytes === 0 ? 1 : transfer.transferredBytes / transfer.totalBytes;
  return transfer.stage === 'upload'
    ? leg / 2
    : transfer.stage === 'download'
      ? 0.5 + leg / 2
      : leg;
}

export function isCopyMoving(copy: StoredCopyState): boolean {
  return copy.phase === 'creating' || copy.phase === 'uploading' || copy.phase === 'finalizing';
}

/** How far the stored copy's upload is; 100 % only once the server has verified everything. */
export function copyFraction(copy: StoredCopyState): number {
  const fraction = copy.totalBytes === 0 ? 1 : copy.uploadedBytes / copy.totalBytes;
  return copy.phase === 'finalizing' ? fraction : Math.min(fraction, 0.99);
}

const LINKED = [
  'connected',
  'awaiting-acceptance',
  'transferring',
  'completed',
  'rejected',
  'cancelled',
];

export function quickFlight({
  state,
  role,
  t,
  locale,
  copy = null,
  fileCount = 0,
  composing = false,
}: {
  state: QuickState | null;
  role: 'sender' | 'receiver';
  t: Translate;
  locale: string;
  /** The sender's stored copy, if there is one. */
  copy?: StoredCopyState | null;
  fileCount?: number;
  /** More files are being chosen after a transfer: nothing of those is on the way yet. */
  composing?: boolean;
}): Flight {
  const phase = state?.phase ?? 'idle';
  const lost =
    phase === 'expired' || phase === 'disconnected' || (phase === 'failed' && !!state?.error);
  // A transfer that failed leaves the two devices connected.
  const linked = LINKED.includes(phase) || (phase === 'failed' && !state?.error);
  const kept = role === 'sender' && copy && (copy.phase === 'ready' || isCopyMoving(copy));
  const transfer = state?.transfer ?? null;
  const moving = phase === 'transferring' && !!transfer;
  const fraction = transfer ? transferFraction(transfer) : 0;
  const done = phase === 'completed' && !composing;

  const keptAt = !kept ? 0 : copy.phase === 'ready' ? 0.5 : 0.5 * copyFraction(copy);
  const position = done ? 1 : moving ? (kept ? 0.5 + fraction / 2 : fraction) : keptAt;

  const mine = { name: deviceLabel(), present: true };
  const other = {
    name: state?.peer?.label ?? t('flight.otherDevice'),
    present: linked,
  };

  let progress: Flight['progress'] = null;
  if (moving) {
    const percent = formatPercent(fraction, locale);
    progress = {
      label: t('quick.transferring'),
      value: fraction,
      valueText: `${percent} — ${t('quick.progress', {
        done: formatBytes(transfer.totalBytes * fraction, locale),
        total: formatBytes(transfer.totalBytes, locale),
      })}`,
    };
  } else if (kept && isCopyMoving(copy)) {
    const shown = copyFraction(copy);
    progress = {
      label: t('quick.copySending', { count: fileCount }),
      value: shown,
      valueText: formatPercent(shown, locale),
    };
  }

  return {
    tone: role === 'sender' ? 'send' : 'receive',
    here: role === 'sender' ? 'from' : 'to',
    from: role === 'sender' ? mine : other,
    to: role === 'sender' ? other : mine,
    position,
    // With the files safely kept, losing the live connection doesn't break their way there.
    line: lost
      ? kept
        ? 'open'
        : 'broken'
      : moving
        ? 'flying'
        : done
          ? 'landed'
          : linked
            ? 'linked'
            : 'open',
    kept: !!kept,
    progress,
  };
}
