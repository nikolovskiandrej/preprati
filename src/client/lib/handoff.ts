/**
 * Carries a file selection across an in-app navigation, so the files don't
 * have to be chosen again: files dropped on the home page go to Send, and a
 * Quick Transfer that couldn't connect hands its files to Share Files ("Send
 * as a link instead"). In memory only: it doesn't survive a reload.
 */
let handedOff: File[] = [];

export function handOffFiles(files: File[]): void {
  handedOff = [...files];
}

/** The files handed off, if any; they stay until `clearHandedOffFiles` is called. */
export function handedOffFiles(): File[] {
  return handedOff;
}

export function clearHandedOffFiles(): void {
  handedOff = [];
}
