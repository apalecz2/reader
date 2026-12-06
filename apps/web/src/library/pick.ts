/* Opening the system file picker from anywhere (commands, buttons, the library). */
import { openFile } from './open';

export const ACCEPT = '.epub,.pdf,.txt,.md,.html,.htm,.xhtml,application/epub+zip,application/pdf,text/plain';

export function pickFile(): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.onchange = async () => {
      const f = input.files?.[0];
      resolve(f ? await openFile(f) : false);
    };
    input.click();
  });
}
