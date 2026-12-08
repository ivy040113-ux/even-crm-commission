import { build } from 'esbuild';
import { cp, mkdir, readFile } from 'node:fs/promises';

const assetPlugin = {
  name: 'embed-local-assets',
  setup(build) {
    build.onResolve({ filter: /^site-assets$/ }, ({ path }) => ({ path, namespace: 'site-assets' }));
    build.onLoad({ filter: /.*/, namespace: 'site-assets' }, async () => {
      const names = ['index.html', 'login.html', 'login.js', 'app.js', 'list-filters.js', 'styles.css'];
      const contents = await Promise.all(names.map(name => readFile('web/' + name, 'utf8')));
      return {
        contents: 'export default ' + JSON.stringify(Object.fromEntries(names.map((name, index) => [name, contents[index]]))),
        loader: 'js',
      };
    });
  },
};

await build({
  entryPoints: ['worker/index.js'],
  outfile: 'dist/server/index.js',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  loader: { '.png': 'binary' },
  plugins: [assetPlugin],
});
await mkdir('dist/.openai', { recursive: true });
await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
await cp('drizzle', 'dist/drizzle', { recursive: true });
