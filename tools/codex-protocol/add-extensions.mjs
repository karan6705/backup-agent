// Adds the extension NodeNext needs to every relative import in the generated
// files: `./X` becomes `./X.js`, and a folder import `./v2` becomes `./v2/index.js`.
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
for (const file of walk(root).filter((f) => f.endsWith('.ts'))) {
  const text = fs.readFileSync(file, 'utf8');
  const fixed = text.replace(/(from\s+")(\.{1,2}\/[^"]*)(")/g, (_m, a, spec, b) => {
    const target = path.resolve(path.dirname(file), spec);
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) return `${a}${spec}/index.js${b}`;
    return `${a}${spec}.js${b}`;
  });
  if (fixed !== text) fs.writeFileSync(file, fixed);
}
