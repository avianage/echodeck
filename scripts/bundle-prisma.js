const fs = require('fs');
const path = require('path');

fs.mkdirSync('/prisma-bundle/node_modules', {recursive: true});

// Only for commands other than `prisma migrate` (studio, dev, generate), and
// large. The Dockerfile checks that the bundle works without them.
const UNUSED = new Set([
  '@prisma/client',
  '@electric-sql/pglite',
  '@electric-sql/pglite-socket',
  '@electric-sql/pglite-tools',
  'chart.js',
  'react',
  'react-dom',
  'typescript',
]);
const UNUSED_FILES = /[\\/]prisma[\\/]build[\\/]query_compiler_/;

function copy(src, dst) {
  if (UNUSED_FILES.test(src)) return;
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    fs.symlinkSync(target, dst);
  } else if (stat.isDirectory()) {
    fs.mkdirSync(dst, {recursive: true});
    for (const entry of fs.readdirSync(src)) {
      copy(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.copyFileSync(src, dst);
  }
}

function collectDeps(pkgDir, collected) {
  const p = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(p)) return;
  const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
  const all = {...pkg.dependencies || {}, ...pkg.peerDependencies || {}};
  for (const d of Object.keys(all)) {
    if (collected.has(d) || UNUSED.has(d)) continue;
    collected.add(d);
    const dp = path.join('/app/node_modules', d);
    if (fs.existsSync(dp)) collectDeps(dp, collected);
  }
}

const deps = new Set();
collectDeps('/app/node_modules/prisma', deps);

const bundle = '/prisma-bundle/node_modules';
copy('/app/node_modules/prisma', path.join(bundle, 'prisma'));
for (const name of fs.readdirSync('/app/node_modules/@prisma')) {
  if (UNUSED.has(`@prisma/${name}`)) continue;
  fs.mkdirSync(path.join(bundle, '@prisma'), {recursive: true});
  copy(path.join('/app/node_modules/@prisma', name), path.join(bundle, '@prisma', name));
}

fs.mkdirSync(path.join(bundle, '.bin'), {recursive: true});
copy('/app/node_modules/.bin/prisma', path.join(bundle, '.bin', 'prisma'));

for (const d of deps) {
  if (d.startsWith('@prisma/')) continue;
  const src = path.join('/app/node_modules', d);
  const dst = path.join(bundle, d);
  if (fs.existsSync(src) && !fs.existsSync(dst))
    copy(src, dst);
}

console.log('Prisma bundle created with', deps.size, 'deps');
