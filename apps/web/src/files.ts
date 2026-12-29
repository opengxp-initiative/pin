// Files Pin hands to the person: evidence bundles, signed records, exact drafts and exports.
// No React or API imports, so api.ts can use it without an import cycle.

export interface OfferedFile {
  name: string;
  content: BlobPart;
  type?: string;
}

/** What a save produced, in words. `state.action` shows it instead of its fixed success notice. */
export class SavedNotice {
  constructor(readonly text: string) {}
}

interface NativeSaved {
  saved: boolean;
  name: string;
  folder?: string;
}

const inMacApp = () => '__TAURI_INTERNALS__' in window;

/**
 * Browser: one download per file. Mac app: the save panel per file, written by native code, because the app's
 * web view drops plain downloads. A failure names the file and the reason and leaves no partial file, so the
 * person can try again and pick another place; a cancelled panel is reported, not treated as saved.
 */
export async function offerFiles(files: OfferedFile[]): Promise<SavedNotice | undefined> {
  if (!inMacApp()) {
    files.forEach(browserDownload);
    return undefined;
  }
  const saved: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    let result: NativeSaved;
    try {
      result = await saveNatively(file);
    } catch (failure) {
      throw new Error(failureText(file.name, failure, saved));
    }
    if (result.saved) saved.push(result.folder ? `${result.name} in ${result.folder}` : result.name);
    else skipped.push(file.name);
  }
  return new SavedNotice(summary(saved, skipped));
}

async function saveNatively(file: OfferedFile) {
  const bytes = new Uint8Array(await new Blob([file.content]).arrayBuffer());
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<NativeSaved>('save_file', { name: file.name, contentBase64: bytesBase64(bytes) });
}

function browserDownload({ name, content, type = 'application/json' }: OfferedFile) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function summary(saved: string[], skipped: string[]) {
  const done = saved.length ? `Saved ${saved.join(', ')}.` : '';
  const left = skipped.length ? `Not saved (cancelled): ${skipped.join(', ')}.` : '';
  return [done, left].filter(Boolean).join(' ');
}

function failureText(name: string, failure: unknown, saved: string[]) {
  const reason = failure instanceof Error ? failure.message : String(failure);
  const before = saved.length ? ` Already saved: ${saved.join(', ')}.` : '';
  return `${name} was not saved. ${reason} No partial file was left behind; try again.${before}`;
}

function bytesBase64(bytes: Uint8Array) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
