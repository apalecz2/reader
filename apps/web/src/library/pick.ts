/* Adding books to the library from the system file picker or a drop. Books are opened from
 * the library, never straight from here. */
import { addFile } from './library';

export const ACCEPT = '.epub,.pdf,.txt,.md,.html,.htm,.xhtml,application/epub+zip,application/pdf,text/plain';

/** Add files to the library; returns the ids added. */
export async function addFiles(files: File[]): Promise<string[]> {
  const ids: string[] = [];
  for (const f of files) { const id = await addFile(f); if (id) ids.push(id); }
  return ids;
}

/** Pick files and add them to the library. */
export function pickFile(): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.multiple = true;
    input.onchange = async () => {
      const ids = await addFiles([...(input.files ?? [])]);
      resolve(ids.length > 0);
    };
    input.click();
  });
}
