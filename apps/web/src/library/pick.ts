/* Adding books from the system file picker (commands, buttons, the library), then opening
 * the first one added. */
import { navigate, readRoute } from '../app/route';
import { addFile } from './library';

export const ACCEPT = '.epub,.pdf,.txt,.md,.html,.htm,.xhtml,application/epub+zip,application/pdf,text/plain';

/** Add files to the library; returns the ids added. */
export async function addFiles(files: File[]): Promise<string[]> {
  const ids: string[] = [];
  for (const f of files) { const id = await addFile(f); if (id) ids.push(id); }
  return ids;
}

/** Pick files, add them, and (open = true) open the first in the workspace. */
export function pickFile(open = true): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.multiple = true;
    input.onchange = async () => {
      const ids = await addFiles([...(input.files ?? [])]);
      if (open && ids.length === 1) navigate(readRoute(ids[0]));
      resolve(ids.length > 0);
    };
    input.click();
  });
}
