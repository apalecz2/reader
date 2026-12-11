// Untyped modules the tests use.
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string);
    window: Window & typeof globalThis;
  }
}
declare module '*/apps/web/e2e/fixtures.mjs' {
  export function epubBytes(): Promise<Uint8Array<ArrayBuffer>>;
  export function pdfBytes(): Uint8Array<ArrayBuffer>;
}
