/**
 * Global type declarations for veditor
 */

declare module '*?url' {
  const url: string;
  export default url;
}

declare module 'pdfjs-dist/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: any;
}

declare module '*.css';



declare const __SAVE_BENCH_DIR__: string;
