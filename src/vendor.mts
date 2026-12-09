// GH-1014: the one file that imports @clack/prompts. `cli:build` bundles this module into `dist/vendor.mjs` with
// esbuild, so the published package keeps no runtime dependency and the exact bytes are pinned by pnpm-lock.yaml. Every
// other module imports from `./vendor.mjs` so the library is reached through one seam, and `hooks run` never imports it.
export { cancel, confirm, intro, isCancel, log, multiselect, note, outro, select, spinner } from "@clack/prompts";
