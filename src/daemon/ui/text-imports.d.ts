// Bun imports these as text (`with { type: 'text' }`); see assets.ts.
declare module '*.css' { const text: string; export default text; }
declare module '*.js' { const text: string; export default text; }
declare module '*.svg' { const text: string; export default text; }
// PNGs are imported with `with { type: 'file' }`: a path that `bun build --compile` embeds.
declare module '*.png' { const path: string; export default path; }
