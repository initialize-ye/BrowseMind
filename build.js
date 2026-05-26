const esbuild = require('esbuild');

const shared = {
  bundle: true,
  format: 'iife',
  target: 'chrome111',
  external: ['Chart'],
};

Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: ['popup.js'],
    outfile: 'dist/popup.bundle.js',
  }),
  esbuild.build({
    ...shared,
    entryPoints: ['dashboard.js'],
    outfile: 'dist/dashboard.bundle.js',
  }),
  esbuild.build({
    ...shared,
    entryPoints: ['background.js'],
    outfile: 'dist/background.bundle.js',
    external: [], // background doesn't use Chart.js
  }),
]).then(() => {
  console.log('Build complete: dist/popup.bundle.js, dist/dashboard.bundle.js, dist/background.bundle.js');
}).catch(err => {
  console.error('Build failed:', err);
  process.exit(1);
});
