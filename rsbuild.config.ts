import { defineConfig } from '@rsbuild/core';
import { pluginVue } from '@rsbuild/plugin-vue';
import { pluginElectron } from './packages/rsbuild-plugin-electron/src';

// Docs: https://rsbuild.rs/config/
export default defineConfig({
  plugins: [
    pluginVue(),
    pluginElectron({
      main: 'electron/main.ts',
      preload: 'electron/preload.ts',
    }),
  ],
  output: {
    // 渲染进程产物单独放一层，便于主进程按相对路径 loadFile
    distPath: {
      root: 'dist/renderer',
    },
  },
});
